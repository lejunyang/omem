import type { App } from "../../../core/app.ts";
import { HttpError, sha256 } from "../../../core/util.ts";
import { runAudience } from "../../../kernel/identity/permissions.ts";
import { hostAccount, requireHostAccount } from "../../../kernel/identity/space-jobs.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { compareProposals, decodeProposalCursor, encodeProposalCursor } from "../../../kernel/proposals/repository.ts";
import type { Proposal, ProposalCaller, ProposalKind, ProposalQuery, ProposalState } from "../../../kernel/proposals/types.ts";
import { commandProposalHistory, type CommandProposalHistory } from "../command-learning.ts";
import { evolutionDetail, listEvolution, type EvolutionEntry } from "../evolution.ts";

const kindId = "improve.history";
const states: Record<EvolutionEntry["state"], ProposalState> = {
  pending: "pending", applied: "applied", undone: "withdrawn", "auto-undone": "withdrawn",
  expired: "expired", rejected: "rejected", superseded: "withdrawn",
};
const commandStates: Record<CommandProposalHistory["state"], ProposalState> = {
  asked: "expired", running: "expired", declined: "rejected", text: "expired",
};
function base(id: string, title: string, change: unknown, state: ProposalState, nativeState: string, createdAt: string, runs: string[]): Proposal {
  return { ref: { kind: kindId, id }, from: { level: "library" }, to: { level: "library" }, title, change,
    origin: { type: "host", userId: null, runId: runs[0] ?? null }, evidence: { refs: runs.map(id => `run:${id}`) },
    state, nativeState, version: sha256(JSON.stringify([id, change, state, nativeState, createdAt])),
    decision: null, decided: null, expiresAt: null, undoUntil: null, resultRefs: [], createdAt };
}
function evolution(entry: EvolutionEntry): Proposal {
  return base(entry.id, entry.effect, { ...entry, actions: [], revise: false }, states[entry.state], entry.state, entry.at, entry.runs);
}
function command(row: CommandProposalHistory): Proposal {
  return base(`command:${row.id}`, `命令学习：${row.plugin}`, row, commandStates[row.state], row.state, row.created_at, row.run_id ? [row.run_id] : []);
}
async function authorize(app: App, caller: ProposalCaller) { await requireHostAccount(app, caller.userId); }
function enabled() { return moduleEnabled("improve"); }
async function list(app: App, query: ProposalQuery, caller: ProposalCaller) {
  // The list is read across every kind: for anyone but the host account this kind has nothing to show, and
  // must not fail the other kinds' entries. Reading one entry by id still refuses (read below).
  if ((await hostAccount(app)).userId !== caller.userId) return { entries: [], next: null };
  if (!enabled() || query.kind !== undefined && query.kind !== kindId || query.space !== undefined) return { entries: [], next: null };
  const cursor = query.cursor === undefined ? null : decodeProposalCursor(query.cursor);
  // Evolution already bounds each historical source. Its readers keep the original visibility and links.
  const history = (await listEvolution(app, { days: 0 })).entries.map(evolution);
  const before = cursor ? { at: cursor.createdAt, id: cursor.kind < kindId ? "" : cursor.kind > kindId ? "\uffff"
    : cursor.id.startsWith("command:") ? cursor.id.slice("command:".length) : cursor.id < "command:" ? "" : "\uffff" } : undefined;
  const commands = query.state !== undefined && !["expired", "rejected"].includes(query.state) ? []
    : (await commandProposalHistory(app, await runAudience(app, caller.userId), { before, limit: 201,
      state: query.state === "rejected" ? "declined" : undefined, excludeDeclined: query.state === "expired" })).map(command);
  const entries = [...history, ...commands].filter(entry => (query.state === undefined || entry.state === query.state)
    && (!cursor || entry.createdAt < cursor.createdAt || entry.createdAt === cursor.createdAt
      && (kindId > cursor.kind || kindId === cursor.kind && entry.ref.id > cursor.id))).sort(compareProposals);
  return { entries: entries.slice(0, query.limit), next: entries.length > query.limit ? encodeProposalCursor(entries[query.limit - 1]) : null };
}

/** Export only. Historical records never acquire the original source's write capabilities. */
export const historyProposalKind: ProposalKind = {
  id: kindId, label: "进化历史", list,
  async read(app, id, caller) {
    await authorize(app, caller);
    if (!enabled()) throw new HttpError(404, "进化历史已关闭");
    if (id.startsWith("command:")) {
      const [row] = await commandProposalHistory(app, await runAudience(app, caller.userId), { id: id.slice("command:".length), limit: 1 });
      if (!row) throw new HttpError(404, "没有这条命令历史");
      return { proposal: command(row), diff: [], actions: [], originView: { ...row, actions: [] } };
    }
    const detail = await evolutionDetail(app, id);
    return { proposal: evolution(detail.entry), diff: [], actions: [],
      originView: { ...detail, entry: { ...detail.entry, actions: [], revise: false } } };
  },
  decision: () => null,
  async validate() { throw new HttpError(409, "历史记录只读，不能决定或恢复旧提议"); },
  async preview() { return []; },
  summary: entry => ({ text: entry.title, link: entry.ref.id.startsWith("command:") ? null
    : `#/evolution?change=${encodeURIComponent(entry.ref.id)}` }),
};
