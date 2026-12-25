import type { Condition } from "../components/RuleConditions.vue";
import { fullRule, type SharedRule } from "./rule-access";
import { TRIGGERS, type Action, type Rule } from "./rule-model";

// Only fields available without private chat, profile or destination lookups.
// The enclosing space is fixed. Space selectors are never offered as free text.
const chat = { "chat.name": "群名", "chat.kind": "会话类型" };
export const fields: Record<string, Record<string, string>> = {
  message: {
    "message.text": "消息内容", "message.type": "消息类型", "message.cardTitle": "卡片标题", "message.labels": "消息上的标签",
    "message.mentionsOwner": "@ 了主人", "message.mentionsBot": "@ 了机器人", "message.inTopic": "在话题里",
    "sender.name": "发送人", "sender.kind": "发送人类型", ...chat,
  },
  "chat-new": chat,
  doc: { "doc.title": "文档标题", "doc.type": "文档类型", "doc.location": "文档所在目录", "change.kind": "变化类型", "change.text": "变化的内容", "change.added": "新增文字", "change.editor": "修改人" },
  object: { "object.title": "对象标题", "object.kind": "对象类型", "object.status": "新状态", "object.from": "原状态", "object.change": "变化类型", "object.note": "变化说明" },
  omem: { "omem.title": "标题", "omem.kind": "类型", "omem.type": "事件", "omem.status": "新状态", "omem.from": "原状态", "omem.text": "内容", "omem.item": "关联事项",
    "omem.side": "指标偏高偏低（up / down）", "omem.value": "指标现在的数", "omem.usual": "指标平时的数", "omem.change": "指标比平时差百分之几", "omem.dims": "指标按什么拆开的哪一份", "omem.day": "指标是哪天的数" },
  schedule: {},
};
export const triggers = TRIGGERS.filter(t => Object.hasOwn(fields, t.value));
export const events = [
  { value: "run.done", label: "运行结束" }, { value: "run.failed", label: "运行失败" },
  { value: "review.done", label: "评审结束" }, { value: "item.created", label: "新事项" },
  { value: "item.status", label: "事项状态变化" }, { value: "flow.stage", label: "流程阶段变化" },
  { value: "metric.crossed", label: "工作指标越过门槛" }, { value: "metric.back", label: "工作指标回到门槛内" },
];
export const ops = ["contains", "equals", "startsWith", "endsWith", "in", "matches", "gte", "lte", "is"];
/** The figures of a metric are compared as numbers. */
export const metricOps = Object.fromEntries(["omem.value", "omem.usual", "omem.change"].map(f => [f, ["gte", "lte", "equals"]]));
export const actions = [
  { value: "notify" as const, label: "通知主人" },
  { value: "delay" as const, label: "延时" },
  { value: "check" as const, label: "模型判断" },
  { value: "agent" as const, label: "交给主助手" },
  { value: "create-item" as const, label: "建一件事项" },
  { value: "start-flow" as const, label: "开始流程" },
];
type Step = typeof actions[number]["value"];
export function newAction(type: Step): Action {
  switch (type) {
    case "notify": return { type, urgent: false };
    case "delay": return { type, minutes: 15 };
    case "check": return { type, question: "" };
    case "agent": return { type, spec: "assistant", task: "", reply: "none", ownTopic: false };
    case "create-item": return { type, title: "" };
    case "start-flow": return { type, flow: "" };
  }
}
export function newTrigger(event: Rule["trigger"]["event"]): Rule["trigger"] {
  return { event, once: "event", waitMinutes: 0, unless: [],
    ...(event === "omem" ? { omemTypes: ["item.status"] } : {}),
    ...(event === "schedule" ? { cron: "0 9 * * 1-5" } : {}) };
}
export function blankRule(spaceId: string): Rule {
  return { spaceId, name: "", description: "", enabled: false, trigger: newTrigger("message"),
    conditions: { all: [{ field: "message.text", op: "contains", value: "" }] },
    judge: "code", judgeWith: "decision", actions: [newAction("notify")] };
}

function supported(c: Condition, event: string): boolean {
  if ("all" in c) return c.all.every(x => supported(x, event));
  if ("any" in c) return c.any.every(x => supported(x, event));
  if ("not" in c) return supported(c.not, event);
  return Object.hasOwn(fields[event], c.field) && ops.includes(c.op);
}
function complete(c: Condition): boolean {
  if ("all" in c) return c.all.length > 0 && c.all.every(complete);
  if ("any" in c) return c.any.length > 0 && c.any.every(complete);
  if ("not" in c) return complete(c.not);
  return typeof c.value === "boolean" || (Array.isArray(c.value) ? c.value.length > 0 : !!c.value.trim());
}
function safeStep(a: Action, space: string) {
  if (a.type === "agent") {
    if ((a.space && a.space !== space) || a.spec !== "assistant" || a.reply !== "none" || a.ownTopic) return false;
    return Object.keys(a).every(k => ["type", "space", "spec", "task", "reply", "ownTopic"].includes(k));
  }
  return a.type === "notify" || a.type === "check" || a.type === "delay";
}
function supportedRule(r: Rule, space: string) {
  const t = r.trigger;
  return r.spaceId === space && !r.conversationId && !r.origin && Object.hasOwn(fields, t.event)
    && !t.docs?.length && !t.fast && !t.pollMinutes && (!r.conditions || supported(r.conditions, t.event))
    && r.actions.every(a => safeStep(a, space));
}
export function canEditSpaceRule(r: SharedRule, space: string): r is Rule & { id: string } {
  return r.canEdit === true && fullRule(r) && supportedRule(r, space);
}

/** What saving needs of any rule edited here; the last step has to be one that does something (`ends`: which those are). */
export function checkDefinition(r: Rule, ends: string) {
  if (!r.name.trim()) throw new Error("请写一个规则名");
  const t = r.trigger;
  if (r.conditions && !complete(r.conditions)) throw new Error("请填完整每条条件，或移除空白条件");
  if (!r.conditions && r.judge !== "ai" && ["message", "chat-new", "doc"].includes(t.event)) throw new Error("请添加触发条件");
  if (t.event === "omem" && !t.omemTypes?.length) throw new Error("请至少选一种事件");
  const last = r.actions.at(-1);
  if (!last || last.type === "delay" || last.type === "check") throw new Error(`最后一步要是真做一件事：${ends}`);
}

// Send the same shape as the global editor, without destinations, history or administrative options.
export function spaceBody(r: Rule, space: string) {
  if (!supportedRule(r, space)) throw new Error("这条规则超出了当前空间的编辑范围。");
  checkDefinition(r, "通知主人、交给主助手、建事项或开始流程");
  const t = r.trigger;
  return {
    spaceId: space, name: r.name.trim(), description: r.description.trim() || r.name.trim(), enabled: r.enabled,
    trigger: { event: t.event, once: t.once, waitMinutes: t.waitMinutes, unless: t.unless,
      ...(t.event === "schedule" ? { cron: t.cron } : {}),
      ...(t.event === "omem" ? { omemTypes: t.omemTypes } : {}),
      ...(t.event === "object" ? { objectKind: t.objectKind, objectStatuses: t.objectStatuses, objectChanges: t.objectChanges } : {}) },
    conditions: r.conditions, judge: r.judge, judgeWith: r.judgeWith,
    actions: r.actions.map(a => {
      switch (a.type) {
        case "agent": return { ...newAction("agent"), task: a.task, space };
        case "notify": return { type: a.type, urgent: a.urgent };
        case "check": return { type: a.type, question: a.question };
        case "delay": return { type: a.type, minutes: a.minutes };
        case "create-item": return { type: a.type, title: a.title, owner: a.owner };
        case "start-flow": return { type: a.type, flow: a.flow };
        default: throw new Error("不支持这个动作");
      }
    }),
  };
}
