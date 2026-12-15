// Moving a private payout. Shared by the command line and the website's Receive
// side, so it reads no files and no settings: everything comes in as arguments.
// Gas is paid in the USD₮ the agent sent along, since cNGN is not a Celo gas token.
// Built from viem's single actions so the browser bundle stays small.
import { createClient, encodeFunctionData, erc20Abi, getAddress, http, type Address, type Client, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { readContract, sendTransaction, waitForTransactionReceipt } from "viem/actions";
import { celo } from "viem/chains";
import { TOKENS, USDT_FEE_CURRENCY } from "./celo.ts";
import { isMine, parseMetaAddress, stealthPrivateKey, type MetaKeys, type StealthPayout } from "./stealth.ts";
import { tagCalldata } from "./tag.ts";

/** The key that controls one payout address, after checking the payout is really ours. */
export function payoutAccount(p: StealthPayout, keys: MetaKeys) {
  const { spendingPublicKey } = parseMetaAddress(keys.metaAddress);
  if (!isMine(p, spendingPublicKey, keys.viewingPrivateKey)) throw new Error("This payout was not made to your receiving code.");
  const account = privateKeyToAccount(stealthPrivateKey(keys.spendingPrivateKey, keys.viewingPrivateKey, p.ephemeralPublicKey));
  if (account.address !== getAddress(p.stealthAddress)) throw new Error("Derived key does not match the payout address.");
  return account;
}

export async function payoutBalances(reader: Client, address: Address) {
  const read = (token: Address) => readContract(reader, { address: token, abi: erc20Abi, functionName: "balanceOf", args: [address] });
  const [cngn, usdt] = await Promise.all([read(TOKENS.CNGN), read(TOKENS.USDT)]);
  return { cngn, usdt };
}

/** USD₮ left at a payout address when moving its USD₮, so the next transaction's fee is covered. */
export const USDT_GAS_RESERVE = 20_000n; // 0.02 USD₮

export type PayoutToken = "CNGN" | "USDT";

export async function movePayout(args: {
  payout: StealthPayout;
  keys: MetaKeys;
  to: Address;
  reader: Client;
  rpcUrl: string;
  /** Attribution code to tag the transaction with, if known. */
  code?: string | null;
  /** Amount to move, in base units. Leave out to move everything (for USD₮, all but the fee reserve). */
  amount?: bigint;
  /** Which token to move: the naira (default) or the USD₮ from a swap. */
  token?: PayoutToken;
}): Promise<{ from: Address; to: Address; token: PayoutToken; amount: bigint; cngn: bigint; hash: Hex }> {
  const account = payoutAccount(args.payout, args.keys);
  const to = getAddress(args.to);
  if (to === account.address) throw new Error("That is the payout address itself. Send it to your own wallet or an exchange.");
  // Token contracts can't hold money for anyone: naira sent there is gone for good.
  const tokenContracts = [TOKENS.CNGN, TOKENS.USDT, USDT_FEE_CURRENCY].map((a) => getAddress(a));
  if (/^0x0{40}$/i.test(to)) throw new Error("That is the empty (zero) address. Naira sent there would be lost. Paste your own wallet or your exchange's deposit address.");
  if (tokenContracts.includes(to)) {
    throw new Error("That is a token contract, not a wallet. Naira sent there would be lost. Paste your own wallet or your exchange's deposit address.");
  }
  const token: PayoutToken = args.token ?? "CNGN";
  const held = await payoutBalances(args.reader, account.address);
  if (args.amount !== undefined && args.amount <= 0n) throw new Error("The amount to move must be more than zero.");
  let value: bigint;
  if (token === "CNGN") {
    if (held.cngn === 0n) throw new Error("Nothing to move: this payout address holds no cNGN.");
    if (args.amount !== undefined && args.amount > held.cngn) throw new Error("That is more naira than this payout address holds.");
    value = args.amount ?? held.cngn;
  } else {
    // The fee is paid in USD₮ too, so a little always stays behind for it.
    const movable = held.usdt > USDT_GAS_RESERVE ? held.usdt - USDT_GAS_RESERVE : 0n;
    if (movable === 0n) throw new Error("Nothing to move: this payout address holds no more USD₮ than it needs for the fee.");
    if (args.amount !== undefined && args.amount > movable) throw new Error("That is more USD₮ than this payout address can send. 0.02 USD₮ stays behind for the fee.");
    value = args.amount ?? movable;
  }

  const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, value] });
  const wallet = createClient({ account, chain: celo, transport: http(args.rpcUrl) });
  const hash = await sendTransaction(wallet, {
    account,
    chain: celo,
    to: token === "CNGN" ? TOKENS.CNGN : TOKENS.USDT,
    data: args.code ? tagCalldata(data, args.code) : data,
    feeCurrency: USDT_FEE_CURRENCY,
  });
  const receipt = await waitForTransactionReceipt(args.reader, { hash, timeout: 180_000 });
  if (receipt.status !== "success") throw new Error(`The transfer failed on-chain: ${hash}`);
  return { from: account.address, to, token, amount: value, cngn: token === "CNGN" ? value : 0n, hash };
}
