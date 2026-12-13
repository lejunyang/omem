import type { InjectionInput } from "../../kernel/modules/context-types.ts";
import { registerContextInjection, registerContextPredicate } from "../../kernel/modules/context-registry.ts";

/** 原入口按 reader、maxChars/maxChats/maxPeople 和剩余额度选好的段。 */
export type PeopleContextPayload = {
  parts: readonly string[];
  left: number;
  heading: string | false;
};

export type PeopleContextTaskInput = InjectionInput<"task"> & {
  context: PeopleContextPayload;
};

export type PeopleContextColdInput = InjectionInput<"cold"> & {
  chatId: string;
  hasReader: boolean;
  context: PeopleContextPayload;
};

export function renderPeopleContext(context: PeopleContextPayload): string {
  if (!context.parts.length) return "";
  const more = context.left ? `\n\n（还有 ${context.left} 个群或人没有列出，需要时用 read_profile 读）` : "";
  const heading = context.heading === false ? "" : `${context.heading}\n\n`;
  return `${heading}${context.parts.join("\n\n")}${more}`;
}

export function registerPeopleContextInjections(): void {
  registerContextPredicate<"task", PeopleContextTaskInput>("sources", "people.contextAvailable", "task", "PeopleContextTaskInput",
    input => input.context.parts.length > 0);
  registerContextInjection<"task", PeopleContextTaskInput>("sources", "people.context", "task", "PeopleContextTaskInput", {
    mode: "sync", render: input => renderPeopleContext(input.context),
  });
  registerContextPredicate<"cold", PeopleContextColdInput>("sources", "people.contextAvailable", "cold", "PeopleContextColdInput",
    input => !!input.chatId && input.hasReader && input.context.parts.length > 0);
  registerContextInjection<"cold", PeopleContextColdInput>("sources", "people.context", "cold", "PeopleContextColdInput", {
    mode: "sync", render: input => renderPeopleContext(input.context),
  });
}
