/** `node scripts/sandbox-gate.ts [--home <data directory>]`: exit code 1 when this checkout fails sandbox checks the version in use passes. Run by scripts/upgrade.ts before building. */
import { omemHome } from "../src/core/home.ts";
import { gateUpgrade } from "../src/kernel/agent/sandbox/conformance-gate.ts";

const at = process.argv.indexOf("--home");
const result = await gateUpgrade(at >= 0 ? process.argv[at + 1]! : omemHome());
for (const line of result.lines) console.log("  " + line);
process.exit(result.ok ? 0 : 1);
