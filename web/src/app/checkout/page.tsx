"use client";

import { authorizationWindow, checkoutTypedData, erc20Abi, quoteDigest, txUrl } from "@aevum-kit/aevum";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { formatUnits, isAddress, parseUnits, type Address, type Hash, type Hex } from "viem";
import { useAccount, useConfig, useReadContract } from "wagmi";
import { readContract, signTypedData, simulateContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { CheckIcon } from "@/components/Icons";
import { useToken } from "@/components/useToken";
import { escrowAbi } from "@/lib/abis";
import { explain } from "@/lib/errors";
import { useNetwork } from "@/lib/network";
import { orderLabel, products, REFUND_WINDOW_SECONDS, short } from "@/lib/order";
import { quoteFromJson, type QuoteJson } from "@/lib/quoteJson";

type Mode = "gasless" | "standard";
type Phase = "idle" | "working" | "done" | "error";

const STEPS: Record<Mode, { title: string; who: string }[]> = {
  gasless: [
    { title: "Get a signed price quote", who: "The shop sets price, refund window and arbiter" },
    { title: "Sign the payment", who: "EIP-3009 · your wallet signs, no gas" },
    { title: "Relayer submits it", who: "RefundEscrow.payWithAuthorization · the relayer pays gas" },
    { title: "Held in escrow", who: `Refundable for ${REFUND_WINDOW_SECONDS / 60} minutes` },
  ],
  standard: [
    { title: "Get a signed price quote", who: "The shop sets price, refund window and arbiter" },
    { title: "Approve tUSD8", who: "approve(RefundEscrow, exact amount) · you pay gas" },
    { title: "Pay into escrow", who: "RefundEscrow.pay(quote) · you pay gas" },
    { title: "Held in escrow", who: `Refundable for ${REFUND_WINDOW_SECONDS / 60} minutes` },
  ],
};

export default function CheckoutPage() {
  const { net } = useNetwork();
  const chain = net.chain;
  const escrow = net.escrow;
  const config = useConfig();
  const { address, isConnected, chainId } = useAccount();
  const onChain = isConnected && chainId === chain.id;
  const token = useToken();

  const [productId, setProductId] = useState(products[0]!.id);
  const product = products.find((p) => p.id === productId)!;
  const [refundTo, setRefundTo] = useState("");
  const [mode, setMode] = useState<Mode>("gasless");
  const [step, setStep] = useState(0);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<Hash | null>(null);
  const [paid, setPaid] = useState<{ merchant: Address; orderId: Hex } | null>(null);

  const status = useQuery({
    queryKey: ["shop-status", chain.id],
    queryFn: async () => {
      const [q, r] = await Promise.all([fetch(`/api/quote?chainId=${chain.id}`), fetch(`/api/relay?chainId=${chain.id}`)]);
      return { shop: (await q.json()) as { enabled: boolean; merchant: Address | null }, relay: (await r.json()) as { enabled: boolean } };
    },
  });
  const shopOpen = status.data?.shop.enabled ?? false;
  const gaslessAvailable = status.data?.relay.enabled ?? false;
  const effectiveMode: Mode = gaslessAvailable ? mode : "standard";

  const balance = useReadContract({
    address: token.address,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    chainId: chain.id,
    query: { enabled: onChain && Boolean(token.address) },
  });

  const amount = parseUnits(product.price, token.decimals);
  const enoughBalance = balance.data === undefined || balance.data >= amount;
  const refundToValid = refundTo.trim() === "" || isAddress(refundTo.trim());
  const busy = phase === "working";

  function reset() {
    setStep(0);
    setPhase("idle");
    setError(null);
    setTxHash(null);
    setPaid(null);
  }

  async function getQuote() {
    const res = await fetch("/api/quote", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chainId: chain.id, productId, buyer: address, refundTo: refundTo.trim() || undefined }),
    });
    const data = (await res.json()) as { quote?: QuoteJson; signature?: Hex; error?: string };
    const quote = quoteFromJson(data.quote);
    if (!res.ok || !quote || !data.signature) throw new Error(data.error ?? "The shop didn't return a quote.");
    return { quote, quoteJson: data.quote!, quoteSig: data.signature };
  }

  async function payGasless(): Promise<{ hash: Hash; merchant: Address; orderId: Hex }> {
    const { quote, quoteJson, quoteSig } = await getQuote();
    setStep(1);
    // The EIP-3009 nonce is the quote digest: this signature can only ever pay this exact quote.
    const nonce = quoteDigest(chain.id, escrow!, quote);
    const { validAfter, validBefore } = authorizationWindow(600);
    const signature = await signTypedData(config, {
      account: address!,
      ...checkoutTypedData(chain.id, token.address!, { from: address!, to: escrow!, value: quote.amount, validAfter, validBefore, nonce }),
    });
    setStep(2);
    const res = await fetch("/api/relay", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chainId: chain.id, quote: quoteJson, quoteSig, validAfter: validAfter.toString(), validBefore: validBefore.toString(), signature }),
    });
    const data = (await res.json()) as { hash?: Hash; error?: string };
    if (!res.ok || !data.hash) throw new Error(data.error ?? "The relayer didn't accept the payment.");
    return { hash: data.hash, merchant: quote.merchant, orderId: quote.orderId };
  }

  async function payStandard(): Promise<{ hash: Hash; merchant: Address; orderId: Hex }> {
    const { quote, quoteSig } = await getQuote();
    setStep(1);
    const allowance = await readContract(config, { address: token.address!, abi: erc20Abi, functionName: "allowance", args: [address!, escrow!], chainId: chain.id });
    if (allowance < quote.amount) {
      // Exactly the order amount, never unlimited.
      const approveHash = await writeContract(config, { address: token.address!, abi: erc20Abi, functionName: "approve", args: [escrow!, quote.amount], chainId: chain.id });
      await waitForTransactionReceipt(config, { hash: approveHash, chainId: chain.id });
    }
    setStep(2);
    const { request } = await simulateContract(config, { account: address!, address: escrow!, abi: escrowAbi, functionName: "pay", args: [quote, quoteSig], chainId: chain.id });
    const hash = await writeContract(config, request);
    return { hash, merchant: quote.merchant, orderId: quote.orderId };
  }

  async function onPay() {
    if (phase === "done") return reset();
    setError(null);
    setPhase("working");
    setStep(0);
    try {
      const r = effectiveMode === "gasless" ? await payGasless() : await payStandard();
      setTxHash(r.hash);
      setStep(3);
      const receipt = await waitForTransactionReceipt(config, { hash: r.hash, chainId: chain.id });
      if (receipt.status !== "success") throw new Error("The transaction reverted on chain. Nothing was charged.");
      setPaid({ merchant: r.merchant, orderId: r.orderId });
      setStep(4);
      setPhase("done");
      balance.refetch();
    } catch (e) {
      setError(explain(e));
      setPhase("error");
    }
  }

  const cta = (() => {
    if (!isConnected) return "Connect a wallet to buy";
    if (!onChain) return "Switch network to buy";
    if (!escrow) return "No RefundEscrow on this network";
    if (!shopOpen) return status.isLoading ? "Checking the shop…" : "The shop is closed";
    if (phase === "done") return "Buy something else";
    if (phase === "error") return "Try again";
    if (busy) return ["Getting a quote…", "Check your wallet…", effectiveMode === "gasless" ? "Waiting for the relayer…" : "Check your wallet…", "Confirming…"][step] ?? "Working…";
    return effectiveMode === "gasless" ? `Sign & pay ${product.price} ${token.symbol}` : `Approve & pay ${product.price} ${token.symbol}`;
  })();
  const ctaDisabled = !onChain || !escrow || !shopOpen || busy || !refundToValid || (!enoughBalance && phase !== "done");

  return (
    <main className="shell">
      <div className="page-head">
        <div>
          <p className="eyebrow">Shop · RefundEscrow</p>
          <h1>Pay, with an undo button</h1>
          <p className="lede">
            Your payment waits in escrow for {REFUND_WINDOW_SECONDS / 60} minutes. If the order is wrong (or your AI agent bought the wrong thing), dispute it and get your money
            back. The shop can still be paid out at once by the advance pool.
          </p>
        </div>
      </div>

      <div className="row">
        <section className="card stack" aria-label="Product" style={{ flex: "1 1 340px" }}>
          <h2>Choose a product</h2>
          <div className="modes" role="radiogroup" aria-label="Product">
            {products.map((p) => (
              <button key={p.id} type="button" role="radio" className="mode" aria-checked={productId === p.id} disabled={busy} onClick={() => { setProductId(p.id); if (phase === "done") reset(); }}>
                <span className="mode-top">
                  {p.name}
                  <span className="tag">{p.price} {token.symbol}</span>
                </span>
                <span className="mode-desc">{p.detail}</span>
              </button>
            ))}
          </div>
          <label className="stack" style={{ gap: 6 }}>
            <span style={{ fontWeight: 600, fontSize: 14 }}>Refund to (optional)</span>
            <input className="field" placeholder={address ? `Default: your wallet ${short(address)}` : "0x… (default: the paying wallet)"} value={refundTo} onChange={(e) => setRefundTo(e.target.value)} disabled={busy} spellCheck={false} />
            <span className="fine">For an AI agent paying from its own wallet: put the owner&apos;s address here, so refunds go to the human, not the agent.</span>
            {!refundToValid && <span className="fine" style={{ color: "var(--bad)" }}>That isn&apos;t a valid address.</span>}
          </label>
          <dl className="kv" style={{ fontSize: 13 }}>
            <dt>Escrow</dt>
            <dd>{escrow ? short(escrow) : "not deployed"}</dd>
            <dt>Shop</dt>
            <dd>{status.data?.shop.merchant ? short(status.data.shop.merchant) : "closed"}</dd>
            <dt>Your balance</dt>
            <dd>{balance.data !== undefined ? `${formatUnits(balance.data, token.decimals)} ${token.symbol}` : "-"}</dd>
          </dl>
        </section>

        <section className="card stack" aria-label="Payment" style={{ flex: "1.3 1 420px" }}>
          <div className="modes" role="radiogroup" aria-label="Payment mode">
            {(
              [
                { id: "gasless", title: "Gasless", tag: "EIP-3009", desc: gaslessAvailable ? "Sign once. A relayer submits it. You need no tQDAY." : "Off on this server (no relayer configured)." },
                { id: "standard", title: "With gas", tag: "approve + pay", desc: "Two wallet transactions. You pay gas in tQDAY." },
              ] as const
            ).map((m) => (
              <button key={m.id} type="button" role="radio" className="mode" aria-checked={effectiveMode === m.id} disabled={busy || (m.id === "gasless" && !gaslessAvailable)} onClick={() => { setMode(m.id); reset(); }}>
                <span className="mode-top">
                  {m.title}
                  <span className="tag">{m.tag}</span>
                </span>
                <span className="mode-desc">{m.desc}</span>
              </button>
            ))}
          </div>

          <ol className="steps">
            {STEPS[effectiveMode].map((s, i) => {
              const done = step > i;
              const active = busy && step === i;
              return (
                <li key={s.title} className={`step ${done ? "done" : active ? "active" : ""}`}>
                  <div className="step-dot">{done ? <CheckIcon /> : i + 1}</div>
                  <div className="step-body">
                    <div className="step-top">
                      <span className="step-title">{s.title}</span>
                      <span className="step-state">{done ? "Done" : active ? "In progress…" : "Waiting"}</span>
                    </div>
                    <p className="step-who">{s.who}</p>
                  </div>
                </li>
              );
            })}
          </ol>

          {!enoughBalance && phase !== "done" && (
            <div className="notice warn" role="status">
              <strong>Not enough {token.symbol}</strong>
              <span>
                This costs {product.price} {token.symbol}. The <Link href="/">Setup</Link> page shows how to get test tokens.
              </span>
            </div>
          )}

          {error && (
            <div className="notice bad" role="alert">
              <strong>Payment didn&apos;t go through</strong>
              <span>{error}</span>
            </div>
          )}

          {phase === "done" && paid && (
            <div className="notice good" role="status">
              <div className="row-between">
                <strong>Paid {product.price} {token.symbol} into escrow · order {orderLabel(paid.orderId)}</strong>
                <span style={{ display: "flex", gap: 16 }}>
                  {net.hasExplorer && txHash && (
                    <a href={txUrl(txHash)} target="_blank" rel="noreferrer">
                      Explorer
                    </a>
                  )}
                  <Link href={`/orders/${paid.orderId}?m=${paid.merchant}`}>Open order (undo button)</Link>
                </span>
              </div>
            </div>
          )}

          <button type="button" className="btn big block" disabled={ctaDisabled} onClick={onPay}>
            {cta}
          </button>
          <p className="fine">
            {effectiveMode === "gasless"
              ? "Your signature is bound to this exact quote (price, refund window, arbiter, refund address) and expires in 10 minutes."
              : "The approval is for the exact amount, never unlimited."}
          </p>
        </section>
      </div>
    </main>
  );
}
