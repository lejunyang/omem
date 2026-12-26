import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";

/**
 * A case's frozen evidence (docs/v2/loops/evals.md “证据包”): the sources, memories and Wiki pages the
 * original answer cited or read, as they were when the case was collected. A re-run reads today's
 * library as of the question's time; this pack only stands in for what can no longer be read as it
 * was — a source that was removed or rewritten since, a page that changed, a memory that is gone.
 * What search finds is today's index's business: nothing here is put into its results.
 */
export type FrozenSource = {
  id: string;
  spaceId: string;
  uri: string;
  title: string;
  kind: string;
  /** sources.hash when frozen: the version this copy is. */
  hash: string;
  updatedAt: string;
  capturedAt: string;
  /** Lines the source had when frozen. */
  lines: number;
  /** cited: the original answer refers to it (the question's standard evidence); read: the run read it. */
  role: "cited" | "read";
  /** The line ranges cited or read. */
  ranges: [number, number][];
  /** The text kept: all of it (`whole`), or the parts around `ranges` of a very long source. */
  segments: { from: number; text: string }[];
  whole: boolean;
  /** Lines hidden at each original question time, including continuation lines. */
  hiddenLines?: Record<string, [number, number][]>;
  /** It had already changed between the question and the freeze: this copy is not what the answer saw. */
  changedBeforeFreeze?: boolean;
};
export type FrozenMemory = { id: string; spaceId: string; kind: string; subject: string; content: string; createdAt: string; role: "cited" | "read" };
export type FrozenPage = { id: string; spaceId: string; slug: string; title: string; summary: string; body: string; hash: string; updatedAt: string; role: "cited" | "read"; changedBeforeFreeze?: boolean };

/** Sources whose lines carry their own time (replay-view.ts cuts them line by line): appended to, never rewritten. */
const APPENDED = new Set(["chat", "conversation"]);

export type Standing = "live" | "frozen" | "gone";

export class FrozenPack {
  readonly sources = new Map<string, FrozenSource>();
  readonly memories = new Map<string, FrozenMemory>();
  readonly pages = new Map<string, FrozenPage>();
  /** Frozen copies an arm was actually given (src:/mem:/page ids). */
  readonly used = new Set<string>();

  constructor(input: { sources?: FrozenSource[]; memories?: FrozenMemory[]; pages?: FrozenPage[] } = {}) {
    for (const s of input.sources ?? []) this.sources.set(s.id, s);
    for (const m of input.memories ?? []) this.memories.set(m.id, m);
    for (const p of input.pages ?? []) this.pages.set(p.id, p);
  }

  /** A copy for one arm: the same evidence, its own account of what was used. */
  fork() {
    return new FrozenPack({ sources: [...this.sources.values()], memories: [...this.memories.values()], pages: [...this.pages.values()] });
  }

  /**
   * How a frozen source stands against today's library: `live` when today's is still what was frozen
   * (the same hash, or a chat that only grew: the as-of cut handles that), `frozen` when it is gone
   * or rewritten and the copy stands in, `gone` when there is no copy to stand in.
   */
  async sourceStanding(app: App, id: string): Promise<Standing> {
    const f = this.sources.get(id);
    const live = await one<{ kind: string; hash: string; deleted_at: string | null }>(app.db, "select kind, hash, deleted_at from sources where id = ?", id);
    if (live && !live.deleted_at && (live.hash === f?.hash || APPENDED.has(live.kind))) return "live";
    return f && f.segments.length ? "frozen" : live && !live.deleted_at ? "live" : "gone";
  }
  async pageStanding(app: App, id: string): Promise<Standing> {
    const f = this.pages.get(id);
    const live = await one<{ hash: string }>(app.db, "select hash from pages where id = ?", id);
    if (live && live.hash === f?.hash) return "live";
    return f ? "frozen" : live ? "live" : "gone";
  }
  async memoryStanding(app: App, id: string): Promise<Standing> {
    if (await one(app.db, "select 1 from memories where id = ?", id)) return "live";
    return this.memories.has(id) ? "frozen" : "gone";
  }

  /**
   * What read_source gives instead of today's source, or null when today's is to be read: the frozen
   * lines of a source that is gone or was rewritten, the frozen text of a memory that no longer exists.
   */
  async read(app: App, ref: string, from: number | undefined, to: number | undefined, canRead: (spaceId: string) => boolean | Promise<boolean>, asOf?: string): Promise<string | null> {
    const clean = ref.replace(/^src:/, "").replace(/#.*$/, "");
    if (clean.startsWith("mem:")) {
      const m = this.memories.get(clean.slice(4));
      if (!m || !await canRead(m.spaceId) || (asOf && m.createdAt > asOf) || await this.memoryStanding(app, m.id) !== "frozen") return null;
      this.used.add(`mem:${m.id}`);
      return `记忆 ${m.id} · ${m.spaceId}:${m.kind}${m.subject ? ` · ${m.subject}` : ""} · ${m.createdAt.slice(0, 10)}\n注意：这条记忆现在已经不在库里，这里是收进评测集时留下的那一份。\n引用格式：[文字](mem:${m.id})\n\n${m.content}`;
    }
    const f = this.sources.get(clean);
    if (!f || !await canRead(f.spaceId) || await this.sourceStanding(app, f.id) !== "frozen") return null;
    if (asOf && (f.capturedAt > asOf || (!APPENDED.has(f.kind) && f.updatedAt > asOf))) return null;
    const hidden = asOf ? f.hiddenLines?.[asOf] ?? [] : [];
    this.used.add(`src:${f.id}`);
    const start = Math.max(1, from ?? 1);
    const end = Math.min(to ?? start + 399, start + 399, f.lines);
    const lines: string[] = [];
    let first = 0;
    let last = 0;
    for (const seg of f.segments) {
      const segLines = seg.text.split("\n");
      for (let i = 0; i < segLines.length; i++) {
        const n = seg.from + i;
        if (n < start || n > end || hidden.some(([a, b]) => n >= a && n <= b)) continue;
        lines.push(`${String(n).padStart(5)}│${segLines[i]}`);
        first ||= n;
        last = n;
      }
    }
    const head = `材料 ${f.id} · ${f.spaceId}:${f.uri} · ${f.kind} · 共 ${f.lines} 行\n注意：这份材料在提问之后改过或已经移除，这里是收进评测集时冻结的那一份${f.changedBeforeFreeze ? "（冻结时它已经在提问之后改过一次）" : ""}。`;
    if (!lines.length) return `${head}\n冻结的副本里没有第 ${start}-${end} 行${f.whole ? "" : `（只留了当时读过和引用过的段落：${f.segments.map((s) => `L${s.from}-L${s.from + s.text.split("\n").length - 1}`).join("、")}）`}。`;
    const more = f.whole && last < f.lines ? `\n……还有 ${f.lines - last} 行，继续用 from=${last + 1}` : "";
    return `${head}\n引用格式：[${f.uri}:${first}-${last}](src:${f.id}#L${first}-L${last})\n\n${lines.join("\n")}${more}`;
  }

  /** What read_page gives instead of today's page, or null when today's is to be read. */
  async page(app: App, spaceId: string, slug: string, asOf?: string): Promise<string | null> {
    const f = this.pages.get(`${spaceId}/${slug}`);
    if (!f || (asOf && f.updatedAt > asOf) || await this.pageStanding(app, f.id) !== "frozen") return null;
    this.used.add(`page:${f.id}`);
    return `页面 ${f.id} · 更新于 ${f.updatedAt.slice(0, 10)}\n注意：这页在提问之后改过或已经不在了，这里是收进评测集时冻结的那一份${f.changedBeforeFreeze ? "（冻结时它已经在提问之后改过一次）" : ""}。\n---\n# ${f.title}\n${f.summary ? "> " + f.summary + "\n" : ""}\n${f.body}`;
  }

  /** Whether the cited material from the pack was still in the future for this turn. */
  sourceLater(id: string, from: number, to: number, asOf: string) {
    const f = this.sources.get(id);
    return !!f && (f.capturedAt > asOf || (!APPENDED.has(f.kind) && f.updatedAt > asOf)
      || !!f.hiddenLines?.[asOf]?.some(([a, b]) => a <= to && b >= from));
  }

  /** The frozen lines a reference points at (for the judge, when today's source no longer has them). */
  excerpt(id: string, from: number, to: number): string | null {
    const f = this.sources.get(id);
    if (!f) return null;
    const out: string[] = [];
    for (const seg of f.segments) {
      const segLines = seg.text.split("\n");
      for (let i = 0; i < segLines.length; i++) if (seg.from + i >= from && seg.from + i <= to) out.push(segLines[i]);
    }
    return out.length ? out.join("\n") : null;
  }
}
