import { advancePoolAbi, refundEscrowAbi } from "@aevum-kit/aevum";

/**
 * AdvancePool's ABI plus RefundEscrow's errors. `advance` calls into the escrow, and an escrow revert
 * (e.g. InsufficientFreeBond) bubbles up through the pool: without these entries viem can't name it.
 */
export const poolAbi = [...advancePoolAbi, ...refundEscrowAbi.filter((item) => item.type === "error")] as const;

export { refundEscrowAbi as escrowAbi };
