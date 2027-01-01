import type { App } from "../../../core/app.ts";
import { git } from "../../../core/git.ts";
import { seqFlatMap } from "../../../core/seq.ts";
import { sourceText } from "../../../context/sources/store.ts";
import { readableSourceIds } from "../../../kernel/identity/visibility.ts";
import type { Run } from "../../../kernel/agent/run/runs.ts";
import { codeDesigns } from "../extension-points.ts";
import type { CodeNote } from "../code-steer.ts";
import { fileAt, isTaskWork, listTasks, taskLabel, WORKTREE } from "../tasks/code-tasks.ts";
import type { WorktreeRef } from "../branch/worktree-index.ts";
import { findFile, type FileChange } from "./changes.ts";

/**
 * Where a reason in a tour may come from. The biggest risk of explaining code after the fact is a
 * reason that only sounds right, so the host gathers what was actually said, numbers it, and checks
 * every quotation word for word: `record` was said by people or written beside the code, `self` is the
 * coder's own account, and what cannot be found becomes a guess, whatever the tour's writer called it.
 */
export type Evidence = { id: string; label: string; text: string; by: "record" | "self" };
/** One repository's stretch of the change; `to` is WORKTREE while something in it is not committed. */
export type Stretch = { space: string; dir: string; from: string; to: string };

export async function collectEvidence(app: App, root: Run, rounds: Run[], repos: Stretch[]): Promise<Evidence[]> {
  const out: Evidence[] = [];
  const add = (label: string, text: unknown, by: Evidence["by"] = "record") => {
    const body = typeof text === "string" ? text.trim() : "";
    if (body) out.push({ id: `E${out.length + 1}`, label, text: body, by });
  };
  const branch = !!(root.input as { branches?: unknown }).branches;
  add(branch ? "需求与评审要求" : "交办时的任务", root.input.task);
  for (const r of rounds) {
    const n = Number(r.input.round ?? 1);
    if (r.id !== root.id && r.input.task !== root.input.task) add(`第 ${n} 轮的任务`, r.input.task);
    add(`第 ${n} 轮开始前的补充`, r.input.roundNotes);
    for (const note of (r.output.notes ?? []) as CodeNote[]) add(`第 ${n} 轮中途的补充${note.by === "supervisor" ? "（助手）" : ""}`, note.text);
  }
  // A change description is the coder's own, written after the code; a design was there before it.
  const derived = (await codeDesigns().detail(app, root.id))?.origin === "derived";
  add(derived ? "变更说明" : "方案", await codeDesigns().designReviewText(app, root.id), derived ? "self" : "record");
  if (await isTaskWork(app, root.id)) for (const t of await listTasks(app, root.id)) {
    const label = taskLabel(t.seq);
    // The coder splits the work itself; what the owner or a review asked for was said by someone else.
    add(`${label} 要做什么`, [t.title, t.doneWhen, t.origin.note].filter(Boolean).join("\n"), t.kind === "build" ? "self" : "record");
    add(`${label} 本人的决定`, t.answer);
    add(`${label} 编码时记下的原因`, t.notes.filter((x) => x.kind === "reason").map((x) => x.text).join("\n"), "self");
    add(`${label} 编码 Agent 的说明`, t.notes.filter((x) => x.kind === "coder").map((x) => x.text).join("\n"), "self");
  }
  // A branch review's “summary” is the host's own list of commits.
  if (!branch) for (const r of rounds) add(`第 ${Number(r.input.round ?? 1)} 轮编码 Agent 的说明`, r.output.coderSummary, "self");
  for (const repo of repos) {
    const log = git(repo.dir, ["log", "--no-color", "--no-merges", "-n", "200", "--format=%h%x1f%B%x1e", `${repo.from}..${repo.to === WORKTREE ? "HEAD" : repo.to}`]);
    for (const entry of log.ok ? log.stdout.split("\x1e") : []) {
      const [sha, body] = entry.trim().split("\x1f");
      if (body) add(`${repos.length > 1 ? `${repo.space} ` : ""}提交 ${sha}`, body);
    }
  }
  return out;
}

/** As compared: without spaces and line breaks, one kind of quotation mark. */
const plain = (s: string) => s.normalize("NFKC").replace(/["'“”‘’「」『』`]/g, '"').replace(/\s+/g, "");
const PROSE = /\.(md|mdx|txt|rst|adoc)$|(^|\/)(docs?|tests?|__tests__|spec)\/|[._-](test|spec)\.[a-z]+$|_test\.[a-z]+$/i;
/** What a source file says in its comments; a document or a test speaks for itself. */
export function spoken(path: string, text: string): string {
  if (PROSE.test(path)) return text;
  let block = false;
  return text.split("\n").map((line) => {
    if (block) {
      block = !/\*\/|-->|"""/.test(line);
      return line.replace(/^\s*\*+\s?/, "").replace(/\*\/.*$|-->.*$/, "");
    }
    const m = /(^|[\s;{},(>])(\/\/|\/\*+|<!--|--|#|""")(?!\{)(.*)$/.exec(line);
    if (!m) return "";
    block = ["/*", "<!", '""'].some((s) => m[2].startsWith(s)) && !/\*\/|-->|"""/.test(m[3]);
    return m[3].replace(/\*\/.*$|-->.*$/, "");
  }).join("\n");
}

export type Quoted = { ok: true; by: Evidence["by"]; label: string; ref: string } | { ok: false; why: string };
/** Finds a quotation where it says it is from: `E3`, `src:<材料 id>`, or a file of the change. */
export async function checkQuote(app: App, userId: string, m: { evidence: Evidence[]; files: FileChange[]; repos: Stretch[]; worktrees: WorktreeRef[] }, ref: string, quote: string): Promise<Quoted> {
  const want = plain(quote);
  if (want.length < 4) return { ok: false, why: "引文太短，核对不出来" };
  const name = ref.trim();
  const e = m.evidence.find((x) => x.id === name);
  if (e) return plain(e.text).includes(want) ? { ok: true, by: e.by, label: e.label, ref: e.id } : { ok: false, why: `${e.id} 里没有这句话` };
  const source = /^src:([A-Za-z0-9_-]+)/.exec(name)?.[1];
  if (source) {
    if (!(await readableSourceIds(app, userId, [source])).has(source)) return { ok: false, why: `找不到材料 ${name}` };
    return plain(await sourceText(app, source)).includes(want) ? { ok: true, by: "record", label: "材料", ref: name } : { ok: false, why: `${name} 里没有这句话` };
  }
  const path = name.replace(/^file:/, "").replace(/:\d+(-\d+)?$/, "");
  const at = findFile(m.files, path) ?? m.repos.map((r) => ({ space: r.space, path: path.startsWith(`${r.space}/`) ? path.slice(r.space.length + 1) : path }))[0];
  const repo = at && m.repos.find((r) => r.space === at.space);
  const file = repo && await fileAt(app, m.worktrees, repo.space, at!.path, repo.to).catch(() => null);
  if (!file) return { ok: false, why: `没有出处 ${name}：写 E 编号、src: 引用或仓库里的文件` };
  const text = file.toString("utf8");
  if (plain(spoken(at!.path, text)).includes(want)) return { ok: true, by: "record", label: PROSE.test(at!.path) ? at!.path : `${at!.path} 的注释`, ref: `file:${path}` };
  return { ok: false, why: plain(text).includes(want) ? `${path} 里的这句是代码，不是说明` : `${path} 里没有这句话` };
}

/** What the “精简” check found and was not turned down: the tour puts it beside the code it is about. */
export async function simplifyFindings(app: App, rounds: string[]) {
  const { roundFindings } = await import("../review/review.ts");
  const { getRun } = await import("../../../kernel/agent/run/runs.ts");
  const all = await seqFlatMap(rounds, async (id) => roundFindings(app, id, Number((await getRun(app, id)).input.round ?? 1)));
  return all.filter((f) => f.check_name.startsWith("review-simplify") && !["rejected", "merged"].includes(f.state));
}
