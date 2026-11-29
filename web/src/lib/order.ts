import { keccak256, toHex, type Hex } from "viem";

/**
 * The demo shop's catalog. Prices are decided here, on the server side of the quote API, never by the
 * buyer's request. Swap this for your product database.
 */
export interface Product {
  id: string;
  name: string;
  detail: string;
  /** tUSD8, as a decimal string. */
  price: string;
}

export const products: Product[] = [
  { id: "api-credits", name: "API credits pack", detail: "1,000 calls to a data API, bought by an AI agent.", price: "0.50" },
  { id: "dataset", name: "Dataset license", detail: "One-time license to a market dataset.", price: "0.25" },
];

export function productById(id: unknown): Product | undefined {
  return products.find((p) => p.id === id);
}

/** How long a buyer can dispute after paying. Short on testnet so the whole flow fits in a demo. */
export const REFUND_WINDOW_SECONDS = 10 * 60;
/** How long a quote can be paid after it's issued. */
export const QUOTE_TTL_SECONDS = 15 * 60;

export function newOrderId(): Hex {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return keccak256(toHex(bytes));
}

/** Short, human-friendly label for a bytes32 order id. */
export function orderLabel(orderId: Hex): string {
  return `#${orderId.slice(2, 6).toUpperCase()}-${orderId.slice(-4).toUpperCase()}`;
}

export function short(value: string, head = 6, tail = 4): string {
  return value.length > head + tail + 1 ? `${value.slice(0, head)}…${value.slice(-tail)}` : value;
}

/** "3m 12s", "45s", "ended". */
export function countdown(untilSeconds: number, nowSeconds: number): string {
  const left = untilSeconds - nowSeconds;
  if (left <= 0) return "ended";
  const m = Math.floor(left / 60);
  const s = left % 60;
  return m > 0 ? `${m}m ${s.toString().padStart(2, "0")}s` : `${s}s`;
}

/** Order states as RefundEscrow numbers them. */
export const ORDER_STATE = ["None", "Paid", "Disputed", "Settled"] as const;
export type OrderStateName = (typeof ORDER_STATE)[number];
