import { moduleEnabled } from "../../kernel/modules/switch.ts";
import type { InjectionInput } from "../../kernel/modules/context-types.ts";
import { registerContextInjection, registerContextPredicate } from "../../kernel/modules/context-registry.ts";
import { formatLessons, type LessonSet } from "../../kernel/agent/run/lessons.ts";
import { formatPassiveBlock, type PassiveHit } from "./passive.ts";

/** Selection, replay filtering and citation resolution stay in the existing entrypoints. */
export type LessonsInput = InjectionInput<"environment"> & {
  told: LessonSet;
  canRecall: boolean;
};

/** Task hits have already been selected, deduplicated and had their citations resolved. */
export type PassiveTaskInput = InjectionInput<"task"> & {
  hits: PassiveHit[];
  canRecall: boolean;
};

/** Turn hits have already been selected, deduplicated and had their citations resolved. */
export type PassiveTurnInput = InjectionInput<"turn"> & {
  hits: PassiveHit[];
  withTools: boolean;
};

/** Called by the implementation loader, after declarations have been registered. */
export function bindMemoryInjections(): void {
  registerContextInjection<"environment", LessonsInput>("memory", "memory.lessons", "environment", "LessonsInput", {
    mode: "sync",
    render: ({ told, canRecall }) => {
      const text = formatLessons(told, canRecall);
      return text ? `## 本人的偏好与以往经验（记忆中保存，按需遵循；与本次要求冲突时以本次为准）\n\n${text}` : "";
    },
    // A supplied lesson string (e.g. replay) may lack the original structured references.
    refs: ({ told }) => told.text && !told.ids.length ? undefined : told.ids.map(id => `mem:${id}`),
  });
  registerContextPredicate<"environment", LessonsInput>("memory", "memory.lessonsAvailable", "environment", "LessonsInput",
    ({ told, canRecall }) => moduleEnabled("memory") && !!formatLessons(told, canRecall));

  registerContextInjection<"task", PassiveTaskInput>("memory", "memory.passive", "task", "PassiveTaskInput", {
    mode: "sync",
    render: ({ hits, canRecall }) => formatPassiveBlock(hits, "这次任务", canRecall),
    refs: ({ hits }) => hits.map(h => `mem:${h.memory.id}`),
  });
  registerContextPredicate<"task", PassiveTaskInput>("memory", "memory.passiveAvailable", "task", "PassiveTaskInput",
    ({ hits }) => moduleEnabled("memory") && hits.length > 0);

  registerContextInjection<"turn", PassiveTurnInput>("memory", "memory.passive", "turn", "PassiveTurnInput", {
    mode: "sync",
    render: ({ hits, withTools }) => formatPassiveBlock(hits, "这条消息", withTools),
    refs: ({ hits }) => hits.map(h => `mem:${h.memory.id}`),
  });
  registerContextPredicate<"turn", PassiveTurnInput>("memory", "memory.passiveAvailable", "turn", "PassiveTurnInput",
    ({ hits }) => moduleEnabled("memory") && hits.length > 0);
}
