import type { App } from "../../core/app.ts";
import { one, run, withinTx } from "../../core/db.ts";
import { isOwner } from "../identity/permissions.ts";

/**
 * Notification "ignore" lessons — semantic, not keyword matching.
 *
 * When the owner ignores a notification (or manually cites a message with a
 * reason), the *model* writes one short rule in the owner's own words: what
 * class of things should no longer ping. Before pushing, the rules are given
 * back to the model with the new notification, and it decides whether it is
 * the same kind of thing. Rules stay in kv, count their hits, and can be seen
 * and deleted. Everyone has their own: one person's say nothing about another's
 * notifications.
 */
export type IgnoreRule = {
  id: string;
  /** What the owner does not want to be paged for, as a concise rule in their words. */
  rule: string;
  /** The notification title the rule was learned from (audit). */
  example: string;
  createdAt: string;
  hits: number;
};

/** The owner's key is the one kept before others had theirs. */
const keyOf = (app: App, userId: string) => (isOwner(app, userId) ? "notify_ignore_rules" : `notify_ignore_rules:${userId}`);

export function listIgnoreRules(app: App, userId: string): IgnoreRule[] {
  const raw = one<{ value: string }>(app.db, "select value from kv where key = ?", keyOf(app, userId))?.value;
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? (v as IgnoreRule[]) : [];
  } catch {
    return [];
  }
}

function saveRules(app: App, userId: string, rules: IgnoreRule[]) {
  run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", keyOf(app, userId), JSON.stringify(rules.slice(0, 100)));
}

/** Persist a rule the model summarized from an ignore action; duplicates (same rule) are skipped. */
export function addIgnoreRule(app: App, userId: string, rule: string, example: string): IgnoreRule {
  return withinTx(app.db, () => {
    const rules = listIgnoreRules(app, userId);
    const trimmed = rule.trim().slice(0, 300);
    const existing = rules.find((r) => r.rule === trimmed);
    if (existing) return existing;
    const saved: IgnoreRule = { id: `ir_${Date.now().toString(36)}`, rule: trimmed, example, createdAt: new Date().toISOString(), hits: 0 };
    rules.unshift(saved);
    saveRules(app, userId, rules);
    return saved;
  });
}

export function recordIgnoreHit(app: App, userId: string, id: string) {
  withinTx(app.db, () => {
    const rules = listIgnoreRules(app, userId);
    const r = rules.find((x) => x.id === id);
    if (!r) return;
    r.hits++;
    saveRules(app, userId, rules);
  });
}

export function deleteIgnoreRule(app: App, userId: string, id: string) {
  withinTx(app.db, () => saveRules(app, userId, listIgnoreRules(app, userId).filter((r) => r.id !== id)));
}

/** 本人标过“这条该提醒我”的消息（loops/intake/quiet-marks.ts）：反过来的例子，免得“不用提醒”越记越宽。 */
export type RemindExample = { id: string; text: string; createdAt: string };
const remindKey = (app: App, userId: string) => (isOwner(app, userId) ? "notify_remind_examples" : `notify_remind_examples:${userId}`);
export const listRemindExamples = (app: App, userId: string): RemindExample[] => JSON.parse(one<{ value: string }>(app.db, "select value from kv where key = ?", remindKey(app, userId))?.value ?? "[]");
const saveExamples = (app: App, userId: string, list: RemindExample[]) =>
  run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", remindKey(app, userId), JSON.stringify(list.slice(0, 50)));
export function addRemindExample(app: App, userId: string, e: Pick<RemindExample, "id" | "text">) {
  saveExamples(app, userId, [{ ...e, createdAt: new Date().toISOString() }, ...listRemindExamples(app, userId).filter((x) => x.id !== e.id)]);
}
export const dropRemindExample = (app: App, userId: string, id: string) => saveExamples(app, userId, listRemindExamples(app, userId).filter((x) => x.id !== id));
/** 给模型看的那几行，新的在前。 */
export const remindLines = (app: App, userId: string) => listRemindExamples(app, userId).slice(0, 20).map((x) => `- ${x.text}`).join("\n");

/** System prompt fragment for the model that decides whether a notification may push. */
export const IGNORE_GATE_PROMPT = `你在替本人做通知打扰判断。下面是本人明确说过“以后不用提醒我”的规则：

<ignore-rules>
{rules}
</ignore-rules>
{reminds}
现在有一条准备推送的通知：
标题：{title}
内容：{body}

判断它是否属于上述“不提醒”的同类。注意规则里限定的对象、群和场景；宁可放行不确定的（真紧急的事不能漏），只在确实属于同类时静默。只输出 JSON：{"mute": true/false, "ruleId": "命中的规则 id，未命中为 null", "reason": "一句中文理由"}`;
