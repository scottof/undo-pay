import { NextResponse } from "next/server";
import { BaseError, createPublicClient, createWalletClient, http, isHex, parseSignature, recoverTypedDataAddress, type Hex } from "viem";
import { quoteDigest, quoteTypedData, refundEscrowAbi } from "@aevum-kit/aevum";
import { explain } from "@/lib/errors";
import { quoteFromJson } from "@/lib/quoteJson";
import { clientIp, isDev, limited, networkFor, quoteSigner, relayer, safeOn, shop } from "@/lib/server";

/**
 * The relayer behind gasless checkout. The buyer only signs; this route submits
 * RefundEscrow.payWithAuthorization and pays the gas from RELAYER_PRIVATE_KEY.
 *
 * Anyone on the internet can call this route, and every transaction it sends costs YOUR gas.
 * The rails, in the order they run:
 *  1. Only YOUR RefundEscrow, only payWithAuthorization. It never forwards arbitrary calls.
 *  2. Only quotes signed by YOUR shop's quote key, for YOUR merchant. So the price, window and arbiter
 *     came from /api/quote, and nobody can make the relayer pay gas for dust or for someone else's shop.
 *  3. Not expired, not already paid, and not already being submitted.
 *  4. Simulated first, so a bad or expired signature costs nothing.
 *  5. Rate limits per IP and per buyer, and a daily cap on transactions.
 */
export const runtime = "nodejs";

const MAX_WINDOW_SECONDS = 3600n;
const PER_IP_PER_MINUTE = 10;
const PER_BUYER_PER_MINUTE = 3;
const DAILY_TX_LIMIT = Number(process.env.RELAYER_DAILY_TX_LIMIT ?? 500);
const IN_FLIGHT_MS = 120_000;

let day = "";
let sentToday = 0;
function overDailyLimit(): boolean {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== day) {
    day = today;
    sentToday = 0;
  }
  return sentToday >= DAILY_TX_LIMIT;
}

const inFlight = new Map<string, number>();
function claimInFlight(key: string): boolean {
  const now = Date.now();
  for (const [k, t] of inFlight) if (now - t > IN_FLIGHT_MS) inFlight.delete(k);
  if (inFlight.has(key)) return false;
  inFlight.set(key, now);
  return true;
}

const isUint = (v: unknown): v is string => typeof v === "string" && /^\d{1,78}$/.test(v);
const fail = (error: string, status = 400) => NextResponse.json({ error }, { status });

/** GET /api/relay?chainId=… tells the app whether gasless mode is available on that network. */
export async function GET(req: Request) {
  const net = networkFor(new URL(req.url).searchParams.get("chainId"));
  const account = net ? safeOn(relayer(), net) : undefined;
  return NextResponse.json({ enabled: Boolean(account && net?.escrow), relayer: account?.address ?? null });
}

export async function POST(req: Request) {
  if (limited(`ip:${clientIp(req)}`, PER_IP_PER_MINUTE)) return fail("Too many requests. Wait a minute.", 429);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return fail("Invalid JSON.");
  }

  const net = networkFor(body.chainId);
  if (!net) return fail("This network isn't enabled in the app.");
  const account = safeOn(relayer(), net);
  const escrow = net.escrow;
  const signer = quoteSigner();
  const s = shop();
  if (!account || !escrow || !signer || !s) {
    return fail(
      isDev
        ? `Gasless mode is off on ${net.label}. Set RELAYER_PRIVATE_KEY (not an anvil key, except on local chains), QUOTE_SIGNER_PRIVATE_KEY and SHOP_MERCHANT in web/.env.local.`
        : "Gasless mode isn't available right now. Pay with gas instead.",
      503,
    );
  }

  const quote = quoteFromJson(body.quote);
  const { quoteSig, validAfter, validBefore, signature } = body;
  if (
    !quote ||
    !(typeof quoteSig === "string" && isHex(quoteSig)) ||
    !isUint(validAfter) || !isUint(validBefore) ||
    !(typeof signature === "string" && isHex(signature))
  ) {
    return fail("Malformed payment request.");
  }

  // Rail 2: only our shop's quotes.
  if (quote.merchant.toLowerCase() !== s.merchant.toLowerCase()) return fail("This relayer only pays gas for this shop's orders.");
  let quoteSignedBy: string;
  try {
    quoteSignedBy = await recoverTypedDataAddress({ ...quoteTypedData(net.chain.id, escrow, quote), signature: quoteSig as Hex });
  } catch {
    return fail("The price quote's signature is invalid. Get a new quote.");
  }
  if (quoteSignedBy.toLowerCase() !== signer.address.toLowerCase()) return fail("The price quote wasn't issued by this shop. Get a new quote.");

  const now = BigInt(Math.floor(Date.now() / 1000));
  if (quote.expiry < now) return fail("This price quote expired. Get a new quote.");
  if (BigInt(validBefore) > now + MAX_WINDOW_SECONDS) return fail("Signature window is too long (max 1 hour).");
  if (limited(`buyer:${quote.buyer.toLowerCase()}`, PER_BUYER_PER_MINUTE)) return fail("Too many payments from this address. Wait a minute.", 429);

  let v: bigint | undefined, r: Hex, sPart: Hex, yParity: number | undefined;
  try {
    ({ v, r, s: sPart, yParity } = parseSignature(signature as Hex));
  } catch {
    return fail("Invalid signature.");
  }
  const vNum = v !== undefined ? Number(v) : 27 + (yParity ?? 0);

  const transport = http();
  const client = createPublicClient({ chain: net.chain, transport });
  const wallet = createWalletClient({ account, chain: net.chain, transport });

  const flightKey = `${net.chain.id}:${quoteDigest(net.chain.id, escrow, quote)}`;
  if (!claimInFlight(flightKey)) return fail("This order is already being submitted.", 409);
  try {
    const order = await client.readContract({ address: escrow, abi: refundEscrowAbi, functionName: "orderOf", args: [quote.merchant, quote.orderId] });
    if (order.state !== 0) {
      inFlight.delete(flightKey);
      return fail("This order is already paid. Start a new order.", 409);
    }
    if (overDailyLimit()) {
      inFlight.delete(flightKey);
      return fail("The relayer reached its daily limit. Pay with gas instead.", 503);
    }

    const call = {
      account,
      address: escrow,
      abi: refundEscrowAbi,
      functionName: "payWithAuthorization",
      args: [quote, quoteSig as Hex, BigInt(validAfter), BigInt(validBefore), vNum, r, sPart],
    } as const;
    await client.simulateContract(call);
    const hash = await wallet.writeContract({ ...call, type: "legacy" });
    sentToday++;
    return NextResponse.json({ hash });
  } catch (e) {
    inFlight.delete(flightKey);
    // Out of gas here means the RELAYER is out of gas, not the buyer.
    if (e instanceof BaseError && /insufficient funds/i.test(e.message)) {
      console.error("[relay] relayer is out of gas", account.address);
      return fail("The relayer is out of gas. Pay with gas for now.", 503);
    }
    return fail(explain(e));
  }
}
