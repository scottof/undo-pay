# Undo Pay

**Refundable stablecoin checkout with instant merchant payout, on QDay Aevum testnet.**

AI agents are becoming the buyers that hold stablecoins, and agents make mistakes: they buy the wrong item, buy
twice, or get talked into paying. On-chain payments are final, so the agent's owner has no undo. Merchants who want
that traffic need to offer buyer protection, but a refund window means waiting for their money.

Undo Pay gives both sides what they need:

- **Buyers (and their agents) get an undo button.** Payments wait in escrow for a refund window. The buyer can
  dispute; an arbiter decides; if the arbiter does nothing, the dispute settles as a full refund.
- **Merchants get paid now.** An advance pool buys the order's release claim for 1% less than it's worth, so the
  merchant is paid at once and the pool collects when the window ends.
- **Refund risk stays with the merchant, not the pool.** A merchant bond, held in the escrow, repays the pool when an
  order it advanced is refunded. A merchant can't profit by paying itself, taking the advance and refunding itself.
- **Merchants can let an AI agent handle refunds**, within per-refund and daily caps, with expiry and instant revoke.
  Refunds can only ever go to the order's buyer.

Entry for the [Aevum Builder Challenge #1](https://dorahacks.io/hackathon/qday/detail) (DoraHacks). Track: Decentralized
Payments, with Native AI Assistants.

| | |
|---|---|
| Live app | **https://undo-pay.vercel.app** (Shop, Merchant, Pool) |
| Demo video (3 min) | **https://undo-pay.vercel.app/undo-pay-demo.mp4** (file: [`web/public/undo-pay-demo.mp4`](web/public/undo-pay-demo.mp4), script: [docs/video-script.md](docs/video-script.md)) |
| Network | QDay Aevum testnet, chain `44005` |
| RefundEscrow | [`0x7309a6e569493a7f65dE114eEc6B84533ca6e010`](https://explorer-test.qday.info/address/0x7309a6e569493a7f65dE114eEc6B84533ca6e010) |
| AdvancePool | [`0x212eaf9955E8d816B6D31964e88BFC38AE27ce62`](https://explorer-test.qday.info/address/0x212eaf9955E8d816B6D31964e88BFC38AE27ce62) |
| Stablecoin | tUSD8 [`0x456569838f1d43009A91ebA4263147Afd7233483`](https://explorer-test.qday.info/address/0x456569838f1d43009A91ebA4263147Afd7233483) |
| Deployment record | [docs/deployments.md](docs/deployments.md) (tx hashes, settings, source commit) |
| On-chain evidence | [docs/evidence.md](docs/evidence.md) (every flow, with transaction links) |

---

## Contents

- [How it works](#how-it-works)
- [Architecture](#architecture)
- [Core workflows](#core-workflows)
- [Safety and controls](#safety-and-controls)
- [Run it yourself](#run-it-yourself)
- [Environment variables](#environment-variables)
- [Integration details](#integration-details)
- [Known constraints](#known-constraints)
- [Roadmap](#roadmap)
- [Technologies](#technologies)
- [Credits and license](#credits-and-license)

---

## How it works

```mermaid
sequenceDiagram
    participant B as Buyer or AI agent
    participant S as Shop server
    participant R as Relayer
    participant E as RefundEscrow
    participant P as AdvancePool
    participant M as Merchant
    B->>S: POST /api/quote (product)
    S-->>B: quote signed by the shop's quote key
    B->>R: EIP-3009 signature (nonce = quote digest)
    R->>E: payWithAuthorization (relayer pays gas)
    Note over E: tUSD8 held, refund window starts
    M->>P: advance(orderId)
    P->>E: assignClaim (checks bond coverage)
    P-->>M: paid now: amount x 0.99
    alt buyer is happy
        Note over E: window ends
        E-->>P: release: full amount to the pool
    else buyer disputes
        B->>E: dispute
        E-->>B: refund (arbiter resolve, or full refund after the deadline)
        E-->>P: pool repaid from the merchant's bond
    end
```

## Architecture

```
 Buyer / AI agent (EOA)             Merchant (EOA)                   Pool owner (EOA)
   │ signs quote-bound EIP-3009       │ quote key, bond, refunds,        │ liquidity, pause,
   ▼                                  │ refund agent, "pay me now"       │ merchant limits, arbiters
 web: /api/quote ── /api/relay        │                                  │
   │  (shop prices, relayer pays gas) │                                  │
   ▼                                  ▼                                  ▼
 ┌──────────────────── RefundEscrow (immutable: no owner, no pause) ────────────────────┐
 │ orders[keccak(merchant, orderId)]   bonds[merchant]   refund operators (agents)       │
 │ every tUSD8 movement happens here; the only external calls are to tUSD8               │
 └───────────────▲────────────────────────────────▲──────────────────────────▲──────────┘
                 │ assignClaim                     │ refund (merchant or agent) │ resolve
        ┌────────┴────────┐               ┌────────┴────────┐          ┌──────┴──────┐
        │  AdvancePool    │               │ Refund agent key│          │   Arbiter   │
        │ owner-funded,   │               │ caps, expiry,   │          │ approved by │
        │ pausable        │               │ revoke          │          │  the pool   │
        └─────────────────┘               └─────────────────┘          └─────────────┘
```

Order lifecycle (`RefundEscrow`):

```
           payWithAuthorization / pay
   (none) ───────────────────────────► Paid ── release() after the window ─────────► Settled
                                        │ │
                 refund(remaining) ◄────┘ └── dispute() before the window ends ──► Disputed
                       │                                                            │    │
                       ▼                                  resolve(bps) ◄────────────┘    └── expireDispute()
                    Settled                                    │                            after the deadline
                                                               ▼                            (full refund)
                                                            Settled
   Partial refunds keep the order open; release pays only what's left.
```

| Path | What |
|---|---|
| [`contracts/src/RefundEscrow.sol`](contracts/src/RefundEscrow.sol) | Orders, refunds, disputes, bond, refund agents |
| [`contracts/src/AdvancePool.sol`](contracts/src/AdvancePool.sol) | Early payout: allowlist, limits, arbiters, fee, pause |
| [`contracts/script/DeployUndo.s.sol`](contracts/script/DeployUndo.s.sol) | Deploys the pair (each needs the other's address, precomputed) |
| [`web/`](web) | Next.js app: shop, order page, merchant, pool, quote and relay APIs |
| [`packages/aevum/`](packages/aevum) | Chain config, ABIs (exported from the build), quote typed data |
| [`examples/`](examples) | Buyer agent, demo wallets, on-chain evidence run |

## Core workflows

| Workflow | Who | Where |
|---|---|---|
| Buy gaslessly with a signed quote | Buyer or AI agent | `/checkout`, `pnpm example agent-buy` |
| Dispute (undo) inside the window | Buyer or its refund address | `/orders/[id]` |
| Resolve a dispute (0 to 100% refund) | Arbiter | `/orders/[id]` |
| Settle an overdue dispute as a full refund | Anyone | `/orders/[id]` |
| Get paid now (advance) | Merchant | `/merchant` "Pay me now" |
| Refund (full or partial) | Merchant | `/merchant` |
| Let an agent refund within caps, revoke it | Merchant | `/merchant` "Refund agent" |
| Deposit or withdraw bond | Merchant | `/merchant` |
| Release after the window | Anyone | `/orders/[id]`, `/merchant` |
| Fund, pause, set limits and arbiters | Pool owner | `/pool` |

Every one of these ran on Aevum testnet: see [docs/evidence.md](docs/evidence.md).

## Safety and controls

- **No admin over buyer money.** RefundEscrow has no owner, no pause and no upgrade path. Refund, dispute, resolve,
  expire and release always work. Only the pool can pause, and pausing stops new early payouts only.
- **Signatures bound to exact terms.** The buyer's EIP-3009 nonce is the quote's EIP-712 digest, so a relayer can't
  pair the payment with another quote (different arbiter, window or refund address). `receiveWithAuthorization`
  means only the escrow can pull the funds.
- **Least-privilege refund agents.** Per-refund cap, daily cap, expiry, instant revoke; refunds only go to the order's
  `refundTo`. Enforced in the contract, as the challenge organizers recommend (no bundler is officially supported).
- **Buyer disputes are never blocked**, even when the merchant's bond is short. The buyer's money is always still in
  escrow; the bond only protects the pool.
- **Wash trades don't pay.** A refund the merchant chooses to make on an advanced order must be fully bond-covered.
  Disputes lock bond. Tested on all three refund paths, and on chain in the evidence run.
- **Bounded pool risk.** Only allowlisted merchants, up to a per-merchant limit, with pool-approved arbiters. Worst-case
  loss per merchant is `limit x (1 - coverage)`, and only if the merchant pays itself and the arbiter does nothing.
- **Coverage is immutable** (25% of what's advanced must stay free in the bond), so nobody can freeze a merchant's bond
  by changing a setting.
- **Tests:** 42 escrow unit tests, 11 pool tests, a TypeScript/Solidity quote-hash vector, 4 invariants over 25,600 random
  calls each (escrow balance, cost accounting, locked bond, token conservation), and fork tests against the real tUSD8.
- **Relayer rails:** only this escrow and function, only quotes signed by this shop's key, simulation before sending,
  rate limits per IP and per buyer, a daily cap.

## Run it yourself

Requirements: Node 22+, pnpm (the repo pins 10.8.1; `corepack pnpm@10.8.1` works), Foundry.

```bash
git clone --recursive https://github.com/scottof/undo-pay.git
cd undo-pay
make install
make check            # build, Shanghai opcode check, unit + invariant tests, fork tests, typecheck
```

**Local, no funds needed:**

```bash
make anvil                     # terminal 1: Shanghai anvil on 127.0.0.1:8545
make deploy-undo-local         # terminal 2: MockUSD8 + AdvancePool + RefundEscrow
```

Then in `web/.env.local` set `NEXT_PUBLIC_NETWORKS=local`, the two printed addresses, and the shop variables below
(anvil's public keys are accepted on local chains only), register the quote key from the merchant wallet
(`setQuoteSigner`, or the Merchant page), and run `make dev`.

**Aevum testnet:** the app defaults to our deployment. To deploy your own:

```bash
cast wallet new ~/.foundry/keystores aevum-deployer    # a fresh TEST wallet; claim tokens with /faucet on Discord
make deploy-undo-aevum ACCOUNT=aevum-deployer
```

**Reproduce the on-chain evidence:**

```bash
pnpm example demo-wallets      # throwaway wallets in examples/.demo-wallets.json (gitignored)
make demo-setup ACCOUNT=aevum-deployer DEMO_MERCHANT=… DEMO_BUYER=… DEMO_AGENT=… DEMO_ARBITER=… DEMO_RELAYER=…
make demo-evidence             # ~17 min; writes docs/evidence.md
```

`demo-wallets` prints the exact `demo-setup` command. Setup is one transaction batch from the pool owner (one password
prompt); after that the demo wallets do everything.

## Environment variables

`web/.env.local` (see [`web/.env.example`](web/.env.example)):

| Variable | Side | Purpose |
|---|---|---|
| `NEXT_PUBLIC_NETWORKS` | browser | Networks to offer: `aevum`, `fork`, `local` |
| `NEXT_PUBLIC_ESCROW_<NET>`, `NEXT_PUBLIC_POOL_<NET>` | browser | Contract addresses (Aevum defaults to our deployment) |
| `NEXT_PUBLIC_DEPLOY_BLOCK_<NET>` | browser | Where order history scanning starts |
| `SHOP_MERCHANT` | server | Address the demo shop's orders pay |
| `SHOP_ARBITER` | server | Arbiter put in quotes; must be approved in the pool |
| `QUOTE_SIGNER_PRIVATE_KEY` | server | Signs the shop's quotes; register its address with `setQuoteSigner` |
| `RELAYER_PRIVATE_KEY` | server | Pays gas for gasless payments; a fresh wallet with a little tQDAY |
| `TRUSTED_IP_HEADER` | server | Client-IP header for rate limits (`x-vercel-forwarded-for` on Vercel) |
| `NEXT_PUBLIC_WC_PROJECT_ID` | browser | Optional WalletConnect |

`examples/.env`: `RPC_URL`, `BUYER_KEY`, `APP_URL`, `PRODUCT`, `REFUND_TO` for `agent-buy`.

## Integration details

**Quote and pay (any language, here TypeScript with viem):**

```ts
import { quoteDigest, checkoutTypedData, authorizationWindow } from "@aevum-kit/aevum";

// 1. Ask the shop for a quote
const { quote, signature: quoteSig } = await fetch(`${APP}/api/quote`, {
  method: "POST",
  body: JSON.stringify({ chainId: 44005, productId: "api-credits", buyer: agent.address, refundTo: ownerAddress }),
}).then((r) => r.json());

// 2. Sign the payment; the nonce binds it to this exact quote
const { validAfter, validBefore } = authorizationWindow(600);
const signature = await agent.signTypedData(
  checkoutTypedData(44005, TUSD8, { from: agent.address, to: ESCROW, value: BigInt(quote.amount), validAfter, validBefore,
    nonce: quoteDigest(44005, ESCROW, parsedQuote) }),
);

// 3. Hand it to the relayer
const { hash } = await fetch(`${APP}/api/relay`, {
  method: "POST",
  body: JSON.stringify({ chainId: 44005, quote, quoteSig, validAfter: `${validAfter}`, validBefore: `${validBefore}`, signature }),
}).then((r) => r.json());
```

[`examples/src/agent-buy.ts`](examples/src/agent-buy.ts) is the complete, runnable version.

**Contracts:** `RefundEscrow.payWithAuthorization(quote, quoteSig, validAfter, validBefore, v, r, s)`,
`refund(merchant, orderId, amount)`, `dispute(merchant, orderId)`, `resolve(merchant, orderId, refundBps)`,
`expireDispute(merchant, orderId)`, `release(merchant, orderId)`, `setRefundOperator(agent, perRefundCap, dailyCap, validUntil)`,
`depositBond` / `withdrawBond`. `AdvancePool.advance(orderId)`. Full NatSpec in the sources; ABIs in
`packages/aevum/src/abi`.

**Aevum specifics handled:** Shanghai EVM (bytecode checked in CI), the 1,000-block `eth_getLogs` limit (chunked scans,
cached, then only new blocks), no WebSocket RPC (polling), legacy transactions in scripts, tUSD8's EIP-712 domain
(`tUSD8`, version `2`).

## Known constraints

- **Single arbiter per order**, approved by the pool. An absent arbiter means the dispute settles as a full refund
  after the deadline (15 minutes on testnet, set at deploy). That protects buyers, at the expense of an honest merchant
  whose arbiter is offline.
- **Owner-funded pool.** No outside liquidity providers yet (see the roadmap for why that needs more work).
- **No paymaster.** Buyers pay no gas through the relayer, but merchants and agents need a little tQDAY.
- **Testnet timings.** Refund window 10 minutes in the app (60 seconds in the evidence run), arbiter deadline 15 minutes.
- **Explorer verification is down** on Aevum. [docs/deployments.md](docs/deployments.md) links the exact source commit;
  `forge build` at that commit reproduces the bytecode.
- **Relayer limits live in memory**: fine on one server; move them to a shared store before relying on them on serverless.

## Roadmap

- **Public LP deposits** in the pool, with fees accrued over each window and a deposit lockup (booking fees at release
  would let anyone sandwich `release`).
- **Multi-arbiter disputes** (2-of-3 with escalation), in a v2 escrow.
- **Gasless agents** once QDay publishes a paymaster.
- **Merchant credit lines**, underwritten by each merchant's refund-adjusted sales history from the escrow.
- **Mainnet** with the QDay builder program in Q1 2027.

## Technologies

Solidity 0.8.24 (Shanghai), Foundry, OpenZeppelin Contracts 5.1, EIP-712, EIP-3009 (`receiveWithAuthorization`),
Next.js 16, React 19, wagmi, viem, RainbowKit, TanStack Query, TypeScript, Multicall3. Third-party licenses:
[NOTICE.md](NOTICE.md).

## Credits and license

MIT ([LICENSE](LICENSE)). Based on the [Aevum Starter Kit](https://github.com/qday-io/aevum-starter-kit) (MIT, PQA Labs):
its gasless relayer, chain helpers and tooling are reused here, and its original README is kept in
[docs/starter-kit-README.md](docs/starter-kit-README.md). Everything in `contracts/src/RefundEscrow.sol`,
`contracts/src/AdvancePool.sol`, the web app pages and the scripts was written during the challenge (from Nov 29, 2026).
