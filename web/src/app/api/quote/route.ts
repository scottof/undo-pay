import { NextResponse } from "next/server";
import { createPublicClient, http, isAddress, parseUnits, type Address } from "viem";
import { quoteTypedData, refundEscrowAbi, TUSD8_DECIMALS, type Quote } from "@aevum-kit/aevum";
import { explain } from "@/lib/errors";
import { newOrderId, productById, QUOTE_TTL_SECONDS, REFUND_WINDOW_SECONDS } from "@/lib/order";
import { quoteToJson } from "@/lib/quoteJson";
import { clientIp, isDev, limited, networkFor, quoteSigner, shop } from "@/lib/server";

/**
 * The shop's pricing desk. The buyer (or the buyer's agent) asks for a product; the server sets the price,
 * the refund window and the arbiter, and signs the quote with the shop's quote key. The buyer then signs
 * the payment, and RefundEscrow only accepts a quote signed by the key the merchant registered on chain.
 *
 *   GET  /api/quote?chainId=…   is the shop open on this network?
 *   POST /api/quote             { chainId, productId, buyer, refundTo? } → { quote, signature }
 */
export const runtime = "nodejs";

const PER_IP_PER_MINUTE = 20;
const fail = (error: string, status = 400) => NextResponse.json({ error }, { status });

function setup(chainId: unknown) {
  const net = networkFor(chainId);
  const signer = quoteSigner();
  const s = shop();
  return { net, signer, shop: s, ready: Boolean(net?.escrow && signer && s) };
}

export async function GET(req: Request) {
  const { net, signer, shop: s, ready } = setup(new URL(req.url).searchParams.get("chainId"));
  return NextResponse.json({
    enabled: ready,
    merchant: ready ? s?.merchant : null,
    arbiter: ready ? s?.arbiter : null,
    quoteSigner: ready ? signer?.address : null,
    escrow: net?.escrow ?? null,
  });
}

export async function POST(req: Request) {
  if (limited(`quote-ip:${clientIp(req)}`, PER_IP_PER_MINUTE)) return fail("Too many requests. Wait a minute.", 429);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return fail("Invalid JSON.");
  }

  const { net, signer, shop: s, ready } = setup(body.chainId);
  if (!net) return fail("This network isn't enabled in the app.");
  if (!ready || !net.escrow || !signer || !s) {
    return fail(
      isDev
        ? "The shop is closed: set QUOTE_SIGNER_PRIVATE_KEY, SHOP_MERCHANT and SHOP_ARBITER in web/.env.local, and the escrow address for this network."
        : "The shop is closed right now.",
      503,
    );
  }

  const product = productById(body.productId);
  if (!product) return fail("Unknown product.");
  if (!(typeof body.buyer === "string" && isAddress(body.buyer))) return fail("Connect a wallet first.");
  const buyer = body.buyer as Address;
  const refundTo =
    body.refundTo === undefined || body.refundTo === "" ? buyer : typeof body.refundTo === "string" && isAddress(body.refundTo) ? (body.refundTo as Address) : undefined;
  if (!refundTo) return fail("The refund address isn't a valid address.");

  try {
    // A quote the escrow won't accept is worse than no quote: check the key is registered first.
    const client = createPublicClient({ chain: net.chain, transport: http() });
    const registered = await client.readContract({ address: net.escrow, abi: refundEscrowAbi, functionName: "quoteSigner", args: [s.merchant] });
    if (registered.toLowerCase() !== signer.address.toLowerCase()) {
      return fail(
        isDev ? `The quote key ${signer.address} isn't registered for ${s.merchant}. Run setQuoteSigner from the merchant wallet.` : "The shop is closed right now.",
        503,
      );
    }

    const now = BigInt(Math.floor(Date.now() / 1000));
    const quote: Quote = {
      merchant: s.merchant,
      orderId: newOrderId(),
      buyer,
      refundTo,
      arbiter: s.arbiter,
      amount: parseUnits(product.price, TUSD8_DECIMALS),
      window: BigInt(REFUND_WINDOW_SECONDS),
      expiry: now + BigInt(QUOTE_TTL_SECONDS),
    };
    const signature = await signer.signTypedData(quoteTypedData(net.chain.id, net.escrow, quote));
    return NextResponse.json({ quote: quoteToJson(quote), signature, product: product.id });
  } catch (e) {
    return fail(explain(e));
  }
}
