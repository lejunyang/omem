import { runKinds } from "../agent/run/run-kinds.ts";
import { contextDeclaration, contextPredicate } from "./context-registry.ts";
import type { Condition, InjectionInput, Slot } from "./context-types.ts";
import { modules } from "./sync.ts";

const known = new Set<string>(["chat", "background", "memory-write", "awareness", "situation", "data", "item-watch", "help", ...runKinds]);

export class UnknownScene extends Error {}

export type ConditionInput = Pick<InjectionInput, "tools" | "scene"> & { localTools: boolean };

/** 校验使用全部声明，包括关闭的模块和种类；可用的 context:<id> 由调用方放进 scene。 */
function validateScene(word: string, heading: string): void {
  const key = word.replace(/^!/, "");
  const valid = key.startsWith("context:") ? !!contextDeclaration(key.slice("context:".length))
    : known.has(key) || modules().some(m => Object.hasOwn(m.runKinds ?? {}, key));
  if (!valid) throw new UnknownScene(`${heading.trim()} 有未知场景词：${word}`);
}

/** when/tools 各自合并；Condition.needs 是单值，多行能力条件各保留一项并取 AND。 */
export function parseContextConditions(comments: string, heading = ""): Condition[] {
  const condition: Condition = {};
  const when: string[][] = [];
  const tools: string[][] = [];
  const conditions = [condition];
  for (const [, kind, value] of comments.matchAll(/<!-- (tools|needs|when): (.*?) -->/g)) {
    const words = value.trim().split(/\s+/);
    if (kind === "when") {
      for (const word of words) validateScene(word, heading);
      when.push(words);
    } else if (kind === "tools") {
      tools.push(words);
    } else if (value === "local" || value === "tools") {
      conditions.push({ needs: value });
    } else {
      // 旧解析把未知的 needs 值判为 false；空工具备选同样永远不满足。
      tools.push([]);
    }
  }
  if (when.length) condition.when = when;
  if (tools.length) condition.tools = tools;
  return conditions;
}

/** 先检查全部 when 词，再做静态判定，隐藏的分支也不能带未知场景词。 */
export function matchesStaticCondition(condition: Condition, input: ConditionInput): boolean {
  for (const line of condition.when ?? []) for (const word of line) validateScene(word, "");
  if (condition.when?.length && !condition.when.some(line => line.every(word =>
    word.startsWith("!") ? !input.scene.includes(word.slice(1)) : input.scene.includes(word)))) return false;
  if (condition.tools && !condition.tools.every(line => line.some(tool => input.tools.has(tool)))) return false;
  if (condition.needs === "local" && !input.localTools) return false;
  if (condition.needs === "tools" && !input.tools.size) return false;
  return true;
}

/** predicate 只读取当前槽，接收调用方构造的完整专有 payload。 */
export async function matchesContextCondition<S extends Slot, I extends InjectionInput<S> & ConditionInput>(
  condition: Condition, slot: S, input: I,
): Promise<boolean> {
  if (!matchesStaticCondition(condition, input)) return false;
  if (condition.predicate === undefined) return true;
  const binding = contextPredicate<S, I>(condition.predicate, slot);
  if (!binding) throw new Error(`context predicate ${condition.predicate} 槽 ${slot} 未绑定`);
  return await binding.value(input);
}
