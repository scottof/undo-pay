/**
 * A buyer agent: buys from the shop the way an AI agent would, without a browser and without gas.
 *   1. Asks the shop's /api/quote for a signed price quote.
 *   2. Signs an EIP-3009 payment whose nonce is the quote digest (bound to that exact quote).
 *   3. Hands it to the shop's /api/relay, which submits RefundEscrow.payWithAuthorization.
 *   4. Waits for the receipt and prints the order's undo link.
 *
 *   APP_URL=http://localhost:3000 pnpm example agent-buy
 *   PRODUCT=dataset REFUND_TO=0x… pnpm example agent-buy
 *
 * Env: BUYER_KEY (test wallet with tUSD8, no gas needed), RPC_URL, APP_URL, PRODUCT, REFUND_TO.
 */
import { formatUnits, isAddress, type Address, type Hash, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { authorizationWindow, checkoutTypedData, quoteDigest, refundEscrowAbi, txUrl, aevumTestnet, type Quote } from "@aevum-kit/aevum";
import { connect, requiredKey } from "./env";

const { client, chain } = await connect();
const buyer = privateKeyToAccount(requiredKey("BUYER_KEY"));
const appUrl = (process.env.APP_URL?.trim() || "http://localhost:3000").replace(/\/+$/, "");
const productId = process.env.PRODUCT?.trim() || "api-credits";
const refundTo = process.env.REFUND_TO?.trim();
if (refundTo && !isAddress(refundTo)) throw new Error(`REFUND_TO is not an address: ${refundTo}`);

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${appUrl}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(`${path}: ${data.error ?? res.statusText}`);
  return data;
}

const status = (await (await fetch(`${appUrl}/api/quote?chainId=${chain.id}`)).json()) as { enabled: boolean; escrow: Address | null };
if (!status.enabled || !status.escrow) throw new Error(`The shop at ${appUrl} is closed on chain ${chain.id}.`);
const escrow = status.escrow;
const token = await client.readContract({ address: escrow, abi: refundEscrowAbi, functionName: "token" });

// 1. Quote.
type QuoteJson = Record<keyof Quote, string>;
const { quote: qj, signature: quoteSig } = await post<{ quote: QuoteJson; signature: Hex }>("/api/quote", {
  chainId: chain.id,
  productId,
  buyer: buyer.address,
  refundTo,
});
const quote: Quote = {
  merchant: qj.merchant as Address,
  orderId: qj.orderId as Hex,
  buyer: qj.buyer as Address,
  refundTo: qj.refundTo as Address,
  arbiter: qj.arbiter as Address,
  amount: BigInt(qj.amount),
  window: BigInt(qj.window),
  expiry: BigInt(qj.expiry),
};
console.log(`quote      ${productId}: ${formatUnits(quote.amount, 6)} tUSD8, refundable for ${Number(quote.window) / 60} min, refunds to ${quote.refundTo}`);

// 2. Sign the payment, bound to this quote.
const { validAfter, validBefore } = authorizationWindow(600);
const signature = await buyer.signTypedData(
  checkoutTypedData(chain.id, token, { from: buyer.address, to: escrow, value: quote.amount, validAfter, validBefore, nonce: quoteDigest(chain.id, escrow, quote) }),
);

// 3. Relay.
const { hash } = await post<{ hash: Hash }>("/api/relay", {
  chainId: chain.id,
  quote: qj,
  quoteSig,
  validAfter: validAfter.toString(),
  validBefore: validBefore.toString(),
  signature,
});
console.log(`submitted  ${hash}${chain.id === aevumTestnet.id ? `  ${txUrl(hash)}` : ""}`);

// 4. Confirm.
const receipt = await client.waitForTransactionReceipt({ hash });
if (receipt.status !== "success") throw new Error("The payment reverted on chain.");
const order = await client.readContract({ address: escrow, abi: refundEscrowAbi, functionName: "orderOf", args: [quote.merchant, quote.orderId] });
console.log(`paid       block ${receipt.blockNumber}, order state ${["None", "Paid", "Disputed", "Settled"][order.state]}, ${formatUnits(order.amount, 6)} tUSD8 in escrow`);
console.log(`undo link  ${appUrl}/orders/${quote.orderId}?m=${quote.merchant}`);
