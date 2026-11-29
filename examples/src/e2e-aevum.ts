/**
 * Runs every RefundEscrow / AdvancePool flow on Aevum testnet with the demo wallets, checks the on-chain
 * result of each step, and writes docs/evidence.md with a transaction link per step.
 *
 *   pnpm example demo-wallets          # once: create the throwaway wallets
 *   make demo-setup ACCOUNT=…          # once: fund and approve them from the pool owner
 *   pnpm example e2e-aevum             # this script (~17 min: it waits out a 15-min dispute period)
 *
 * The script acts as the shop's server too: it signs quotes with the demo quote key, and the demo
 * relayer submits the gasless payments, exactly like web/src/app/api/{quote,relay}.
 */
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  formatUnits,
  http,
  keccak256,
  parseSignature,
  toHex,
  type Abi,
  type Address,
  type Hash,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  advancePoolAbi,
  AEVUM_DEPLOYMENT,
  aevumTestnet,
  addressUrl,
  authorizationWindow,
  checkoutTypedData,
  erc20Abi,
  quoteDigest,
  quoteTypedData,
  refundEscrowAbi,
  txUrl,
  type Quote,
} from "@aevum-kit/aevum";
import { loadWallets, type Role } from "./demo-wallets";

const WINDOW = 60n; // seconds: short so the run finishes; the app uses 10 minutes
const ESCROW = (process.env.ESCROW?.trim() || AEVUM_DEPLOYMENT.refundEscrow) as Address;
const POOL = (process.env.POOL?.trim() || AEVUM_DEPLOYMENT.advancePool) as Address;
const rpc = process.env.RPC_URL?.trim() || aevumTestnet.rpcUrls.default.http[0];
const OUT = process.env.OUT?.trim() || resolve(dirname(fileURLToPath(import.meta.url)), "../../docs/evidence.md");

const wallets = loadWallets();
if (!wallets) throw new Error("No demo wallets. Run `pnpm example demo-wallets` first.");
const chain = aevumTestnet;
const client = createPublicClient({ chain, transport: http(rpc) });
if ((await client.getChainId()) !== chain.id) throw new Error(`RPC ${rpc} is not Aevum testnet (44005).`);
const acct = (r: Role) => privateKeyToAccount(wallets[r].key);
const wallet = (r: Role) => createWalletClient({ account: acct(r), chain, transport: http(rpc) });
const addr = (r: Role) => wallets[r].address;
const TOKEN = (await client.readContract({ address: ESCROW, abi: refundEscrowAbi, functionName: "token" })) as Address;
const usd = (v: bigint) => `${formatUnits(v, 6)} tUSD8`;

// ---------------------------------------------------------------- evidence log

interface Row {
  flow: string;
  step: string;
  hash?: Hash;
  result: string;
}
const rows: Row[] = [];
const checks: string[] = [];
function log(flow: string, step: string, result: string, hash?: Hash) {
  rows.push({ flow, step, hash, result });
  console.log(`[${flow}] ${step}: ${result}${hash ? `  ${txUrl(hash)}` : ""}`);
}
function check(cond: boolean, what: string) {
  if (!cond) throw new Error(`CHECK FAILED: ${what}`);
  checks.push(what);
  console.log(`  ✓ ${what}`);
}

// ---------------------------------------------------------------- helpers

async function send(flow: string, step: string, role: Role, address: Address, abi: Abi, functionName: string, args: readonly unknown[], expectRevert = false) {
  const w = wallet(role);
  let hash: Hash;
  if (expectRevert) {
    // Fixed gas skips estimation, so the rejected call lands on chain as a reverted transaction: visible proof.
    hash = await w.writeContract({ address, abi, functionName, args, gas: 300_000n, type: "legacy", chain } as never);
  } else {
    const { request } = await client.simulateContract({ account: acct(role), address, abi, functionName, args } as never);
    hash = await w.writeContract({ ...(request as object), type: "legacy" } as never);
  }
  const receipt = await client.waitForTransactionReceipt({ hash });
  const reverted = receipt.status !== "success";
  if (reverted !== expectRevert) throw new Error(`${flow} / ${step}: expected ${expectRevert ? "a revert" : "success"}, got ${receipt.status} (${txUrl(hash)})`);
  log(flow, step, expectRevert ? "reverted on chain, as intended" : "ok", hash);
  return receipt;
}

const balance = (a: Address) => client.readContract({ address: TOKEN, abi: erc20Abi, functionName: "balanceOf", args: [a] }) as Promise<bigint>;
const order = (q: Quote) => client.readContract({ address: ESCROW, abi: refundEscrowAbi, functionName: "orderOf", args: [q.merchant, q.orderId] });
const bondOf = (m: Address) => client.readContract({ address: ESCROW, abi: refundEscrowAbi, functionName: "bondOf", args: [m] }) as Promise<readonly [bigint, bigint]>;

/** Shop signs a quote; `payer` signs the EIP-3009 payment; the relayer submits it (gasless for the payer). */
async function pay(flow: string, amount: bigint, payer: Role = "buyer", refundTo?: Address): Promise<Quote> {
  const now = (await client.getBlock()).timestamp;
  const quote: Quote = {
    merchant: addr("merchant"),
    orderId: keccak256(toHex(`${flow}-${Date.now()}-${Math.random()}`)),
    buyer: addr(payer),
    refundTo: refundTo ?? addr(payer),
    arbiter: addr("arbiter"),
    amount,
    window: WINDOW,
    expiry: now + 900n,
  };
  const quoteSig = await acct("quote").signTypedData(quoteTypedData(chain.id, ESCROW, quote));
  const { validAfter, validBefore } = authorizationWindow(600);
  const sig = await acct(payer).signTypedData(
    checkoutTypedData(chain.id, TOKEN, { from: addr(payer), to: ESCROW, value: amount, validAfter, validBefore, nonce: quoteDigest(chain.id, ESCROW, quote) }),
  );
  const { v, r, s, yParity } = parseSignature(sig);
  await send(flow, `${payer} pays ${usd(amount)} (gasless, relayer submits)`, "relayer", ESCROW, refundEscrowAbi as Abi, "payWithAuthorization", [
    quote,
    quoteSig,
    validAfter,
    validBefore,
    v !== undefined ? Number(v) : 27 + (yParity ?? 0),
    r,
    s,
  ]);
  return quote;
}

async function waitUntil(ts: bigint, why: string) {
  for (;;) {
    const now = (await client.getBlock()).timestamp;
    if (now >= ts) return;
    console.log(`  … waiting ${Number(ts - now)}s for ${why}`);
    await new Promise((r) => setTimeout(r, Math.min(30, Number(ts - now) + 2) * 1000));
  }
}

const esc = refundEscrowAbi as Abi;
const pool = advancePoolAbi as Abi;
const ownerOfPool = (await client.readContract({ address: POOL, abi: advancePoolAbi, functionName: "owner" })) as Address;
const startedAt = new Date();

// ---------------------------------------------------------------- 0. setup checks

console.log(`escrow ${ESCROW}\npool   ${POOL}\ntoken  ${TOKEN}`);
check((await client.readContract({ address: POOL, abi: advancePoolAbi, functionName: "capOf", args: [addr("merchant")] })) > 0n, "merchant is approved for early payout (make demo-setup ran)");
check(await client.readContract({ address: POOL, abi: advancePoolAbi, functionName: "approvedArbiter", args: [addr("arbiter")] }), "demo arbiter is approved by the pool");
check((await balance(addr("buyer"))) >= 800_000n, "buyer holds at least 0.8 tUSD8");
check((await balance(addr("merchant"))) >= 700_000n, "merchant holds at least 0.7 tUSD8");

const F0 = "Setup";
if ((await client.readContract({ address: ESCROW, abi: refundEscrowAbi, functionName: "quoteSigner", args: [addr("merchant")] })).toLowerCase() !== addr("quote").toLowerCase()) {
  await send(F0, "merchant registers the shop's quote key", "merchant", ESCROW, esc, "setQuoteSigner", [addr("quote")]);
}
await send(F0, "merchant approves 0.5 tUSD8 for the bond", "merchant", TOKEN, erc20Abi as Abi, "approve", [ESCROW, 500_000n]);
await send(F0, "merchant deposits a 0.5 tUSD8 bond", "merchant", ESCROW, esc, "depositBond", [500_000n]);

// ---------------------------------------------------------------- E (started first): dispute left to expire

const FE = "E. Dispute expires into a full refund";
const qE = await pay(FE, 100_000n);
await send(FE, "buyer disputes (undo)", "buyer", ESCROW, esc, "dispute", [qE.merchant, qE.orderId]);
const deadlineE = (await order(qE)).disputeDeadline;

// ---------------------------------------------------------------- A: pay, release

const FA = "A. Pay, then release to the shop";
const qA = await pay(FA, 100_000n);

// ---------------------------------------------------------------- B: pay, advance, release to the pool

const FB = "B. Pay, shop paid at once, pool collects";
const qB = await pay(FB, 200_000n);
const merchantBeforeB = await balance(addr("merchant"));
await send(FB, "merchant: pay me now (pool advance)", "merchant", POOL, pool, "advance", [qB.orderId]);
check((await balance(addr("merchant"))) - merchantBeforeB === 198_000n, "merchant received 0.198 tUSD8 at once (0.2 minus 1% fee)");
check((await order(qB)).claimHolder.toLowerCase() === POOL.toLowerCase(), "the pool now holds order B's release claim");

// ---------------------------------------------------------------- C: pay, advance, dispute, arbiter refunds

const FC = "C. Shop paid early, buyer disputes, arbiter refunds";
const qC = await pay(FC, 200_000n);
await send(FC, "merchant: pay me now (pool advance)", "merchant", POOL, pool, "advance", [qC.orderId]);
await send(FC, "buyer disputes (undo)", "buyer", ESCROW, esc, "dispute", [qC.merchant, qC.orderId]);
check((await order(qC)).lockedBond === 198_000n, "dispute locked 0.198 tUSD8 of the merchant's bond");
const [buyerBeforeC, poolBeforeC] = await Promise.all([balance(addr("buyer")), balance(POOL)]);
await send(FC, "arbiter resolves: refund 100%", "arbiter", ESCROW, esc, "resolve", [qC.merchant, qC.orderId, 10_000n]);
check((await balance(addr("buyer"))) - buyerBeforeC === 200_000n, "buyer got the full 0.2 tUSD8 back");
check((await balance(POOL)) - poolBeforeC === 198_000n, "pool got its 0.198 tUSD8 back from the merchant's bond");

// ---------------------------------------------------------------- D: refund agent within limits

const FD = "D. Refund agent: caps, daily limit, revoke";
const qD = await pay(FD, 200_000n);
const validUntil = (await client.getBlock()).timestamp + 3600n;
await send(FD, "merchant allows agent: 0.1 per refund, 0.15 per day, 1 hour", "merchant", ESCROW, esc, "setRefundOperator", [addr("agent"), 100_000n, 150_000n, validUntil]);
const buyerBeforeD = await balance(addr("buyer"));
await send(FD, "agent refunds 0.1 tUSD8", "agent", ESCROW, esc, "refund", [qD.merchant, qD.orderId, 100_000n]);
check((await balance(addr("buyer"))) - buyerBeforeD === 100_000n, "the refund went to the buyer, not the agent");
check((await balance(addr("agent"))) === 0n, "the agent never holds tUSD8");
await send(FD, "agent tries 0.11 (over its per-refund cap)", "agent", ESCROW, esc, "refund", [qD.merchant, qD.orderId, 110_000n], true);
await send(FD, "agent tries 0.1 more today (over its daily cap)", "agent", ESCROW, esc, "refund", [qD.merchant, qD.orderId, 100_000n], true);
await send(FD, "merchant revokes the agent", "merchant", ESCROW, esc, "revokeRefundOperator", [addr("agent")]);
await send(FD, "revoked agent tries 0.01", "agent", ESCROW, esc, "refund", [qD.merchant, qD.orderId, 10_000n], true);

// ---------------------------------------------------------------- W: wash trade attempt

const FW = "W. Wash trade attempt (merchant pays itself)";
const [mWallet0, [mBond0], pool0] = await Promise.all([balance(addr("merchant")), bondOf(addr("merchant")), balance(POOL)]);
const qW = await pay(FW, 200_000n, "merchant", addr("merchant"));
await send(FW, "merchant takes the early payout", "merchant", POOL, pool, "advance", [qW.orderId]);
await send(FW, "merchant refunds itself in full", "merchant", ESCROW, esc, "refund", [qW.merchant, qW.orderId, 200_000n]);
const [mWallet1, [mBond1], pool1] = await Promise.all([balance(addr("merchant")), bondOf(addr("merchant")), balance(POOL)]);
check(mWallet1 + mBond1 <= mWallet0 + mBond0, `merchant gained nothing (wallet + bond: ${usd(mWallet0 + mBond0)} before, ${usd(mWallet1 + mBond1)} after)`);
check(pool1 >= pool0, `pool lost nothing (${usd(pool0)} before, ${usd(pool1)} after)`);

// ---------------------------------------------------------------- releases after the window

await waitUntil((await order(qD)).windowEnd, "the refund windows of A, B and D to end"); // D was paid last
const merchantBeforeA = await balance(addr("merchant"));
await send(FA, "anyone releases after the window", "relayer", ESCROW, esc, "release", [qA.merchant, qA.orderId]);
check((await balance(addr("merchant"))) - merchantBeforeA === 100_000n, "shop received order A's 0.1 tUSD8");
const poolBeforeB = await balance(POOL);
await send(FB, "anyone releases after the window", "relayer", ESCROW, esc, "release", [qB.merchant, qB.orderId]);
check((await balance(POOL)) - poolBeforeB === 200_000n, "pool collected 0.2 tUSD8 for the 0.198 it advanced (earned the 1% fee)");
await send(FD, "anyone releases the rest after the window", "relayer", ESCROW, esc, "release", [qD.merchant, qD.orderId]);

// ---------------------------------------------------------------- E: expire

await waitUntil(deadlineE, "the arbiter deadline on order E (15 min)");
const buyerBeforeE = await balance(addr("buyer"));
await send(FE, "arbiter didn't act: anyone settles as a full refund", "relayer", ESCROW, esc, "expireDispute", [qE.merchant, qE.orderId]);
check((await balance(addr("buyer"))) - buyerBeforeE === 100_000n, "buyer got the full 0.1 tUSD8 back after the deadline");

// ---------------------------------------------------------------- cleanup: return funds to the pool owner

const FX = "Cleanup";
const [bondLeft, lockedLeft] = await bondOf(addr("merchant"));
if (bondLeft - lockedLeft > 0n) await send(FX, "merchant withdraws its remaining bond", "merchant", ESCROW, esc, "withdrawBond", [bondLeft - lockedLeft]);
for (const r of ["buyer", "merchant"] as const) {
  const b = await balance(addr(r));
  if (b > 0n) await send(FX, `${r} returns ${usd(b)} to the pool owner`, r, TOKEN, erc20Abi as Abi, "transfer", [ownerOfPool, b]);
}

// ---------------------------------------------------------------- write docs/evidence.md

const link = (h?: Hash) => (h ? `[\`${h.slice(0, 10)}…${h.slice(-6)}\`](${txUrl(h)})` : "");
const md = [
  "# On-chain evidence (Aevum testnet)",
  "",
  `Generated by \`examples/src/e2e-aevum.ts\` (\`make demo-evidence\`) on ${startedAt.toISOString().slice(0, 16).replace("T", " ")} UTC.`,
  "Every row is a real transaction on QDay Aevum testnet (chain 44005). Rows marked *reverted on chain, as intended* are calls the contracts must refuse; they were sent with fixed gas so the refusal is visible on the explorer.",
  "",
  `Contracts: RefundEscrow [\`${ESCROW}\`](${addressUrl(ESCROW)}), AdvancePool [\`${POOL}\`](${addressUrl(POOL)}), tUSD8 [\`${TOKEN}\`](${addressUrl(TOKEN)}).`,
  "",
  "Demo wallets (throwaway testnet keys): " + (["merchant", "buyer", "agent", "arbiter", "relayer", "quote"] as const).map((r) => `${r} [\`${addr(r).slice(0, 8)}…\`](${addressUrl(addr(r))})`).join(", ") + ".",
  "",
  "| Flow | Step | Transaction | Result |",
  "|---|---|---|---|",
  ...rows.map((r) => `| ${r.flow} | ${r.step} | ${link(r.hash)} | ${r.result} |`),
  "",
  "## Checks (all read back from chain after each step)",
  "",
  ...checks.map((c) => `- ✓ ${c}`),
  "",
].join("\n");
writeFileSync(OUT, md);
console.log(`\nwrote ${OUT} (${rows.length} transactions, ${checks.length} checks)`);
