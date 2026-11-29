/**
 * Writes contracts/test/vectors/quote.json: a fixed quote and its EIP-712 digest computed by
 * packages/aevum/src/quote.ts. QuoteVector.t.sol asserts that RefundEscrow.quoteDigest matches,
 * so the TypeScript and Solidity definitions can't drift apart.
 *
 *   pnpm example gen-quote-vector
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { quoteDigest, type Quote } from "@aevum-kit/aevum";

const CHAIN_ID = 31337; // forge test default
const ESCROW = "0x00000000000000000000000000000000000e5c70" as const;

const quote: Quote = {
  merchant: "0x1111111111111111111111111111111111111111",
  orderId: "0x6f726465722d766563746f722d31000000000000000000000000000000000000",
  buyer: "0x2222222222222222222222222222222222222222",
  refundTo: "0x3333333333333333333333333333333333333333",
  arbiter: "0x4444444444444444444444444444444444444444",
  amount: 500_000n,
  window: 600n,
  expiry: 1_800_000_000n,
};

const out = resolve(dirname(fileURLToPath(import.meta.url)), "../../contracts/test/vectors/quote.json");
mkdirSync(dirname(out), { recursive: true });
const vector = {
  chainId: CHAIN_ID,
  escrow: ESCROW,
  merchant: quote.merchant,
  orderId: quote.orderId,
  buyer: quote.buyer,
  refundTo: quote.refundTo,
  arbiter: quote.arbiter,
  amount: Number(quote.amount),
  window: Number(quote.window),
  expiry: Number(quote.expiry),
  digest: quoteDigest(CHAIN_ID, ESCROW, quote),
};
writeFileSync(out, JSON.stringify(vector, null, 2) + "\n");
console.log(`wrote ${out}\ndigest ${vector.digest}`);
