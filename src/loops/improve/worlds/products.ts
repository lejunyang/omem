import { seqMap } from "../../../core/seq.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { getRun, runEvents } from "../../../kernel/agent/run/runs.ts";
import { callPreview, callList } from "../../../kernel/agent/run/run-calls.ts";
import { promptOfEvent } from "../../../kernel/agent/prompt/prompt-log.ts";
import { loadRole } from "../../../kernel/agent/run/runner.ts";
import type { TokenCounts } from "../../../kernel/agent/types.ts";
import { pageFile, resolveSlug, serializePage } from "../../../context/wiki/pages/storage.ts";
import { touched, usageOf, type Step } from "./timeline.ts";

type RunRow = { id: string; kind: string; title: string; roles: string | null };

/** The run's role a task was for: the one whose instructions went with it. */
const roleOf = (app: App, roles: string[], system: string | null) => roles.length === 1 ? roles[0]
  : roles.find(name => system?.includes(loadRole(name, app).body.trim().split("\n")[0])) ?? "";

/**
 * What the runs since `since` did and left, in one folder: `runs.json` (with every stage's result), `events.jsonl`,
 * `calls.jsonl` (each tool call; of what a search or a read gave back, the beginning), `prompts/`, `drafts/` (each
 * version of a page handed in, refused ones too), `pages/`, `memories.json`, `nominations.json`, `usage.json`, and
 * `timeline.json`, which says what happened in order and names the files above.
 */
export async function collectProducts(app: App, { since, after = 0 }: { since: string; /** The last run (rowid) that was there before: one that the frozen library has from later than `since` is not of this replay. */ after?: number }, dir: string) {
  const save = (name: string, text: string) => {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
    return name;
  };
  const data = (name: string, value: unknown) => save(name, JSON.stringify(value, null, 2));
  const rows = await all<RunRow>(app.db, "select id, kind, title, roles from runs where created_at >= ? and rowid > ? order by created_at, id", since, after);
  const steps: Step[] = [], lines = { events: [] as string[], calls: [] as string[] };
  /** Numbered as they come, so that a folder's listing reads in order. */
  const files = { prompts: 0, drafts: 0 };
  const numbered = (folder: keyof typeof files, name: string, text: string) => save(`${folder}/${String(++files[folder]).padStart(3, "0")}-${name.replace(/[^\p{L}\p{N}._-]+/gu, "-")}.md`, text);

  const runs = await seqMap(rows, async ({ id, kind, title, roles: list }) => {
    const run = await getRun(app, id), roles = (list ?? "").split("|").filter(Boolean), mine: Step[] = [];
    const add = (step: Pick<Step, "at" | "type" | "what"> & Partial<Step>) => mine.push({ run: id, kind, role: "", sources: [], pages: [], ...step });
    if (run.startedAt) add({ at: run.startedAt, type: "run", what: `开始：${title}` });
    let task: Step | undefined, tokens: TokenCounts | undefined;
    const taskAt: { at: string; role: string }[] = [];
    for (const e of await runEvents(app, id)) {
      lines.events.push(JSON.stringify({ run: id, ...e }));
      const d = e.data as { text?: string; message?: string; turn?: TokenCounts } & TokenCounts;
      if (e.type === "prompt") {
        const kept = (await promptOfEvent(app, id, e.seq))!, role = roleOf(app, roles, kept.system);
        const file = kept.message ? numbered("prompts", role || kind, `${kept.system ?? ""}\n\n<!-- 以上是角色说明，以下是任务 -->\n\n${kept.message}`) : undefined;
        add({ at: e.at, type: "task", role, what: "给了一段任务", file, ...touched(null, kept.message ?? "") });
        task = mine.at(-1);
        taskAt.push({ at: e.at, role });
      } else if (e.type === "usage" && d.turn) {
        // The run's total so far, and this turn's own (runs/run-tokens.ts).
        tokens = { input: d.input, output: d.output, cached: d.cached };
        if (task) task.tokens = d.turn;
      } else if (e.type === "error") add({ at: e.at, type: "note", what: d.message ?? "", failed: true });
      else if (e.type === "status" && d.text) add({ at: e.at, type: "note", what: d.text });
    }
    for (const [i, call] of (await callList(app, id)).entries()) {
      const role = taskAt.findLast(t => t.at <= call.at)?.role ?? "", args = call.args as { page?: string; body?: string; title?: string; summary?: string; kind?: string } | null;
      lines.calls.push(JSON.stringify({ run: id, role, ...call }));
      const page = call.name === "write_page" && args?.body
        ? numbered("drafts", args.page ?? "", serializePage({ title: args.title ?? "", summary: args.summary, kind: args.kind }, args.body)) : undefined;
      add({ at: call.at, type: "call", role, what: callPreview(call, i), ...(call.isError && { failed: true as const }), file: page, ...touched(args, call.text) });
    }
    if (run.finishedAt) add({ at: run.finishedAt, type: "run", what: `结束（${run.status}）：${title}`, ...(run.status !== "done" && { failed: true as const }) });
    steps.push(...mine);
    return { ...run, roles, ms: run.startedAt && run.finishedAt ? Date.parse(run.finishedAt) - Date.parse(run.startedAt) : null, tokens };
  });

  data("runs.json", runs);
  save("events.jsonl", lines.events.join("\n"));
  save("calls.jsonl", lines.calls.join("\n"));
  // Two things in one millisecond stay in the order they were put down in.
  data("timeline.json", steps.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)));
  data("usage.json", { runs: runs.length, ms: runs.reduce((sum, r) => sum + (r.ms ?? 0), 0), roles: usageOf(steps.filter(s => s.type === "task")) });
  for (const p of await all<{ space_id: string; slug: string }>(app.db, "select distinct space_id, slug from page_writes where at >= ? and actor = 'agent'", since)) {
    // Where the folders were put in order afterwards, it is under its new path.
    const slug = await resolveSlug(app, p.space_id, p.slug);
    if (slug) save(`pages/${p.space_id}/${slug}.md`, readFileSync(pageFile(app, p.space_id, slug), "utf8"));
  }
  data("memories.json", await all(app.db, `select id, space_id, kind, subject, content, status, valid_from, valid_to, supersedes, superseded_by, source_refs, tags, folder, created_by, created_at, updated_at, run_id
    from memories where created_at >= ? or updated_at >= ? order by created_at, id`, since, since));
  data("nominations.json", await all(app.db, "select * from distill_nominations where created_at >= ? order by created_at, id", since));
}
