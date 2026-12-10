/**
 * The plugin's tests live with the repository's others (test/figma-plugin-*.test.ts, vitest from the
 * root's dependencies); this runs just those, from the repository root.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const { startVitest } = await import("vitest/node");
const vitest = await startVitest("test", ["test/figma-plugin-"], { root, run: true, maxWorkers: 2 });
process.exitCode = vitest?.state.getCountOfFailedTests() ? 1 : 0;
await vitest?.close();
