/**
 * 改一件事自己的步骤（src/loops/flows/team/steps.ts）：选择框里的值怎么写成接口要的样子，和模板不同的地方怎么说。
 */
import type { FlowSteps, FlowView } from "./flow.js";

export type Carriers = { people: { id: string; name: string }[]; roles: { id: string; label: string; who: string | null }[] };
type Option = { value: string; label: string; hint?: string };
type Carrier = string | { run: object } | { person: string } | { role: string };

const named = (c: Carriers): Option[] => [
  ...c.roles.map((r) => ({ value: `role:${r.id}`, label: r.label, hint: r.who ? `团队设置里现在是${r.who}，换了人这里跟着换` : "团队设置里还没设人，先算事项主人的" })),
  ...c.people.map((p) => ({ value: `person:${p.id}`, label: p.name })),
];
/** 这一段能交给谁。 */
export const carrierOptions = (c: Carriers): Option[] => [{ value: "run", label: "助手", hint: "轮到时起一次运行" }, { value: "person:item-owner", label: "事项主人" }, ...named(c), { value: "wait", label: "只等进展", hint: "没有人做，等别处有结果" }];
/** 开始前问谁。 */
export const gateOptions = (c: Carriers): Option[] => [{ value: "auto", label: "不问，轮到就开始" }, { value: "confirm", label: "先问事项主人" }, ...named(c).map((o) => ({ ...o, label: `先问${o.label}` }))];

function ref(value: string) {
  const at = value.indexOf(":");
  return at < 0 ? null : { [value.slice(0, at)]: value.slice(at + 1) } as { person: string } | { role: string };
}
export const carrierOf = (value: string): Carrier => ref(value) ?? (value === "run" ? { run: {} } : value);
export const gateOf = (value: string) => ref(value) ?? value;

/** 和模板不同的地方，一条一句。 */
export function differenceLines(steps: FlowSteps, name: (id: string) => string, day: (at: string) => string): string[] {
  return [
    ...steps.changed.flatMap((c) => c.added ? [`加了「${name(c.id)}」`] : [c.by && `「${name(c.id)}」换了人，模板里是${c.by}`, c.gate && `「${name(c.id)}」改了关卡，模板里是${c.gate}`].filter((x): x is string => !!x)),
    ...steps.removed.map((r) => `去掉了「${r.name}」（${r.by}，${day(r.at)}）`),
  ];
}
/** 按级别没有的阶段：“方案（常规需求、大需求才有）”。 */
export const leftLine = (steps: FlowSteps) => steps.left.map((s) => `${s.name}（${s.tiers.join("、")}才有）`).join("、");
/** 有没有一处他能改的：没有就不出“改这件事的步骤”。 */
export const canChange = (v: FlowView) => !!v.addStep || v.stages.some((s) => s.may && (s.may.remove || s.may.by || s.may.gate));
