// Each batch is replayable on a branch that still has the old layout.
// Directory prefixes include the trailing slash so new files move with their module.
import { webFiles } from "./web-files.ts";
import { sourceFiles } from "./source-files.ts";
import { testFiles } from "./test-files.ts";
import { designDocs } from "./design-docs.ts";
import { chrome } from "./chrome-batches.ts";

function tests(module: string, ...names: string[]): [string, string][] {
  return names.map(name => [`test/${name}.test.ts`, `test/${module}/${name}.test.ts`]);
}

function sources(from: string, to: string, ...names: string[]): [string, string][] {
  return names.map(name => [`src/${from}/${name}.ts`, `src/${to}/${name}.ts`]);
}

function roles(module: string, ...names: string[]): [string, string][] {
  return names.map(name => [`roles/${name}.md`, `src/${module}/roles/${name}.md`]);
}

function web(module: string, ...files: string[]): [string, string][] {
  return files.map(file => [`web/src/${file}`, `web/src/modules/${module}/${file}`]);
}

export const batches: Record<string, [string, string][]> = {
  "web-files": webFiles,
  ...sourceFiles,
  "test-files": testFiles,
  "design-docs": designDocs,
  chrome,
  "test-suites": [
    ...tests("loops/coding", "code-loop"),
    ...tests("kernel/agent/credentials", "credential-execution", "credentials"),
    ...tests("loops/improve", "evals"),
    ...tests("loops/mentions", "lark-mentions"),
    ...tests("adapters/channels/lark", "meeting-rules"),
  ],
  roles: [
    ...roles("adapters/channels/lark", "kb-scout"),
    ...roles("adapters/remote", "tab-organizer"),
    ...roles("context/memory", "dreamer", "memory-reviewer", "note-reviewer", "memory-organizer"),
    ...roles("context/search", "asks-writer"),
    ...roles("context/skills", "skill-organizer"),
    ...roles("context/sources", "ingest", "archivist", "archive-rule-writer", "triager"),
    ...roles("context/wiki", "wiki-planner", "wiki-writer", "wiki-linter", "wiki-organizer", "wiki-checker",
      "distiller", "distill-scout", "file-scout", "miss-scout"),
    ...roles("context/work", "work-state"),
    ...roles("kernel/agent", "_common", "ai-policy-writer"),
    ...roles("loops/chat", "assistant", "researcher", "summarizer", "gatekeeper", "front-desk", "guest",
      "pair-scout", "pair-checker", "pair-watcher"),
    ...roles("loops/coding", "coder", "reviewer", "review-business", "review-arch", "review-style",
      "review-history", "review-simplify", "review-lead", "req-splitter", "business-analyst"),
    ...roles("loops/designs", "tech-designer"),
    ...roles("loops/flows", "commit-claim", "item-follow", "flow-reconcile"),
    ...roles("loops/improve", "coach", "replay-judge", "eval-judge", "outcome-reviewer"),
    ...roles("loops/intake", "curator", "listen-coach", "listen-triage"),
    ...roles("loops/learn", "tutor"),
    ...roles("loops/mentions", "mention-triage"),
    ...roles("loops/rules", "first-look"),
    ...roles("loops/supervise", "supervisor", "heartbeat", "brief"),
  ],
  "http-server": [
    ["src/server/http.ts", "src/app/http/server.ts"],
  ],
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
  uidesign: [
    ["plugins/uidesign/", "src/loops/uidesign/plugin/"],
    ["src/uidesign/", "src/loops/uidesign/"],
    ["src/uidesign/http.ts", "src/loops/uidesign/http/spec.ts"],
    ...["briefs", "checks", "comments", "compare", "fix", "protos", "stats", "walk"].map(
      (name): [string, string] => [`src/uidesign/${name}-http.ts`, `src/loops/uidesign/http/${name}.ts`]),
    ...["browser", "server", "store", "to-layers"].map(
      (name): [string, string] => [`src/uidesign/probe-${name}.ts`, `src/loops/uidesign/probe/${name}.ts`]),
    ["src/uidesign/protos.ts", "src/loops/uidesign/protos/index.ts"],
    ...sources("uidesign", "loops/uidesign/protos", "proto-args", "repo-proto", "playground", "promote"),
    ...tests("loops/uidesign", "uidesign-briefs", "uidesign-checks", "uidesign-comments", "uidesign-compare-wire",
      "uidesign-compare", "uidesign-fix", "uidesign-lint-cli", "uidesign-lint", "uidesign-page-rules",
      "uidesign-playground", "uidesign-preview-mock", "uidesign-probe", "uidesign-promote", "uidesign-protos",
      "uidesign-spec-scopes", "uidesign-spec", "uidesign-stats", "uidesign-tweak", "uidesign-walk"),
  ],
  "uidesign-web": [
    ...web("uidesign",
      "views/UiDesignBriefs.vue", "views/UiDesignChecks.vue", "views/UiDesignProtos.vue", "views/UiDesignSpecs.vue",
      "components/FigmaPluginPairing.vue", "components/UiDesignCheck.vue", "components/UiDesignComments.vue",
      "components/UiDesignFrame.vue", "components/UiDesignInsights.vue", "components/UiDesignProposals.vue",
      "components/UiDesignProto.vue", "components/UiDesignSpaceSettings.vue", "components/UiDesignSpec.vue",
      "components/UiDesignSpecFiles.vue", "components/UiDesignTabs.vue", "lib/uidesign.ts"),
    ["web/src/modules/uidesign/LintSettings.vue", "web/src/modules/uidesign/components/LintSettings.vue"],
    ...tests("loops/uidesign", "web-uidesign"),
  ],
  flows: [
    ["src/flows/", "src/loops/flows/"],
    ["src/flows/follow.ts", "src/loops/flows/follow/index.ts"],
    ...["budget", "evidence", "findings", "places"].map(
      (name): [string, string] => [`src/flows/follow-${name}.ts`, `src/loops/flows/follow/${name}.ts`]),
    ...["gates", "objects", "runner", "signals"].map(
      (name): [string, string] => [`src/flows/plugin-${name}.ts`, `src/loops/flows/plugins/${name}.ts`]),
    ...["card", "notice", "retry"].map(
      (name): [string, string] => [`src/flows/stage-${name}.ts`, `src/loops/flows/stages/${name}.ts`]),
    ["test/flow-plugin-fixture.ts", "test/loops/flows/flow-plugin-fixture.ts"],
    ...tests("loops/flows", "flow-blocker-review", "flow-board", "flow-commits", "flow-follow", "flow-gates",
      "flow-objects", "flow-person", "flow-plugin-worker", "flow-plugin", "flow-reconcile", "flow-review",
      "flow-rounds", "flow-signals", "flow-stage-choices", "flow-stage-notice", "flow-stagekit", "flow-timing",
      "flow-web", "flows-http", "flows"),
  ],
  "pair-web": [
    ...web("chat", "components/PairCheckSummary.vue", "components/PairDoubleSummary.vue",
      "components/PairNoteLine.vue", "components/PairScoutSummary.vue", "components/PairSettings.vue",
      "components/PairWatchSummary.vue", "components/PairingInsights.vue", "lib/pairing.ts"),
    ...tests("loops/chat/pair", "web-pairing"),
  ],
  "flows-web": [
    ...web("flows", "views/Flows.vue", "views/ItemFlowPage.vue", "components/FlowBoard.vue",
      "components/FlowChecks.vue", "components/FlowSettings.vue", "components/FlowStageHooks.vue",
      "components/FlowStagePlugin.vue", "components/FlowTabs.vue", "components/FlowWaiting.vue",
      "components/ItemFlow.vue", "lib/flow.ts", "lib/flow-hooks.ts", "lib/flow-hooks-api.ts"),
    ...tests("loops/flows", "web-flow-hooks"),
  ],
  pair: [
    ...sources("agents", "loops/chat/pair", "pair-checks", "pair-double-ai", "pair-double-request",
      "pair-double", "pair-doubles", "pair-labels", "pair-looks", "pair-notes", "pair-scout", "pair-signals",
      "pair-wait", "pair-watch-ai", "pair-watch"),
    ...tests("loops/chat/pair", "pair-check-notes", "pair-check-settings", "pair-check", "pair-double-settings",
      "pair-double", "pair-scout-notes", "pair-scout-settings", "pair-scout", "pair-watch-ai", "pair-watch-settings",
      "pair-watch-signals", "pair-watch"),
  ],
};
