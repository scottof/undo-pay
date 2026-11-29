"use client";

import { useState } from "react";
import type { Abi, Address, Hash } from "viem";
import { useAccount, useConfig } from "wagmi";
import { simulateContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { explain } from "@/lib/errors";
import { useNetwork } from "@/lib/network";

export interface TxCall {
  address: Address;
  abi: Abi;
  functionName: string;
  args?: readonly unknown[];
}

/**
 * Runs contract writes the same way everywhere: simulate first (a revert shows its plain-language reason
 * before the wallet asks for gas), send, wait for the receipt, and report errors in one sentence.
 */
export function useTx() {
  const config = useConfig();
  const { net } = useNetwork();
  const { address } = useAccount();
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastHash, setLastHash] = useState<Hash | null>(null);

  /** Sends the calls one after another. `label` names the button that is busy. Returns true on success. */
  async function run(label: string, calls: TxCall[], onDone?: () => void): Promise<boolean> {
    if (!address) {
      setError("Connect a wallet first.");
      return false;
    }
    setPending(label);
    setError(null);
    try {
      for (const call of calls) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { request } = await simulateContract(config, { ...(call as any), account: address, chainId: net.chain.id });
        const hash = await writeContract(config, request);
        setLastHash(hash);
        const receipt = await waitForTransactionReceipt(config, { hash, chainId: net.chain.id });
        if (receipt.status !== "success") throw new Error("The transaction reverted on chain. Nothing changed.");
      }
      onDone?.();
      return true;
    } catch (e) {
      setError(explain(e));
      return false;
    } finally {
      setPending(null);
    }
  }

  return { run, pending, error, lastHash, clearError: () => setError(null) };
}
