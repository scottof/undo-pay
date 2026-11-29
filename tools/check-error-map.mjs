#!/usr/bin/env node
// Fails if a custom error in RefundEscrow or AdvancePool has no plain-language message in
// web/src/lib/contractErrors.ts. Run after `forge build`:  node tools/check-error-map.mjs
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { contractErrors } = await import(pathToFileURL(resolve(root, "web/src/lib/contractErrors.ts")).href);

const missing = [];
for (const name of ["RefundEscrow", "AdvancePool"]) {
  const { abi } = JSON.parse(readFileSync(resolve(root, `contracts/out/${name}.sol/${name}.json`), "utf8"));
  for (const item of abi) if (item.type === "error" && !(item.name in contractErrors)) missing.push(`${name}.${item.name}`);
}
if (missing.length) {
  console.error(`✗ No message in web/src/lib/contractErrors.ts for:\n  ${missing.join("\n  ")}`);
  process.exit(1);
}
console.log(`✓ Every contract error has a plain-language message (${Object.keys(contractErrors).length} entries).`);
