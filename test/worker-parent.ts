// Vitest replaces process.exit before setupFiles run. Keep Node's exit here so a
// worker can still stop if the runner dies while a test or an RPC is pending.
if (process.send) {
  const exit = process.exit.bind(process, 1);
  if (!process.connected) exit();
  process.once("disconnect", exit);
}
