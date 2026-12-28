/**
 * 场景定义同时供配置、设置页、报告和成员的账号页使用。门槛只限制 risky，其他答案照常执行。
 * `personal`：判的是要不要打扰某个人、替某个人做，门槛每个成员可以自己定，没定的用全局的。值是它在账号页跟着哪份判断方案，
 * 没有这份方案的单独列。只给判断时知道替谁判、又真会替成员判的场景写。
 */
export const DECISION_SCENES = {
  route: { label: "AI 组选型", risky: "decision", cautious: "static", default: 0.55, help: "首选组达到门槛并领先第二名至少 0.15 时采用模型排序，否则按规则里的组顺序。" },
  heartbeat: { label: "要不要起一次巡检", risky: "no", cautious: "yes", default: 0.6, help: "有这么大把握不用看，才跳过助手巡检。" },
  watch: { label: "盯着的群有新消息要不要看", risky: "no", cautious: "yes", default: 0.6, personal: "watch", help: "你让助手盯着的群来了新消息，有这么大把握不用看，才跳过这一批；不到就让助手看一眼。" },
  follow: { label: "事项有新动静要不要跟进", risky: "no", cautious: "yes", default: 0.6, personal: "follow", help: "你的事项有了新内容，有这么大把握和它无关，才跳过；不到就让助手读一遍、更新这件事。" },
  meeting: { label: "会上这一段要不要听", risky: "no", cautious: "yes", default: 0.6, help: "有这么大把握这一段会上说的和你无关，才不让旁听的 Agent 看（攒到下一段再判断）。" },
  triage: { label: "有人找你时怎么处理", risky: "ignore", cautious: "notify", default: 0.6, personal: "triage", help: "有这么大把握不用管，才不提醒你；不到就给你发一句简短提醒。" },
  progress: { label: "直接答复", risky: "yes", cautious: "no", default: 0.7, personal: "triage", help: "回复设成自动时，有这么大把握不用你拍板，才由机器人直接答复对方；不到就先来问你。" },
  item: { label: "要不要替你建事项", risky: "keep", cautious: "candidate", default: 0.6, personal: "item", help: "后台想替你建事项时，有这么大把握你会要，才直接建；不到就由助手先自己跟着（不提醒、不问你，7 天没动静就放下，事项页“助手先跟着的”能看到）。" },
  "step-ask": { label: "下一步要不要来问你", risky: "ask", cautious: "record", default: 0.8, personal: "step-ask", help: "有这么大把握非你不可，才发卡问你；不到就只记在事项上。" },
  "meeting-outcomes": { label: "会议结果要不要记到事项上", risky: "record", cautious: "skip", default: 0.7, help: "有这么大把握这场会的决定和待办属于这件事，才记进去；不到就留在会议纪要里，不来问你。" },
  firstlook: { label: "帮你回复的结论", risky: "yes", cautious: "no", default: 0.7, help: "快模型说已经答完时，有这么大把握它答够了，才不起深度运行。" },
  "notify-known": { label: "后台通知要不要推给你", risky: "yes", cautious: "no", default: 0.8, help: "有这么大把握你已知道结论且无需你采取新行动，才略过后台通知的飞书推送。" },
  situation: { label: "持续跟进归属", risky: "new", cautious: "merge", default: 0.5, help: "持续跟进的规则又来一条信号、已有几回在进行时，有这么大把握它是新的一次，才另开一回；不到就并进最像的那一回。" },
  "request-tier": { label: "需求定级", risky: "*", cautious: "拿不准", default: 0.6, help: "有这么大把握，才按决策模型选的级别定；不到就记“拿不准”。" },
  "wiki-exam": { label: "考 Wiki 页面", risky: "no", cautious: "yes", default: 0.8, help: "有这么大把握页面答不出一个问题，才让写作者改一次。" },
  "flow-blocker": { label: "流程卡点复核", risky: "yes", cautious: "no", default: 0.7, help: "有这么大把握新情况可能改变卡点，才单独核对这一步的进展。" },
  "output-check": { label: "输出检查", risky: "no", cautious: "yes", default: 0.7, help: "有这么大把握没做到，才算没过：退回去改一次，或者记下来。" },
  "ingest-kind": { label: "要细读的这批主要说什么", risky: "chat", cautious: "unsure", default: 0.7, help: "有这么大把握只是闲聊或已知的，才不细读。类别和对上的事项也要有这么大把握，才告诉精读。" },
} as const;
export type DecisionScene = keyof typeof DECISION_SCENES;
/** 门槛能按人的场景。 */
export type PersonalScene = { [K in DecisionScene]: typeof DECISION_SCENES[K] extends { personal: string } ? K : never }[DecisionScene];
export const isPersonal = (scene: DecisionScene): scene is PersonalScene => "personal" in DECISION_SCENES[scene];
export const PERSONAL_SCENES = (Object.keys(DECISION_SCENES) as DecisionScene[]).filter(isPersonal);
export const decisionThresholdDefaults = () => Object.fromEntries(Object.entries(DECISION_SCENES).map(([k, v]) => [k, v.default])) as Record<DecisionScene, number>;

export type DecisionSceneReport = {
  scene: DecisionScene; label: string; risky: number; cautious: string; default: number; help: string;
  threshold: number; records: number; lowered: number; needed: number; unneeded: number; unclear: number;
  misses: number; wasted: number; labelledRiskyChoices: number; labelled: number; labelsEnabled: boolean;
  thresholds: { threshold: number; risky: number; labelled: number; misses: number }[];
  suggested: number | null; suggestion: string;
};
/** 成员账号页上的一行：这个场景的门槛现在是多少、默认多少、是不是自己设的，按自己的记录建议多少。 */
export type MyThreshold = { scene: PersonalScene; value: number; default: number; own: boolean; suggested: number | null; note: string };
export type RouteResults = { completed: number; settled: number; pending: number };
export type RouteClassReport = { classId: string; name: string; decision: RouteResults; static: RouteResults };
export type DecisionModelReport = {
  task: string; questionId?: string; model: string; shadow: boolean; answers: number; agreement: number; misses: number; wasted: number;
};
export type DecisionReport = { days: number; scenes: DecisionSceneReport[]; routes: RouteClassReport[]; models: DecisionModelReport[]; tasks: { id: string; label: string }[] };

export function completionRate({ completed, settled }: RouteResults) {
  return settled ? `${Math.round(100 * completed / settled)}%（${completed}/${settled}）` : "暂无已知结果";
}
