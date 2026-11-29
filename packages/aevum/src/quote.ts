import { hashTypedData, type Address, type Hex } from "viem";

/**
 * The price quote a merchant's registered quote key signs, and RefundEscrow verifies.
 * This file is the single definition used by the web app and the scripts.
 * `contracts/test/QuoteVector.t.sol` checks the Solidity hash against a vector generated from it.
 */
export const quoteTypes = {
  Quote: [
    { name: "merchant", type: "address" },
    { name: "orderId", type: "bytes32" },
    { name: "buyer", type: "address" },
    { name: "refundTo", type: "address" },
    { name: "arbiter", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "window", type: "uint64" },
    { name: "expiry", type: "uint64" },
  ],
} as const;

export interface Quote {
  merchant: Address;
  /** Unique per merchant. Use 32 random bytes, never sequential numbers. */
  orderId: Hex;
  /** The wallet that signs the EIP-3009 payment. */
  buyer: Address;
  /** Where refunds go, e.g. the human owner of a buyer agent. Defaults to `buyer` in the app. */
  refundTo: Address;
  /** Who resolves disputes. Must be approved by the pool for the order to be advanced. */
  arbiter: Address;
  /** tUSD8 base units (6 decimals). */
  amount: bigint;
  /** Seconds the buyer can dispute after paying. Max 30 days. */
  window: bigint;
  /** Unix seconds after which the quote can no longer be paid. */
  expiry: bigint;
}

/** EIP-712 domain of RefundEscrow. */
export function refundEscrowDomain(chainId: number, escrow: Address) {
  return { name: "RefundEscrow", version: "1", chainId, verifyingContract: escrow } as const;
}

/** Typed data for `signTypedData` (viem / wagmi), signed by the merchant's quote key. */
export function quoteTypedData(chainId: number, escrow: Address, quote: Quote) {
  return {
    domain: refundEscrowDomain(chainId, escrow),
    types: quoteTypes,
    primaryType: "Quote" as const,
    message: quote,
  };
}

/**
 * The quote's EIP-712 digest. It is also the EIP-3009 nonce the buyer must sign, which binds the
 * buyer's payment signature to every term of this exact quote.
 */
export function quoteDigest(chainId: number, escrow: Address, quote: Quote): Hex {
  return hashTypedData(quoteTypedData(chainId, escrow, quote));
}
