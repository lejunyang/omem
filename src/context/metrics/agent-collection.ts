import { seqFlatMap, seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { one, run } from "../../core/db.ts";
import { can, isOwner } from "../../kernel/identity/permissions.ts";
import { personalSpaceId } from "../../core/users.ts";
import { HttpError, sha256, truncate } from "../../core/util.ts";
import { runReadScope, runUser } from "../../kernel/identity/run-subjects.ts";
import type { Run } from "../../kernel/agent/run/runs.ts";
import { fenced, wakeScripts } from "../../kernel/runs/script-watch.ts";
import { metricAccount } from "./account.ts";
import { listMetrics, type Metric } from "./metrics.ts";
import { changeTake } from "./script-take.ts";

const binding = (ms: Metric[]) => sha256(JSON.stringify(ms.map(m => [m.id, m.spaceId, m.name, m.query, m.source, m.unit])));
const spacesFor = (space: string, userId: string) => [...new Set([space, personalSpaceId(userId)])];
type Lookup = (app: App, id: string) => Metric | null | Promise<Metric | null>;

/** The saved prompt contains the queries themselves. Check each binding before the assistant sees it. */
export async function collectionScope(app: App, job: Run, lookup: Lookup) {
  const userId = await runUser(app, job.id);
  const space = (await one<{ space_id: string | null }>(app.db, "select space_id from runs where id=?", job.id))?.space_id;
  const ids = job.input.metricCollect;
  const scope = job.input.assistantScope as { userId?: string; spaces?: string[]; readScope?: string[] } | undefined;
  if (!space || space !== job.spaceId || !Array.isArray(ids) || !ids.length || scope?.userId !== userId || !await can(app, userId, "metrics.edit", space))
    throw new HttpError(403, "指标采集账号或空间权限已变化");
  const allowed = await runReadScope(app, job.id, spacesFor(space, userId));
  if (!scope.spaces?.includes(space) || scope.spaces.some(id => !allowed.includes(id)) ||
      (scope.readScope && !scope.readScope.includes(space)))
    throw new HttpError(403, "指标采集范围已变化");
  const ms = await seqMap(ids, async id => {
    const m = await lookup(app, id);
    if (!m || m.id !== id || m.spaceId !== space || m.providerId || m.schedule === "none" ||
        !["active", "proposed"].includes(m.status) || await metricAccount(app, m) !== userId)
      throw new HttpError(403, "指标已更换空间、采集人或采集方式");
    return m;
  });
  if (job.input.metricBinding && binding(ms) !== job.input.metricBinding) throw new HttpError(409, "指标查法已变化，等下次重新采集");
  return allowed.filter(id => (scope.readScope ?? scope.spaces!).includes(id));
}

const COLLECT_PER_DAY = 40;
/** What an agent is asked about a metric: take it by its query, see to its script, or look at a figure that jumped. */
export type MetricWork = { m: Metric; why: "take" | "fix" | "look" };

export async function queueAgentMetrics(app: App, works: MetricWork[], at: number, lookup: Lookup) {
  if (!works.length) return [];
  const { createRun, runsInLane } = await import("../../kernel/agent/run/runs.ts");
  const start = new Date(at);
  start.setHours(0, 0, 0, 0);
  const today = (await one<{ n: number }>(app.db, "select count(*) n from runs where kind = 'agent' and json_extract(input, '$.metricCollect') is not null and created_at >= ?", start.toISOString()))?.n ?? 0;
  if (today >= COLLECT_PER_DAY) return [];
  const created: string[] = [];
  const batches = new Map<string, { space: string; userId: string; works: MetricWork[] }>();
  for (const { m: old, why } of works) {
    const m = await lookup(app, old.id);
    if (!m || (why === "take" && m.updatedAt !== old.updatedAt) || m.providerId) continue;
    const userId = await metricAccount(app, m);
    const space = m.spaceId;
    if (!userId || !await can(app, userId, "metrics.edit", space)) continue;
    const key = JSON.stringify([space, userId]);
    const batch = batches.get(key);
    if (batch) batch.works.push({ m, why });
    else batches.set(key, { space, userId, works: [{ m, why }] });
  }
  for (const { space, userId, works } of batches.values()) {
    if (today + created.length >= COLLECT_PER_DAY) break;
    const lane = `metric-collect:${space}:${userId}`;
    if ((await runsInLane(app, lane)).length) continue;
    const spaces = spacesFor(space, userId);
    const of = (why: MetricWork["why"]) => works.filter((w) => w.why === why).map((w) => w.m);
    const takes = of("take"), fixes = of("fix"), looks = of("look");
    const ms = [...new Map(works.map(({ m }) => [m.id, m])).values()];
    const ask = await isOwner(app, userId) ? await scriptCandidate(app, takes, at) : undefined;
    const task = ["# 按时取指标", takes.length && takeTask(takes, ask), fixes.length && await fixTask(app, fixes), looks.length && lookTask(looks), "这一轮不用回答本人，做完调用 stay_quiet。"].filter(Boolean).join("\n\n");
    const r = await createRun(app, {
      kind: "agent",
      spaceId: space,
      lane,
      title: `${takes.length ? "取" : "看"}指标：${ms.map((m) => m.name).join("、").slice(0, 60)}`,
      userId,
      input: {
        spec: "assistant",
        task,
        spaces,
        metricBinding: binding(ms),
        metricCollect: ms.map((m) => m.id),
        assistantScope: { spaces, readScope: spaces, userId, denyTools: ["delegate_code", "review_branch", "continue_code_run", "settle_code_task", "apply_code_run", "code_git_action", "code_ci", "save_rule", "set_chat_watch", "lark_send", "lark_card", "request_command_approval", "lark_write", "lark_invite", "lark_chat_create", "lark_chat_manage", "run_agent", "upsert_item"], lark: { chats: [], draft: true } },
      },
    });
    created.push(r.id);
    // The round is on its way: recorded or not, the next one waits a full period, as after a provider's
    // attempt. A metric the agent cannot read yet (no permission, a definition still missing) was asked for
    // again on every tick until the day's cap.
    const queued = new Date(at).toISOString();
    for (const m of takes) await run(app.db, "update metrics set settings=json_patch(settings,?), updated_at=? where id=?", JSON.stringify({ lastAttemptAt: queued, ...(m.script ? { lastError: null, lastErrorAt: null } : {}), ...(m === ask ? { scriptAskedAt: queued } : {}) }), queued, m.id);
    for (const m of fixes) await changeTake(app, m.id, (s) => ({ ...s, asked: s.trouble && { sig: s.trouble.sig, kind: s.trouble.kind, runId: r.id, at: queued, told: s.asked?.kind === s.trouble.kind && s.asked.told } }));
    for (const m of looks) await changeTake(app, m.id, (s) => ({ ...s, jump: s.jump && { ...s.jump, runId: r.id } }));
  }
  return created;
}

const named = (m: Metric) => `${m.id}「${m.name}」${m.status === "proposed" ? "（待确认）" : ""}`;

const takeTask = (ms: Metric[], ask?: Metric) => [
  "下面这些指标到了采集时间。按每个指标的查法（用对应的技能或命令）取到最新的值，用 `metric_record` 记下（带时间；分维度的每个维度一条，dims 写清）。只读查询，不改任何系统。",
  "取不到的写清卡在哪（权限、登录、查法过时），本人需要处理的用 notify 说一次；查法明显过时的用 `metric_define` 改正它的 query。",
  "标着“待确认”的是 AI 提议、本人还没定的指标：照样取数，让本人决定时有真实的数；不要为它们通知本人。",
  "",
  ...ms.map((m) => `- ${named(m)}（${m.unit || "无单位"}）：来源 ${m.source || "（没写）"}；查法：${m.query}${m.lastAt ? `；上次 ${m.lastAt.slice(0, 16).replace("T", " ")}` : "；第一次取"}`),
  ...(ask ? ["", `${named(ask)}每次都是同样的查询、不用你判断的话，取完以后把它写成只读脚本：用 propose_probe 提给本人，再用 \`metric_define\` 的 script 绑上。本人保存以后宿主按时跑它，不用再叫你。要靠判断才取得出来的就不提。`] : []),
].join("\n");

const TROUBLE = { run: "没跑成", output: "输出读不出来", dims: "分法不一样", differs: "对不上", stale: "没有新数", gone: "脚本没了" };
/** One script and what went wrong with it, however many metrics it takes: its code once. */
async function fixTask(app: App, ms: Metric[]) {
  const groups = new Map<string, Metric[]>();
  for (const m of ms) groups.set(m.script!.name, [...(groups.get(m.script!.name) ?? []), m]);
  return [
    "## 脚本没取成的",
    "这些指标平时由宿主跑脚本取，没取成，宿主会接着试。先弄清是哪一种：",
    "- 本人的登录或权限过期：用 notify 说一次，写清要他做什么。",
    "- 接口、字段变了：参数能解决的用 `metric_define` 改 script 的 args；要改代码的用 `propose_probe` 提整段改好的代码（replace: true），本人保存后自动换上。",
    "- 和已有的数对不上，或者分法不一样：查清哪边的口径对。脚本不对就改脚本；脚本才对的，用 `metric_define` 原样传 script，带 accept_diff: true；两边都没算错、只是口径变了，带 basis_changed: true，以前的数留着，从现在起重新算。",
    "- 数还没出、对方服务临时不可用：不用做什么。",
    "漏掉的日子修好以后宿主会自己补，不用手工补记。",
    ...await seqFlatMap([...groups], async ([name, list]) => {
      const code = await wakeScripts()?.code(app, name);
      return ["", `脚本「${name}」${code ? `（${code.runtime}）` : ""}：`,
        ...list.map((m) => {
          const t = m.take!.trouble!, last = m.take!.recent.at(-1);
          return `- ${named(m)}${TROUBLE[t.kind]}：${t.text}${Object.keys(m.script!.args ?? {}).length ? `；参数 ${JSON.stringify(m.script!.args)}` : ""}${last ? `；要的是 ${last.from} 到 ${last.to}` : ""}${last?.runId ? `；运行 ${last.runId}` : ""}${m.query ? `；原来的查法：${truncate(m.query, 600)}` : ""}`;
        }),
        ...(code ? [fenced(code.code, CODE_LIMIT)] : [])];
    }),
  ].join("\n");
}
const CODE_LIMIT = 12_000;

const lookTask = (ms: Metric[]) => [
  "## 数变化大的",
  "这些数刚越过门槛。宿主已经记进对应的事项和关注，还没告诉本人。先看是不是真的：数据没出全、周末和节假日、口径变了，都不用打扰他。能用现成的查法和事项看出原因的就看一眼，不要展开成调查。该让他知道的用 notify 说一次：变了多少、可能是什么原因、要不要他做什么。",
  ...ms.map((m) => `- ${named(m)}：${m.take!.jump!.lines.join("；")}${m.why ? `。看它是为了：${truncate(m.why, 160)}` : ""}`),
].join("\n");

const ASK_EVERY = 86400_000, ASK_AGAIN = 30 * 86400_000, SETTLED_DAYS = 5;
/** At most one metric a day is suggested for a script, each once a month: taken by its query on five days or more, so the way is known to work. */
async function scriptCandidate(app: App, takes: Metric[], at: number) {
  if (!wakeScripts()) return undefined;
  if ((await listMetrics(app, { includeDropped: true })).some((m) => m.scriptAskedAt && at - Date.parse(m.scriptAskedAt) < ASK_EVERY)) return undefined;
  const days = async (m: Metric) => (await one<{ n: number }>(app.db, "select count(distinct substr(at,1,10)) n from metric_points where metric_id = ? and run_id is not null", m.id))!.n;
  return (await seqMap(takes.filter((m) => m.status === "active" && !m.script && (!m.scriptAskedAt || at - Date.parse(m.scriptAskedAt) > ASK_AGAIN)), async (m) => ({ m, n: await days(m) }))).filter((x) => x.n >= SETTLED_DAYS).sort((a, b) => b.n - a.n)[0]?.m;
}
