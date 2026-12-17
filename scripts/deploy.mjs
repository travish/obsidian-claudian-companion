// Copies the built plugin into the vault's plugin folder.
// Target: $OBSIDIAN_PLUGIN_DIR, or ../../.obsidian/plugins/claudian-companion (repo lives in <vault>/.dev/).
import { copyFileSync, mkdirSync, existsSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const target = process.env.OBSIDIAN_PLUGIN_DIR ?? resolve(root, "../../.obsidian/plugins/claudian-companion");
mkdirSync(target, { recursive: true });
for (const f of ["main.js", "manifest.json", "styles.css"]) {
  if (!existsSync(resolve(root, f))) { console.error(`missing ${f}; run the build first`); process.exit(1); }
  copyFileSync(resolve(root, f), resolve(target, f));
}
// Lets the "Hot Reload" community plugin pick up changes, if installed.
if (!existsSync(resolve(target, ".hotreload"))) writeFileSync(resolve(target, ".hotreload"), "");
console.log(`deployed to ${target}`);
