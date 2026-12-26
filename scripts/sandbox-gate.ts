/** Run by scripts/upgrade.ts before building. --assess-all is an independent trial of all owner run kinds. */
import { omemHome } from "../src/core/home.ts";
import { assessAll, gateUpgrade } from "../src/kernel/agent/sandbox/conformance-gate.ts";

const at = process.argv.indexOf("--home");
if (at >= 0 && (!process.argv[at + 1] || process.argv[at + 1]!.startsWith("--"))) throw new Error("--home 后面需要数据目录路径");
const check = process.argv.includes("--assess-all") ? assessAll : gateUpgrade;
const result = await check(at >= 0 ? process.argv[at + 1]! : omemHome());
for (const line of result.lines) console.log("  " + line);
process.exit(result.ok ? 0 : 1);
