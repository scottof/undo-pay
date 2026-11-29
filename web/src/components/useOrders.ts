"use client";

import { getLogsChunked } from "@aevum-kit/aevum";
import { useQuery } from "@tanstack/react-query";
import { useRef } from "react";
import { getAbiItem, type Address, type Hash, type Hex } from "viem";
import { usePublicClient, useReadContracts } from "wagmi";
import { escrowAbi } from "@/lib/abis";
import { useNetwork } from "@/lib/network";

/** One `Paid` event: the order as it was opened. Live state comes from `orderOf`. */
export interface PaidOrder {
  merchant: Address;
  orderId: Hex;
  buyer: Address;
  refundTo: Address;
  arbiter: Address;
  amount: bigint;
  windowEnd: bigint;
  block: bigint;
  tx: Hash;
}

/** Live state of an order, as `RefundEscrow.orderOf` returns it. */
export interface LiveOrder {
  state: number;
  amount: bigint;
  refunded: bigint;
  claimHolder: Address;
  windowEnd: bigint;
  disputeDeadline: bigint;
  advancedCost: bigint;
  lockedBond: bigint;
  arbiter: Address;
  buyer: Address;
  refundTo: Address;
  merchant: Address;
}

const POLL_MS = 4_000;
const paidEvent = getAbiItem({ abi: escrowAbi, name: "Paid" });

type Cache = { to: string; orders: (Omit<PaidOrder, "amount" | "windowEnd" | "block"> & { amount: string; windowEnd: string; block: string })[] };

function load(key: string): { to: bigint; orders: PaidOrder[] } | undefined {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return undefined;
    const c = JSON.parse(raw) as Cache;
    return { to: BigInt(c.to), orders: c.orders.map((o) => ({ ...o, amount: BigInt(o.amount), windowEnd: BigInt(o.windowEnd), block: BigInt(o.block) })) };
  } catch {
    return undefined;
  }
}

function save(key: string, to: bigint, orders: PaidOrder[]) {
  try {
    const c: Cache = { to: to.toString(), orders: orders.map((o) => ({ ...o, amount: o.amount.toString(), windowEnd: o.windowEnd.toString(), block: o.block.toString() })) };
    localStorage.setItem(key, JSON.stringify(c));
  } catch {
    // Storage can be blocked or full. The list still works, it just rescans after a reload.
  }
}

/**
 * Every order paid into RefundEscrow, optionally only one merchant's or one buyer's, with live state.
 * History is scanned once from the deploy block (in ≤1,000-block chunks, Aevum's log limit) and cached in
 * localStorage; after that each poll only reads the new blocks. Live state is one Multicall3 batch.
 */
export function useOrders(filter: { merchant?: Address; buyer?: Address } = {}) {
  const { net } = useNetwork();
  const client = usePublicClient({ chainId: net.chain.id });
  const escrow = net.escrow;
  const cacheKey = `undo:paid:${net.chain.id}:${escrow ?? "none"}`;
  const state = useRef<{ key: string; to: bigint; orders: PaidOrder[] } | null>(null);

  const scan = useQuery({
    queryKey: ["paid-orders", cacheKey],
    enabled: Boolean(client && escrow),
    refetchInterval: POLL_MS,
    queryFn: async () => {
      if (!client || !escrow) return [];
      if (state.current?.key !== cacheKey) {
        const cached = load(cacheKey);
        state.current = { key: cacheKey, to: cached?.to ?? (net.deployBlock ?? 0n) - 1n, orders: cached?.orders ?? [] };
      }
      const s = state.current;
      const latest = await client.getBlockNumber();
      if (latest > s.to) {
        const logs = await getLogsChunked(client, { address: escrow, event: paidEvent, fromBlock: s.to + 1n, toBlock: latest });
        for (const l of logs) {
          const a = l.args as Record<string, unknown>;
          s.orders.push({
            merchant: a.merchant as Address,
            orderId: a.orderId as Hex,
            buyer: a.buyer as Address,
            refundTo: a.refundTo as Address,
            arbiter: a.arbiter as Address,
            amount: a.amount as bigint,
            windowEnd: BigInt(a.windowEnd as bigint),
            block: l.blockNumber ?? 0n,
            tx: l.transactionHash as Hash,
          });
        }
        s.to = latest;
        save(cacheKey, s.to, s.orders);
      }
      return [...s.orders].reverse(); // newest first
    },
  });

  const lower = (a?: string) => a?.toLowerCase();
  const orders = (scan.data ?? []).filter(
    (o) => (!filter.merchant || lower(o.merchant) === lower(filter.merchant)) && (!filter.buyer || lower(o.buyer) === lower(filter.buyer) || lower(o.refundTo) === lower(filter.buyer)),
  );

  const live = useReadContracts({
    contracts: orders.map((o) => ({ address: escrow!, abi: escrowAbi, functionName: "orderOf", args: [o.merchant, o.orderId], chainId: net.chain.id }) as const),
    query: { enabled: Boolean(escrow) && orders.length > 0, refetchInterval: POLL_MS },
  });

  return {
    orders: orders.map((o, i) => ({ ...o, live: live.data?.[i]?.result as LiveOrder | undefined })),
    isLoading: scan.isLoading,
    error: scan.error,
    refetch: () => {
      scan.refetch();
      live.refetch();
    },
  };
}
