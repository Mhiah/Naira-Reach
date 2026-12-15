// "Swap to USD₮" on the Receive side, against a simulated Celo node: the payout
// address approves Uniswap's router for exactly the amount, swaps cNGN for USD₮
// with a minimum it won't go below, and the USD₮ stays at the payout address.
// Then moving that USD₮ out keeps a little behind for the fee.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClient, decodeFunctionData, encodeAbiParameters, erc20Abi, getAddress, http, keccak256, recoverAddress, toHex, type Hex } from "viem";
import { celo } from "viem/chains";
import { parseTransaction, serializeTransaction } from "viem/celo";
import { TOKENS, USDT_FEE_CURRENCY } from "../src/celo.ts";
import { movePayout, USDT_GAS_RESERVE } from "../src/move.ts";
import { generateMetaKeys, newStealthAddress } from "../src/stealth.ts";
import { minimumOut, quoteNairaToUsdt, ROUTER_ABI, swapPayoutToUsdt, UNISWAP } from "../src/swap.ts";
import { readTag } from "../src/tag.ts";

let server: Server;
let url = "";
let raw: Hex[] = [];
let cngn = 2000_000000n; // ₦2,000
let usdt = 50_000n; // the 0.05 USD₮ gas money
let allowance = 0n;
let quote = 1_331_292n; // what the pool gives for ₦2,000 (1.331292 USD₮)
let quotedFor: bigint[] = [];

const word = (n: bigint) => "0x" + n.toString(16).padStart(64, "0");
const lower = (a: string) => a.toLowerCase();

beforeEach(async () => {
  raw = [];
  cngn = 2000_000000n;
  usdt = 50_000n;
  allowance = 0n;
  quote = 1_331_292n;
  quotedFor = [];
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const one = (m: { id: number; method: string; params: any[] }) => {
        const z = "0x" + "00".repeat(32);
        const ok = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result });
        switch (m.method) {
          case "eth_chainId": return ok(toHex(42220));
          case "eth_getTransactionCount": return ok(toHex(raw.length));
          case "eth_gasPrice": return ok(toHex(25_000_000_000n));
          case "eth_maxPriorityFeePerGas": return ok(toHex(1_000_000_000n));
          case "eth_estimateGas": return ok(toHex(160_000n));
          case "eth_blockNumber": return ok("0x10");
          case "eth_getBlockByNumber": return ok({ number: "0x1", hash: z, parentHash: z, timestamp: "0x1", baseFeePerGas: toHex(25_000_000_000n), nonce: "0x0000000000000000", sha3Uncles: z, logsBloom: "0x" + "00".repeat(256), transactionsRoot: z, stateRoot: z, receiptsRoot: z, miner: "0x" + "00".repeat(20), difficulty: "0x0", totalDifficulty: "0x0", extraData: "0x", size: "0x0", gasLimit: toHex(30_000_000n), gasUsed: "0x0", transactions: [], uncles: [] });
          case "eth_call": {
            const { to, data } = m.params[0] as { to: string; data: Hex };
            const sel = data.slice(0, 10);
            if (sel === "0x70a08231") return ok(word(lower(to) === lower(TOKENS.CNGN) ? cngn : usdt)); // balanceOf
            if (sel === "0xdd62ed3e") return ok(word(allowance)); // allowance
            if (lower(to) === lower(UNISWAP.QUOTER)) {
              quotedFor.push(BigInt("0x" + data.slice(10 + 128, 10 + 192)));
              return ok(encodeAbiParameters([{ type: "uint256" }, { type: "uint160" }, { type: "uint32" }, { type: "uint256" }], [quote, 0n, 1, 90_000n]));
            }
            return { jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "unexpected call" } };
          }
          case "eth_sendRawTransaction": {
            const tx = m.params[0] as Hex;
            raw.push(tx);
            // Play the swap out on the fake chain, so the balances after it are right.
            const p = parseTransaction(tx) as { to: Hex; data: Hex };
            if (lower(p.to) === lower(UNISWAP.ROUTER)) {
              const [args] = decodeFunctionData({ abi: ROUTER_ABI, data: p.data }).args;
              cngn -= args.amountIn;
              usdt += quote - 3_000n; // less the two fees
            }
            return ok(keccak256(tx));
          }
          case "eth_getTransactionReceipt":
            return ok({ transactionHash: m.params[0], blockHash: z, blockNumber: "0x10", transactionIndex: "0x0", from: "0x" + "00".repeat(20), to: TOKENS.CNGN, cumulativeGasUsed: "0x1", gasUsed: "0x1", effectiveGasPrice: "0x1", logs: [], logsBloom: "0x" + "00".repeat(256), status: "0x1", type: "0x7b", contractAddress: null });
          default:
            return { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `no ${m.method}` } };
        }
      };
      const parsed = JSON.parse(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(one) : one(parsed)));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => server.close());

const keys = generateMetaKeys();
const reader = () => createClient({ chain: celo, transport: http(url) });
const MY_WALLET = getAddress("0x5555555555555555555555555555555555555555");
const signerOf = async (rawTx: Hex) => {
  const { r, s, yParity, v, ...unsigned } = parseTransaction(rawTx) as any;
  void v;
  return recoverAddress({ hash: keccak256(serializeTransaction(unsigned)), signature: { r, s, yParity } });
};

describe("the price", () => {
  it("asks Uniswap's quoter for the exact naira, and allows 1% slippage by default", async () => {
    expect(await quoteNairaToUsdt(reader(), 2000_000000n)).toBe(1_331_292n);
    expect(quotedFor).toEqual([2000_000000n]);
    expect(minimumOut(1_000_000n)).toBe(990_000n);
    expect(minimumOut(1_000_000n, 50)).toBe(995_000n);
    expect(() => minimumOut(1_000_000n, 900)).toThrow(/between 0% and 5%/);
  });
});

describe("swapping a payout to USD₮", () => {
  it("approves the router for exactly the amount, then swaps all the cNGN with a minimum, both from the payout address, gas in USD₮, tagged", async () => {
    const payout = newStealthAddress(keys.metaAddress);
    const out = await swapPayoutToUsdt({ payout, keys, reader: reader(), rpcUrl: url, code: "celo_d6a0b77183c8" });
    expect(raw).toHaveLength(2);
    const [approve, swap] = raw.map((t) => parseTransaction(t) as any);
    for (const [i, tx] of [approve, swap].entries()) {
      expect(tx.type).toBe("cip64");
      expect(getAddress(tx.feeCurrency)).toBe(getAddress(USDT_FEE_CURRENCY));
      expect(tx.value ?? 0n).toBe(0n);
      expect(readTag(tx.data)).toEqual(["celo_d6a0b77183c8"]);
      expect(await signerOf(raw[i]!)).toBe(payout.stealthAddress);
    }
    expect(getAddress(approve.to)).toBe(getAddress(TOKENS.CNGN));
    expect(decodeFunctionData({ abi: erc20Abi, data: approve.data })).toMatchObject({ functionName: "approve", args: [UNISWAP.ROUTER, 2000_000000n] });
    expect(getAddress(swap.to)).toBe(getAddress(UNISWAP.ROUTER));
    const { functionName, args } = decodeFunctionData({ abi: ROUTER_ABI, data: swap.data });
    expect(functionName).toBe("exactInputSingle");
    expect(args[0]).toMatchObject({
      tokenIn: getAddress(TOKENS.CNGN),
      tokenOut: getAddress(TOKENS.USDT),
      fee: 100,
      recipient: payout.stealthAddress, // the USD₮ stays at the payout address
      amountIn: 2000_000000n,
      amountOutMinimum: 1_317_979n, // 1.331292 less 1%
      sqrtPriceLimitX96: 0n,
    });
    expect(out).toMatchObject({ cngnIn: 2000_000000n, quotedUsdt: 1_331_292n, minUsdt: 1_317_979n, usdtOut: 1_328_292n });
  });

  it("skips the approval when the router is already allowed, and swaps just part when an amount is given", async () => {
    allowance = 10_000_000000n;
    await swapPayoutToUsdt({ payout: newStealthAddress(keys.metaAddress), keys, reader: reader(), rpcUrl: url, amount: 500_000000n });
    expect(raw).toHaveLength(1);
    const swap = parseTransaction(raw[0]!) as any;
    expect(decodeFunctionData({ abi: ROUTER_ABI, data: swap.data }).args[0].amountIn).toBe(500_000000n);
  });

  it("refuses, before signing, someone else's payout, an empty one, too much, zero, or no price", async () => {
    const mine = newStealthAddress(keys.metaAddress);
    await expect(swapPayoutToUsdt({ payout: newStealthAddress(generateMetaKeys().metaAddress), keys, reader: reader(), rpcUrl: url })).rejects.toThrow(/not made to your receiving code/);
    await expect(swapPayoutToUsdt({ payout: mine, keys, reader: reader(), rpcUrl: url, amount: 2000_000001n })).rejects.toThrow(/more naira than/);
    await expect(swapPayoutToUsdt({ payout: mine, keys, reader: reader(), rpcUrl: url, amount: 0n })).rejects.toThrow(/more than zero/);
    quote = 0n;
    await expect(swapPayoutToUsdt({ payout: mine, keys, reader: reader(), rpcUrl: url })).rejects.toThrow(/no price/);
    cngn = 0n;
    await expect(swapPayoutToUsdt({ payout: mine, keys, reader: reader(), rpcUrl: url })).rejects.toThrow(/no cNGN/);
    expect(raw).toHaveLength(0);
  });
});

describe("moving the USD₮", () => {
  it("sends all but 0.02 USD₮ to the wallet given, as a USD₮ transfer from the payout address", async () => {
    usdt = 1_378_292n;
    const payout = newStealthAddress(keys.metaAddress);
    const out = await movePayout({ payout, keys, to: MY_WALLET, reader: reader(), rpcUrl: url, token: "USDT", code: "celo_d6a0b77183c8" });
    expect(out).toMatchObject({ token: "USDT", amount: 1_378_292n - USDT_GAS_RESERVE, cngn: 0n });
    const tx = parseTransaction(raw[0]!) as any;
    expect(getAddress(tx.to)).toBe(getAddress(TOKENS.USDT));
    expect(decodeFunctionData({ abi: erc20Abi, data: tx.data })).toMatchObject({ functionName: "transfer", args: [MY_WALLET, 1_358_292n] });
    expect(readTag(tx.data)).toEqual(["celo_d6a0b77183c8"]);
    expect(await signerOf(raw[0]!)).toBe(payout.stealthAddress);
  });

  it("refuses to take the fee reserve, and says so when only gas money is left", async () => {
    usdt = 1_000_000n;
    const payout = newStealthAddress(keys.metaAddress);
    await expect(movePayout({ payout, keys, to: MY_WALLET, reader: reader(), rpcUrl: url, token: "USDT", amount: 990_000n })).rejects.toThrow(/0\.02 USD₮ stays behind/);
    usdt = USDT_GAS_RESERVE;
    await expect(movePayout({ payout, keys, to: MY_WALLET, reader: reader(), rpcUrl: url, token: "USDT" })).rejects.toThrow(/no more USD₮ than it needs/);
    expect(raw).toHaveLength(0);
  });

  it("still moves the naira by default", async () => {
    const out = await movePayout({ payout: newStealthAddress(keys.metaAddress), keys, to: MY_WALLET, reader: reader(), rpcUrl: url });
    expect(out).toMatchObject({ token: "CNGN", amount: 2000_000000n, cngn: 2000_000000n });
  });
});
