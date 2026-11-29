"use client";

import { erc20Abi, txUrl } from "@aevum-kit/aevum";
import { useState } from "react";
import { formatUnits, isAddress, parseUnits, zeroAddress, type Address } from "viem";
import { useAccount, useReadContract, useReadContracts } from "wagmi";
import { useToken } from "@/components/useToken";
import { useTx, type TxCall } from "@/components/useTx";
import { escrowAbi, poolAbi } from "@/lib/abis";
import { useNetwork } from "@/lib/network";
import { short } from "@/lib/order";

export default function PoolPage() {
  const { net } = useNetwork();
  const chain = net.chain;
  const pool = net.pool;
  const escrow = net.escrow;
  const { address, isConnected, chainId } = useAccount();
  const onChain = isConnected && chainId === chain.id;
  const token = useToken();
  const tx = useTx();
  const fmt = (v: bigint | undefined) => (v === undefined ? "-" : `${formatUnits(v, token.decimals)} ${token.symbol}`);
  const units = (s: string) => {
    try {
      return s.trim() ? parseUnits(s.trim(), token.decimals) : undefined;
    } catch {
      return undefined;
    }
  };

  const poolStats = useReadContracts({
    contracts: [
      { address: pool ?? zeroAddress, abi: poolAbi, functionName: "owner", chainId: chain.id },
      { address: pool ?? zeroAddress, abi: poolAbi, functionName: "totalAssets", chainId: chain.id },
      { address: pool ?? zeroAddress, abi: poolAbi, functionName: "feeBps", chainId: chain.id },
      { address: pool ?? zeroAddress, abi: poolAbi, functionName: "paused", chainId: chain.id },
    ],
    query: { enabled: Boolean(pool), refetchInterval: 4_000 },
  });
  const escrowStats = useReadContracts({
    contracts: [
      { address: escrow ?? zeroAddress, abi: escrowAbi, functionName: "totalAdvancedCost", chainId: chain.id },
      { address: escrow ?? zeroAddress, abi: escrowAbi, functionName: "coverageBps", chainId: chain.id },
      { address: escrow ?? zeroAddress, abi: escrowAbi, functionName: "disputePeriod", chainId: chain.id },
    ],
    query: { enabled: Boolean(escrow), refetchInterval: 4_000 },
  });
  const owner = poolStats.data?.[0]?.result;
  const totalAssets = poolStats.data?.[1]?.result;
  const feeBps = poolStats.data?.[2]?.result;
  const paused = poolStats.data?.[3]?.result;
  const outstanding = escrowStats.data?.[0]?.result;
  const coverage = escrowStats.data?.[1]?.result;
  const disputePeriod = escrowStats.data?.[2]?.result;
  const idle = totalAssets !== undefined && outstanding !== undefined ? totalAssets - outstanding : undefined;
  const isOwner = Boolean(owner && address && owner.toLowerCase() === address.toLowerCase());

  const [amount, setAmount] = useState("1.00");
  const [merchant, setMerchant] = useState("");
  const [cap, setCap] = useState("2.00");
  const [arbiter, setArbiter] = useState("");
  const [fee, setFee] = useState("1");

  const merchantOk = isAddress(merchant.trim());
  const arbiterOk = isAddress(arbiter.trim());
  const capRead = useReadContract({
    address: pool,
    abi: poolAbi,
    functionName: "capOf",
    args: merchantOk ? [merchant.trim() as Address] : undefined,
    chainId: chain.id,
    query: { enabled: Boolean(pool) && merchantOk },
  });
  const arbiterRead = useReadContract({
    address: pool,
    abi: poolAbi,
    functionName: "approvedArbiter",
    args: arbiterOk ? [arbiter.trim() as Address] : undefined,
    chainId: chain.id,
    query: { enabled: Boolean(pool) && arbiterOk },
  });
  const merchantCap = merchantOk ? capRead.data : undefined;
  const arbiterApproved = arbiterOk ? arbiterRead.data : undefined;

  const balance = useReadContract({
    address: token.address,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    chainId: chain.id,
    query: { enabled: onChain && Boolean(token.address) },
  });

  const refresh = () => {
    poolStats.refetch();
    escrowStats.refetch();
    capRead.refetch();
    arbiterRead.refetch();
    balance.refetch();
  };
  const busy = Boolean(tx.pending) || !isOwner;
  const p = (functionName: string, args: readonly unknown[] = []): TxCall => ({ address: pool!, abi: poolAbi, functionName, args });

  return (
    <main className="shell">
      <div className="page-head">
        <div>
          <p className="eyebrow">Advance pool</p>
          <h1>Liquidity that pays merchants now</h1>
          <p className="lede">
            The pool buys an order&apos;s release claim for {feeBps !== undefined ? `${Number(feeBps) / 100}%` : "a small fee"} less than it&apos;s worth and collects it when the refund window
            ends. Refunds on those orders are repaid from the merchant&apos;s bond. Pausing stops new early payouts only: buyers&apos; refunds never stop.
          </p>
        </div>
      </div>

      <div className="grid-2">
        <section className="card stack" aria-label="Pool stats">
          <h2>Pool</h2>
          <dl className="kv" style={{ fontSize: 14 }}>
            <dt>Total assets</dt>
            <dd>{fmt(totalAssets)}</dd>
            <dt>Available now</dt>
            <dd>{fmt(idle)}</dd>
            <dt>Paid early, outstanding</dt>
            <dd>{fmt(outstanding)}</dd>
            <dt>Fee</dt>
            <dd>{feeBps !== undefined ? `${Number(feeBps) / 100}%` : "-"}</dd>
            <dt>Merchant bond coverage</dt>
            <dd>{coverage !== undefined ? `${Number(coverage) / 100}% (fixed in the escrow)` : "-"}</dd>
            <dt>Arbiter deadline</dt>
            <dd>{disputePeriod !== undefined ? `${Number(disputePeriod) / 60} minutes` : "-"}</dd>
            <dt>New payouts</dt>
            <dd>{paused === undefined ? "-" : paused ? "paused" : "open"}</dd>
            <dt>Owner</dt>
            <dd>{owner ? short(owner) : "-"}</dd>
          </dl>
          {!isOwner && <p className="fine">{isConnected ? "Connect the pool owner's wallet to manage it." : "Connect a wallet."}</p>}
        </section>

        <section className="card stack" aria-label="Liquidity">
          <h2>Liquidity</h2>
          <p className="fine">Your wallet: {fmt(balance.data)}</p>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input className="field" style={{ width: 120 }} value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Amount" />
            <button type="button" className="btn small" disabled={busy || !units(amount)} onClick={() => tx.run("fund", [{ address: token.address!, abi: erc20Abi, functionName: "approve", args: [pool!, units(amount)!] }, p("fund", [units(amount)!])], refresh)}>
              {tx.pending === "fund" ? "Funding…" : "Fund"}
            </button>
            <button type="button" className="btn small secondary" disabled={busy || !units(amount)} onClick={() => tx.run("withdraw", [p("withdraw", [address!, units(amount)!])], refresh)}>
              {tx.pending === "withdraw" ? "Withdrawing…" : "Withdraw"}
            </button>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" className={`btn small ${paused ? "" : "warn"}`} disabled={busy || paused === undefined} onClick={() => tx.run("pause", [p(paused ? "unpause" : "pause")], refresh)}>
              {tx.pending === "pause" ? "Saving…" : paused ? "Resume new payouts" : "Pause new payouts"}
            </button>
            <input className="field" style={{ width: 80 }} value={fee} onChange={(e) => setFee(e.target.value)} aria-label="Fee percent" />
            <button type="button" className="btn small secondary" disabled={busy || !(Number(fee) >= 0 && Number(fee) <= 10)} onClick={() => tx.run("fee", [p("setFee", [BigInt(Math.round(Number(fee) * 100))])], refresh)}>
              {tx.pending === "fee" ? "Saving…" : "Set fee %"}
            </button>
          </div>
        </section>

        <section className="card stack" aria-label="Merchants">
          <h2>Merchants</h2>
          <p className="sub">Only approved merchants can be paid early, up to their limit. The limit bounds the pool&apos;s worst case.</p>
          <input className="field" placeholder="Merchant address 0x…" value={merchant} onChange={(e) => setMerchant(e.target.value)} spellCheck={false} />
          {merchantCap !== undefined && <p className="fine">Current limit: {merchantCap === 0n ? "not approved" : fmt(merchantCap)}</p>}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input className="field" style={{ width: 120 }} value={cap} onChange={(e) => setCap(e.target.value)} aria-label="Limit" />
            <button type="button" className="btn small" disabled={busy || !isAddress(merchant.trim()) || units(cap) === undefined} onClick={() => tx.run("cap", [p("setMerchantCap", [merchant.trim(), units(cap)!])], refresh)}>
              {tx.pending === "cap" ? "Saving…" : "Set limit"}
            </button>
            <button type="button" className="btn small warn" disabled={busy || !isAddress(merchant.trim())} onClick={() => tx.run("cap0", [p("setMerchantCap", [merchant.trim(), 0n])], refresh)}>
              {tx.pending === "cap0" ? "Saving…" : "Remove"}
            </button>
          </div>
        </section>

        <section className="card stack" aria-label="Arbiters">
          <h2>Arbiters</h2>
          <p className="sub">Orders are paid early only if their arbiter is approved here, so a merchant can&apos;t pick an arbiter it controls.</p>
          <input className="field" placeholder="Arbiter address 0x…" value={arbiter} onChange={(e) => setArbiter(e.target.value)} spellCheck={false} />
          {arbiterApproved !== undefined && <p className="fine">{arbiterApproved ? "Approved" : "Not approved"}</p>}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" className="btn small" disabled={busy || !isAddress(arbiter.trim())} onClick={() => tx.run("arb", [p("setArbiter", [arbiter.trim(), true])], refresh)}>
              {tx.pending === "arb" ? "Saving…" : "Approve"}
            </button>
            <button type="button" className="btn small warn" disabled={busy || !isAddress(arbiter.trim())} onClick={() => tx.run("arb0", [p("setArbiter", [arbiter.trim(), false])], refresh)}>
              {tx.pending === "arb0" ? "Saving…" : "Remove"}
            </button>
          </div>
        </section>
      </div>

      {tx.error && (
        <div className="notice bad" role="alert" style={{ marginTop: 20 }}>
          <strong>That didn&apos;t go through</strong>
          <span>{tx.error}</span>
        </div>
      )}
      {tx.lastHash && net.hasExplorer && (
        <p className="fine" style={{ marginTop: 12 }}>
          Last transaction: <a href={txUrl(tx.lastHash)} target="_blank" rel="noreferrer">{short(tx.lastHash, 10, 6)}</a>
        </p>
      )}
    </main>
  );
}
