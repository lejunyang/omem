import type { App } from "../../../core/app.ts";

type RunNote = { text: string; delivered: () => unknown; injecting?: boolean };
const runNotes = new WeakMap<App, Map<string, RunNote[]>>();
/** Host notes share the normal steering transports without inventing a user message. */
export function queueRunSteering(app: App, runId: string, text: string, delivered: () => unknown) {
  let map = runNotes.get(app);
  if (!map) runNotes.set(app, map = new Map());
  const list = map.get(runId) ?? [];
  const note = { text, delivered };
  list.push(note);
  map.set(runId, list);
  return () => { const at = list.indexOf(note); if (at >= 0) list.splice(at, 1); if (!list.length) map.delete(runId); };
}
/** What waits for a run, for whoever hands words to it (loops/chat/steer.ts). */
export function claimRunNotes(app: App, runId: string) {
  const list = runNotes.get(app)?.get(runId);
  const notes = list?.filter(n => !n.injecting);
  if (!notes?.length) return null;
  return { text: notes.map(n => n.text).join("\n\n"), lock: (value: boolean) => { for (const n of notes) n.injecting = value; },
    commit: async () => { for (const n of notes) { const at = list!.indexOf(n); if (at >= 0) { list!.splice(at, 1); await n.delivered(); } }
      if (!list!.length) runNotes.get(app)?.delete(runId); } };
}
