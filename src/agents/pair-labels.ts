/** User-facing names and command aliases; storage and role ids stay stable. */
const PAIR_NAME = "Pair";
/** The command people type. */
const PAIR_COMMAND = "pair";
export const PAIR_LABELS = {
  name: PAIR_NAME, double: "双答", doubling: "在双答", doubleSettingsTitle: `${PAIR_NAME}：双答`, doubleDisabled: "请在设置里打开 pairing.double.enabled，再用 /pair 双答 点名。", watch: "盯着", watchVerdicts: { ok: "正常", nudge: "建议", "ask-owner": "请本人定" }, watchSkipped: { "no-ai": "没有合适 AI", capacity: "名额已满", quota: "额度不足" }, watchSettingsTitle: `${PAIR_NAME}：盯着`, watchChoices: ["继续", "照建议改", "停下这一轮"], scout: "帮查", check: "检查", checking: "在复核", scouting: "在补查",
  followup: "先发后补", hold: "查完再发", checkHold: "先拦", supplement: "补充：", correction: "更正：",
  revision: `核对 ${PAIR_NAME} 补查`, settingsTitle: `${PAIR_NAME}：帮查`, checkSettingsTitle: `${PAIR_NAME}：交卷检查`,
  presets: { off: "关", frugal: "省", steady: "稳", custom: "自定义" },
} as const;
export const PAIR_COMMAND_ALIASES = {
  name: PAIR_COMMAND,
  actions: { "帮查": "scout", "查完再发": "scout-hold", "先发后补": "scout-followup",
    "双答": "double", "双答 关": "double-off", "盯着": "watch", "盯着 关": "watch-off", "检查": "check", "检查 先拦": "check-hold", "检查 先发后补": "check-followup",
    "稳": "steady", "省": "frugal", "关": "off" },
} as const;
export const pairUsage = () => `/${PAIR_COMMAND_ALIASES.name} [${Object.keys(PAIR_COMMAND_ALIASES.actions).join("|")}]`;
export type PairDisplay = { notes?: number; beforeAnswer?: number; checked?: boolean; gaps?: number; must?: number; checkChanged?: boolean; looks?: number; nudges?: number; askedOwner?: boolean };
export function pairingLine(p: PairDisplay, web = false) {
  const lines: string[] = [];
  if (p.notes !== undefined) lines.push(`${PAIR_LABELS.name} 提醒${web ? "了" : ""} ${p.notes} 条，回答前送到 ${p.beforeAnswer ?? 0} 条`);
  if (p.checked) lines.push(p.gaps ? `复核出 ${p.gaps} 处${p.checkChanged ? "，已补" : ""}` : "复核：通过");
  if (p.nudges || p.askedOwner) lines.push(`看了 ${p.looks ?? 0} 次进展，提醒 ${p.nudges ?? 0} 条${p.askedOwner ? "，问了本人" : ""}`);
  return lines.join(" · ");
}
