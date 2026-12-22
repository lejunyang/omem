/** What capture does with the chats of a kind (src/adapters/channels/lark/personal/chats.ts): the same words in 设置 → 采集 and on a member's account page. */
export type Policy = "ingest" | "involved" | "store" | "skip";
export type PolicyKind = "p2p" | "bot" | "group" | "topic" | "muted";
export type PolicyOption = { value: Policy; label: string; hint: string };

export const policyOptions: PolicyOption[] = [
  { value: "ingest", label: "保存并整理", hint: "每批新消息都交给助理整理成记忆和事项" },
  { value: "involved", label: "与我有关时整理", hint: "保存；你发言、被 @ 或参与的话题有新消息时才整理" },
  { value: "store", label: "只保存", hint: "可检索、可引用，不整理" },
  { value: "skip", label: "不读取", hint: "" },
];
export const policyLabel = Object.fromEntries(policyOptions.map((o) => [o.value, o.label])) as Record<Policy, string>;
export const policyKinds: { kind: PolicyKind; label: string; hint: string }[] = [
  { kind: "p2p", label: "单聊（人）", hint: "和同事的一对一聊天" },
  { kind: "bot", label: "机器人单聊", hint: "通知、审批、工单助手等应用发来的消息" },
  { kind: "group", label: "普通群", hint: "" },
  { kind: "topic", label: "话题群", hint: "按话题回复的群" },
  { kind: "muted", label: "免打扰的会话", hint: "你设了免打扰的群和单聊，优先于上面的类型" },
];
