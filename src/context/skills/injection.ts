import { registerContextInjection, registerContextPredicate } from "../../kernel/modules/context-registry.ts";
import type { InjectionInput } from "../../kernel/modules/context-types.ts";
import { mountedSkillsText, skillIndexText } from "../../kernel/agent/prompt/skill-text.ts";
import type { SkillIndexEntry, SkillIndexGroups } from "../../kernel/agent/prompt/skill-text.ts";
import { skillBlock } from "./skill-suggest.ts";
import type { SkillHit } from "./skill-suggest.ts";

export type SkillsMountedEnvironmentInput = InjectionInput<"environment"> & {
  mounted: readonly { name: string; description: string; spaces: readonly string[] }[];
};

export type SkillsIndexEnvironmentInput = InjectionInput<"environment"> & {
  entries: readonly SkillIndexEntry[];
  groups: SkillIndexGroups;
  namedSkills?: readonly string[];
  compact: boolean;
};

export type SkillsPersonalEnvironmentInput = InjectionInput<"environment"> & {
  personalSkills: string;
  guest: boolean;
  boardAccess: boolean;
  shadow: boolean;
  replay: boolean;
};

export type SkillsSuggestTaskInput = InjectionInput<"task"> & {
  suggest: boolean;
  replay: boolean;
  taskHits: SkillHit[];
};

export type SkillsSuggestTurnInput = InjectionInput<"turn"> & {
  skillSuggest: boolean;
  replay: boolean;
  text: string;
  withTools: boolean;
  hits: SkillHit[];
};

const skillRefs = (skills: readonly { name: string }[]) => skills.map(s => `skill:${s.name}`);

/** J0 加载实现时调用；取数、权限裁剪、向量 readiness 和去重仍由原入口完成。 */
export function bindSkillInjections(): void {
  registerContextInjection<"environment", SkillsMountedEnvironmentInput>("skills", "skills.mounted", "environment", "SkillsMountedEnvironmentInput", {
    mode: "sync", render: input => mountedSkillsText(input.mounted), refs: input => skillRefs(input.mounted),
  });
  registerContextInjection<"environment", SkillsIndexEnvironmentInput>("skills", "skills.index", "environment", "SkillsIndexEnvironmentInput", {
    mode: "sync", render: input => skillIndexText(input.entries, input.groups, input.namedSkills, input.compact), refs: input => skillRefs(input.entries),
  });
  registerContextPredicate<"environment", SkillsIndexEnvironmentInput>("skills", "skills.index", "environment", "SkillsIndexEnvironmentInput",
    input => input.tools.has("read_skill"));
  registerContextInjection<"environment", SkillsPersonalEnvironmentInput>("skills", "skills.personal", "environment", "SkillsPersonalEnvironmentInput", {
    mode: "sync", render: input => input.personalSkills,
    // 一行一个：`- 名：说明`（personal-skills.ts personalSkillLines）。
    refs: input => skillRefs([...input.personalSkills.matchAll(/^- (\S+?)：/gm)].map(m => ({ name: m[1] }))),
  });
  registerContextPredicate<"environment", SkillsPersonalEnvironmentInput>("skills", "skills.personal", "environment", "SkillsPersonalEnvironmentInput",
    input => input.tools.has("read_skill") && !input.guest && !input.boardAccess && !input.shadow && !input.replay);
  registerContextInjection<"task", SkillsSuggestTaskInput>("skills", "skills.suggest", "task", "SkillsSuggestTaskInput", {
    mode: "sync", render: input => skillBlock(input.taskHits, "这次任务"), refs: input => skillRefs(input.taskHits),
  });
  registerContextPredicate<"task", SkillsSuggestTaskInput>("skills", "skills.suggest", "task", "SkillsSuggestTaskInput",
    input => input.suggest && !input.replay && input.tools.has("read_skill"));
  registerContextInjection<"turn", SkillsSuggestTurnInput>("skills", "skills.suggest", "turn", "SkillsSuggestTurnInput", {
    mode: "sync", render: input => skillBlock(input.hits), refs: input => skillRefs(input.hits),
  });
  registerContextPredicate<"turn", SkillsSuggestTurnInput>("skills", "skills.suggest", "turn", "SkillsSuggestTurnInput",
    input => input.skillSuggest && !input.replay && !!input.text.trim() && input.withTools && input.tools.has("read_skill"));
}
