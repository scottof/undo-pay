import { isAddress, isHex, type Address, type Hex } from "viem";
import type { Quote } from "@aevum-kit/aevum";

/** A Quote as it travels over JSON: bigints as decimal strings. */
export interface QuoteJson {
  merchant: Address;
  orderId: Hex;
  buyer: Address;
  refundTo: Address;
  arbiter: Address;
  amount: string;
  window: string;
  expiry: string;
}

export function quoteToJson(q: Quote): QuoteJson {
  return { ...q, amount: q.amount.toString(), window: q.window.toString(), expiry: q.expiry.toString() };
}

const isUint = (v: unknown): v is string => typeof v === "string" && /^\d{1,78}$/.test(v);

/** Parses untrusted JSON into a Quote, or returns undefined if any field is malformed. */
export function quoteFromJson(v: unknown): Quote | undefined {
  if (!v || typeof v !== "object") return undefined;
  const q = v as Record<string, unknown>;
  const addr = (x: unknown): x is Address => typeof x === "string" && isAddress(x);
  if (!addr(q.merchant) || !addr(q.buyer) || !addr(q.refundTo) || !addr(q.arbiter)) return undefined;
  if (!(typeof q.orderId === "string" && isHex(q.orderId) && q.orderId.length === 66)) return undefined;
  if (!isUint(q.amount) || !isUint(q.window) || !isUint(q.expiry)) return undefined;
  return {
    merchant: q.merchant,
    orderId: q.orderId as Hex,
    buyer: q.buyer,
    refundTo: q.refundTo,
    arbiter: q.arbiter,
    amount: BigInt(q.amount),
    window: BigInt(q.window),
    expiry: BigInt(q.expiry),
  };
}
