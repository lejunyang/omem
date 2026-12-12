// Each batch is replayable on a branch that still has the old layout.
// Directory prefixes include the trailing slash so new files move with their module.
function tests(module: string, ...names: string[]): [string, string][] {
  return names.map(name => [`test/${name}.test.ts`, `test/${module}/${name}.test.ts`]);
}

export const batches: Record<string, [string, string][]> = {
  memory: [
    ["src/memory/", "src/context/memory/"],
    ["src/agents/digest.ts", "src/context/memory/digest.ts"],
    ["src/agents/dream-consolidate.ts", "src/context/memory/dream-consolidate.ts"],
    ...tests("context/memory", "memory-folders", "memory-quality", "memory-recall-scope", "passive-recall", "dream", "dream-consolidate"),
  ],
  studies: [
    ["src/studies/", "src/loops/studies/"],
    ["src/agents/study-brief.ts", "src/loops/studies/study-brief.ts"],
    ["test/study-fixture.ts", "test/loops/studies/study-fixture.ts"],
    ...tests("loops/studies", "studies", "study-fix", "study-push", "study-remote", "study-scope", "study-workspace"),
  ],
  designs: [
    ["src/designs/", "src/loops/designs/"],
    ["src/server/design-http.ts", "src/loops/designs/http.ts"],
    ...tests("loops/designs", "designs", "design-assess", "design-web", "design-work"),
  ],
  learn: [
    ["src/learn/", "src/loops/learn/"],
    ...tests("loops/learn", "learn"),
  ],
  insights: [
    ["src/insights/", "src/loops/insights/"],
    ...tests("loops/insights", "insights", "insights-breakdown", "learning-digest",
      "pair-check-insights", "pair-double-insights", "pair-scout-insights", "pair-watch-insights",
      "search-log-digest", "search-log-insights", "search-log-move"),
  ],
  mocks: [
    ["src/mocks/", "src/loops/mocks/"],
    ...tests("loops/mocks", "mocks-assist", "mocks-chrome-contract", "mocks-conversation", "mocks-proposals",
      "mocks-schema", "mocks-sites", "mocks-store"),
  ],
  skills: [
    ["src/agents/agent-skills.ts", "src/context/skills/agent-skills.ts"],
    ["src/agents/personal-skills.ts", "src/context/skills/personal-skills.ts"],
    ["src/agents/rule-packs.ts", "src/context/skills/rule-packs.ts"],
    ["src/agents/skill-groups.ts", "src/context/skills/skill-groups.ts"],
    ["src/agents/skill-promote.ts", "src/context/skills/skill-promote.ts"],
    ["src/agents/skill-share.ts", "src/context/skills/skill-share.ts"],
    ["src/agents/skill-suggest.ts", "src/context/skills/skill-suggest.ts"],
    ...tests("context/skills", "agent-skills", "personal-skills", "personal-skills-tools", "rule-packs", "skill-cache",
      "skill-files", "skill-promote", "skill-suggest", "web-personal-skills"),
  ],
  profiles: [
    ["src/agents/profile-jobs.ts", "src/context/profiles/profile-jobs.ts"],
    ["src/agents/profiles.ts", "src/context/profiles/profiles.ts"],
    ...tests("context/profiles", "profiles"),
  ],
};
