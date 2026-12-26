import { searchFunnel, searchMissSummary } from "./search-funnel.ts";
import { dayAdd, normalizeFilters, visibleRunIds } from "./counting.ts";
import { accessibleSpaces } from "../../core/users.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { runAudience } from "../../kernel/identity/permissions.ts";
import { appendDigestParts } from "./slots.ts";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { notifyHost } from "../../kernel/asks/notify.ts";
import { json, localStamp, now, truncate } from "../../core/util.ts";
import { KIND_LABELS, LEAD_OUTCOMES, type NominationKind } from "../../context/wiki/distill.ts";

/**
 * 学到了什么 (schedule `learning-digest`, every morning): one notification to the owner on how omem itself
 * changed since the last one — what the sweep and its backfill nominated and the writers made of it, the
 * skills, rules and profiles that were changed (each still has its own notice and 撤回 on 进化), memories
 * and Wiki pages written or replaced, cases collected for evaluation, and what waits for the owner.
 * Counts for everything, a few lines of what matters most, and the page that lists the rest. Nothing is
 * sent when nothing changed. The host only counts and lists; it judges nothing.
 */

const KEY = "learning_digest_at";
const SHOW = 6;

const enc = (s: string) => s.split("/").map(encodeURIComponent).join("/");
const line = (s: string, n = 70) => truncate(s.replace(/\s+/g, " ").trim(), n);
const more = (n: number, shown: number, link: string) => (n > shown ? `\n- …还有 ${n - shown} 条，[看全部](${link})` : "");

/** Where a written nomination's result opens (as on the data page, insights.ts). */
function resultLink(out: string) {
  if (out.startsWith("page:")) return `#/wiki/${enc(out.slice(5))}`;
  if (out.startsWith("mem:")) return "#/memory";
  if (out.startsWith("src:")) return `#/sources/${encodeURIComponent(out.slice(4))}`;
  if (out.startsWith("skill:")) return `#/agents?tab=skills&name=${encodeURIComponent(out.slice(6))}`;
  return "#/insights?tab=omem";
}

type Located = { space_id: string; origin_space?: string | null };
type Count<K extends string> = Located & { kind: K; n: number };

function totals<K extends string>(entries: Count<K>[]) {
  const values = new Map<K, number>();
  for (const { kind, n } of entries) values.set(kind, (values.get(kind) ?? 0) + n);
  return [...values].map(([kind, n]) => ({ kind, n })).sort((a, b) => b.n - a.n);
}

export type LearningDigest = { title: string; body: string; counts: Record<string, number> } | null;

export async function learningDigest(app: App, since: string, until = now()): Promise<LearningDigest> {
  const between = [since, until] as const;
  const builtin: { id: string; text: string }[] = [];
  const add = (id: string, text: string) => builtin.push({ id, text });
  const counts: Record<string, number> = {};

  const { userId } = await hostAccount(app);
  const spaces = await accessibleSpaces(app, userId);
  const allowed = spaces && new Set(spaces);
  const readable = (r: Located) => !allowed || allowed.has(r.space_id) && (!r.origin_space || allowed.has(r.origin_space));
  const audience = await runAudience(app, userId);

  // Calendar yesterday in the configured timezone, independent of when the previous digest ran.
  const today = localStamp(until, app.config.timezone).slice(0, 10);
  const yesterday = dayAdd(today, -1);
  const period = normalizeFilters(app, { from: yesterday, to: yesterday });
  const checked = { n: 0, asks: 0, nominated: 0, gaps: 0 };
  // 受限查看者还要按原问答查范围。ref_id 指原问答，run_id 是后续核查任务。
  const missLeads = await all<Located & typeof checked & { source_run: string }>(app.db, `select space_id,
    case when ?=1 then ref_id else '' end source_run, count(*) n,
    coalesce(sum(coalesce(json_extract(miss,'$.asksAdded'),0)>0),0) asks,
    coalesce(sum(outcome='nominated'),0) nominated,coalesce(sum(outcome='nothing'),0) gaps
    from distill_leads where kind='miss' and outcome <> 'skipped' and settled_at>=? and settled_at<? group by space_id, source_run`, audience ? 1 : 0, period.start, period.end);

  // 回扫和改动可能跨空间。与进化页一样，合并过的改动也要能读到每一次运行。
  type Change = { title?: string; name?: string; notes?: { effect?: string }[]; undone?: string; change?: { runIds?: string[] } };
  const changed = (await all<{ id: string; context: string }>(app.db,
    "select id, context from asks where user_id = ? and json_extract(context, '$.handler') = 'behavior-change' and created_at >= ? and created_at < ? order by created_at desc", userId, ...between))
    .map(c => ({ id: c.id, context: json<Change>(c.context, {}) }));
  const answers = await all<{ run_id: string }>(app.db, "select run_id from reply_outcomes where swept_at >= ? and swept_at < ?", ...between);
  const batches = await all<{ id: string; n: number }>(app.db, "select id, json_array_length(input, '$.nominate') n from runs where kind = 'outcome-review' and status = 'done' and json_extract(input, '$.nominate') is not null and finished_at >= ? and finished_at < ?", ...between);
  const runs = audience && await visibleRunIds(app, audience, [
    ...missLeads.map(r => r.source_run),
    ...answers.map(r => r.run_id), ...batches.map(r => r.id), ...changed.flatMap(r => r.context.change?.runIds ?? []),
  ]);
  const visible = (id: string) => !runs || runs.has(id);
  const changes = changed.filter(r => (r.context.change?.runIds ?? []).every(visible));
  const swept = answers.filter(r => visible(r.run_id)).length;
  const backfilled = batches.reduce((n, r) => visible(r.id) ? n + r.n : n, 0);

  // 提名可能跨空间，来源和写入目标都可见才列进摘要。
  const nominated = totals((await all<Count<NominationKind>>(app.db,
    "select space_id, origin_space, kind, count(*) n from distill_nominations where created_at >= ? and created_at < ? group by space_id, origin_space, kind", ...between)).filter(readable));
  const settled = (await all<Located & { kind: NominationKind; conclusion: string; result: string | null }>(app.db,
    "select space_id, origin_space, kind, conclusion, result from distill_nominations where status in ('written','merged') and updated_at >= ? and updated_at < ? order by updated_at desc", ...between)).filter(readable);
  const rejected = (await all<Located & { n: number }>(app.db, "select space_id, origin_space, count(*) n from distill_nominations where status = 'rejected' and updated_at >= ? and updated_at < ? group by space_id, origin_space", ...between)).filter(readable).reduce((n, r) => n + r.n, 0);
  const queued = totals((await all<Count<NominationKind>>(app.db, "select space_id, origin_space, kind, count(*) n from distill_nominations where status = 'pending' group by space_id, origin_space, kind")).filter(readable));
  const checkedLeads = (await all<Count<string> & { files: number }>(app.db,
    "select space_id, outcome as kind, count(*) n, sum(case when kind='file' then 1 else 0 end) files from distill_leads where kind <> 'miss' and settled_at >= ? and settled_at < ? group by space_id, outcome", ...between)).filter(readable);
  const leads = totals(checkedLeads);
  const files = checkedLeads.reduce((n, r) => n + r.files, 0);
  const leadsLeft = (await all<Located & { n: number }>(app.db, "select space_id, count(*) n from distill_leads where kind <> 'miss' and outcome is null group by space_id")).filter(readable).reduce((n, r) => n + r.n, 0);
  counts.swept = swept;
  counts.nominated = nominated.reduce((n, r) => n + r.n, 0);
  counts.written = settled.length;
  if (swept || backfilled || counts.nominated || settled.length || rejected || leads.length) {
    const head = [
      swept && `回扫读了 ${swept} 次回答`,
      backfilled && `补扫了 ${backfilled} 件以前的问答`,
      leads.length && `核查线索 ${leads.reduce((n, r) => n + r.n, 0)} 条${files ? `（其中工作文件 ${files} 份）` : ""}（${leads.map((r) => `${LEAD_OUTCOMES[r.kind] ?? r.kind} ${r.n}`).join("、")}${leadsLeft ? `，还有 ${leadsLeft} 条等核查` : ""}）`,
      counts.nominated && `提名 ${counts.nominated} 条（${nominated.map((r) => `${KIND_LABELS[r.kind]} ${r.n}`).join("、")}）`,
      (settled.length || rejected) && `写成或并入 ${settled.length} 条${rejected ? `，否掉 ${rejected} 条` : ""}`,
      queued.length && `还在等写的：${queued.map((r) => `${KIND_LABELS[r.kind]} ${r.n}`).join("、")}`,
    ].filter(Boolean).join("；");
    // Methods first: they change how the next question is looked into. Data definitions come by the
    // dozen and are small; they are counted, not listed.
    const order = (k: NominationKind) => ["method", "experience", "case", "knowledge"].indexOf(k);
    const listed = settled.filter((r) => r.kind !== "data");
    const data = settled.length - listed.length;
    const shown = [...listed].sort((a, b) => order(a.kind) - order(b.kind)).slice(0, SHOW).map((r) => {
      const out = json<string[]>(r.result ?? "[]", [])[0];
      return `- ${KIND_LABELS[r.kind]}：${line(r.conclusion)}${out ? ` → [${line(out.replace(/^(page|mem|src|skill):/, ""), 40)}](${resultLink(out)})` : ""}`;
    });
    if (data) shown.push(`- 数据口径写成或并入 ${data} 条，[看全部](#/insights?tab=omem)`);
    add("sweep", `**回扫学到的**：${head}。${shown.length ? `\n${shown.join("\n")}${more(listed.length, Math.min(listed.length, SHOW), "#/insights?tab=omem")}` : ""}`);
  }

  // Skills, rules, profiles, roles, watches: each change has its notice and can be taken back on 进化.
  counts.changes = changes.length;
  if (changes.length) {
    const shown = changes.slice(0, SHOW).map((c) => {
      const s = c.context;
      const effect = s.notes?.at(-1)?.effect;
      return `- [${line(s.title ?? s.name ?? "改动", 40)}](#/ui/${c.id})${effect ? `：${line(effect, 80)}` : ""}${s.undone ? "（已撤回）" : ""}`;
    });
    add("changes", `**技能、规则和档案改了 ${changes.length} 处**（7 天内可以在进化页撤回）：\n${shown.join("\n")}${more(changes.length, shown.length, "#/evolution")}`);
  }

  // Memories the agents wrote, and the ones they replaced or took back.
  const memories = (await all<{ kind: string; space_id: string; subject: string; content: string }>(app.db,
    "select kind, space_id, subject, content from memories where created_by = 'agent' and created_at >= ? and created_at < ? and status = 'active' and visibility <> 'private' order by created_at desc", ...between)).filter(readable);
  const replaced = { superseded: 0, retracted: 0 };
  for (const r of await all<Located & { status: keyof typeof replaced; n: number }>(app.db,
    "select space_id, status, count(*) n from memories where updated_at >= ? and updated_at < ? and status in ('superseded', 'retracted') and visibility <> 'private' group by space_id, status", ...between)) {
    if (readable(r)) replaced[r.status] += r.n;
  }
  counts.memories = memories.length;
  if (memories.length || replaced.superseded || replaced.retracted) {
    const byKind = new Map<string, number>();
    for (const m of memories) byKind.set(m.kind, (byKind.get(m.kind) ?? 0) + 1);
    const kindName: Record<string, string> = { experience: "经验", fact: "事实", agreement: "约定", preference: "偏好", decision: "决定", person: "人物" };
    // Experience outside the personal space: what the next investigation in that area starts from.
    const lessons = memories.filter((m) => m.kind === "experience" && !m.space_id.startsWith("personal")).slice(0, 3)
      .map((m) => `- ${m.space_id}：${line(m.subject || m.content, 80)}`);
    add("memories", `**记忆**：新写 ${memories.length} 条${byKind.size ? `（${[...byKind].map(([k, n]) => `${kindName[k] ?? k} ${n}`).join("、")}）` : ""}${replaced.superseded ? `，${replaced.superseded} 条被新版本替换（合并重复或更正）` : ""}${replaced.retracted ? `，撤回 ${replaced.retracted} 条` : ""}。${lessons.length ? `\n${lessons.join("\n")}` : ""}`);
  }

  // Wiki pages the agents wrote: new ones by name, rewrites counted.
  const pages = (await all<{ space_id: string; slug: string; first: number; title: string | null }>(app.db,
    `select w.space_id, w.slug, not exists (select 1 from page_writes e where e.space_id = w.space_id and e.slug = w.slug and e.at < ?) first, p.title
       from page_writes w left join pages p on p.id = w.space_id || '/' || w.slug
      where w.actor = 'agent' and w.at >= ? and w.at < ? and coalesce(p.visibility, 'space') <> 'private' group by w.space_id, w.slug, p.title order by max(w.at) desc`, since, ...between)).filter(readable);
  counts.pages = pages.length;
  if (pages.length) {
    const fresh = pages.filter((p) => p.first);
    const shown = fresh.slice(0, 4).map((p) => `- [${line(p.title ?? p.slug, 50)}](#/wiki/${encodeURIComponent(p.space_id)}/${enc(p.slug)})`);
    add("wiki", `**Wiki**：新写 ${fresh.length} 页，改了 ${pages.length - fresh.length} 页。${shown.length ? `\n${shown.join("\n")}${more(fresh.length, shown.length, "#/wiki")}` : ""}`);
  }

  // Cases for the evaluation set.
  const cases = (await one<{ mine: number; picked: number }>(app.db,
    "select coalesce(sum(added_by = 'owner'), 0) mine, coalesce(sum(added_by = 'assistant'), 0) picked from eval_cases where user_id = ? and created_at >= ? and created_at < ? and status != 'deleted'", userId, ...between))!;
  counts.cases = cases.mine + cases.picked;
  if (counts.cases) add("cases", `**评测集**：新收 ${counts.cases} 道题${cases.picked ? `（助手挑的 ${cases.picked} 道，没有参考答案的可以在[评测集](#/evolution?tab=evals)里补）` : ""}。`);

  const misses = await searchMissSummary(app, { from: period.start, to: period.end, audience });
  const funnel = await searchFunnel(app, { from: period.start, to: until, spaces, audience });
  for (const row of missLeads) {
    if (!readable(row) || !visible(row.source_run)) continue;
    checked.n += row.n;
    checked.asks += row.asks;
    checked.nominated += row.nominated;
    checked.gaps += row.gaps;
  }
  if (checked.n) {
    counts.missChecked = checked.n;
    counts.missAsksAdded = checked.asks;
    counts.missNominated = checked.nominated;
    counts.knowledgeGaps = checked.gaps;
    add("miss-leads", `昨天（${yesterday}）核查没搜到的线索 ${checked.n} 条，补问法 ${checked.asks} 条、提名 ${checked.nominated} 条、确认缺 ${checked.gaps} 条。`);
  }
  const retrieval: string[] = [];
  if (misses.searches) {
    counts.searches = misses.searches;
    counts.unopenedSearchRate = misses.unopenedRate!;
    retrieval.push(`昨天（${yesterday}）回答类检索里，什么都没打开的占 ${(misses.unopenedRate! * 100).toFixed(1)}%（${misses.unopened}/${misses.searches} 次）`);
  }
  if (funnel.byKind.page.total && (funnel.observation.firstAt || misses.searches)) {
    counts.neverFoundPages = funnel.byKind.page.neverFound;
    retrieval.push(`写成超过14天、自启用记录后从没被搜到过的页面 ${counts.neverFoundPages} 页`);
  }
  if (retrieval.length) add("retrieval", `**知识检索**\n\n${retrieval.map(text => `- ${text}。`).join("\n")}\n[看数据](#/insights?tab=omem)`);

  const sections = appendDigestParts(app, since, until, builtin, counts);
  if (!sections.length) return null;
  const parts = [counts.changes && `改了 ${counts.changes} 处做法`, counts.written && `写成 ${counts.written} 条`, counts.memories && `新记忆 ${counts.memories} 条`, counts.pages && `Wiki ${counts.pages} 页`].filter(Boolean);
  const title = `omem 学到了什么 · ${localStamp(since, app.config.timezone, { short: true })} 起${parts.length ? `：${parts.join("，")}` : ""}`;
  return { title, body: sections.join("\n\n"), counts };
}

/** The morning schedule: what changed since the last digest (the first time, the last day). */
export async function learningDigestDue(app: App, at = new Date()) {
  const last = (await one<{ value: string }>(app.db, "select value from kv where key = ?", KEY))?.value;
  const since = last && Date.parse(last) > at.getTime() - 7 * 86400_000 ? last : new Date(at.getTime() - 86400_000).toISOString();
  const until = at.toISOString();
  const digest = await learningDigest(app, since, until);
  await run(app.db, "insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value", KEY, until);
  if (!digest) return null;
  return notifyHost(app, { title: digest.title, body: truncate(digest.body, 3500), link: "#/evolution", urgency: "normal", plain: true });
}
