import { accessKey, featureOn, kindOn, hasCap, hasPerm } from "../../../lib/caps";
import { fullAccessHint } from "./probes";
import type { Guest } from "./guest-mode";
import { computed, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { get } from "../../../api";
import type { McpServer } from "../components/McpServices.vue";
import type { PluginBackend, UnavailableBackend } from "../components/AiDefaults.vue";
import type { ProfileDetail, SkillReplay } from "../components/ProfileLearning.vue";
import type { SkillMark } from "../../skills/lib/skill-mark";
import { mineQuery, skillsView, type MySkillsAnswer } from "../../skills/lib/personal-skills";
import { ownerCalled } from "../../../lib/owner-name";
import { state, toast } from "../../../store";

/**
 * Agent profiles: the specs the owner made, omem's built-in roles (customizable copies with
 * reset / merge when the source changes) and skills. A profile shows who it is (a form, or the
 * raw file), what it has learned and how it is evolving.
 */
export type Spec = { name: string; description: string; status: "active" | "draft"; group?: string; template?: string; docTemplate?: string; agent?: string; model?: string; effort?: string; class?: string; ai?: { use?: string[]; deny?: string[]; strict?: boolean }; tools: string[]; writes: boolean; fullAccess?: boolean; skills: string[]; mcpServers: string[]; mcp: Record<string, unknown>; cwd?: string; space?: string; spaces: string[]; instructions?: string; prompt: string; plugin?: string; guest?: Guest };
export type RoleState = { name: string; description: string; customized: boolean; sourceChanged: boolean; overlay?: { fullAccess?: boolean; mcp?: string[] } };
/** `group`: what the role is for (the server's grouping of built-in roles); older servers send none. */
export type RoleRow = Pick<RoleState, "name" | "description"> & Partial<Pick<RoleState, "customized" | "sourceChanged">> & { group?: string };
/** `canEdit` / `canDelete`: what the reader may do with it (`GET /api/agents`, `GET /api/skills`); older servers send neither. */
type Editable = { canEdit?: boolean; canDelete?: boolean };
export type Skill = Editable & { replay?: SkillReplay; name: string; description: string; status: "active" | "draft"; group?: string | null; purpose?: string; enabled?: boolean; mark?: SkillMark; builtin?: { files: string[] } };
export type SkillGroup = { id: string; title: string; enabled: boolean; count: number; enabledCount: number };
export type Options = { unavailableBackends: UnavailableBackend[]; backends: { id: string; name: string; installed: boolean; transport?: string; model?: string; effort?: string; pluginBackend?: PluginBackend }[]; defaultBackend: string; globalDefaultBackend: string; tools: { name: string; description: string; write: boolean; roleOnly?: boolean }[]; toolGroups: { id: string; label: string; tools: string[] }[]; defaultTools: string[] };
export type SpecDetail = Omit<Spec, "skills"> & ProfileDetail;
export type SpecSummary = Pick<Spec, "name" | "description" | "status" | "group" | "agent" | "model" | "effort">;
export type SpecRow = SpecSummary & Editable & { plugin?: string };
export type RoleDetail = { defaults: { agent: string; byBackend: Record<string, { model?: string; effort?: string }> }; notice?: string | null; name: string; description: string; tools: string[]; toolSet: { tools: string[]; base: string[]; handIn: string[]; changed: boolean; fixed: boolean }; writes: boolean; body: string } & ProfileDetail & { role: RoleState & { source: string; own: string | null } };
export type RoleSummary = Pick<RoleDetail, "name" | "description" | "defaults">;

export function useAgentCatalog(go: (query: Record<string, string>) => Promise<void>) {
  const route = useRoute();
  const router = useRouter();
  const owner = computed(() => state.me?.role === "owner");
  /** Whoever manages agents sees every tab; anyone else comes for the skills (the team's, read only, and their own) or 评审. */
  const manager = computed(() => hasPerm("agents.manage"));
  /** The team's skills, read only, need 查看技能与助手档案; one's own need only that they are one's own. */
  const teamVisible = computed(() => featureOn("skills") && (manager.value || hasCap("agents.view")));
  const personal = computed(() => featureOn("skills") && hasCap("skills.own"));
  const tab = computed(() => {
    const t = route.query.tab;
    if (!manager.value) return t === "review" && hasCap("settings.assistant.view") ? "review" : "skills";
    return t === "mcp" && owner.value ? "mcp" : t === "skills" || t === "review" || t === "answers" ? t : "agents";
  });
  /** 技能 → 我的 (`?tab=skills&mine=<名>`, lib/personal-skills.ts); without the team's to read there is only 我的. */
  const view = computed(() => skillsView(route.query));
  const mineView = computed(() => tab.value === "skills" && personal.value && (view.value.mine || !teamVisible.value));
  const mine = ref<MySkillsAnswer | null>(null);
  let mineSeq = 0;
  async function loadMine() {
    const seq = ++mineSeq;
    if (!personal.value) return;
    try {
      const r = await get<MySkillsAnswer>("/api/my/skills");
      if (seq === mineSeq) mine.value = r;
    } catch (e) {
      if (seq === mineSeq) mine.value = { skills: [], limits: { count: 30, bodyBytes: 20480, referenceBytes: 204800 }, allowed: false };
      if (seq === mineSeq && (e as { status?: number }).status !== 403) toast((e as Error).message, "error");
    }
  }
  const mineHits = computed(() => (mine.value?.skills ?? []).filter((s) => hit(s.name, s.description)));
  const ownerName = computed(() => ownerCalled(state.me));
  /** Team names a skill offered to the team may not take (as far as this reader sees them). */
  const teamNames = computed(() => skills.value.map((s) => s.name));
  const segment = computed<"team" | "mine">(() => (mineView.value ? "mine" : "team"));
  const segments = [{ value: "team" as const, label: "团队" }, { value: "mine" as const, label: "我的" }];
  const setSegment = (v: "team" | "mine") => void go(v === "mine" ? mineQuery() : { tab: "skills" });
  const mineDirty = ref(false);
  const specName = computed(() => (tab.value === "agents" && typeof route.query.name === "string" ? route.query.name : null));
  const roleName = computed(() => (tab.value === "agents" && typeof route.query.role === "string" ? route.query.role : null));
  const skillName = computed(() => (tab.value === "skills" && !mineView.value && typeof route.query.name === "string" ? route.query.name : null));
  const groupId = computed(() => (manager.value && tab.value === "skills" && typeof route.query.group === "string" ? route.query.group : null));
  const purposeQ = computed(() => (groupId.value && typeof route.query.purpose === "string" ? route.query.purpose : null));
  const creating = computed(() => route.query.new === "1" && !mineView.value && (tab.value === "skills" ? manager.value : tab.value !== "agents" || owner.value));

  const specs = ref<SpecRow[]>([]);
  const roles = ref<RoleRow[]>([]);
  const skills = ref<Skill[]>([]);
  const skillGroups = ref<SkillGroup[]>([]);
  /** Skills in a group are listed on the group's page, not one by one here. */
  const looseSkills = computed(() => manager.value ? skills.value.filter((s) => !s.group) : skills.value);
  const mcpServers = ref<McpServer[]>([]);
  const mcpError = ref("");
  const options = ref<Options>({ unavailableBackends: [], backends: [], defaultBackend: "", globalDefaultBackend: "", tools: [], toolGroups: [], defaultTools: [] });
  /** Whether the profile's backend can run 完全访问 (by its last detection). */
  const accessHint = (agent?: string) => fullAccessHint(options.value.backends.find((b) => b.id === (agent || options.value.defaultBackend)));
  const loading = ref(true);
  let listSeq = 0;
  watch([accessKey, teamVisible, personal], () => {
    ++listSeq; ++mineSeq;
    skills.value = []; skillGroups.value = []; mine.value = null;
    specs.value = []; roles.value = []; mcpServers.value = []; mcpError.value = "";
  }, { flush: "sync" });
  async function loadLists() {
    if (!manager.value) return;
    const seq = ++listSeq;
    try {
      const mcp = owner.value
        ? get<{ servers: McpServer[] }>("/api/mcp").then(r => ({ servers: r.servers, error: "" })).catch(e => ({ servers: [], error: (e as Error).message }))
        : { servers: [], error: "" };
      const result = await Promise.all([
        kindOn("agents") ? get<SpecRow[]>("/api/agents") : [],
        kindOn("agents") ? get<RoleRow[]>("/api/roles") : [],
        featureOn("skills") ? get<Skill[]>("/api/skills") : [], mcp,
        featureOn("skills") ? get<{ groups: SkillGroup[] }>("/api/skill-groups").then(result => result.groups).catch(() => []) : [],
      ]);
      if (seq === listSeq) {
        [specs.value, roles.value, skills.value] = result;
        skillGroups.value = result[4];
        mcpServers.value = result[3].servers;
        mcpError.value = result[3].error;
      }
    } finally {
      if (seq === listSeq) loading.value = false;
    }
  }

  // ---- the list: search and groups ----------------------------------------------------
  /**
   * Profiles are listed under the groups the owner gave them (`group` in the file; the ones a plugin
   * brought and nobody grouped go together), built-in roles under what they are for. A search shows the
   * matches of every group unfolded; skills are then one flat list across their groups.
   */
  const query = ref("");
  const needle = computed(() => query.value.trim().toLowerCase());
  // A word typed for profiles says nothing about skills.
  watch(tab, () => (query.value = ""));
  const hit = (...texts: (string | null | undefined)[]) => !needle.value || texts.some((t) => t?.toLowerCase().includes(needle.value));
  const FROM_PLUGIN = "来自插件";
  const specGroupOf = (x: SpecRow) => x.group?.trim() || (x.plugin ? FROM_PLUGIN : "");
  type ListGroup<T> = { key: string; title: string; list: T[] };
  function grouped<T>(prefix: string, rows: T[], of: (row: T) => string, sorted: boolean): ListGroup<T>[] {
    const map = new Map<string, T[]>();
    for (const row of rows) map.set(of(row), [...(map.get(of(row)) ?? []), row]);
    const all = [...map].map(([title, list]) => ({ key: `${prefix}:${title}`, title, list }));
    // The owner's groups by name, what plugins brought after them; ungrouped ones come first, without a header.
    const rank = (t: string) => (t === "" ? 0 : t === FROM_PLUGIN ? 2 : 1);
    return sorted ? all.sort((a, b) => rank(a.title) - rank(b.title) || a.title.localeCompare(b.title, "zh")) : all;
  }
  const specGroups = computed(() => grouped("spec", specs.value.filter((x) => hit(x.name, x.description, specGroupOf(x))), specGroupOf, true));
  const roleGroups = computed(() => grouped("role", roles.value.filter((r) => hit(r.name, r.description, r.group)), (r) => r.group ?? "", false));
  /** Group names already in use, offered when filing a profile. */
  const groupNames = computed(() => [...new Set(specs.value.map((x) => x.group?.trim() ?? "").filter(Boolean))].sort((a, b) => a.localeCompare(b, "zh")));
  const SKILL_HITS = 200;
  const skillHits = computed(() => {
    if (!needle.value) return [];
    const title = new Map(skillGroups.value.map((g) => [g.id, g.title]));
    return skills.value.filter((x) => hit(x.name, x.description, x.purpose, x.group ? title.get(x.group) ?? x.group : "")).map((x) => ({ ...x, groupTitle: x.group ? title.get(x.group) ?? x.group : "" }));
  });

  /** Which groups are unfolded: the owner's own start open, the built-in roles' closed (there are dozens of roles). */
  const FOLD_KEY = "omem.agents.groups";
  const folds = ref<Record<string, boolean>>((() => { try { return JSON.parse(localStorage.getItem(FOLD_KEY) ?? "{}") as Record<string, boolean>; } catch { return {}; } })());
  const unfolded = (key: string) => !!needle.value || (folds.value[key] ?? key.startsWith("spec:"));
  function fold(key: string, on = !unfolded(key)) {
    folds.value = { ...folds.value, [key]: on };
    try { localStorage.setItem(FOLD_KEY, JSON.stringify(folds.value)); } catch {}
  }
  // What is open on the right is visible in the list.
  watch(() => [specName.value, roleName.value, specs.value.length, roles.value.length] as const, ([sn, rn]) => {
    const x = sn ? specs.value.find((v) => v.name === sn) : null;
    if (x && specGroupOf(x) && !unfolded(`spec:${specGroupOf(x)}`)) fold(`spec:${specGroupOf(x)}`, true);
    const r = rn ? roles.value.find((v) => v.name === rn) : null;
    if (r?.group && !unfolded(`role:${r.group}`)) fold(`role:${r.group}`, true);
  });

  return {
    route, router, owner, manager, teamVisible, personal, tab, view, mineView, mine, loadMine, mineHits, ownerName, teamNames,
    segment, segments, setSegment, mineDirty, specName, roleName, skillName, groupId, purposeQ, creating, specs,
    roles, skills, skillGroups, looseSkills, mcpServers, mcpError, options, accessHint, loading, loadLists, query,
    needle, specGroups, roleGroups, groupNames, SKILL_HITS, skillHits, unfolded, fold,
  };
}
