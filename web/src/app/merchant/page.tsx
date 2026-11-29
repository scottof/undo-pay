"use client";

import { erc20Abi, txUrl } from "@aevum-kit/aevum";
import Link from "next/link";
import { useEffect, useState } from "react";
import { formatUnits, isAddress, parseUnits, zeroAddress, type Address, type Hex } from "viem";
import { useAccount, useReadContract, useReadContracts } from "wagmi";
import { useOrders, type LiveOrder } from "@/components/useOrders";
import { useToken } from "@/components/useToken";
import { useTx, type TxCall } from "@/components/useTx";
import { escrowAbi, poolAbi } from "@/lib/abis";
import { useNetwork } from "@/lib/network";
import { countdown, ORDER_STATE, orderLabel, short } from "@/lib/order";

function useNow() {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

export default function MerchantPage() {
  const { net } = useNetwork();
  const chain = net.chain;
  const escrow = net.escrow;
  const pool = net.pool;
  const { address, isConnected, chainId } = useAccount();
  const onChain = isConnected && chainId === chain.id;
  const token = useToken();
  const tx = useTx();
  const now = useNow();
  const { orders, isLoading, refetch } = useOrders({ merchant: address });

  const fmt = (v: bigint | undefined) => (v === undefined ? "-" : `${formatUnits(v, token.decimals)} ${token.symbol}`);
  const units = (s: string) => {
    try {
      return s.trim() ? parseUnits(s.trim(), token.decimals) : undefined;
    } catch {
      return undefined;
    }
  };

  const me = address ?? zeroAddress;
  const reads = useReadContracts({
    contracts: [
      { address: escrow ?? zeroAddress, abi: escrowAbi, functionName: "bondOf", args: [me], chainId: chain.id },
      { address: escrow ?? zeroAddress, abi: escrowAbi, functionName: "requiredBond", args: [me], chainId: chain.id },
      { address: escrow ?? zeroAddress, abi: escrowAbi, functionName: "advancedCost", args: [me], chainId: chain.id },
      { address: escrow ?? zeroAddress, abi: escrowAbi, functionName: "quoteSigner", args: [me], chainId: chain.id },
    ],
    query: { enabled: Boolean(address && escrow), refetchInterval: 4_000 },
  });
  const poolReads = useReadContracts({
    contracts: [
      { address: pool ?? zeroAddress, abi: poolAbi, functionName: "capOf", args: [me], chainId: chain.id },
      { address: pool ?? zeroAddress, abi: poolAbi, functionName: "feeBps", chainId: chain.id },
    ],
    query: { enabled: Boolean(address && pool), refetchInterval: 4_000 },
  });
  const bond = reads.data?.[0]?.result;
  const required = reads.data?.[1]?.result;
  const advanced = reads.data?.[2]?.result;
  const registeredSigner = reads.data?.[3]?.result;
  const cap = poolReads.data?.[0]?.result;
  const feeBps = poolReads.data?.[1]?.result;
  const free = bond ? bond[0] - bond[1] : undefined;

  const balance = useReadContract({
    address: token.address,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    chainId: chain.id,
    query: { enabled: onChain && Boolean(token.address), refetchInterval: 4_000 },
  });

  const [bondAmount, setBondAmount] = useState("0.50");
  const [signerInput, setSignerInput] = useState("");
  const [agent, setAgent] = useState("");
  const [perRefund, setPerRefund] = useState("0.50");
  const [daily, setDaily] = useState("1.00");
  const [hours, setHours] = useState("24");
  const [refundAmounts, setRefundAmounts] = useState<Record<string, string>>({});

  const operator = useReadContract({
    address: escrow,
    abi: escrowAbi,
    functionName: "operatorOf",
    args: address && isAddress(agent.trim()) ? [address, agent.trim() as Address] : undefined,
    chainId: chain.id,
    query: { enabled: Boolean(address && escrow && isAddress(agent.trim())), refetchInterval: 4_000 },
  });
  const op = operator.data as { perRefundCap: bigint; dailyCap: bigint; validUntil: bigint; day: bigint; spentToday: bigint } | undefined;

  const refresh = () => {
    reads.refetch();
    poolReads.refetch();
    balance.refetch();
    operator.refetch();
    refetch();
  };
  const busy = Boolean(tx.pending);
  const esc = (functionName: string, args: readonly unknown[]): TxCall => ({ address: escrow!, abi: escrowAbi, functionName, args });

  async function depositBond() {
    const amount = units(bondAmount);
    if (!amount || !address || !escrow || !token.address) return;
    const calls: TxCall[] = [{ address: token.address, abi: erc20Abi, functionName: "approve", args: [escrow, amount] }, esc("depositBond", [amount])];
    await tx.run("deposit", calls, refresh);
  }

  if (!isConnected || !onChain) {
    return (
      <main className="shell">
        <div className="page-head">
          <div>
            <p className="eyebrow">Merchant</p>
            <h1>Your orders, refunds and early payout</h1>
            <p className="lede">Connect the wallet that receives payments{isConnected ? `, on ${net.label}` : ""}.</p>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="shell">
      <div className="page-head">
        <div>
          <p className="eyebrow">Merchant · {short(address!)}</p>
          <h1>Your orders, refunds and early payout</h1>
          <p className="lede">
            Buyers get a refund window. You don&apos;t have to wait for it: sell an order to the pool and get paid now for a {feeBps !== undefined ? `${Number(feeBps) / 100}%` : "small"} fee.
            Your bond covers refunds on orders you were paid for early.
          </p>
        </div>
      </div>

      {tx.error && (
        <div className="notice bad" role="alert" style={{ marginBottom: 20 }}>
          <strong>That didn&apos;t go through</strong>
          <span>{tx.error}</span>
        </div>
      )}
      {tx.lastHash && net.hasExplorer && (
        <p className="fine" style={{ marginBottom: 12 }}>
          Last transaction: <a href={txUrl(tx.lastHash)} target="_blank" rel="noreferrer">{short(tx.lastHash, 10, 6)}</a>
        </p>
      )}

      <section className="card flush" aria-label="Orders" style={{ marginBottom: 20 }}>
        <div style={{ padding: "18px 22px 0" }}>
          <h2>Orders</h2>
          <p className="sub">{isLoading ? "Reading the chain…" : orders.length ? `${orders.length} order${orders.length > 1 ? "s" : ""}` : "No orders yet. Buy something on the Shop page."}</p>
        </div>
        {orders.length > 0 && (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>Order</th>
                  <th>State</th>
                  <th className="right">Amount</th>
                  <th className="right">Refunded</th>
                  <th>Window</th>
                  <th>Paid early</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {orders.map((o) => {
                  const live = o.live as LiveOrder | undefined;
                  const state = live ? ORDER_STATE[live.state] : "…";
                  const remaining = live ? live.amount - live.refunded : 0n;
                  const key = o.orderId;
                  const open = live && (state === "Paid" || state === "Disputed");
                  const windowOpen = live ? now < Number(live.windowEnd) : false;
                  const early = live ? live.advancedCost > 0n || (pool && live.claimHolder.toLowerCase() === pool.toLowerCase()) : false;
                  const refundInput = refundAmounts[key] ?? "";
                  const refundValue = units(refundInput) ?? remaining;
                  return (
                    <tr key={key}>
                      <td className="mono">
                        <Link href={`/orders/${o.orderId}?m=${o.merchant}`}>{orderLabel(o.orderId as Hex)}</Link>
                      </td>
                      <td>{state}</td>
                      <td className="right">{fmt(o.amount)}</td>
                      <td className="right">{live ? fmt(live.refunded) : "-"}</td>
                      <td>{live ? (state === "Settled" ? "closed" : countdown(Number(live.windowEnd), now)) : "-"}</td>
                      <td>{early ? "yes" : "no"}</td>
                      <td>
                        {open ? (
                          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                            <input className="field" style={{ width: 90, minHeight: 36 }} placeholder={formatUnits(remaining, token.decimals)} value={refundInput} onChange={(e) => setRefundAmounts({ ...refundAmounts, [key]: e.target.value })} aria-label="Refund amount" />
                            <button type="button" className="btn small secondary" disabled={busy} onClick={() => tx.run(`refund-${key}`, [esc("refund", [o.merchant, o.orderId, refundValue])], refresh)}>
                              {tx.pending === `refund-${key}` ? "Refunding…" : "Refund"}
                            </button>
                            {state === "Paid" && windowOpen && !early && pool && (
                              <button type="button" className="btn small" disabled={busy} onClick={() => tx.run(`advance-${key}`, [{ address: pool, abi: poolAbi, functionName: "advance", args: [o.orderId] }], refresh)}>
                                {tx.pending === `advance-${key}` ? "Getting paid…" : "Pay me now"}
                              </button>
                            )}
                            {state === "Paid" && !windowOpen && (
                              <button type="button" className="btn small" disabled={busy} onClick={() => tx.run(`release-${key}`, [esc("release", [o.merchant, o.orderId])], refresh)}>
                                {tx.pending === `release-${key}` ? "Releasing…" : "Release"}
                              </button>
                            )}
                          </div>
                        ) : (
                          <span className="fine">-</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <div className="grid-2">
        <section className="card stack" aria-label="Bond">
          <div>
            <h2>Bond</h2>
            <p className="sub">Covers refunds on orders the pool paid you for early. You must keep a share of what&apos;s outstanding free.</p>
          </div>
          <dl className="kv" style={{ fontSize: 14 }}>
            <dt>Bond</dt>
            <dd>{fmt(bond?.[0])}</dd>
            <dt>Locked by disputes</dt>
            <dd>{fmt(bond?.[1])}</dd>
            <dt>Free</dt>
            <dd>{fmt(free)}</dd>
            <dt>Must keep free</dt>
            <dd>{fmt(required)}</dd>
            <dt>Paid early, outstanding</dt>
            <dd>{fmt(advanced)}</dd>
            <dt>Early-payout limit</dt>
            <dd>{pool ? (cap === undefined ? "-" : cap === 0n ? "not approved yet" : fmt(cap)) : "no pool"}</dd>
            <dt>Wallet balance</dt>
            <dd>{fmt(balance.data)}</dd>
          </dl>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input className="field" style={{ width: 120 }} value={bondAmount} onChange={(e) => setBondAmount(e.target.value)} aria-label="Bond amount" />
            <button type="button" className="btn small" disabled={busy || !units(bondAmount)} onClick={depositBond}>
              {tx.pending === "deposit" ? "Depositing…" : "Deposit"}
            </button>
            <button type="button" className="btn small secondary" disabled={busy || !units(bondAmount)} onClick={() => tx.run("withdraw", [esc("withdrawBond", [units(bondAmount)!])], refresh)}>
              {tx.pending === "withdraw" ? "Withdrawing…" : "Withdraw"}
            </button>
          </div>
        </section>

        <section className="card stack" aria-label="Refund agent">
          <div>
            <h2>Refund agent</h2>
            <p className="sub">Let an AI agent refund buyers for you, within limits you set. It can only send refunds to each order&apos;s buyer, never anywhere else.</p>
          </div>
          <input className="field" placeholder="Agent address 0x…" value={agent} onChange={(e) => setAgent(e.target.value)} spellCheck={false} aria-label="Agent address" />
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <label className="fine">Per refund<input className="field" style={{ width: 100 }} value={perRefund} onChange={(e) => setPerRefund(e.target.value)} /></label>
            <label className="fine">Per day<input className="field" style={{ width: 100 }} value={daily} onChange={(e) => setDaily(e.target.value)} /></label>
            <label className="fine">Valid for (hours)<input className="field" style={{ width: 100 }} value={hours} onChange={(e) => setHours(e.target.value)} /></label>
          </div>
          {op && op.validUntil > 0n && (
            <p className="fine">
              Active: up to {fmt(op.perRefundCap)} per refund, {fmt(op.dailyCap)} per day, until {new Date(Number(op.validUntil) * 1000).toLocaleString()}.
            </p>
          )}
          {op && op.validUntil === 0n && isAddress(agent.trim()) && <p className="fine">This address isn&apos;t an agent of yours (or was revoked).</p>}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button
              type="button"
              className="btn small"
              disabled={busy || !isAddress(agent.trim()) || !units(perRefund) || !units(daily) || !(Number(hours) > 0)}
              onClick={() => tx.run("agent", [esc("setRefundOperator", [agent.trim(), units(perRefund)!, units(daily)!, BigInt(Math.floor(Date.now() / 1000) + Math.round(Number(hours) * 3600))])], refresh)}
            >
              {tx.pending === "agent" ? "Saving…" : "Allow agent"}
            </button>
            <button type="button" className="btn small warn" disabled={busy || !isAddress(agent.trim())} onClick={() => tx.run("revoke", [esc("revokeRefundOperator", [agent.trim()])], refresh)}>
              {tx.pending === "revoke" ? "Revoking…" : "Revoke now"}
            </button>
          </div>
        </section>

        <section className="card stack" aria-label="Quote key">
          <div>
            <h2>Quote key</h2>
            <p className="sub">The key your shop&apos;s server signs prices with. It can only create orders that pay you, so it can live on a server. Rotate or clear it any time.</p>
          </div>
          <dl className="kv" style={{ fontSize: 14 }}>
            <dt>Registered</dt>
            <dd>{registeredSigner === undefined ? "-" : registeredSigner === "0x0000000000000000000000000000000000000000" ? "none" : short(registeredSigner)}</dd>
          </dl>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input className="field" style={{ flex: "1 1 260px" }} placeholder="Quote key address 0x…" value={signerInput} onChange={(e) => setSignerInput(e.target.value)} spellCheck={false} />
            <button type="button" className="btn small" disabled={busy || !isAddress(signerInput.trim())} onClick={() => tx.run("signer", [esc("setQuoteSigner", [signerInput.trim()])], refresh)}>
              {tx.pending === "signer" ? "Saving…" : "Register"}
            </button>
          </div>
        </section>
      </div>
    </main>
  );
}
