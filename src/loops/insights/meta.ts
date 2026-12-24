// The data page's sections before they are counted: their words, the group the page lists them
// under, and the filters of their own. The builders (sections.ts, sections-work.ts, tokens.ts) fill them.
import type { Section, SectionFilter } from "./types.ts";

/** The page's groups, in order: the navigation lists each group's sections under its name. */
export const GROUPS = [
  { id: "use", title: "用量" }, { id: "spend", title: "花费" }, { id: "notify", title: "提醒" }, { id: "answers", title: "回答" },
  { id: "code", title: "编码与流程" }, { id: "knowledge", title: "知识" }, { id: "system", title: "服务" },
] as const;
export type GroupId = (typeof GROUPS)[number]["id"];

export const TOKEN_SPLITS = [
  { value: "model", label: "模型" }, { value: "backend", label: "后端" }, { value: "scene", label: "任务（场景）" }, { value: "kind", label: "运行种类" },
  { value: "profile", label: "Agent" }, { value: "origin", label: "谁发起的" }, { value: "space", label: "空间" }, { value: "person", label: "人" },
];
export const TOKEN_PARTS = [{ value: "all", label: "合计" }, { value: "input", label: "输入" }, { value: "output", label: "输出" }, { value: "cached", label: "缓存读" }];

type Meta = { title: string; description: string; group: GroupId; filters?: SectionFilter[]; optional?: boolean };
export const META: Record<string, Meta> = {
  usage: { group: "use", title: "用了多少", description: "这段时间 omem 做了多少件事、有几个人在用。系统自己的整理，和没有新动静的定时巡检，另外算，不计在内。" },
  coverage: { group: "use", title: "用在哪", description: "这些事按用途、空间和 Agent 分别是多少。会话只数次数，不读消息内容。" },
  shield: { group: "notify", title: "替你挡了多少", description: "别人在群里 @ 你或私聊你时，omem 先看了多少、筛掉多少、替你查了多少，以及你看到提醒以后的反应。" },
  notices: { group: "notify", title: "每天提醒了几条", description: "omem 每天直接推给你几条，几条攒到汇总时间一起发，哪类最多。每天的上限在 设置 → 通知与打扰 里改。" },
  others: { group: "answers", title: "给别人带来什么", description: "同事和别的机器人直接问 omem 的次数，以及多久得到回答。旁边是你自己以往回复别人花的时间，供参照。" },
  quality: { group: "answers", title: "做得怎么样", description: "只数有记录的：大家点的表情、回复草稿你发没发、评审意见采没采纳、每晚抽检和复盘的结果。没人反馈不等于满意。" },
  delivery: { group: "code", title: "编码交付", description: "交给 omem 写代码的事：发起了多少、评审通过多少、已经用上多少。同一次交办的后续几轮算在一起。" },
  flows: { group: "code", optional: true, title: "流程", description: "走流程的事项在各段花了多久、其中等你多久、卡住多久、你要求返工几次。只数这段时间里的部分。" },
  study: { group: "code", optional: true, title: "研究", description: "只数记录里的试验、发现和结束的方向。发现多少不代表做得好坏。" },
  knowledge: { group: "knowledge", title: "知识用上了没有", description: "页面有没有被读、记忆有没有被用上。页面的阅读没有记下是回答时读的还是整理时读的，这里放在一起。",
    filters: [{ key: "kind", label: "看哪类", kind: "segmented", choices: [{ value: "all", label: "全部" }, { value: "page", label: "页面" }, { value: "memory", label: "记忆" }, { value: "definition", label: "口径条目" }] }] },
  distill: { group: "knowledge", title: "留下了什么", description: "回扫和事项收尾提名的值得留下的事，由 Wiki 的写作角色核实后写成页面、经验、查法技能或口径条目，或者否掉；写成的之后有没有被用上。" },
  tokens: { group: "spend", title: "用了多少 token", description: "各次运行报上来的输入、输出和缓存读 token，按模型、后端、任务、谁发起的等拆开看。不是每种后端都报 token：没报的不当零，单独数出来。",
    filters: [{ key: "by", label: "按什么拆", choices: TOKEN_SPLITS }, { key: "part", label: "看哪部分", kind: "segmented", choices: TOKEN_PARTS }] },
  sends: { group: "spend", title: "发了多少次模型请求", description: "决策模型、不建运行的一次性调用和 Agent 启动各发了多少次，被限流或额度拒绝了多少。只数真正发出去的请求，排队等到过期的不算。" },
  yield: { group: "spend", title: "后台任务留下了什么", description: "每类后台任务启动了几次，读了多少 token，写下了什么。点安静结束的次数或占比，查看这些运行。" },
  cost: { group: "spend", title: "花了多少时间", description: "各个后端和模型跑了多少次、一共跑了多久。几件事同时跑的时间会相加；这不是账单，也不是费用。" },
};
export const section = (id: string): Section => ({ id, title: META[id]?.title ?? id, description: META[id]?.description ?? "", metrics: [], charts: [], notes: [] });
/** A section's own filters as given, each checked against its choices (an unknown value is the default). */
export function paramsOf(filters: SectionFilter[] | undefined, given: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries((filters ?? []).map(f => [f.key, f.choices.some(c => c.value === given?.[f.key]) ? given![f.key] : f.choices[0].value]));
}
