import { sha256, truncate } from "../../core/util.ts";
import type { InjectionInput } from "../../kernel/modules/context-types.ts";
import { registerContextInjection, registerContextPredicate } from "../../kernel/modules/context-registry.ts";

export type FocusSection = { name: string; text: string; budget: number };
export type FocusParts = { title: string; detail: string; sections: readonly FocusSection[] };
/** personalTurn/focus 的选择在会话入口完成，不把关注对象或取数回调交给组合。 */
export type ItemsFocusTurnInput = InjectionInput<"turn"> & FocusParts;
export type IngestItemsTaskInput = InjectionInput<"task"> & { items: { follow: string[]; watch: string[]; recent: string } };

export function composeFocus(input: FocusParts, maxChars: number) {
  const parts = [{ name: "标题", text: input.title }];
  let remaining = maxChars - input.title.length - input.detail.length - 1;
  for (const section of input.sections) {
    if (!section.text || remaining < 12) continue;
    const text = truncate(section.text, Math.min(remaining - 1, section.budget));
    parts.push({ name: section.name, text });
    remaining -= text.length + 1;
  }
  parts.push({ name: "详情", text: input.detail });
  const text = parts.map(p => p.text).join("\n");
  return { text, hash: sha256(text), blocks: parts.map(p => ({ name: p.name, chars: p.text.length })) };
}

export function registerItemsFocusInjection(): void {
  registerContextInjection<"task", IngestItemsTaskInput>("items", "items.ingest", "task", "IngestItemsTaskInput", {
    mode: "sync", render: ({ items, tools }) => {
      const blocks = tools.has("note_item_change") ? [...items.follow] : [];
      if (items.watch.length && tools.has("notify")) blocks.push(...items.watch, items.recent);
      return blocks.length ? ["## 关联的事项", ...blocks].join("\n\n") : "";
    },
    renderedItems: ({ items, tools }) => (tools.has("note_item_change") ? items.follow.length : 0) + (tools.has("notify") ? items.watch.length : 0),
  });
  registerContextPredicate<"turn", ItemsFocusTurnInput>("items", "items.focus", "turn", "ItemsFocusTurnInput", input => !!input.title);
  registerContextInjection<"turn", ItemsFocusTurnInput>("items", "items.focus", "turn", "ItemsFocusTurnInput", {
    mode: "sync", render: input => composeFocus(input, input.app.config.sessions.turnContextChars).text,
  });
}
