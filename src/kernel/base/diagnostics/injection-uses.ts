import type { App } from "../../../core/app.ts";
import { all, one, run, tx } from "../../../core/db.ts";
import { zonedParts } from "../../../core/util.ts";

/**
 * 自动带进提示的内容，这次运行里后来用上没有。带的时候在注入的公共出口记（agent/run/context-inputs.ts），一次运行、一种注入一行，
 * 用没用上只在这次运行自己的行里改，别的运行带过同一条不受影响。
 *
 * 一条的标识是 `mem:<id>`、`src:<id>`、`page:<空间>/<路径>`、`skill:<名>`、`agent:<名>`、`case:<id>`、`lesson:<id>`。运行里打开、调用了它，或者写出来的文字引用了它，
 * 算用上；没有的算没用上。分不出一条条的整段（近况、焦点）记成一条 `block:<注入 id>`，只有回扫能说它用上没有（loops/improve/outcome-review.ts），
 * 没说之前不计入。跑完的运行才计入，满 30 天按天合起来，数据页照样能看以前的日期。
 */
type Refs = Record<string, 0 | 1 | null>;
type Row = { injection: string; refs: string };
const KEEP_DAYS = 30;

const rowsOf = async (app: App, runId: string) => (await all<Row>(app.db, "select injection, refs from injection_uses where run_id = ?", runId)).map(r => ({ injection: r.injection, refs: JSON.parse(r.refs) as Refs }));
async function save(app: App, runId: string, injection: string, refs: Refs) {
  const known = Object.values(refs).filter(v => v !== null);
  await run(app.db, "update injection_uses set refs = ?, carried = ?, used = ? where run_id = ? and injection = ?", JSON.stringify(refs), known.length, known.filter(Boolean).length, runId, injection);
}

/** 这次运行带上了一段。`refs`：里面的每一条；没给是分不出条的整段，空的是不算知识的（怎么写回答），不记。 */
export async function carryInjection(app: App, runId: string, injection: string, refs: readonly string[] | undefined) {
  if (refs && !refs.length) return;
  const added: Refs = refs ? Object.fromEntries(refs.map(ref => [ref, 0])) : { [`block:${injection}`]: null };
  const before = (await rowsOf(app, runId)).find(r => r.injection === injection);
  if (!before) await run(app.db, "insert into injection_uses(run_id, injection, day, refs, carried, used, done) values(?,?,?,'{}',0,0,0)", runId, injection, zonedParts(Date.now(), app.config.timezone).date);
  await save(app, runId, injection, { ...added, ...before?.refs });
}

/** 这次运行用上了（`used` 为 false 时是没用上）带来的哪几条；交回其中确实带过的。用上过的不会改回没用上。 */
export async function markCarried(app: App, runId: string | null, refs: readonly string[], used = true) {
  const hit = new Set<string>();
  if (!runId) return hit;
  for (const row of await rowsOf(app, runId)) {
    const own = refs.filter(ref => ref in row.refs);
    if (!own.length) continue;
    for (const ref of own) {
      hit.add(ref);
      row.refs[ref] = used || row.refs[ref] === 1 ? 1 : 0;
    }
    await save(app, runId, row.injection, row.refs);
  }
  return hit;
}

/** 运行写出来的文字：输出、发出的消息、写工具的调用。 */
export async function writtenText(app: App, runId: string) {
  return [
    (await one<{ output: string | null }>(app.db, "select output from runs where id = ?", runId))?.output ?? "",
    ...(await all<{ text: string }>(app.db, "select text from messages where run_id = ?", runId)).map(x => x.text),
    ...(await all<{ data: string }>(app.db, "select data from run_events where run_id = ? and type in ('tool-write','text')", runId)).map(x => x.data),
  ].join("\n");
}

/** 文字里有没有引用这一条：页面看 [[路径]] 和 [[空间:路径]]，别的看编号。 */
function citedIn(text: string, ref: string) {
  const id = ref.slice(ref.indexOf(":") + 1);
  if (!ref.startsWith("page:")) return text.includes(id);
  const at = id.indexOf("/"), names = [id.slice(at + 1), `${id.slice(0, at)}:${id.slice(at + 1)}`];
  return names.some(name => ["]]", "|", "#"].some(end => text.includes(`[[${name}${end}`)));
}

/** 运行跑完：引用过的算用上，这次的计入统计。技能和档案写出名字不算用，读了、调了才算。 */
export async function settleCarried(app: App, runId: string) {
  const open = (await rowsOf(app, runId)).flatMap(r => Object.keys(r.refs).filter(ref => r.refs[ref] === 0 && !/^(skill|agent):/.test(ref)));
  if (open.length) {
    const text = await writtenText(app, runId);
    await markCarried(app, runId, open.filter(ref => citedIn(text, ref)));
  }
  await run(app.db, "update injection_uses set done = 1 where run_id = ?", runId);
}

/** 这次运行带过的，按注入分开：回扫判回答时看。 */
export const carriedBy = (app: App, runId: string) => rowsOf(app, runId);

/** 按实例日期取首尾两天在内的合计；一条有结论的都没有的注入不列。 */
export async function injectionUses(app: App, from: string, to: string) {
  return new Map((await all<{ injection: string; carried: number; used: number }>(app.db,
    "select injection, sum(carried) as carried, sum(used) as used from injection_uses where day >= ? and day <= ? and done = 1 group by injection having sum(carried) > 0", from, to))
    .map(r => [r.injection, { carried: r.carried, used: r.used }]));
}

/** 每小时清一次：满 30 天的按天合成一行，没跑完的不留。 */
export async function pruneInjectionUses(app: App, at = Date.now()) {
  const before = zonedParts(at - KEEP_DAYS * 86400_000, app.config.timezone).date;
  for (const { day } of await all<{ day: string }>(app.db, "select distinct day from injection_uses where day < ? and run_id <> ''", before)) await tx(app.db, async () => {
    const totals = await all<{ injection: string; carried: number; used: number }>(app.db, "select injection, sum(carried) as carried, sum(used) as used from injection_uses where day = ? and done = 1 group by injection", day);
    await run(app.db, "delete from injection_uses where day = ?", day);
    for (const t of totals) await run(app.db, "insert into injection_uses(run_id, injection, day, refs, carried, used, done) values('',?,?,'{}',?,?,1)", t.injection, day, t.carried, t.used);
  });
}
