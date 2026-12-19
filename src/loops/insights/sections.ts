// The sections about use and answers: 用了多少, 用在哪, 替你挡了多少, 给别人带来什么, 做得怎么样.
import { all } from "../../core/db.ts";
import { DECISION_SCENES } from "../../kernel/asks/decision-scenes.ts";
import { sceneOf, scenes } from "./scenes.ts";
import { section } from "./meta.ts";
import type { RunRow } from "./slots.ts";
import type { RecordRef, Section } from "./types.ts";
import { CLEAR_LABELS, dayAdd, grouped, localDay, median, metric, percent, ratio, refs, replyOutcomes, usageRuns, USEFUL_LABELS, type Ctx } from "./counting.ts";

export function usageSection(c: Ctx): Section {
  const s = section("usage");
  const rs = usageRuns(c), upkeep = c.runs.filter(r => sceneOf(r) === "整理（后台）");
  if (!rs.length && !upkeep.length) return { ...s, empty: "这段时间还没有记录。向助手提一个问题，这里就会有数。" };
  const finished = rs.filter(r => ["done", "failed"].includes(r.status) && sceneOf(r) !== "整理（后台）");
  s.metrics = [metric(c, "usage:total", "做了多少件", rs.length, refs(rs)), metric(c, "usage:upkeep", "系统自己的整理", upkeep.length, refs(upkeep)),
    metric(c, "usage:success", "成功率", ratio(finished.filter(r => r.status === "done").length, finished.length), refs(finished), "%", "做完的 ÷（做完的 + 失败的）。取消的和还没结束的不算。")];
  s.metrics.push(metric(c, "usage:people", "用过的人", new Set(rs.flatMap(r => r.trigger_by ? [r.trigger_by] : r.user_id ? [`user:${r.user_id}`] : [])).size, refs(rs.filter(r => r.trigger_by || r.user_id)), undefined, "按是谁触发的去重。同一个人在飞书和网页上可能算成两个。"));
  const days = Array.from({ length: c.f.days }, (_, i) => dayAdd(c.f.from, i));
  const counts = new Map<string, number>();
  const weeks = new Map<string, [Set<string>, Set<string>, Set<string>]>();
  const weeklyRows = new Map<string, RunRow[][]>();
  const dailyRows = new Map<string, RunRow[]>();
  let unknown = 0;
  for (const r of rs) {
    const day = localDay(r.created_at, c.app.config.timezone), scene = sceneOf(r);
    counts.set(`${day}/${scene}`, (counts.get(`${day}/${scene}`) ?? 0) + 1);
    const daily = dailyRows.get(`${day}/${scene}`) ?? []; daily.push(r); dailyRows.set(`${day}/${scene}`, daily);
    const weekday = new Date(day).getUTCDay(); const week = dayAdd(day, -((weekday + 6) % 7));
    if (!weeks.has(week)) { weeks.set(week, [new Set(), new Set(), new Set()]); weeklyRows.set(week, [[], [], []]); }
    const key = r.trigger_by ?? (r.user_id ? `user:${r.user_id}` : null);
    if (!key) { unknown++; continue; }
    const kind = key === "user:owner" ? 0 : key.startsWith("user:") ? 1 : 2;
    weeks.get(week)![kind].add(key);
    weeklyRows.get(week)![kind].push(r);
  }
  const plotted = scenes.filter(x => c.f.housekeeping || x !== "整理（后台）");
  s.charts.push({ title: "每天做了多少件", kind: "area", stack: true, labels: days, series: plotted.map(name => ({ name, values: days.map(d => counts.get(`${d}/${name}`) ?? 0) })),
    points: days.flatMap(d => plotted.map(name => metric(c, `usage:day:${d}:${name}`, `${d} · ${name}`, counts.get(`${d}/${name}`) ?? 0, refs(dailyRows.get(`${d}/${name}`) ?? [])))) });
  const weekKeys = [...weeks.keys()].sort();
  s.charts.push({ title: "每周用过的人", kind: "line", labels: weekKeys, series: ["本人", "成员", "访客与机器人"].map((name, i) => ({ name, values: weekKeys.map(w => weeks.get(w)![i].size) })) });
  for (const w of weekKeys) for (const [i, label] of ["本人", "成员", "访客与机器人"].entries()) {
    const keys = weeks.get(w)![i];
    s.metrics.push(metric(c, `usage:week:${w}:${i}`, `${w} 周 · ${label}`, keys.size, refs(weeklyRows.get(w)![i]), undefined, undefined, { table: "每周用过的人", row: `${w} 起`, col: label }));
  }
  s.charts[1].points = s.metrics.filter(m => m.key.startsWith("usage:week:"));
  if (unknown) s.metrics.push(metric(c, "usage:unknown", "不知道是谁触发的", unknown, refs(rs.filter(r => !r.trigger_by && !r.user_id)), undefined, "较早的记录没有记下是谁触发的，这里不猜。"));
  return s;
}
export function coverageSection(c: Ctx): Section {
  const s = section("coverage");
  const rs = usageRuns(c);
  if (!rs.length) return { ...s, empty: "这段时间还没有记录。" };
  grouped(c, s, "coverage:scene", "场景", rs, sceneOf);
  grouped(c, s, "coverage:space", "空间", rs, r => r.space_id ?? "不属于哪个空间");
  grouped(c, s, "coverage:profile", "Agent", rs, r => r.spec ?? r.roles?.split("|").filter(Boolean)[0] ?? "没记下是哪个");
  grouped(c, s, "coverage:chat", "触发会话（前十）", rs.filter(r => r.place), r => r.place!, 10);
  s.notes.push("用途按任务的类型归：对话算问答，交办算编码；说不清的 Agent 任务算排查。名字相同的会话算作一个。较早的记录没有记下在哪里触发的，这里不猜。");
  return s;
}
export type Sample = { id: string; handle_run: string | null; created_at: string; last_ms: number; owner_reply_at: string | null; decision: string | null };
export function samples(c: Ctx) {
  return all<Sample>(c.app.db, "select id, handle_run, created_at, last_ms, owner_reply_at, decision from reply_samples where created_at >= ? and created_at < ?", c.f.start, c.f.end).filter(r => c.ids.has(r.id));
}
export function sampleRefs(c: Ctx, xs: Sample[]): RecordRef[] { return xs.map(r => ({ id: r.id, label: `回复样本 · ${r.decision ?? "未决定"}`, at: r.created_at, link: `#/runs/${r.id}` })); }
/** 按通知日期看提醒，或按运行的创建日期归集这次运行发出的通知。 */
export function runNotices(c: Ctx, by: "notice" | "run") {
  // 用文本表达式和 JSON 表达式比较，SQLite 才能走 notifications_run。
  return all<{ id: string; at: string; outcome: string | null; run_id: string; user_id: string }>(c.app.db,
    `with notices as not materialized (
      select id, at, outcome, user_id, json_extract(context, '$.runId') run_id from notifications
      where coalesce(json_extract(context, '$.urgency'), '') != 'silent' and json_extract(context, '$.replacedBy') is null and json_extract(context, '$.bundle') is null
        and coalesce(outcome, '') != 'bundled')
     select * from notices where ? = 'notice' and user_id = 'owner' and at >= ? and at < ?
     union all
     select n.* from runs r cross join notices n where ? = 'run' and r.created_at >= ? and r.created_at < ? and n.run_id = (r.id || '')`,
    by, c.f.start, c.f.end, by, c.f.start, c.f.end);
}
export function shieldSection(c: Ctx): Section {
  const s = section("shield");
  if (!c.owner) return { ...s, empty: "这一块只有主人能看。" };
  const rs = c.runs.filter(r => r.kind === "mention" && !(r.waited && r.waited > 0));
  if (!rs.length) return { ...s, empty: "还没有记录。打开 设置 → 代你回复 → 有人找你 以后，这里会出现。" };
  const triaged = rs.filter(r => !!r.triage), screened = rs.filter(r => r.status === "done" && r.quiet && !r.triage && !r.handled && !r.joined);
  const handled = rs.filter(r => r.handled || r.joined);
  const ss = samples(c).filter(x => handled.some(r => r.id === x.id));
  const answers = ss.filter(x => ["sent", "edited", "auto"].includes(x.decision ?? ""));
  const notices = runNotices(c, "notice").filter(n => c.ids.has(n.run_id) && (c.runs.find(r => r.id === n.run_id)?.via === "mention" || c.runs.find(r => r.id === n.run_id)?.kind === "mention"));
  const noticeRefs = (ns: typeof notices) => ns.map(n => ({ id: n.id, at: n.at, label: `通知 · ${n.outcome ?? "待标注"}`, link: "#/notifications", value: n.outcome ?? "待标注", run: n.run_id }));
  const delivered = rs.filter(r => answers.some(a => a.id === r.id) || notices.some(n => n.run_id === r.id || n.run_id === r.handled || n.run_id === r.joined));
  const steps: [string, string, RunRow[]][] = [["reached", "找你的（批）", rs], ["screened", "不用管，直接筛掉", screened], ["triaged", "分诊过的", triaged], ["handled", "替你去查的", handled], ["delivered", "提醒了你或替你答了", delivered]];
  for (const [key, label, rows] of steps) s.metrics.push(metric(c, `shield:${key}`, label, rows.length, refs(rows)));
  const path = [rs, triaged, handled.filter(r => !!r.triage), delivered.filter(r => !!r.triage && !!r.handled)];
  s.charts.push({ title: "从找你到提醒你", kind: "hbar", labels: ["找你的", "分诊过的", "替你去查的", "查完提醒或替你答了"].map((label, i) => `${label}${i ? `（上一步的 ${ratio(path[i].length, path[i - 1].length) ?? "—"}%）` : ""}`), series: [{ name: "批次", values: path.map(x => x.length) }], points: path.map((rows, i) => metric(c, `shield:path:${i}`, ["进入流程", "分诊", "分诊后代查", "代查后提醒或代答"][i], rows.length, refs(rows))) });
  s.metrics.push(metric(c, "shield:answered", "替你答了的", answers.length, sampleRefs(c, answers)));
  for (const [key, label] of Object.entries({ acted: "提醒后你处理了", known: "你已经知道了", read: "你只看了", unread: "你没看", negative: "你不满意", pending: "还没到判断的时候" })) {
    const ns = notices.filter(n => key === "pending" ? !n.outcome : n.outcome === key);
    s.metrics.push(metric(c, `shield:outcome:${key}`, label, ns.length, noticeRefs(ns)));
  }
  s.notes.push("进入：mention 首次运行批次（重试等待 waited>0 排除）；预筛：done、quiet 且无 triage/handleRun/joined；分诊：triage.action 有值；代查：handleRun 或 joined 有值；提醒或代答：关联通知或 sent/edited/auto 样本。", "同批可含多条消息。预筛、合并、额度耗尽提醒是旁支；没有独立预筛原因字段，不把未完成运行算成预筛。通知结果沿用 outcome 既有口径，排除静默、替换和捆绑容器；尚未标注的不猜测。筛选和日期均以运行批次为准，通知本身也须在所选日期内。" );
  return s;
}
export function othersSection(c: Ctx): Section {
  const s = section("others");
  const rs = c.runs.filter(r => r.kind === "guest");
  if (!rs.length) return { ...s, empty: "还没有人直接问过机器人。打开访客提问以后这里会有记录。" };
  const answered = rs.filter(r => r.status === "done" && r.verdict === "answer" && r.finished_at && Date.parse(r.finished_at) >= Date.parse(r.created_at));
  const times = answered.map(r => (Date.parse(r.finished_at!) - Date.parse(r.created_at)) / 1000);
  const own = c.owner ? samples(c).filter(r => r.owner_reply_at && Date.parse(r.owner_reply_at) >= r.last_ms) : [];
  const ownTimes = own.map(r => (Date.parse(r.owner_reply_at!) - r.last_ms) / 1000);
  const enough = times.length >= 10 && ownTimes.length >= 10;
  s.metrics = [metric(c, "others:questions", "直接提问", rs.length, refs(rs)), metric(c, "others:people", "来问的人", new Set(rs.flatMap(r => r.trigger_by ? [r.trigger_by] : [])).size, refs(rs), undefined, "按提问的人去重。同一个人用不同身份可能算成两个。"),
    { ...metric(c, "others:median", "机器人多久答完（中位数）", median(times), refs(answered), "秒"), samples: times.length },
    { ...metric(c, "others:p90", "机器人多久答完（九成在这以内）", percent(times, .9), refs(answered), "秒"), samples: times.length },
    { ...metric(c, "others:owner", "你自己多久回复（中位数）", median(ownTimes), sampleRefs(c, own), "秒"), samples: ownTimes.length }];
  if (enough) s.charts.push({ title: `已完成样本的用时（机器人 n=${times.length}；本人 n=${ownTimes.length}）`, kind: "hbar", labels: ["机器人完成", "本人自行回复"], unit: "秒", series: [{ name: "中位数", values: [median(times)!, median(ownTimes)!] }], points: s.metrics.filter(m => ["others:median", "others:owner"].includes(m.key)) });
  else s.notes.push(`机器人的回答有 ${times.length} 个样本，你自己的回复有 ${ownTimes.length} 个。任何一边不到 10 个就不画对比，也不下“更快”的结论。`);
  grouped(c, s, "others:chat", "访客提问所在会话", rs.filter(r => r.place), r => r.place!);
  s.notes.push("你自己的回复时间取自“有人找你”的记录：对方的消息到你自己回复之间隔了多久，不读回复的内容。两边是不同的问题，只能当参照，不能直接算成省了多少时间。机器人的时间从任务开始算到任务结束，包含排队。");
  return s;
}
export function qualitySection(c: Ctx): Section {
  const s = section("quality");
  const feedback = all<{ id: string; run_id: string; polarity: string; at: string }>(c.app.db, "select id, run_id, polarity, at from feedback where at >= ? and at < ? and removed_at is null and on_bot = 1 and actor_kind != 'bot'", c.f.start, c.f.end).filter(r => c.ids.has(r.run_id));
  const fr = (xs: typeof feedback) => xs.map(r => ({ id: r.id, label: `反馈 · ${r.polarity}`, at: r.at, link: `#/runs/${r.run_id}` }));
  const feedbackRuns = new Set(feedback.map(f => f.run_id));
  if (feedback.length) for (const [pol, label] of [["positive", "正面"], ["negative", "负面"]]) {
    const fs = feedback.filter(f => f.polarity === pol);
    s.metrics.push(metric(c, `quality:${pol}`, `${label}反馈条数`, fs.length, fr(fs)), metric(c, `quality:${pol}Rate`, `${label}反馈运行占比`, ratio(new Set(fs.map(f => f.run_id)).size, feedbackRuns.size), fr(feedback), "%", "有这类反馈的任务 ÷ 收到过任何反馈的任务。同一个任务可能两种都有。"));
  }
  const ss = c.owner ? samples(c) : [];
  for (const [key, label] of [["sent", "草稿你照发了"], ["edited", "草稿你改了再发"], ["dropped", "草稿你没发"], ["auto", "自动替你答了"]]) if (ss.some(x => x.decision)) {
    const xs = ss.filter(x => x.decision === key); s.metrics.push(metric(c, `quality:draft:${key}`, label, xs.length, sampleRefs(c, xs)));
  }
  const decided = ss.filter(x => ["sent", "edited", "dropped"].includes(x.decision ?? ""));
  if (decided.length) s.metrics.push(metric(c, "quality:draft:rate", "草稿照发率", ratio(decided.filter(x => x.decision === "sent").length, decided.length), sampleRefs(c, decided), "%", "照发 ÷（照发 + 改了再发 + 没发）。自动发出的不算。"));
  const findings = all<{ id: number; code_run_id: string; check_name: string; state: string; decision: string | null; created_at: string }>(c.app.db,
    "select f.id, r.code_run_id, r.check_name, f.state, f.decision, r.created_at from review_findings f join reviews r on r.id = f.review_id where r.created_at >= ? and r.created_at < ?", c.f.start, c.f.end).filter(r => c.ids.has(r.code_run_id));
  for (const check of new Set(findings.map(f => f.check_name))) {
    const fs = findings.filter(f => f.check_name === check);
    for (const [key, label, xs] of [
      ["accepted", "采纳", fs.filter(f => f.decision === "fix" || f.decision === "later" || f.decision !== "wontfix" && ["accepted", "fixed"].includes(f.state))],
      ["rejected", "不采纳", fs.filter(f => f.decision === "wontfix" || f.state === "rejected" && !["fix", "later"].includes(f.decision ?? ""))],
    ] as const) s.metrics.push(metric(c, `quality:check:${check}:${key}`, `${check} · ${label}`, xs.length, xs.map(f => ({ id: String(f.id), at: f.created_at, label: `${check} · ${label}`, link: `#/runs/${f.code_run_id}` })), undefined, undefined, { table: "评审意见的去向", row: check, col: label }));
    const points = s.metrics.slice(-2);
    s.charts.push({ title: `评审项 · ${check}`, kind: "hbar", labels: ["采纳", "不采纳"], series: [{ name: "发现", values: points.map(m => m.value ?? 0) }], points });
    const decidedRefs = points.flatMap(m => c.records.get(m.key) ?? []);
    if (decidedRefs.length) s.metrics.push(metric(c, `quality:check:${check}:rate`, `${check} · 采纳率`, ratio(points[0].value ?? 0, decidedRefs.length), decidedRefs, "%", "采纳 ÷（采纳 + 不采纳）。没裁决的和被合并的不算。", { table: "评审意见的去向", row: check, col: "采纳率" }));
  }
  const audits = all<{ id: string; at: string; verdict: string; audit_run: string | null; space_id: string; category: string }>(c.app.db, "select id, at, verdict, audit_run, space_id, category from quality_audits where at >= ? and at < ?", c.f.start, c.f.end).filter(r => c.ids.has(r.audit_run ?? ""));
  for (const category of ["page", "level"]) {
    const as = audits.filter(a => a.category === category && a.verdict !== "unchecked");
    if (as.length) s.metrics.push(metric(c, `quality:audit:${category}`, category === "page" ? "写作抽检准确率" : "定级抽检准确率", ratio(as.filter(a => a.verdict !== "wrong").length, as.length), as.map(a => ({ id: a.id, at: a.at, label: `抽检 · ${a.verdict}`, link: "#/quality", ...(a.audit_run ? { run: a.audit_run } : {}) })), "%", "只算核完的。只有写法问题、事实没错的算准确。"));
  }
  // How replies went, read from what people said afterwards (agents/reply-outcomes.ts): a small table by who was answered.
  const outcomes = replyOutcomes(c.app, c.f.start, c.f.end).filter(o => o.label && c.ids.has(o.runId));
  if (outcomes.length) {
    const kindOf = new Map(c.runs.map(r => [r.id, r.kind]));
    const rowOf = (o: typeof outcomes[number]) => ({ guest: "别人问机器人的", "rule-fire": "规则触发的回答", agent: "交给 Agent 的" } as Record<string, string>)[kindOf.get(o.runId) ?? ""] ?? "对话里的回答";
    const refs = (xs: typeof outcomes) => xs.map(o => ({ id: o.runId, at: o.at, label: `回复 · ${o.text}${o.revised ? "（改判过）" : o.checked?.verdict === "confirmed" ? (o.checked.pick === "sweep" ? "（回扫同意）" : "（复查同意）") : ""}`, link: `#/runs/${o.runId}` }));
    const legacy = outcomes.some(o => o.label === "followup");
    const cols: [string, string, (o: typeof outcomes[number]) => boolean][] = [
      ["resolved", "解决了", o => o.label === "resolved"], ["next", "接着往下", o => o.label === "next"], ["supplement", "要补充", o => o.label === "supplement"],
      ...(legacy ? [["followup", "被追问（旧标注）", (o: typeof outcomes[number]) => o.label === "followup"] as [string, string, (o: typeof outcomes[number]) => boolean]] : []),
      ["corrected", "被纠正", o => o.label === "corrected"], ["taken", "别人接手了", o => o.label === "taken_over"], ["unclear", "看不出", o => ["unrelated", "silent", "unjudged"].includes(o.label!)],
    ];
    for (const row of [...new Set(outcomes.map(rowOf))]) {
      const rs = outcomes.filter(o => rowOf(o) === row);
      for (const [key, label, is] of cols) s.metrics.push(metric(c, `quality:reply:${row}:${key}`, `${row} · ${label}`, rs.filter(is).length, refs(rs.filter(is)), undefined, undefined, { table: "回复发出后的结果", row, col: label }));
    }
    const clear = outcomes.filter(o => CLEAR_LABELS.includes(o.label!));
    s.metrics.push(metric(c, "quality:reply:rate", "回复有用的占比", ratio(clear.filter(o => USEFUL_LABELS.includes(o.label!)).length, clear.length), refs(clear), "%", `（解决了 + 接着往下）÷（解决了 + 接着往下 + 要补充 + 被纠正 + 别人接手了${legacy ? " + 被追问" : ""}）。没人接话和看不出的不算。按回复之后大家说的话判断，不是表情；回扫过的按回扫的结论。`));
    const revised = outcomes.filter(o => o.revised);
    const modelled = outcomes.filter(o => o.first && o.first.confidence !== null);
    if (modelled.length) s.metrics.push(metric(c, "quality:reply:revised", "被复盘改判的", revised.length, refs(revised), undefined, `第一遍由决策模型标（${modelled.length} 条），是临时的；回扫、夜间复盘的评判和 coach 读了整段对话认为标错了就改，本人也可以在运行页改。`));
    // The sweep (agents/outcome-review.ts), and the nightly reading before it: how often it agreed with the
    // first pass, counted over answers the decision model labelled (the others had no first pass to agree with).
    const checked = outcomes.filter(o => o.checked);
    const judgedFirst = checked.filter(o => o.first && o.first.confidence !== null);
    if (checked.length) {
      const agreed = (xs: typeof outcomes) => xs.filter(o => o.checked!.verdict === "confirmed").length;
      const sampled = checked.filter(o => o.checked!.pick === "sample");
      const swept = outcomes.filter(o => o.swept);
      s.metrics.push(
        metric(c, "quality:reply:checked", swept.length ? "回扫过的" : "夜里复查过的", checked.length, refs(checked), undefined, "回答发出一天后，由 outcome-reviewer 读这个会话的整段对话，把回答分成件，重新判每次回答的结果；第一遍的标注留着。本人标的和按表情记的不改。"),
        ...(judgedFirst.length ? [metric(c, "quality:reply:agree", "回扫同意第一遍的占比", ratio(agreed(judgedFirst), judgedFirst.length), refs(judgedFirst), "%", "只算第一遍由决策模型标过的：回扫给的结果和它一样的占多少，就是第一遍有多可信。")] : []),
      );
      if (sampled.length) s.metrics.push(metric(c, "quality:reply:agree:sample", "随机抽查里同意第一遍的占比", ratio(agreed(sampled), sampled.length), refs(sampled), "%", "回扫之前的夜里复查每晚随机抽的、第一遍有把握的回答。条数少时只作参考。"));
      const left = outcomes.filter(o => !o.swept && o.label && o.label !== "unjudged");
      if (swept.length && left.length) s.metrics.push(metric(c, "quality:reply:unswept", "还没回扫的", left.length, refs(left), undefined, "发出不满一天的回答，或回扫还没扫到的：它们按第一遍的临时结论算。"));
    }
    // Who judged (reply-outcomes.ts `judgeOf`): models read the same conversation differently, so each
    // judge's answers are counted on their own, and a period read by several says so.
    const judges = new Map<string, typeof outcomes>();
    for (const o of outcomes) if (o.judge) judges.set(o.judge, [...(judges.get(o.judge) ?? []), o]);
    const byCount = [...judges].sort((a, b) => b[1].length - a[1].length);
    for (const [judge, js] of byCount) {
      const jc = js.filter(o => CLEAR_LABELS.includes(o.label!));
      s.metrics.push(
        metric(c, `quality:reply:judge:${judge}:n`, `${judge} · 回扫的回答`, js.length, refs(js), undefined, undefined, { table: "回扫的判官", row: judge, col: "回扫的回答" }),
        metric(c, `quality:reply:judge:${judge}:rate`, `${judge} · 回复有用的占比`, ratio(jc.filter(o => USEFUL_LABELS.includes(o.label!)).length, jc.length), refs(jc), "%", "只算这个判官回扫的回答，算法同“回复有用的占比”。", { table: "回扫的判官", row: judge, col: "回复有用的占比" }),
      );
    }
    if (byCount.length) s.judges = byCount.map(([judge]) => judge);
    if (byCount.length > 1) s.notes.push(`这一段的回答由 ${byCount.length} 个模型回扫过（${byCount.map(([judge, js]) => `${judge} ${js.length} 次`).join("、")}）。不同模型判的松紧不一样，合在一起的占比只作参考，按“回扫的判官”一表分开看；要统一，用现在的判官重判（回补时带 rejudge）。`);
  }
  const replay = replayRows(c);
  for (const [key, label] of [["win", "夜间复盘：改了更好"], ["tie", "夜间复盘：没差别"], ["loss", "夜间复盘：改了更差"]]) if (replay.length) {
    const rs = replay.filter(r => r.verdict === key); s.metrics.push(metric(c, `quality:replay:${key}`, label, rs.length, replayRefs(rs)));
  }
  const decisions = c.owner ? all<{ id: string; at: string; scene: keyof typeof DECISION_SCENES; choice: string; taken: string; stop_choice: string | null; label: string | null; ref: string | null }>(c.app.db, 'select id, at, scene, choice, taken, stop_choice, label, ref from decisions where adopted=1 and at >= ? and at < ?', c.f.start, c.f.end).filter(d => d.ref && c.ids.has(d.ref)) : [];
  if (decisions.length) {
    const dr = (xs: typeof decisions) => xs.map(d => ({ id: d.id, at: d.at, label: `决策 · ${DECISION_SCENES[d.scene]?.label ?? d.scene}`, link: `#/runs/${d.ref}` }));
    const misses = decisions.filter(d => d.taken === (d.stop_choice ?? DECISION_SCENES[d.scene]?.risky) && d.label === "needed");
    const lowered = decisions.filter(d => d.choice !== d.taken);
    s.metrics.push(metric(c, "quality:misses", "决策已知漏看", misses.length, dr(misses)), metric(c, "quality:lowered", "决策模型把握不够、改按谨慎处理", lowered.length, dr(lowered)));
  }
  if (feedback.length) {
    const days = [...new Set(feedback.map(f => localDay(f.at, c.app.config.timezone)))].sort();
    s.charts.push({ title: "每天收到的反馈", kind: "line", labels: days, series: ["positive", "negative"].map((p, i) => ({ name: i ? "负面" : "正面", values: days.map(d => feedback.filter(f => f.polarity === p && localDay(f.at, c.app.config.timezone) === d).length) })), points: days.flatMap(d => ["positive", "negative"].map(p => { const fs = feedback.filter(f => f.polarity === p && localDay(f.at, c.app.config.timezone) === d); return metric(c, `quality:day:${d}:${p}`, `${d} · ${p === "positive" ? "正面" : "负面"}`, fs.length, fr(fs)); })) });
  }
  if (!s.metrics.length) s.empty = "这段时间还没有可以数的：没有表情反馈、草稿、评审、抽检或复盘的记录。";
  s.notes.push("评审意见里没有裁决的和被合并的，不算作不采纳。抽检、复盘和决策记录里，对不上这段时间任务的旧记录没有算进来。");
  return s;
}
export type ReplayRow = { id: string; at: string; base_run_id: string; verdict: string | null; skill: string | null };
export function replayRows(c: Ctx) { return all<ReplayRow>(c.app.db, "select id, at, base_run_id, verdict, json_extract(variant, '$.skillName') skill from replays where at >= ? and at < ?", c.f.start, c.f.end).filter(r => c.ids.has(r.base_run_id)); }
export const replayRefs = (xs: ReplayRow[]) => xs.map(r => ({ id: r.id, at: r.at, label: `复盘 · ${r.verdict ?? "未裁决"}`, link: "#/agents", run: r.base_run_id }));
