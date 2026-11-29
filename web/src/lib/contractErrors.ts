/**
 * One plain sentence, with the next step, for every custom error in RefundEscrow and AdvancePool.
 * `node tools/check-error-map.mjs` fails if a contract error is missing here.
 * No imports on purpose: that script loads this file directly with Node.
 */
type Args = readonly unknown[] | undefined;

const time = (v: unknown) => (typeof v === "bigint" ? new Date(Number(v) * 1000).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }) : "");
const usd = (v: unknown) => (typeof v === "bigint" ? `${(Number(v) / 1e6).toFixed(2)} tUSD8` : "");

export const contractErrors: Record<string, (args: Args) => string> = {
  // ---- RefundEscrow ----
  ZeroAddress: () => "An address is missing. Check the form and try again.",
  BadConfig: () => "Those settings aren't allowed (check caps, expiry and percentages).",
  InvalidQuote: () => "The price quote isn't signed by this shop's registered key. Get a new quote.",
  QuoteExpired: () => "This price quote expired. Get a new quote.",
  BadWindow: () => "The refund window must be between 1 second and 30 days.",
  ZeroAmount: () => "The amount must be more than zero.",
  AlreadyPaid: () => "This order is already paid. Start a new order.",
  NotBuyer: () => "Only the buyer (or the refund address) of this order can do that.",
  UnknownOrder: () => "This order doesn't exist on chain yet. Check the link, or wait for the payment to confirm.",
  WrongState: (a) => `That isn't possible in the order's current state (${["unpaid", "paid", "disputed", "settled"][Number(a?.[0] ?? 0)] ?? "unknown"}).`,
  WindowOpen: (a) => `The refund window is still open until ${time(a?.[0])}. Release works after that.`,
  WindowClosed: (a) => `The refund window ended at ${time(a?.[0])}.`,
  DisputeOpen: (a) => `The arbiter has until ${time(a?.[0])} to decide. After that anyone can settle it as a full refund.`,
  NotArbiter: () => "Only this order's arbiter can resolve the dispute.",
  NotRefunder: () => "This wallet isn't the merchant or an active refund agent for this order.",
  RefundTooLarge: (a) => `You can refund at most ${usd(a?.[0])} on this order.`,
  OperatorExpired: () => "This refund agent's access has expired. The merchant can renew it.",
  OperatorCapExceeded: (a) => `That's over the agent's per-refund limit of ${usd(a?.[0])}.`,
  DailyRefundCapExceeded: (a) => `The agent hit today's refund limit. ${usd(a?.[0])} left today.`,
  InsufficientFreeBond: (a) => `Not enough free bond: ${usd(a?.[0])} available, ${usd(a?.[1])} needed. Deposit more bond first.`,
  NotPool: () => "Only the advance pool can buy an order's claim.",
  NotMerchant: () => "Only the merchant can do that.",
  AlreadyAdvanced: () => "This order was already paid out early.",
  CostTooHigh: () => "The advance is larger than what's left on the order.",
  SafeERC20FailedOperation: () => "The token transfer failed. Check your tUSD8 balance and approval.",
  ECDSAInvalidSignature: () => "The signature is invalid. Sign again.",
  ECDSAInvalidSignatureLength: () => "The signature is malformed. Sign again.",
  ECDSAInvalidSignatureS: () => "The signature is malformed. Sign again.",
  InvalidShortString: () => "Internal contract error.",
  StringTooLong: () => "Internal contract error.",
  // ---- AdvancePool ----
  FeeTooHigh: () => "The fee can be at most 10%.",
  NotAllowlisted: () => "This merchant isn't approved for early payout. Ask the pool owner to set a limit.",
  ArbiterNotApproved: () => "This order's arbiter isn't approved by the pool, so it can't be paid out early.",
  CapExceeded: (a) => `That would take this merchant over its early-payout limit of ${usd(a?.[0])}.`,
  InsufficientLiquidity: (a) => `The pool only has ${usd(a?.[0])} available right now.`,
  EnforcedPause: () => "Early payouts are paused by the pool owner. Refunds and releases still work.",
  ExpectedPause: () => "The pool isn't paused.",
  OwnableUnauthorizedAccount: () => "Only the pool owner can do that.",
  OwnableInvalidOwner: () => "That isn't a valid owner address.",
  AddressEmptyCode: () => "Internal contract error.",
  FailedCall: () => "Internal contract error.",
};
