import type { Address } from "viem";

/** Our contracts on QDay Aevum testnet (chain 44005). See docs/deployments.md for tx hashes and the source commit. */
export const AEVUM_DEPLOYMENT = {
  refundEscrow: "0x7309a6e569493a7f65dE114eEc6B84533ca6e010" as Address,
  advancePool: "0x212eaf9955E8d816B6D31964e88BFC38AE27ce62" as Address,
  deployBlock: 4444063n,
} as const;
