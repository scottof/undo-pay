/**
 * Creates the throwaway wallets the evidence run uses, in examples/.demo-wallets.json (gitignored).
 * Running it again keeps the existing wallets. They are TESTNET-ONLY keys: never send real funds to them.
 *
 *   pnpm example demo-wallets
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Address, Hex } from "viem";

export const ROLES = ["merchant", "buyer", "agent", "arbiter", "relayer", "quote"] as const;
export type Role = (typeof ROLES)[number];
export type DemoWallets = Record<Role, { address: Address; key: Hex }>;

export const WALLETS_FILE = resolve(dirname(fileURLToPath(import.meta.url)), "../.demo-wallets.json");

export function loadWallets(): DemoWallets | undefined {
  if (!existsSync(WALLETS_FILE)) return undefined;
  return JSON.parse(readFileSync(WALLETS_FILE, "utf8")) as DemoWallets;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let wallets = loadWallets();
  if (!wallets) {
    wallets = Object.fromEntries(
      ROLES.map((r) => {
        const key = generatePrivateKey();
        return [r, { address: privateKeyToAccount(key).address, key }];
      }),
    ) as DemoWallets;
    writeFileSync(WALLETS_FILE, JSON.stringify(wallets, null, 2) + "\n", { mode: 0o600 });
    console.log(`created ${WALLETS_FILE}`);
  } else {
    console.log(`kept existing ${WALLETS_FILE}`);
  }
  for (const r of ROLES) console.log(`${r.padEnd(9)}${wallets[r].address}`);
  console.log(
    `\nNext, fund and approve them from the pool owner wallet (one password prompt):\n  make demo-setup ACCOUNT=aevum-deployer ` +
      ROLES.filter((r) => r !== "quote")
        .map((r) => `DEMO_${r.toUpperCase()}=${wallets![r].address}`)
        .join(" "),
  );
}
