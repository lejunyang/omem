/**
 * The unified proposals (src/kernel/proposals, docs/v2/restructure/proposals.md §2.7) as the web shows them:
 * the shapes the server sends, the detail address (`#/evolution?proposal=<kind:id>&ask=<askId>&version=<version>`),
 * how a record's state and deadline read, its diff as ChangeBlocks files, and the work page's merge of
 * `/api/work`'s `pending` with the proposals waiting for this person, one row and one count per
 * `ProposalRef(kind,id)`. Nothing here talks to the server by itself: loaders take the request function.
 * What a person may do with a record is the server's `actions`; nothing here guesses it from a role.
 */
import type { ChangeBlock, ChangeFile } from "../../../ui/diff/ChangeBlocks.vue";
import { diffLines } from "../../../lib/diff.js";

export type Level = { level: "personal"; userId: string; spaceId: string } | { level: "space"; spaceId: string } | { level: "library" };
export type ProposalRef = { kind: string; id: string };
export type ProposalState = "draft" | "pending" | "processing" | "applied" | "rejected" | "expired" | "withdrawn";
export type ProposalAction = "adopt" | "reject" | "withdraw" | "undo";
export type Proposal = {
  ref: ProposalRef; from: Level; to: Level | null; title: string; change: unknown;
  origin: { type: "human" | "agent" | "host"; userId: string | null; runId: string | null };
  evidence: { refs: string[]; usage?: { runs: number; days: number }; published?: { ref: string; version: string; text: string }[] };
  state: ProposalState; nativeState: string; version: string; decision: unknown;
  decided: { by: string; at: string } | null; expiresAt: string | null; undoUntil: string | null; resultRefs: string[]; createdAt: string;
};
export type ProposalDetail = {
  proposal: Proposal; diff: { label: string; before: string | null; after: string | null }[];
  /** What it takes from in the proposer's own space: listed for them; others learn only that a private chat is among it (src/kernel/proposals/origins.ts). */
  origins?: { items?: { ref: string; title: string; private: boolean; chat: boolean }[]; privateChat: boolean };
  actions: ProposalAction[]; originView: unknown; review?: { askId: string; version: string };
};
export type ProposalPage = { entries: Proposal[]; next: string | null };
/** `GET /api/proposal-kinds`: the enabled kinds, their labels and the levels they promote between. */
/** `librarySpace`: its 全库 is the shared space `members.librarySpace`, not the skills' own library. */
export type ProposalKindInfo = { id: string; label: string; promotions: { from: Level["level"]; to: Level["level"] }[]; librarySpace: boolean; actions: string[] };
type Get = <T>(path: string) => Promise<T>;

/**
 * The 进化 page's own history (src/loops/improve/proposals/history.ts): the change records the 变化记录 tab
 * already shows, in the unified shape. It repeats records other kinds list (a profile proposal, a skill
 * share), so proposal lists leave it out.
 */
export const HISTORY_KIND = "improve.history";
/** Decided by someone else after a choice in the page: adopt or reject. */
export const DECIDES: ProposalAction[] = ["adopt", "reject"];

export const refKey = (r: ProposalRef) => `${r.kind}:${r.id}`;
/** `<kind>:<id>` from the address; the kind never holds a colon, the id may. */
export function parseProposalParam(v: unknown): ProposalRef | null {
  if (typeof v !== "string") return null;
  const at = v.indexOf(":");
  if (at <= 0 || at === v.length - 1) return null;
  return { kind: v.slice(0, at), id: v.slice(at + 1) };
}
/** What a link carries: the record, and from a notice or an old card the question and the version it was about. */
export type Credentials = { ask?: string; version?: string };
export function proposalQuery(r: ProposalRef, c: Credentials = {}): Record<string, string> {
  return { proposal: refKey(r), ...(c.ask ? { ask: c.ask } : {}), ...(c.version ? { version: c.version } : {}) };
}
/** The unified detail as an address, each parameter encoded on its own (the server's `proposalDetailLink` writes the same). */
export function proposalHref(r: ProposalRef, c: Credentials = {}): string {
  return `#/evolution?${Object.entries(proposalQuery(r, c)).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")}`;
}
export function detailPath(r: ProposalRef, c: Credentials = {}): string {
  const q = new URLSearchParams({ ...(c.ask ? { ask: c.ask } : {}), ...(c.version ? { version: c.version } : {}) }).toString();
  return `/api/proposals/${encodeURIComponent(r.kind)}/${encodeURIComponent(r.id)}${q ? `?${q}` : ""}`;
}

export const STATE: Record<ProposalState, { text: string; tone: "" | "ok" | "warn" | "accent" | "danger" }> = {
  draft: { text: "草稿", tone: "" }, pending: { text: "等决定", tone: "accent" }, processing: { text: "处理中", tone: "accent" },
  applied: { text: "已采纳", tone: "ok" }, rejected: { text: "没采纳", tone: "" }, expired: { text: "已过期", tone: "" }, withdrawn: { text: "已撤回", tone: "" },
};
export const ACTION: Record<ProposalAction, string> = { adopt: "采纳", reject: "不采纳", withdraw: "撤回", undo: "撤销采纳" };
export const open = (s: ProposalState) => s === "draft" || s === "pending" || s === "processing";

/** Where a record comes from or goes, in words: 个人 / 空间「项目 A」 / 全库. */
export function levelText(l: Level | null, spaceName: (id: string) => string): string {
  if (!l) return "还没选落点";
  if (l.level === "personal") return "个人";
  if (l.level === "space") return `空间「${spaceName(l.spaceId)}」`;
  return "全库";
}
/** From where to where; a record within one space (an item update) names it once. */
export function routeText(p: Pick<Proposal, "from" | "to">, spaceName: (id: string) => string): string {
  const from = levelText(p.from, spaceName), to = levelText(p.to, spaceName);
  return from === to ? to : `${from} → ${to}`;
}
/** Who put it forward, without names the page has no right to: 你提的 / 你的助手提的 / 宿主发现 / 别人提的. */
export function originText(p: Proposal, me: string | undefined): string {
  if (p.origin.type === "host") return p.origin.userId === me ? "宿主替你发现的" : "宿主发现的";
  if (!p.origin.userId) return "提议人未记录";
  if (p.origin.userId === me) return p.origin.type === "agent" ? "你的助手提的" : "你提的";
  return p.origin.type === "agent" ? "别人的助手提的" : "别人提的";
}

const DAY = 86_400_000;
/**
 * The deadline that matters now: when an open one lapses; until when an adopted one can be undone, only
 * for someone the server offers `undo` (`undo`), since nobody else can.
 */
export function deadline(p: Pick<Proposal, "state" | "expiresAt" | "undoUntil">, now = Date.now(), undo = false): { text: string; tone: "" | "warn" } | null {
  if (open(p.state) && p.expiresAt) {
    const left = Date.parse(p.expiresAt) - now;
    if (left <= 0) return { text: "已过期限，等宿主收起", tone: "warn" };
    const days = Math.floor(left / DAY);
    return { text: days ? `${days} 天后过期` : "今天过期", tone: days <= 2 ? "warn" : "" };
  }
  if (p.state === "applied" && p.undoUntil && undo) {
    const left = Date.parse(p.undoUntil) - now;
    if (left <= 0) return null;
    const days = Math.floor(left / DAY);
    return { text: days ? `还能撤销 ${days} 天` : "今天内还能撤销", tone: "" };
  }
  return null;
}

/** Paragraphs compared as lines: a line break inside a paragraph rides along as this. */
const SEP = String.fromCharCode(0x2028);
const looksStructured = (s: string) => /^\s*[[{]/.test(s);
/** A pretty-printed JSON text when it is one (a settings change), else the text as it is. */
function readable(s: string): string {
  if (!looksStructured(s)) return s;
  try { return JSON.stringify(JSON.parse(s), null, 2); } catch { return s; }
}
function blocksOf(before: string, after: string, structured: boolean): ChangeBlock[] {
  const split = (s: string) => (!s ? [] : structured ? s.split("\n") : s.split(/\n{2,}/).map((p) => p.split("\n").join(SEP)));
  const a = split(before), b = split(after);
  const text = (t: string) => t.split(SEP).join("\n");
  // One side empty, or both very long (diffLines is quadratic): what went, then what came.
  if (!a.length || !b.length || a.length * b.length > 400_000)
    return [...a.map((t) => ({ kind: "del" as const, text: text(t) })), ...b.map((t) => ({ kind: "add" as const, text: text(t) }))];
  return diffLines(a.join("\n"), b.join("\n")).map((l) => ({ kind: l.op === "=" ? "same" as const : l.op === "-" ? "del" as const : "add" as const, text: text(l.text) }));
}
/** The server's minimal diff (`{label,before,after}[]`) as ChangeBlocks files: Markdown by paragraphs, JSON settings by lines. */
export function diffFiles(diff: ProposalDetail["diff"]): ChangeFile[] {
  return diff.map((d, i) => {
    const structured = looksStructured(d.before ?? "") || looksStructured(d.after ?? "");
    const before = d.before === null ? "" : structured ? readable(d.before) : d.before.trim();
    const after = d.after === null ? "" : structured ? readable(d.after) : d.after.trim();
    const blocks = before === after ? (after ? blocksOf(after, after, structured) : []) : blocksOf(before, after, structured);
    const counts = { removed: blocks.filter((b) => b.kind === "del").length, added: blocks.filter((b) => b.kind === "add").length, rewrite: 0 };
    const status: ChangeFile["status"] = d.before === null ? "added" : d.after === null ? "removed" : "changed";
    return { path: `${i}:${d.label}`, name: d.label, status, format: structured ? "text" : "md", counts, blocks };
  });
}

/** Kinds once per page load; a kind turned off meanwhile still reads by its id. */
let kinds: Promise<ProposalKindInfo[]> | null = null;
export function loadKinds(get: Get): Promise<ProposalKindInfo[]> {
  kinds ??= get<ProposalKindInfo[]>("/api/proposal-kinds").catch((e) => { kinds = null; throw e; });
  return kinds;
}

/**
 * `GET /api/proposals/library`: whether the library (全库) is set for the kinds other than skills, and
 * which shared space it is (`members.librarySpace`). Read each time a page needs it: the setting can change.
 */
export type LibraryInfo = { configured: false } | { configured: true; spaceId: string; name: string };
export const loadLibrary = (get: Get): Promise<LibraryInfo> => get<LibraryInfo>("/api/proposals/library");
/** Whether a kind takes records from this level to the shared library space (only team spaces do: 空间 → 全库). */
export const promotesToLibrary = (kind: ProposalKindInfo | undefined, from: Level["level"]) =>
  !!kind?.librarySpace && kind.promotions.some((x) => x.from === from && x.to === "library");
export const kindLabel = (list: ProposalKindInfo[] | null | undefined, id: string) => list?.find((k) => k.id === id)?.label ?? id;

/** The question a record's detail names: its review, or an original-table kind's own card (originView.askId). */
export function detailAsk(d: Pick<ProposalDetail, "review" | "originView">): string | null {
  const own = d.originView && typeof d.originView === "object" ? (d.originView as { askId?: unknown }).askId : null;
  return d.review?.askId ?? (typeof own === "string" ? own : null);
}

/** One open record waiting for this person's decision, as the work page lists it. */
export type WaitingProposal = { ref: ProposalRef; title: string; label: string; createdAt: string; version: string; askId: string | null; expiresAt: string | null };
/** How many open records are read in full (their detail carries the actions) for the work page. */
export const WAITING_MAX = 30;

/**
 * Open records this person can see, each with its detail (server-computed actions, the question it is
 * bound to). The newest `max` of the first page; the history kind is left out.
 */
export async function loadOpenDetails(get: Get, max = WAITING_MAX): Promise<{ proposal: Proposal; detail: ProposalDetail }[]> {
  const page = await get<ProposalPage>("/api/proposals?state=pending&limit=50");
  const list = page.entries.filter((p) => p.ref.kind !== HISTORY_KIND).slice(0, max);
  const read = await Promise.all(list.map((p) => get<ProposalDetail>(detailPath(p.ref)).catch(() => null)));
  return read.flatMap((detail, i) => (detail ? [{ proposal: list[i], detail }] : []));
}
/** What waits for this person's decision now: the open records whose detail offers adopt or reject. */
export async function loadWaitingProposals(get: Get, max = WAITING_MAX): Promise<WaitingProposal[]> {
  const [all, known] = await Promise.all([loadOpenDetails(get, max), loadKinds(get).catch(() => [])]);
  return all.filter(({ detail }) => detail.actions.some((a) => DECIDES.includes(a))).map(({ proposal: p, detail }) => ({
    ref: p.ref, title: p.title, label: kindLabel(known, p.ref.kind), createdAt: p.createdAt, version: detail.proposal.version,
    askId: detailAsk(detail), expiresAt: p.expiresAt,
  }));
}
/** The open record a question stands for (a notice's `#/ui/<askId>` for a kernel-table kind), with the version it is at. */
export async function findProposalByAsk(get: Get, askId: string): Promise<{ ref: ProposalRef; version: string } | null> {
  const hit = (await loadOpenDetails(get)).find(({ detail }) => detailAsk(detail) === askId);
  return hit ? { ref: hit.proposal.ref, version: hit.detail.proposal.version } : null;
}

/** `/api/work`'s `pending` rows (src/context/items/pending.ts `PendingAction`), as far as the merge reads them. */
export type PendingRow = { id: string; via: string; label: string; title: string; href: string; createdAt: string; askId?: string; lineTitle?: string; proposal?: ProposalRef; count?: number };
/** A row of 在别的页面等你确认: a proposal opens the unified detail; anything else keeps the page it names. */
export type ElsewhereRow = { key: string; title: string; label: string; href: string; createdAt: string; lineTitle?: string; proposal?: ProposalRef };
/** Pending rows that sum up a kind the merge lists one by one (the owner's profile proposals, src/context/items/pending.ts). */
const SUMS: Record<string, string> = { profile: "profile.change" };
/** The pending rows shown under 在别的页面等你确认 when they stand alone (not a question, a stage or a change). */
export const ELSEWHERE_VIA = ["metric", "profile", "skill", "item-update"];

/**
 * The work page's 需要你处理, merged once by `ProposalRef(kind,id)`: a pending row naming a proposal (an
 * item update), a question bound to one (a skill share card, a kernel proposal's card) and the open
 * records the server offers a decision on are one row, opening the unified detail. `asks` are the
 * questions that moved into that row (the question list leaves them out); `total` counts every other
 * pending row once and each proposal once.
 */
export function mergeWaiting(pending: PendingRow[], proposals: WaitingProposal[]): { elsewhere: ElsewhereRow[]; asks: Set<string>; total: number } {
  const byAsk = new Map(proposals.flatMap((p) => (p.askId ? [[p.askId, p] as const] : [])));
  const byKey = new Map(proposals.map((p) => [refKey(p.ref), p]));
  const rows = new Map<string, ElsewhereRow>();
  const moved = new Set<string>();
  const others: ElsewhereRow[] = [];
  let alone = 0;
  const row = (ref: ProposalRef, from: { title: string; label: string; createdAt: string; lineTitle?: string }): ElsewhereRow =>
    ({ key: refKey(ref), title: from.title, label: from.label, createdAt: from.createdAt, href: proposalHref(ref), proposal: ref, ...(from.lineTitle ? { lineTitle: from.lineTitle } : {}) });
  for (const p of pending) {
    const asked = p.askId ? byAsk.get(p.askId) : undefined;
    const ref = p.proposal ?? asked?.ref;
    if (ref) {
      if (asked && p.askId) moved.add(p.askId);
      const key = refKey(ref);
      if (!rows.has(key)) rows.set(key, row(ref, { ...(byKey.get(key) ?? p), lineTitle: p.lineTitle }));
      continue;
    }
    if (SUMS[p.via] && proposals.some((x) => x.ref.kind === SUMS[p.via])) continue;
    alone++;
    if (ELSEWHERE_VIA.includes(p.via)) others.push({ key: p.id, title: p.title, label: p.label, href: p.href, createdAt: p.createdAt, ...(p.lineTitle ? { lineTitle: p.lineTitle } : {}) });
  }
  for (const p of proposals) if (!rows.has(refKey(p.ref))) rows.set(refKey(p.ref), row(p.ref, p));
  const elsewhere = [...rows.values(), ...others].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.key.localeCompare(b.key));
  return { elsewhere, asks: moved, total: alone + rows.size };
}
