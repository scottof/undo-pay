import { isAddress, isHex, type Address, type Hex } from "viem";
import { nonceManager, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { aevumFork, isAnvilAccount, localAnvil } from "@aevum-kit/aevum";
import { defaultNetwork, networkByChainId, type Network } from "./env";

/**
 * Server-only helpers shared by the API routes. Import this file only from `app/api/**`:
 * it reads secrets from the environment.
 *
 * The rate limits below live in this process's memory. That's fine for `next start` on one server.
 * On serverless (Vercel…) each instance has its own copy: move them to a shared store before relying on them.
 */

const LOCAL_CHAINS = new Set<number>([localAnvil.id, aevumFork.id]);
export const isDev = process.env.NODE_ENV !== "production";

function loadKey(name: string, withNonceManager: boolean): PrivateKeyAccount | null {
  const raw = process.env[name]?.trim();
  const key = (raw?.startsWith("0x") ? raw : `0x${raw ?? ""}`) as Hex;
  if (!raw || !isHex(key) || key.length !== 66) return null;
  return withNonceManager ? privateKeyToAccount(key, { nonceManager }) : privateKeyToAccount(key);
}

let relayerCache: PrivateKeyAccount | null | undefined;
/** The wallet that submits gasless payments and pays their gas (RELAYER_PRIVATE_KEY). */
export function relayer(): PrivateKeyAccount | undefined {
  if (relayerCache === undefined) relayerCache = loadKey("RELAYER_PRIVATE_KEY", true);
  return relayerCache ?? undefined;
}

let quoteCache: PrivateKeyAccount | null | undefined;
/**
 * The shop's quote key (QUOTE_SIGNER_PRIVATE_KEY). It can only sign price quotes that pay SHOP_MERCHANT,
 * which is why it can live on a server. Register it on chain with `RefundEscrow.setQuoteSigner`.
 */
export function quoteSigner(): PrivateKeyAccount | undefined {
  if (quoteCache === undefined) quoteCache = loadKey("QUOTE_SIGNER_PRIVATE_KEY", false);
  return quoteCache ?? undefined;
}

const envAddress = (name: string): Address | undefined => {
  const v = process.env[name]?.trim();
  return v && isAddress(v) ? (v as Address) : undefined;
};

/** The demo shop: who gets paid, and who resolves disputes (must be approved in the pool). */
export function shop(): { merchant: Address; arbiter: Address } | undefined {
  const merchant = envAddress("SHOP_MERCHANT");
  const arbiter = envAddress("SHOP_ARBITER");
  return merchant && arbiter ? { merchant, arbiter } : undefined;
}

/** anvil's default keys are public. On a real network, bots would empty those wallets in seconds. */
export function safeOn(account: PrivateKeyAccount | undefined, net: Network): PrivateKeyAccount | undefined {
  if (!account) return undefined;
  if (isAnvilAccount(account.address) && !LOCAL_CHAINS.has(net.chain.id)) return undefined;
  return account;
}

/** The configured network a request is for. No chainId means the default network. */
export function networkFor(chainId: unknown): Network | undefined {
  if (chainId === undefined || chainId === null || chainId === "") return defaultNetwork;
  return networkByChainId(Number(chainId));
}

// ---- in-memory limits ----
const hits = new Map<string, number[]>();
/** True when `bucket` has more than `max` hits in the last minute. */
export function limited(bucket: string, max: number): boolean {
  const now = Date.now();
  const recent = (hits.get(bucket) ?? []).filter((t) => now - t < 60_000);
  recent.push(now);
  hits.set(bucket, recent);
  if (hits.size > 10_000) {
    for (const [k, times] of hits) if (times.every((t) => now - t >= 60_000)) hits.delete(k);
  }
  return recent.length > max;
}

/**
 * The caller's IP. Clients can write any X-Forwarded-For they like, so never trust its first entry.
 * Set TRUSTED_IP_HEADER to the header your host sets itself (Vercel: x-vercel-forwarded-for,
 * Cloudflare: cf-connecting-ip). Otherwise this takes the entry your own proxy appended last.
 */
export function clientIp(req: Request): string {
  const trusted = process.env.TRUSTED_IP_HEADER?.trim().toLowerCase();
  if (trusted) return req.headers.get(trusted)?.split(",")[0]?.trim() || "unknown";
  const xff = req.headers.get("x-forwarded-for");
  if (xff) return xff.split(",").at(-1)?.trim() || "unknown";
  return req.headers.get("x-real-ip")?.trim() || "unknown";
}
