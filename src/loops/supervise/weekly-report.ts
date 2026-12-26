import { seqFind, seqFlatMap, seqMap } from "../../core/seq.ts";
import { highQuietRules } from "../rules/quiet-stats.ts";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { notify } from "../../kernel/asks/notify.ts";
import { HttpError, json, localStamp, now, truncate } from "../../core/util.ts";
import { listMetrics, metricsSummary } from "../../context/metrics/metrics.ts";
import { workUri } from "../../context/sources/work.ts";
import { changeKinds, codeLines, flowLines, itemLines, meetingLines, metricLines, NO_CHANGE, workChanges } from "../../context/work/changes.ts";
import { listenDigest } from "../chat/proactive.ts";
import { runRole } from "../../kernel/agent/run/runner.ts";
import { createRun, listRuns, type RunContext } from "../../kernel/agent/run/runs.ts";
import { hostAccount, isHostJob, requireHostJob } from "../../kernel/identity/space-jobs.ts";
import { personalContextSpaces } from "../../kernel/identity/context-ownership.ts";
import { replyOf } from "../../kernel/agent/types.ts";
import { workStateBrief } from "../../context/work/work-state.ts";
import { consumerActive, contextActive } from "../../kernel/modules/context-state.ts";

/**
 * The weekly report (Friday afternoon, schedule `weekly-report`): the brief role in its weekly mode
 * writes the week up as a work file 周报/<YYYY>-W<ww>.md in the personal space, and the owner gets one
 * later-urgency notification linking to it. The material is what omem knows of the week — the 关注
 * and their summaries, what changed in items, flows, coding, meetings and metrics (context/work/changes.ts), the work state — and last week's
 * report as the owner left it: what they changed there is how they want it written.
 *
 * The run reads and writes that one file; the notification is the host's.
 */
export const WEEKLY_DIR = "周报";
export const weeklyPath = (label: string) => `${WEEKLY_DIR}/${label}.md`;
const WRITTEN = (label: string) => `weekly_report_written:${label}`;

/** The ISO week of a moment in the owner's time zone, as "2026-W47". */
export function weekLabel(app: App, at = new Date()): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: app.config.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at).map((p) => [p.type, p.value]));
  const d = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)));
  // The ISO week belongs to the year of its Thursday.
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const week = Math.ceil(((d.getTime() - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/** 定时入口没有必需的写目标时安静跳过；显式排队仍给调用者具体错误。 */
export async function scheduledWeeklyReport(app: App) {
  if (consumerActive("supervise.weekly-report")) return scheduleWeeklyReport(app);
}

/** Queue the weekly report unless one is waiting or running. */
export async function scheduleWeeklyReport(app: App) {
  if (!consumerActive("supervise.weekly-report")) throw new HttpError(409, "周报未启用");
  const { userId, spaceId } = await hostAccount(app);
  const busy = await seqFind(await seqFlatMap(["queued", "running"], status => listRuns(app, { kind: "brief", status, spaceId })), async r => r.input.mode === "weekly" && await isHostJob(app, r));
  if (busy) return busy;
  return createRun(app, { kind: "brief", userId, spaceId, title: `周报 ${weekLabel(app)}`, input: { mode: "weekly" } });
}

type ReportFile = { id: string; uri: string; text: string; updatedAt: string };

async function reportFile(app: App, label: string): Promise<ReportFile | null> {
  const r = await one<{ id: string; uri: string; text: string; updated_at: string }>(app.db, "select id, uri, text, updated_at from sources where space_id = ? and kind = 'work' and uri = ? and deleted_at is null order by updated_at desc limit 1", (await hostAccount(app)).spaceId, workUri(weeklyPath(label)));
  return r ? { id: r.id, uri: r.uri, text: r.text, updatedAt: r.updated_at } : null;
}

/** This week's report as written so far (the morning card links it on Fridays), or null. */
export async function weeklyReportFile(app: App, at = new Date()) {
  const label = weekLabel(app, at);
  const f = await reportFile(app, label);
  return f ? { id: f.id, label } : null;
}

/** Lines the owner took out (or rewrote) and put in, comparing the report as written with the file now. */
export function ownerEdits(written: string, current: string, max = 15) {
  const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);
  const before = new Set(lines(written));
  const after = new Set(lines(current));
  return { removed: [...before].filter((l) => !after.has(l)).slice(0, max), added: [...after].filter((l) => !before.has(l)).slice(0, max) };
}

/** The latest earlier report as it stands, and what the owner changed in it since it was written. */
export async function previousReport(app: App, label: string) {
  const r = await one<{ id: string; uri: string; text: string; updated_at: string }>(
    app.db,
    "select id, uri, text, updated_at from sources where space_id = ? and kind = 'work' and uri like ? and uri < ? and deleted_at is null order by uri desc limit 1",
    (await hostAccount(app)).spaceId,
    `${workUri(WEEKLY_DIR)}/%`,
    workUri(weeklyPath(label)),
  );
  if (!r) return null;
  const prevLabel = r.uri.slice(workUri(WEEKLY_DIR).length + 1).replace(/\.md$/, "");
  const written = (await one<{ value: string }>(app.db, "select value from kv where key = ?", WRITTEN(prevLabel)))?.value ?? null;
  const edits = written !== null && written.trim() !== r.text.trim() ? ownerEdits(written, r.text) : null;
  return { label: prevLabel, id: r.id, text: r.text, edited: !!edits, edits, known: written !== null };
}

/** Work lines that ended this week with their closing summary, and those that went into 观察 (items/lifecycle.ts). */
export async function linesEnded(app: App, since: string) {
  const { userId } = await hostAccount(app);
  const ended = await all<{ id: string; title: string; status: string; closed_at: string; now: string | null }>(app.db,
    `select i.id, i.title, i.status, i.closed_at, i.now from items i where i.parent_id is null and i.status in ('done','cancelled') and i.closed_at > ? and i.user_id = ? and i.visibility <> 'private'
       and (i.kind = 'line' or i.phase is not null or exists(select 1 from items c where c.parent_id = i.id) or exists(select 1 from item_events e where e.item_id = i.id and e.kind = 'line-end'))
     order by i.closed_at limit 15`, since, userId);
  const watching = await all<{ id: string; title: string; phase_since: string; watch_until: string | null }>(app.db,
    "select id, title, phase_since, watch_until from items where parent_id is null and phase = 'watching' and phase_since > ? and status in ('open','waiting','snoozed') and user_id = ? and visibility <> 'private' order by phase_since limit 15", since, userId);
  const reason = async (id: string) => (await one<{ text: string }>(app.db, "select text from item_events where item_id = ? and kind = 'line-end' order by id desc limit 1", id))?.text.replace(/\n?<!--[\s\S]*?-->\s*$/, "").trim();
  return [
    ...await seqMap(ended, async (l) => {
      const summary = json<{ summary?: string } | null>(l.now, null)?.summary;
      return `- ${l.id}「${truncate(l.title, 50)}」${l.status === "cancelled" ? "放弃了" : "结束了"}（${localStamp(l.closed_at, app.config.timezone, { short: true }).slice(0, 5)}${await reason(l.id) ? `；${truncate((await reason(l.id))!, 100)}` : ""}）${summary ? `\n  收尾小结：${truncate(summary.replace(/\s+/g, " "), 600)}` : ""}`;
    }),
    ...watching.map((l) => `- ${l.id}「${truncate(l.title, 50)}」进入观察（${localStamp(l.phase_since, app.config.timezone, { short: true }).slice(0, 5)} 起${l.watch_until ? `，到 ${localStamp(l.watch_until, app.config.timezone, { short: true }).slice(0, 5)}` : ""}）`),
  ];
}

/** The task of the weekly mode: the week's material, the previous report and where to write. */
export async function weeklyTask(app: App, since: string, until: string, label: string) {
  const { userId } = await hostAccount(app);
  const path = weeklyPath(label);
  const prev = await previousReport(app, label);
  const current = await reportFile(app, label);
  const listen = await listenDigest(app, since, { examples: 0, summaryChars: 600, knobs: false, when: "本周" });
  const metrics = (await listMetrics(app, { activeOnly: true })).filter((m) => m.lastAt && m.lastAt > since);
  const { changes } = await workChanges(app, { userId, spaces: await personalContextSpaces(app, userId), since, kinds: changeKinds.work, limit: 2000, newest: true, alone: false });
  const flagged = metricLines(changes);
  const lines = await workStateBrief(app, 3000);
  const section = (title: string, rows: string[], none = "（无）") => `## ${title}\n\n${rows.join("\n") || none}`;
  return [
    `# 周报（${label}）`,
    `时间范围：${localStamp(since, app.config.timezone)} 至 ${localStamp(until, app.config.timezone)}。`,
    `写完用 write_file(path="${path}", space="personal") 交上去（整份替换），不要另建别的文件、不发通知、不改事项：宿主会把文件链接发给本人。最后用两三句话说这周最要紧的是什么，这几句会放在通知里。`,
    prev
      ? `## 上一份周报（${prev.label}，src:${prev.id}）\n\n${
          prev.edited
            ? `本人改过这一份。改动就是本人要的写法：删掉的那类内容这次不写，加上或改成的那种说法这次照着用。\n\n本人删掉或改掉的行：\n${prev.edits!.removed.map((l) => `- ${truncate(l, 160)}`).join("\n") || "（无）"}\n\n本人加上或改成的行：\n${prev.edits!.added.map((l) => `- ${truncate(l, 160)}`).join("\n") || "（无）"}\n\n现在的全文：`
            : prev.known
              ? "本人没改过这一份：结构和详略可以沿用。全文："
              : "（不知道本人改没改过）全文："
        }\n\n${truncate(prev.text, 6000)}`
      : "## 上一份周报\n\n（还没有，这是第一份：按角色说明里周报的结构写）",
    current ? `## 这周已经有一份（src:${current.id}，可能是本人改过的）\n\n在它的基础上更新，本人写的地方原样保留：\n\n${truncate(current.text, 6000)}` : "",
    lines ? `## 本人近况（work-state 整理的这几周在推进的线；全文 read_page(space="personal", page="state/work")）\n\n${lines}` : "",
    listen.text ? listen.text.replace(/^### /, "## ") : "",
    contextActive("lines") ? section("本周结束和进入观察的工作线（结束的带收尾小结）", await linesEnded(app, since)) : "",
    section("事项本周的变化（已结束的在前）", itemLines(changes).slice(0, 30), NO_CHANGE),
    section("流程进展", (await flowLines(app, changes)).slice(0, 15), NO_CHANGE),
    section("安静率高的规则（过去 7 天，供本人核对，不自动改规则）", await highQuietRules(app, new Date(until))),
    section("编码交办和评审", codeLines(changes).slice(0, 15), NO_CHANGE),
    section("会议", meetingLines(app, changes).slice(-20), NO_CHANGE),
    metrics.length || flagged.length
      ? `## 指标（本周取过数的；放图用 metric_read(chart=true) 拿图表块）\n\n${await metricsSummary(app, metrics)}${flagged.length ? `\n\n超过门槛的：\n${flagged.join("\n")}` : ""}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The weekly mode of the brief run (agents/jobs.ts hands it here). */
export async function weeklyReport(ctx: RunContext) {
  if (!consumerActive("supervise.weekly-report")) return { quiet: true };
  const app = ctx.app;
  const { userId, spaceId } = await requireHostJob(app, ctx.run);
  const spaces = await personalContextSpaces(app, userId);
  const until = now();
  const weekAgo = new Date(Date.now() - 7 * 86400_000).toISOString();
  const last = (await one<{ value: string }>(app.db, "select value from kv where key = 'weekly_report_at'"))?.value ?? weekAgo;
  // A report missed for weeks still covers this week only.
  const since = last > weekAgo ? last : weekAgo;
  const label = weekLabel(app, new Date(until));
  const task = await weeklyTask(app, since, until, label);
  const r = await runRole(app, {
    role: "brief",
    spaceId,
    spaces,
    readScope: spaces,
    task,
    runId: ctx.run.id,
    signal: ctx.signal,
    userId,
    // Read-only besides its file: the notification is the host's, items are the daily brief's business.
    denyTools: ["notify", "upsert_item"],
    addTools: ["metric_read"],
    onEvent: (e) => ctx.event(e.type, e),
  });
  await run(app.db, "update runs set profile_id = ? where id = ?", r.profileId, ctx.run.id);
  if (ctx.signal.aborted) throw new Error("CANCELLED");
  const file = await reportFile(app, label);
  const mine = !!file && (file.updatedAt >= until || await one(app.db, "select 1 from sources where id = ? and json_extract(meta, '$.runId') = ?", file.id, ctx.run.id));
  if (!file || !mine) throw new Error(`这次没有写出周报文件 ${weeklyPath(label)}（个人空间）`);
  // What the run left: next week's run compares the file with it to see what the owner changed.
  await run(app.db, "insert into kv(key,value) values(?, ?) on conflict(key) do update set value = excluded.value", WRITTEN(label), file.text);
  await run(app.db, "insert into kv(key,value) values('weekly_report_at', ?) on conflict(key) do update set value = excluded.value", until);
  const said = replyOf(r).trim();
  await notify(app, { title: `周报 · ${label}`, body: truncate(said || "这周的周报写好了，点开看；直接在文件里改，下周照你改的写。", 600), link: `#/sources/${file.id}`, urgency: "later", runId: ctx.run.id, userId });
  return { summary: said, file: file.id, label };
}
