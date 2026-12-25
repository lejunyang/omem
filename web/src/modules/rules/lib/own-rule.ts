import { checkDefinition, newAction, newTrigger } from "./space-rule";
import type { Condition } from "../components/RuleConditions.vue";
import { TRIGGERS, type Action, type Firing, type Rule } from "./rule-model";

/** 自己的规则（`/api/rules/personal`，src/loops/rules/members/personal.ts）：能选什么由服务端给，页面不另列一份。 */
export type OwnOptions = {
  fields: Record<string, Record<string, string>>;
  omemTypes: { type: string; label: string }[];
  objectKinds: { kind: string; label: string; statuses: Record<string, string> }[];
  chats: Choice[];
  /** 交给助手时能放到哪个空间，第一个是个人空间（默认）。 */
  spaces: Choice[];
  contexts: Choice[];
};
type Choice = { id: string; name: string };
/** `stopped`：为什么现在不触发；null 就是照常。 */
export type OwnRule = Rule & { id: string; stopped: string | null; firings: Firing[] };
export type OwnRules = { edit: boolean; ai: boolean; max: number; options: OwnOptions; rules: OwnRule[] };

export const ownTriggers = TRIGGERS.filter((t) => ["message", "doc", "object", "omem", "schedule"].includes(t.value));
export const choices = (list: Choice[]) => list.map((c) => ({ value: c.id, label: c.name }));

/** 字段名里括号前是名字，括号里是说明。 */
const split = (label: string) => /^(.+?)（(.+)）$/.exec(label)?.slice(1) ?? [label, ""];
const RUN_KINDS = [{ value: "ask", label: "问答" }, { value: "agent", label: "Agent" }, { value: "code", label: "编码" }];

function valuesOf(c: Condition | null, field: string): string[] {
  if (!c) return [];
  if ("all" in c) return c.all.flatMap((x) => valuesOf(x, field));
  if ("any" in c) return c.any.flatMap((x) => valuesOf(x, field));
  if ("not" in c) return valuesOf(c.not, field);
  return c.field === field && typeof c.value !== "boolean" ? [c.value].flat() : [];
}

/** 条件编辑器要的几份清单：短名字、说明、能直接选的值、是或否的字段。 */
export function ownConditions(o: OwnOptions, { trigger, conditions }: Pick<Rule, "trigger" | "conditions">, spaces: Choice[]) {
  const all = Object.entries(o.fields[trigger.event] ?? {}).map(([field, label]) => [field, ...split(label)] as const);
  const values: Record<string, { value: string; label: string }[]> = {
    // 写着的群他已经不在里面了：照样列出来，不显示成没选。
    "chat.id": [...choices(o.chats), ...valuesOf(conditions, "chat.id").filter((id) => !o.chats.some((c) => c.id === id)).map((id) => ({ value: id, label: "你已经不在的群" }))],
    "sender.kind": [{ value: "owner", label: "我自己" }, { value: "user", label: "别人" }, { value: "bot", label: "机器人" }],
    "doc.space": choices(spaces),
    "change.kind": [{ value: "edit", label: "内容编辑" }, { value: "comment", label: "评论" }, { value: "record", label: "多维表格记录" }, { value: "field", label: "多维表格字段" }],
    "object.kind": o.objectKinds.map((k) => ({ value: k.kind, label: k.label })),
  };
  if (trigger.omemTypes?.length && trigger.omemTypes.every((t) => t.startsWith("run."))) values["omem.kind"] = RUN_KINDS;
  return {
    fields: Object.fromEntries(all.map(([field, name]) => [field, field === "chat.id" ? "哪个群" : name])),
    descriptions: Object.fromEntries(all.filter(([field, , help]) => help && !values[field]).map(([field, , help]) => [field, help])),
    valueOptions: values,
    boolFields: all.map(([field]) => field).filter((f) => /\.(mentionsOwner|mentionsBot|inTopic|byOwner)$/.test(f)),
  };
}

const ACTIONS: { value: "notify" | "delay" | "check" | "agent" | "context"; label: string; ai?: boolean }[] = [
  { value: "notify", label: "通知我" }, { value: "delay", label: "延时" },
  { value: "check", label: "模型判断", ai: true }, { value: "agent", label: "交给助手", ai: true }, { value: "context", label: "交给我的关注", ai: true },
];
/** 没给“自己的规则里用 AI”就不列要用 AI 的；没有关注就不列“交给我的关注”。 */
export const ownActions = (o: OwnOptions, ai: boolean) => ACTIONS.filter((a) => (!a.ai || ai) && (a.value !== "context" || o.contexts.length));
export const newOwnAction = (type: typeof ACTIONS[number]["value"], o: OwnOptions): Action =>
  type === "context" ? { type, context: o.contexts[0]?.id ?? "" } : newAction(type);
export const newOwnTrigger = (event: Rule["trigger"]["event"]): Rule["trigger"] =>
  ({ ...newTrigger(event), ...(event === "omem" ? { omemTypes: ["run.failed"] } : {}) });

export const blankOwnRule = (): Rule => ({
  name: "", description: "", enabled: true, trigger: newOwnTrigger("message"),
  conditions: { all: [{ field: "message.text", op: "contains", value: "" }] }, judge: "code", judgeWith: "decision", actions: [newAction("notify")],
});

/** 存的、试的都是这一份：规则本身，不带记录和状态。 */
export function ownBody(r: Rule) {
  checkDefinition(r, "通知我、交给助手或我的关注");
  return { name: r.name.trim(), description: r.description.trim() || r.name.trim(), enabled: r.enabled, trigger: r.trigger, conditions: r.conditions, judge: r.judge, judgeWith: r.judgeWith, actions: r.actions };
}
