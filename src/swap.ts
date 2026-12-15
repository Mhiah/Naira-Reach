// Swapping a private payout's naira to USD₮, on the Receive side. Textile FX only
// sells USD₮ or USDC on Celo, so the way back is Celo's Uniswap v3 USD₮/cNGN pool
// (0.01% fee tier). The payout address approves the router for exactly the amount
// and swaps; the USD₮ lands at the same payout address, from where it can be moved
// like the naira. Gas is paid in the USD₮ the agent sent along with the payout.
import { createClient, encodeFunctionData, erc20Abi, http, parseAbi, type Address, type Client, type Hex } from "viem";
import { readContract, sendTransaction, simulateContract, waitForTransactionReceipt } from "viem/actions";
import { celo } from "viem/chains";
import { TOKENS, USDT_FEE_CURRENCY } from "./celo.ts";
import { payoutAccount, payoutBalances } from "./move.ts";
import type { MetaKeys, StealthPayout } from "./stealth.ts";
import { tagCalldata } from "./tag.ts";

/** Uniswap v3 on Celo: SwapRouter02 and QuoterV2, both bound to the same factory. */
export const UNISWAP = {
  ROUTER: "0x5615CDAb10dc425a742d643d949a7F474C01abc4" as Address,
  QUOTER: "0x82825d0554fA07f7FC52Ab63c961F330fdEFa8E8" as Address,
  /** The USD₮/cNGN pool is in the 0.01% tier (fee = 100). */
  FEE: 100,
} as const;

/** The most the price may move between the quote and the swap: 1%. */
export const DEFAULT_SLIPPAGE_BPS = 100;

export const QUOTER_ABI = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);
export const ROUTER_ABI = parseAbi([
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
]);

/** USD₮ (base units) the pool would give for `cngnIn` naira (base units) right now. */
export async function quoteNairaToUsdt(reader: Client, cngnIn: bigint): Promise<bigint> {
  if (cngnIn <= 0n) return 0n;
  const { result } = await simulateContract(reader, {
    address: UNISWAP.QUOTER,
    abi: QUOTER_ABI,
    functionName: "quoteExactInputSingle",
    args: [{ tokenIn: TOKENS.CNGN, tokenOut: TOKENS.USDT, amountIn: cngnIn, fee: UNISWAP.FEE, sqrtPriceLimitX96: 0n }],
  });
  return result[0];
}

/** The least USD₮ the swap may return before it refuses: the quote less the allowed slippage. */
export function minimumOut(quoted: bigint, slippageBps = DEFAULT_SLIPPAGE_BPS): bigint {
  if (slippageBps < 0 || slippageBps > 500) throw new Error("Slippage must be between 0% and 5%.");
  return (quoted * BigInt(10_000 - slippageBps)) / 10_000n;
}

export function swapCalldata(a: { recipient: Address; cngnIn: bigint; minUsdt: bigint }, code?: string | null): Hex {
  const data = encodeFunctionData({
    abi: ROUTER_ABI,
    functionName: "exactInputSingle",
    args: [{ tokenIn: TOKENS.CNGN, tokenOut: TOKENS.USDT, fee: UNISWAP.FEE, recipient: a.recipient, amountIn: a.cngnIn, amountOutMinimum: a.minUsdt, sqrtPriceLimitX96: 0n }],
  });
  return code ? tagCalldata(data, code) : data;
}

export async function swapPayoutToUsdt(args: {
  payout: StealthPayout;
  keys: MetaKeys;
  reader: Client;
  rpcUrl: string;
  code?: string | null;
  /** cNGN to swap, in base units. Leave out to swap all of it. */
  amount?: bigint;
  slippageBps?: number;
}): Promise<{ from: Address; cngnIn: bigint; quotedUsdt: bigint; minUsdt: bigint; usdtOut: bigint; approveHash: Hex | null; hash: Hex }> {
  const account = payoutAccount(args.payout, args.keys);
  const before = await payoutBalances(args.reader, account.address);
  if (before.cngn === 0n) throw new Error("Nothing to swap: this payout address holds no cNGN.");
  if (args.amount !== undefined && args.amount <= 0n) throw new Error("The amount to swap must be more than zero.");
  if (args.amount !== undefined && args.amount > before.cngn) throw new Error("That is more naira than this payout address holds.");
  const cngnIn = args.amount ?? before.cngn;

  const quotedUsdt = await quoteNairaToUsdt(args.reader, cngnIn);
  if (quotedUsdt === 0n) throw new Error("The pool gave no price for this amount. Nothing was sent.");
  const minUsdt = minimumOut(quotedUsdt, args.slippageBps ?? DEFAULT_SLIPPAGE_BPS);

  const wallet = createClient({ account, chain: celo, transport: http(args.rpcUrl) });
  const send = async (to: Address, data: Hex) => {
    const hash = await sendTransaction(wallet, { account, chain: celo, to, data, feeCurrency: USDT_FEE_CURRENCY });
    const r = await waitForTransactionReceipt(args.reader, { hash, timeout: 180_000 });
    if (r.status !== "success") throw new Error(`The transaction failed on-chain: ${hash}`);
    return hash;
  };

  // Approve the router for exactly this swap, and only if it isn't already allowed.
  let approveHash: Hex | null = null;
  const allowed = await readContract(args.reader, { address: TOKENS.CNGN, abi: erc20Abi, functionName: "allowance", args: [account.address, UNISWAP.ROUTER] });
  if (allowed < cngnIn) {
    const approve = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [UNISWAP.ROUTER, cngnIn] });
    approveHash = await send(TOKENS.CNGN, args.code ? tagCalldata(approve, args.code) : approve);
  }
  const hash = await send(UNISWAP.ROUTER, swapCalldata({ recipient: account.address, cngnIn, minUsdt }, args.code));
  const after = await payoutBalances(args.reader, account.address);
  // USD₮ also paid the fees, so the gain is a floor on what the pool gave.
  const usdtOut = after.usdt > before.usdt ? after.usdt - before.usdt : 0n;
  return { from: account.address, cngnIn, quotedUsdt, minUsdt, usdtOut, approveHash, hash };
}
