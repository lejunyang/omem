import type { App } from "../../../core/app.ts";
import { all, one, setKv } from "../../../core/db.ts";
import { activeUser, listUsers, personalSpaceId } from "../../../core/users.ts";
import { json, localStamp, zonedParts, zoneMidnight } from "../../../core/util.ts";
import { decisionOutage } from "../../asks/decision.ts";
import { notify, recurringOf } from "../../asks/notify.ts";
import { hostAccount } from "../../identity/space-jobs.ts";
import type { Verdict } from "./health.ts";

/**
 * 采集、判断和整理自己出了问题（docs/v2/restructure/automation-policy.md 第 6 节）：某类材料连续没有新内容、决策模型一直答不上、
 * 等着判的积压太久、“不用管”的比例突然变高。服务状态每小时判一次（health.ts），走同一条提醒：发给本人，好了就改成已恢复。
 * 只关系到某个成员的同时告诉他。
 */
const HOUR = 3600_000, DAY = 24 * HOUR;
/** 决策模型一次都没答上多久才说；连续出错本身另有提醒（decision.ts tellFailure）。 */
export const BLOCKED_MS = 2 * HOUR;
/** 后台任务和等着判的材料等了多久才算积压。 */
export const WAITING_MS = 6 * HOUR;
/** 有过这么多天的新内容，才知道平时隔多久。 */
const KNOWN_DAYS = 7;

export async function judgePolicy(app: App, now = Date.now()): Promise<Verdict[]> {
  return [await judgeSources(app, now), judgeDecisions(app, now), await judgeWaiting(app, now), await judgeQuiet(app, now)];
}

const members = async (app: App) => { const host = (await hostAccount(app)).userId; return (await listUsers(app)).filter((u) => u.id !== host && activeUser(u)); };
/** 同一件事一天最多告诉一个成员一次。 */
async function tell(app: App, userId: string, v: Pick<Verdict, "kind" | "title" | "body">) {
  const cause = `health:${v.kind}`;
  return !await recurringOf(app, cause, userId, 24) && !!await notify(app, { userId, title: v.title, body: v.body, tone: "warning", plain: true, cause });
}
const hours = (ms: number) => `${Math.floor(ms / HOUR)} 小时`;

// ---- 某类材料连续没有新内容 ---------------------------------------------------------------------

const KINDS = { chat: "聊天", doc: "文档", web: "网页" } as const;
const SEEN_KEY = "source_days";
/** 有新内容的日子，最近 30 个；`told`：这次断了已经告诉过那个成员。 */
type Seen = Record<string, { days: string[]; told?: boolean }>;
const between = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);

/** 本人看整个库，成员看他的个人空间。隔的天数超过平时最长间隔的一倍半（至少两天）才算断了。 */
export async function judgeSources(app: App, now = Date.now()): Promise<Verdict> {
  const zone = app.config.timezone, today = zonedParts(now, zone).date;
  const seen = json<Seen>((await one<{ value: string }>(app.db, "select value from kv where key = ?", SEEN_KEY))?.value, {});
  const newest = await all<{ space_id: string; kind: keyof typeof KINDS; at: string | null }>(app.db, Object.keys(KINDS)
    .map((k) => `select id space_id, '${k}' kind, (select max(updated_at) from sources where space_id = spaces.id and kind = '${k}') at from spaces`).join(" union all "));
  const lines: string[] = [], starts: string[] = [];
  const look = (key: string, kind: keyof typeof KINDS, at: string | undefined, who: string) => {
    const s = seen[key] ??= { days: [] };
    const day = at ? zonedParts(at, zone).date : "";
    if (day > (s.days.at(-1) ?? "")) { s.days = [...s.days, day].slice(-30); delete s.told; }
    if (s.days.length < KNOWN_DAYS) return;
    const last = s.days.at(-1)!, usual = Math.max(...s.days.slice(1).map((d, i) => between(s.days[i], d)));
    const limit = Math.max(2, Math.ceil(usual * 1.5)), gap = between(last, today);
    if (gap < limit) return;
    starts.push(zoneMidnight(new Date(Date.parse(last) + limit * DAY).toISOString().slice(0, 10), zone).toISOString());
    const line = `${KINDS[kind]}：最近一次有新内容是 ${last.slice(5)}，已经 ${gap} 天；平时最多隔 ${usual} 天。`;
    lines.push(`- ${who}${line}`);
    return s.told ? undefined : { s, line: `- ${line}` };
  };
  const kinds = Object.keys(KINDS) as (keyof typeof KINDS)[];
  for (const kind of kinds) look(`*:${kind}`, kind, newest.filter((r) => r.kind === kind && r.at).map((r) => r.at!).sort().at(-1), "");
  for (const u of await members(app)) {
    const mine = newest.filter((r) => r.space_id === personalSpaceId(u.id));
    const out = kinds.flatMap((kind) => look(`${u.id}:${kind}`, kind, mine.find((r) => r.kind === kind)?.at ?? undefined, `${u.name}的`) ?? []);
    if (out.length && await tell(app, u.id, { kind: "sources", title: "你的材料好几天没有新内容了", body: [...out.map((x) => x.line), "多半是采集断了：看看 账号 里的飞书连接和浏览器扩展还能不能用。"].join("\n") }))
      for (const { s } of out) s.told = true;
  }
  await setKv(app.db, SEEN_KEY, JSON.stringify(seen));
  return { kind: "sources", bad: lines.length > 0, at: starts.sort().at(-1), title: "有材料好几天没有新内容了",
    body: [...lines, "多半是采集断了：登录过期、浏览器扩展没连上，或那边连不上。到 设置 里看对应的渠道；真的没有新内容就不用管。"].join("\n") };
}

// ---- 决策模型一直答不上 -------------------------------------------------------------------------

export function judgeDecisions(app: App, now = Date.now()): Verdict {
  const o = decisionOutage(app);
  // 一阵出错之后再没人问，不算一直答不上。
  const bad = !!o && o.n >= 3 && now - o.since >= BLOCKED_MS && (o.last - o.since >= BLOCKED_MS / 2 || o.until > now);
  return { kind: "decision", bad, title: "决策模型好几个小时没答上来了",
    body: o ? [`从 ${localStamp(o.since, app.config.timezone, { short: true })} 起问了 ${o.n} 次都没有答案：${o.why.slice(0, 200)}`,
      `${o.until > now ? `要到 ${localStamp(o.until, app.config.timezone, { short: true })} 才恢复。` : ""}这期间该提醒的、要不要读的都按兜底处理，会比平时多提醒或晚一点。到 设置 → 后端与模型 → 决策 换一个，或加一个备用。`].join("\n") : "" };
}

// ---- 等着判的积压太久 ---------------------------------------------------------------------------

export async function judgeWaiting(app: App, now = Date.now()): Promise<Verdict> {
  const before = new Date(now - WAITING_MS).toISOString();
  // 编码任务排队等额度是常事，页面上另有说明。
  const runs = await all<{ user_id: string | null; at: string }>(app.db, `select user_id, case when not_before > created_at then not_before else created_at end at from runs
    where status = 'queued' and kind != 'code' and created_at <= ? and (not_before is null or not_before <= ?) order by at`, before, before);
  const held = await all<{ user_id: string | null; since: number }>(app.db, `select r.user_id, json_extract(h.value, '$.since') since
    from runs r, json_each(r.input, '$.appendWindow.held') h where r.status = 'queued' and r.kind = 'ingest' and json_extract(h.value, '$.since') <= ? order by since`, now - WAITING_MS);
  const v: Verdict = { kind: "backlog", bad: runs.length + held.length > 0, title: "后台有事情等了很久还没处理",
    body: [
      runs.length ? `${runs.length} 件后台任务排了很久还没开始，最早的等了 ${hours(now - Date.parse(runs[0].at))}。` : "",
      held.length ? `${held.length} 份材料等决策模型判要不要细读，最早的等了 ${hours(now - held[0].since)}；等满一天就照常读。` : "",
      "多半是 AI 的额度用完了或并行的名额不够：看 运行 页排队的，和 设置 → 后端与模型。",
    ].filter(Boolean).join("\n") };
  const users = [...new Set([...runs, ...held].map((r) => r.user_id))], only = users.length === 1 && (await members(app)).find((u) => u.id === users[0]);
  if (only) await tell(app, only.id, { ...v, title: "替你整理的材料等了很久还没处理" });
  return v;
}

// ---- “不用管”的比例突然变高 ---------------------------------------------------------------------

/** 最近一天和之前两周比：按平时的比例该有十条以上要管的，实际不到三分之一。 */
export async function judgeQuiet(app: App, now = Date.now()): Promise<Verdict> {
  const day = new Date(now - DAY).toISOString();
  const rows = await all<{ user_id: string; recent: number; n: number; quiet: number; days: number }>(app.db, `select r.user_id, case when h.at >= ? then 1 else 0 end recent, count(*) n,
      sum(case when h.verdict = 'quiet' then 1 else 0 end) quiet, count(distinct substr(h.at, 1, 10)) days
    from handled_messages h join runs r on r.id = h.run_id
    where h.actor in ('rule','watch','situation','mention') and h.at >= ? and h.verdict is not null and r.user_id is not null group by r.user_id, recent`, day, new Date(now - 15 * DAY).toISOString());
  const people = await members(app), lines: string[] = [];
  const percent = (x: { n: number; quiet: number }) => `${Math.round(x.quiet / x.n * 100)}%`;
  for (const last of rows.filter((r) => r.recent)) {
    const usual = rows.find((r) => r.user_id === last.user_id && !r.recent);
    if (!usual || usual.days < KNOWN_DAYS) continue;
    const expected = last.n * (1 - usual.quiet / usual.n);
    if (expected < 10 || last.n - last.quiet > expected / 3) continue;
    const line = `最近一天判过 ${last.n} 条消息，${percent(last)} 判成“不用管”；之前两周是 ${percent(usual)}。`;
    const member = people.find((u) => u.id === last.user_id);
    lines.push(`- ${member ? `${member.name}：` : ""}${line}`);
    if (member) await tell(app, member.id, { kind: "quiet-rate", title: "你的消息突然大多判成了“不用管”", body: `${line}\n刚改过“有人找你”的设置就不用管；不然看看这一天的消息里有没有该提醒你的。` });
  }
  // `at` 不是今天：同一次变化只说一遍，两周后它就成了平时的比例。
  return { kind: "quiet-rate", bad: lines.length > 0, at: day, title: "消息突然大多判成了“不用管”",
    body: [...lines, "刚改过规则、关注或判断方案就不用管；不然到 数据 → 后台任务留下了什么 → 四个入口各出了什么结论，点“没做什么”的数字看看，有该提醒的点“这条该提醒我”。"].join("\n") };
}
