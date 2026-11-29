"use client";

import { addressUrl, txUrl } from "@aevum-kit/aevum";
import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { formatUnits, isAddress, isHex, type Address, type Hex } from "viem";
import { useAccount, useReadContract } from "wagmi";
import { useToken } from "@/components/useToken";
import { useTx } from "@/components/useTx";
import type { LiveOrder } from "@/components/useOrders";
import { escrowAbi } from "@/lib/abis";
import { useNetwork } from "@/lib/network";
import { countdown, ORDER_STATE, orderLabel, short } from "@/lib/order";

const POLL_MS = 4_000;

function useNow() {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

export default function OrderPage() {
  const { net } = useNetwork();
  const chain = net.chain;
  const escrow = net.escrow;
  const params = useParams<{ orderId: string }>();
  const search = useSearchParams();
  const orderId = params.orderId;
  const merchantParam = search.get("m") ?? "";
  const valid = isHex(orderId) && orderId.length === 66 && isAddress(merchantParam);
  const merchant = merchantParam as Address;
  const { address } = useAccount();
  const token = useToken();
  const tx = useTx();
  const now = useNow();
  const [bps, setBps] = useState(10_000);

  const read = useReadContract({
    address: escrow,
    abi: escrowAbi,
    functionName: "orderOf",
    args: valid ? [merchant, orderId as Hex] : undefined,
    chainId: chain.id,
    query: { enabled: valid && Boolean(escrow), refetchInterval: POLL_MS },
  });
  const o = read.data as LiveOrder | undefined;
  const fmt = (v: bigint) => `${formatUnits(v, token.decimals)} ${token.symbol}`;

  if (!valid) {
    return (
      <main className="shell">
        <div className="notice bad">
          <strong>This order link is incomplete</strong>
          <span>It needs the order id and the merchant (?m=0x…). Open it from the checkout or the merchant page.</span>
        </div>
      </main>
    );
  }

  const state = o ? ORDER_STATE[o.state] ?? "None" : undefined;
  const remaining = o ? o.amount - o.refunded : 0n;
  const windowEnd = o ? Number(o.windowEnd) : 0;
  const deadline = o ? Number(o.disputeDeadline) : 0;
  const me = address?.toLowerCase();
  const isBuyer = Boolean(o && me && (me === o.buyer.toLowerCase() || me === o.refundTo.toLowerCase()));
  const isArbiter = Boolean(o && me && me === o.arbiter.toLowerCase());
  const advanced = Boolean(o && net.pool && o.claimHolder.toLowerCase() === net.pool.toLowerCase());
  const windowOpen = now < windowEnd;
  const done = () => read.refetch();
  const call = (functionName: string, args: readonly unknown[]) => ({ address: escrow!, abi: escrowAbi, functionName, args });

  const headline = (() => {
    if (!o) return read.isLoading ? "Loading…" : "Order not found";
    if (state === "None") return "Not paid yet";
    if (state === "Paid") return windowOpen ? `Refundable for ${countdown(windowEnd, now)}` : "Window ended: ready to release";
    if (state === "Disputed") return now < deadline ? `Disputed · arbiter decides within ${countdown(deadline, now)}` : "Dispute expired: settles as a full refund";
    return o.refunded === o.amount ? "Settled · fully refunded" : o.refunded > 0n ? "Settled · partly refunded" : "Settled · paid to the shop";
  })();

  return (
    <main className="shell">
      <div className="page-head">
        <div>
          <p className="eyebrow">Order {orderLabel(orderId as Hex)}</p>
          <h1>{headline}</h1>
          <p className="lede">
            {state === "Paid" && windowOpen && isBuyer && "Wrong item, double purchase, or your agent got it wrong? Dispute it before the timer runs out."}
            {state === "Paid" && windowOpen && !isBuyer && "The buyer can dispute until the timer runs out. After that the payment is released to the shop (or to the pool, if it paid the shop early)."}
            {state === "Disputed" && "The arbiter can refund all, part or none. If the arbiter doesn't act in time, anyone can settle it as a full refund."}
            {state === "Settled" && "This order is final."}
          </p>
        </div>
      </div>

      <div className="row">
        <section className="card stack" style={{ flex: "1 1 360px" }} aria-label="Order details">
          <h2>Details</h2>
          {o && state !== "None" ? (
            <dl className="kv" style={{ fontSize: 14 }}>
              <dt>Amount</dt>
              <dd>{fmt(o.amount)}</dd>
              <dt>Refunded</dt>
              <dd>{fmt(o.refunded)}</dd>
              <dt>Still in escrow</dt>
              <dd>{state === "Settled" ? fmt(0n) : fmt(remaining)}</dd>
              <dt>Window ends</dt>
              <dd>{new Date(windowEnd * 1000).toLocaleTimeString()}</dd>
              {state === "Disputed" && (
                <>
                  <dt>Arbiter deadline</dt>
                  <dd>{new Date(deadline * 1000).toLocaleTimeString()}</dd>
                </>
              )}
              <dt>Shop paid early</dt>
              <dd>{advanced || o.advancedCost > 0n ? "Yes, by the advance pool" : "No"}</dd>
              <dt>Buyer</dt>
              <dd>{short(o.buyer)}</dd>
              <dt>Refunds go to</dt>
              <dd>{short(o.refundTo)}</dd>
              <dt>Merchant</dt>
              <dd>{net.hasExplorer ? <a href={addressUrl(o.merchant)} target="_blank" rel="noreferrer">{short(o.merchant)}</a> : short(o.merchant)}</dd>
              <dt>Arbiter</dt>
              <dd>{short(o.arbiter)}</dd>
            </dl>
          ) : (
            <p className="fine">{read.isLoading ? "Reading the escrow…" : "No payment for this order on this network yet. If you just paid, wait a few seconds."}</p>
          )}
        </section>

        <section className="card stack" style={{ flex: "1 1 360px" }} aria-label="Actions">
          <h2>Actions</h2>
          {!address && <p className="fine">Connect the buyer, arbiter or merchant wallet to act on this order.</p>}

          {state === "Paid" && windowOpen && (
            <button type="button" className="btn warn big block" disabled={!isBuyer || Boolean(tx.pending)} onClick={() => tx.run("dispute", [call("dispute", [merchant, orderId])], done)}>
              {tx.pending === "dispute" ? "Opening dispute…" : isBuyer ? "Undo: dispute this payment" : "Only the buyer can dispute"}
            </button>
          )}

          {state === "Paid" && !windowOpen && (
            <button type="button" className="btn big block" disabled={Boolean(tx.pending)} onClick={() => tx.run("release", [call("release", [merchant, orderId])], done)}>
              {tx.pending === "release" ? "Releasing…" : `Release ${fmt(remaining)} to ${advanced ? "the pool" : "the shop"}`}
            </button>
          )}

          {state === "Disputed" && isArbiter && (
            <div className="stack" style={{ gap: 10 }}>
              <label className="stack" style={{ gap: 6 }}>
                <span style={{ fontWeight: 600, fontSize: 14 }}>Refund to buyer: {bps / 100}%</span>
                <input type="range" min={0} max={10000} step={500} value={bps} onChange={(e) => setBps(Number(e.target.value))} />
              </label>
              <button type="button" className="btn big block" disabled={Boolean(tx.pending)} onClick={() => tx.run("resolve", [call("resolve", [merchant, orderId, BigInt(bps)])], done)}>
                {tx.pending === "resolve" ? "Resolving…" : `Resolve: refund ${fmt((remaining * BigInt(bps)) / 10000n)}`}
              </button>
            </div>
          )}

          {state === "Disputed" && now >= deadline && (
            <button type="button" className="btn secondary big block" disabled={Boolean(tx.pending)} onClick={() => tx.run("expire", [call("expireDispute", [merchant, orderId])], done)}>
              {tx.pending === "expire" ? "Settling…" : "Settle expired dispute (full refund)"}
            </button>
          )}

          {state === "Disputed" && !isArbiter && now < deadline && <p className="fine">Waiting for the arbiter ({short(o!.arbiter)}).</p>}
          {state === "Settled" && <p className="fine">Nothing left to do.</p>}

          {tx.error && (
            <div className="notice bad" role="alert">
              <strong>That didn&apos;t go through</strong>
              <span>{tx.error}</span>
            </div>
          )}
          {tx.lastHash && net.hasExplorer && (
            <p className="fine">
              Last transaction:{" "}
              <a href={txUrl(tx.lastHash)} target="_blank" rel="noreferrer">
                {short(tx.lastHash, 10, 6)}
              </a>
            </p>
          )}
          <p className="fine">
            Merchant? Manage refunds and early payout on the <Link href="/merchant">Merchant</Link> page.
          </p>
        </section>
      </div>
    </main>
  );
}
