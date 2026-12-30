import type { App } from "../../../core/app.ts";
import { extensions } from "../../modules/extension-points.ts";
import type { ToolContext } from "../../tools/context.ts";
import { hasCompaction, takeCompaction } from "../runs/source-receipts.ts";
import type { PreparedRun } from "../run/runner.ts";
import type { TurnLead } from "./leads.ts";

export type Restore =
  | { at: "handover"; note: string }
  | { at: "history"; text: string; time: string | null }
  | { at: "turn"; thread: string; fresh: boolean; text: string }
  | { at: "tool"; before: number };
export type Restored = { leads: TurnLead[]; unsafe?: boolean };
declare module "../../modules/extension-points.ts" {
  interface ExtensionPoints {
    recoverEvidence: (ctx: ToolContext, request: Restore) => Promise<Restored>;
  }
}

async function recover(ctx: ToolContext, request: Restore) {
  const [provider] = extensions("recoverEvidence");
  if (!provider) return { leads: [], unsafe: request.at === "history" || request.at === "handover" && request.note.includes("src:") };
  return provider(ctx, request);
}

const unavailable = "交接里的依据无法重新核实。按当前任务重新查证，先核对上一步是否已经生效，不重复执行。";
const block = (leads: TurnLead[]) => leads.length
  ? "\n\n前面查过的依据。沿用前请用 read_source 重读适用条件和例外。\n" + leads.map(l => "- " + l.text).join("\n") : "";

/** Check prior assistant messages before shortening them. A citation after the cutoff can invalidate the whole reply. */
export async function safeBackground(app: App, token: string | undefined, text: string, time: string | null) {
  if (token === undefined || !text.includes("src:")) return text;
  const skipped = "（旧依据无法核对，沿用前请重新查证。）";
  try {
    const ctx = await (await import("../../tools/tokens.ts")).toolContextForToken(app, token);
    if (!ctx?.runId) return skipped;
    return (await recover(ctx, { at: "history", text, time })).unsafe ? skipped : text;
  } catch { return skipped; }
}

/** Both retrying the same backend and passing to another one receive the checked handover. */
export async function checkedHandover(app: App | undefined, token: string | undefined, note: string) {
  if (!app || !token) return note;
  try {
    const ctx = await (await import("../../tools/tokens.ts")).toolContextForToken(app, token);
    if (!ctx?.runId) return note.includes("src:") ? unavailable : note;
    const { leads, unsafe } = await recover(ctx, { at: "handover", note });
    return (unsafe ? unavailable : note) + block(leads);
  } catch { return unavailable; }
}

/** Only append to prose responses. Structured outputs and further occurrences of the same event stay unchanged. */
export async function afterCompaction(ctx: ToolContext, name: string) {
  if (!ctx.runId || !["search", "read_page", "list_sources"].includes(name)) return "";
  const before = takeCompaction(ctx.app, ctx.runId);
  if (!before) return "";
  try { return block((await recover(ctx, { at: "tool", before })).leads); }
  catch { return ""; }
}

/** Called when actually constructing the message, including a fresh retry after a broken live session. */
export async function resumedLeads(app: App, runId: string, prep: PreparedRun, thread: string,
  fresh: boolean, text: string, other: TurnLead[]) {
  if (!fresh && !hasCompaction(app)) return other;
  const { opening } = app.config.search, limit = fresh ? opening.first : opening.later;
  if (!opening.enabled || !limit || !prep.token || !prep.recall || !prep.tools.has("read_source")) return other;
  try {
    const ctx = await (await import("../../tools/tokens.ts")).toolContextForToken(app, prep.token);
    if (ctx?.runId !== runId) return other;
    const { leads } = await recover(ctx, { at: "turn", thread, fresh, text });
    if (!leads.length) return other;
    const seen = new Set(leads.map(l => l.ref));
    return [...leads, ...other.filter(l => !seen.has(l.ref))].slice(0, limit);
  } catch { return other; }
}
