import { runFile, type RunRequest } from "./spawner-run.ts";

/**
 * The spawner helper (core/spawner.ts): a small resident process that starts short commands for the
 * service. fork() copies the parent's page tables, so starting a process from a multi-GB service blocks
 * its event loop for 50–120 ms each time; from here it costs about a millisecond.
 */
type Message = { op: "run"; id: number; req: RunRequest } | { op: "abort"; id: number } | { op: "ping"; n: number };

const running = new Map<number, AbortController>();
process.removeAllListeners("warning");
// The service is gone (it exited or stopped the helper): commands already started run to their end on their own.
process.on("disconnect", () => process.exit(0));
process.on("message", (m: Message) => {
  if (m.op === "abort") { running.get(m.id)?.abort(); return; }
  // The service checks that this process still answers (core/spawner.ts) when a command takes too long.
  if (m.op === "ping") { if (process.connected) process.send!({ pong: m.n }, undefined, undefined, () => {}); return; }
  const controller = new AbortController();
  running.set(m.id, controller);
  runFile(m.req, controller.signal, (result) => {
    running.delete(m.id);
    if (process.connected) process.send!({ id: m.id, ...result }, undefined, undefined, () => {});
  });
});
