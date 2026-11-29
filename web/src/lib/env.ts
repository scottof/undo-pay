import { isAddress, type Address, type Chain } from "viem";
import { AEVUM_DEPLOYMENT, aevumFork, aevumTestnet, localAnvil } from "@aevum-kit/aevum";

export type NetworkKey = "aevum" | "fork" | "local";

export interface Network {
  key: NetworkKey;
  /** Short name for the network switcher. */
  label: string;
  chain: Chain;
  /** RefundEscrow on this network. */
  escrow?: Address;
  /** AdvancePool on this network. */
  pool?: Address;
  /** Only scan events from this block onward (the escrow's deploy block). */
  deployBlock?: bigint;
  /** Explorer links only make sense on the real testnet. */
  hasExplorer: boolean;
}

const address = (v: string | undefined): Address | undefined => (v && isAddress(v.trim()) ? (v.trim() as Address) : undefined);
const block = (v: string | undefined): bigint | undefined => (v && /^\d+$/.test(v.trim()) ? BigInt(v.trim()) : undefined);

// NEXT_PUBLIC_* values must be written out in full so Next.js can inline them into the browser bundle.
const all: Record<NetworkKey, Network> = {
  aevum: {
    key: "aevum",
    label: "Aevum testnet",
    chain: aevumTestnet,
    // Defaults to our deployment (docs/deployments.md); override to point at your own.
    escrow: address(process.env.NEXT_PUBLIC_ESCROW_AEVUM) ?? AEVUM_DEPLOYMENT.refundEscrow,
    pool: address(process.env.NEXT_PUBLIC_POOL_AEVUM) ?? AEVUM_DEPLOYMENT.advancePool,
    deployBlock: block(process.env.NEXT_PUBLIC_DEPLOY_BLOCK_AEVUM) ?? AEVUM_DEPLOYMENT.deployBlock,
    hasExplorer: true,
  },
  fork: {
    key: "fork",
    label: "Local fork",
    chain: aevumFork,
    escrow: address(process.env.NEXT_PUBLIC_ESCROW_FORK),
    pool: address(process.env.NEXT_PUBLIC_POOL_FORK),
    deployBlock: block(process.env.NEXT_PUBLIC_DEPLOY_BLOCK_FORK),
    hasExplorer: false,
  },
  local: {
    key: "local",
    label: "Local anvil",
    chain: localAnvil,
    escrow: address(process.env.NEXT_PUBLIC_ESCROW_LOCAL),
    pool: address(process.env.NEXT_PUBLIC_POOL_LOCAL),
    deployBlock: undefined,
    hasExplorer: false,
  },
};

const requested = (process.env.NEXT_PUBLIC_NETWORKS ?? "aevum")
  .split(",")
  .map((k) => k.trim())
  .filter((k): k is NetworkKey => k in all);

/** The networks the app offers, in the order of NEXT_PUBLIC_NETWORKS. The first one is the default. */
export const networks: [Network, ...Network[]] = (() => {
  const keys = [...new Set(requested)];
  const list = (keys.length ? keys : (["aevum"] as NetworkKey[])).map((k) => all[k]);
  return list as [Network, ...Network[]];
})();

export const defaultNetwork = networks[0];

export function networkByChainId(chainId: number | undefined): Network | undefined {
  return networks.find((n) => n.chain.id === chainId);
}

export function networkByKey(key: string | null | undefined): Network | undefined {
  return networks.find((n) => n.key === key);
}

export const walletConnectProjectId = process.env.NEXT_PUBLIC_WC_PROJECT_ID || undefined;

/** Where the "Source" links and the clone command on the Docs page point. Override it for a fork or a preview deploy. */
export const repoUrl = (process.env.NEXT_PUBLIC_REPO_URL?.trim() || "https://github.com/scottof/undo-pay").replace(/\.git$|\/+$/g, "");
