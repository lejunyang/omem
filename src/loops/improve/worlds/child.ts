/** A replay's process, started by host.ts: the clock moves first, and only then is anything of omem loaded. */
import { readFileSync } from "node:fs";
import { shiftClock } from "./clock.ts";
import type { ChildJob } from "./host.ts";

const job = JSON.parse(readFileSync(process.argv[2], "utf8")) as ChildJob;
shiftClock(job.at);
const { killTree } = await import("../../../kernel/base/procs.ts");
// Whichever way it ends by itself (a crash, or nobody left to take the result), the agents it started end with it.
// Node would say why only after that.
process.on("uncaughtExceptionMonitor", (e) => console.error(e));
process.once("exit", () => killTree(process.pid));
process.once("disconnect", () => process.exit(1));
const { boot } = await import("../../../main.ts");
await (await import("./inside.ts")).runJob(job, boot);
process.send!("done");
