# Undo Pay: demo video script (about 4 minutes)

For the DoraHacks submission (Aevum Builder Challenge #1). Every on-screen transaction is real, on QDay Aevum testnet.
The narration below is what the voice says; "Screen" is what's shown. Timings are approximate.

---

## 1. Title (0:00 to 0:12)

**Screen:** Title card. "Undo Pay. Refundable stablecoin checkout, with instant merchant payout. Live on QDay Aevum testnet."

**Narration:** This is Undo Pay: stablecoin checkout with an undo button for buyers, and instant payout for merchants. It's live on QDay's Aevum testnet.

## 2. The problem (0:12 to 0:38)

**Screen:** Problem card, three lines:
- AI agents are becoming the buyers that hold stablecoins.
- Agents make mistakes: wrong item, double purchase, a prompt-injected payment.
- On-chain payments are final. Refund windows make merchants wait for their money.

**Narration:** AI agents are becoming the buyers that hold stablecoins, and agents make mistakes. They buy the wrong item, buy twice, or get talked into paying. On-chain payments are final, so the owner has no undo. And if a shop offers a refund window instead, the shop has to wait for its money.

## 3. How it works (0:38 to 1:02)

**Screen:** Diagram card: buyer pays into RefundEscrow; refund window; AdvancePool pays the merchant now for 1%; merchant bond covers refunds.

**Narration:** Undo Pay fixes both sides. The payment waits in an escrow contract for a refund window, so the buyer can dispute. The merchant doesn't wait: an advance pool buys the order for one percent less and pays the merchant at once. If a refund happens later, the merchant's bond repays the pool. The refund risk stays with the merchant.

## 4. The live shop (1:02 to 1:16)

**Screen:** undo-pay.vercel.app/checkout: products, the "Refund to" field for agent owners, the gasless mode.

**Narration:** Here's the live shop. A buyer, or an agent, picks a product. If an agent pays from its own wallet, the refund address can be the human owner, so refunds never go back to the agent.

## 5. An AI agent buys, with no gas (1:16 to 1:44)

**Screen:** Terminal: `pnpm example agent-buy` against the live site, showing the quote, the submitted transaction and the undo link. Then the payment transaction on the Aevum explorer.

**Narration:** Now an agent buys through the shop's API. The shop signs a price quote. The agent signs one payment authorization, bound to that exact quote, and a relayer submits it. The agent spends no gas. Half a tUSD8 is now held in escrow on Aevum.

## 6. The undo button (1:44 to 2:00)

**Screen:** The order page: "Refundable for 9m…", with the countdown ticking, the amount in escrow and where refunds go.

**Narration:** This is the order's undo button. Until the timer runs out, the buyer can dispute. Everyone can see the order's state on chain.

## 7. The merchant is paid now (2:00 to 2:24)

**Screen:** The "Pay me now" (advance) transaction on the explorer. The order page now shows "Shop paid early: Yes". The pool page shows the outstanding amount.

**Narration:** The merchant doesn't want to wait ten minutes, or ten days. It sells the order to the advance pool and receives 99 percent right away. The pool will collect the full amount when the window ends.

## 8. The buyer changes their mind (2:24 to 2:56)

**Screen:** Dispute transaction; the order page shows "Disputed, arbiter decides within…". Then the arbiter's 100% refund transaction; the order page shows "Settled, fully refunded".

**Narration:** But the agent bought the wrong thing, so its owner disputes. The merchant's bond is locked for this order. The arbiter refunds the buyer in full, and the pool is repaid from the bond, so the pool loses nothing. And if the arbiter never acts, anyone can settle the dispute as a full refund once the deadline passes.

## 9. Safety and controls (2:56 to 3:28)

**Screen:** docs/evidence.md: the refund agent rows, with three refusals reverted on chain (over the per-refund cap, over the daily cap, after revoke), and the wash-trade check.

**Narration:** Merchants can let an AI agent handle refunds, inside limits: a cap per refund, a daily cap, an expiry, and instant revoke. These three transactions are the contract refusing the agent when it goes over a limit or after it's revoked. A merchant that pays itself to grab an early payout gains nothing; this run shows its balance is unchanged. And the escrow has no owner and no pause: nobody can freeze a buyer's refund.

## 10. Built properly (3:28 to 3:48)

**Screen:** Engineering card: 69 unit and invariant tests; invariants over 25,600 random calls each; fork tests on the real tUSD8; CI on every PR; 29 transactions of on-chain evidence.

**Narration:** Under the hood: 69 tests, including invariants fuzzed over twenty-five thousand random calls each, fork tests against the real tUSD8, and 29 transactions of on-chain evidence, every one linked in the repo.

## 11. Why it matters, and what's next (3:48 to 4:10)

**Screen:** Closing card: the business model (a 1% advance fee), the roadmap (outside liquidity, multi-arbiter disputes, merchant credit, mainnet with QDay), and the links (undo-pay.vercel.app, github.com/scottof/undo-pay).

**Narration:** The pool earns a one percent fee for paying merchants now, and the escrow builds a refund history per merchant: the base for merchant credit later. Next: outside liquidity providers, multi-arbiter disputes, and mainnet with QDay. Undo Pay. An undo button for agent payments.
