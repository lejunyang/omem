// The wiki module (docs/v2/restructure/context.md, N6): the agents that write, check, look after and sort a
// space's pages, the open questions on them, and the nominations of what to keep. The pages themselves stay
// with the core: their files, index and versions (pages/storage.ts, store.ts) are read by the work state,
// person cards, cases, sharing and syncing between devices whether this module is on or not, and the
// `pages` context kind stays declared by src/app/context-list.ts with this module as its owner.
// The parts in module/ import types and constants only; src/app/module-code.ts
// registers the tools and the three proposal kinds.
import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { consumers } from "./consumers.ts";
import { data } from "./module/data.ts";
import { http } from "./module/http.ts";
import { hooks } from "./module/hooks.ts";

declare module "../../kernel/agent/role-catalog.ts" {
  interface ModuleRoles {
    "wiki-planner": true; "wiki-writer": true; "wiki-linter": true; "wiki-organizer": true; "wiki-gate": true;
    "distill-scout": true; "file-scout": true; "miss-scout": true;
  }
}

declare module "../../kernel/agent/run/run-kinds.ts" {
  interface ModuleRunKinds {
    "wiki-plan": true; "wiki-write": true; "wiki-lint": true; "wiki-organize": true; "wiki-resolve": true; "wiki-sweep": true; "wiki-gate": true;
    distill: true; "distill-scout": true; "file-scout": true; "miss-scout": true;
  }
}

// The bulk digest (`digest`, src/context/memory/digest.ts) and directory sync (`sync`) are core runs whose
// consumers are declared beside the Wiki's: they stay in the core (src/app/context-list.ts).
const core = new Set(["digest", "sync"]);
const role = (name: string, options: { upkeep?: boolean; createsPages?: boolean } = {}) =>
  ({ name, file: new URL(`./roles/${name}.md`, import.meta.url), group: "wiki", ...options });
export const wikiRoles = [
  role("wiki-planner", { upkeep: true }), role("wiki-writer", { upkeep: true, createsPages: true }),
  role("wiki-linter", { upkeep: true }), role("wiki-organizer", { upkeep: true }), role("wiki-gate", { upkeep: true }),
  role("distill-scout"), role("file-scout"), role("miss-scout"),
];

declare module "../../kernel/identity/capabilities.ts" {
  interface ModuleCapabilities { "wiki.review.view": true }
}

export const wikiModule: ModuleManifest = {
  capabilities: {
    "wiki.review.view": ["space", "看 Wiki 核对情况", "看 Wiki 里还没核对的问题、指正和重点材料有没有写进去，只能看。", { observerDefault: false, legacySpacePermission: "wiki.write" }],
  },
  id: "wiki",
  label: "Wiki",
  description: "空间的知识页：写作、核对、巡检、整理、沉淀",
  modelTasks: () => [
    { id: "distill:wiki-planner", label: "沉淀页面规划", lane: "P2" },
    { id: "distill:wiki-writer", label: "沉淀页面写作", lane: "P2" },
    { id: "distill-scout:distill-scout", label: "沉淀线索核查", lane: "P2" },
    { id: "file-scout:file-scout", label: "沉淀文件核查", lane: "P2" },
    { id: "miss-scout:miss-scout", label: "未搜到的核查", lane: "P3" },
    { id: "wiki-plan:wiki-planner", label: "补写页面规划", lane: "P3" },
    { id: "wiki-write:wiki-writer", label: "补写页面", lane: "P3" },
    { id: "wiki-write:wiki-checker", label: "补写页面核对", lane: "P3" },
    { id: "wiki-write:wiki-gate", label: "新页该不该单独成页", lane: "P3" },
    { id: "wiki-gate:wiki-gate", label: "找出不必单独成页的页面", lane: "P3" },
    { id: "wiki-lint:wiki-linter", label: "页面巡检", lane: "P3" },
    { id: "wiki-organize:wiki-organizer", label: "页面目录整理", lane: "P3" },
    { id: "wiki-resolve:wiki-writer", label: "处理未决问题", lane: "P3" },
    { id: "wiki-sweep:wiki-checker", label: "指正排查", lane: "P3" },
  ],
  // Every name was the core's: runs, schedules and role settings stored under them carry on.
  adopts: {
    roles: ["wiki-planner", "wiki-writer", "wiki-linter", "wiki-organizer", "distill-scout", "file-scout", "miss-scout"],
    runKinds: ["wiki-plan", "wiki-write", "wiki-lint", "wiki-organize", "wiki-resolve", "wiki-sweep", "distill", "distill-scout", "file-scout", "miss-scout"],
    schedules: ["wiki-coverage", "wiki-resolve", "miss-scout"],
  },
  // Shared roles (wiki-checker, distiller and asks-writer) are registered in the core.
  roles: wikiRoles,
  toolGroups: [
    { id: "wiki", capability: "wiki.write", label: "Wiki", doc: "wiki", tools: ["list_pages", "read_page", "write_page", "correct_page", "move_page", "confirm_page", "generate_wiki", "submit_plan", "submit_page_check", "settle_wiki_question", "answer_wiki_question", "submit_outline", "list_wiki_sections", "save_wiki_section", "submit_page_gate"] },
    { id: "wiki-organize", capability: "wiki.write", label: "Wiki 目录整理", doc: "wiki", tools: ["submit_organization", "propose_page_merge"] },
  ],
  toolMarks: { handIn: ["submit_organization", "submit_plan", "submit_outline", "submit_page_check", "submit_page_gate", "settle_wiki_question", "settle_leads", "settle_nominations"] },
  askHandlers: ["wiki-outline-samples"],
  consumers: consumers.filter(c => !core.has(c.id)),
  ...data, ...http, ...hooks,
};
