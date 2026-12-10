<script setup lang="ts">
import { modelLabel } from "../lib/model-names";
import { hasCap, hasPerm } from "../lib/caps";
import { fullAccessHint } from "../lib/probes";
import { computed, onMounted, ref, watch } from "vue";
import { onBeforeRouteLeave, useRoute, useRouter } from "vue-router";
import { del, get, post, put } from "../api";
import McpServices, { type McpServer } from "../components/McpServices.vue";
import AiDefaults, { type PluginBackend, type UnavailableBackend } from "../components/AiDefaults.vue";
import AgentAiScope from "../components/AgentAiScope.vue";
import { aiOld, aiPolicy, aiText, effectiveGroups, loadAiOld, loadAiPolicy, refText, scopeReason, selectorText } from "../lib/ai-policy";
import VirtualList from "../components/VirtualList.vue";
import ChipPicker from "../components/ChipPicker.vue";
import Icon from "../components/Icon.vue";
import ReviewSettings from "../components/ReviewSettings.vue";
import FeedbackStats from "../components/FeedbackStats.vue";
import ReplayList from "../components/ReplayList.vue";
import Markdown from "../components/Markdown.vue";
import ProfileLearning, { type ProfileDetail, type SkillReplay } from "../components/ProfileLearning.vue";
import EvolutionFeed from "../components/EvolutionFeed.vue";
import Skeleton from "../components/Skeleton.vue";
import UiCheckbox from "../components/UiCheckbox.vue";
import UiSelect from "../components/UiSelect.vue";
import ToolPicker from "../components/ToolPicker.vue";
import AgentSkillsPanel from "../components/AgentSkillsPanel.vue";
import SkillGroupPage from "../components/SkillGroupPage.vue";
import SkillTree from "../components/SkillTree.vue";
import { moveSkill } from "../lib/skill-move";
import { markShort, markText, type SkillMark } from "../lib/skill-mark";
import { compactDiff, diffLines } from "../lib/diff";
import { confirmDialog, promptDialog } from "../lib/dialog";
import { mineLead, mineQuery, skillsView, usageLine, type MySkillsAnswer } from "../lib/personal-skills";
import { ownerCalled } from "../lib/owner-name";
import MySkillPage from "../components/MySkillPage.vue";
import MoreMenu from "../components/MoreMenu.vue";
import UiSegmented from "../components/UiSegmented.vue";
import { fmtTime, relTime, state, toast } from "../store";

/**
 * Agent profiles: the specs the owner made, omem's built-in roles (customizable copies with
 * reset / merge when the source changes) and skills. A profile shows who it is (a form, or the
 * raw file), what it has learned and how it is evolving.
 */
type Spec = { name: string; description: string; status: "active" | "draft"; group?: string; agent?: string; model?: string; effort?: string; class?: string; ai?: { use?: string[]; deny?: string[]; strict?: boolean }; tools: string[]; writes: boolean; fullAccess?: boolean; skills: string[]; mcpServers: string[]; mcp: Record<string, unknown>; cwd?: string; space?: string; spaces: string[]; instructions?: string; prompt: string; plugin?: string };
type RoleState = { name: string; description: string; customized: boolean; sourceChanged: boolean; overlay?: { fullAccess?: boolean; mcp?: string[] } };
/** `group`: what the role is for (the server's grouping of built-in roles); older servers send none. */
type RoleRow = Pick<RoleState, "name" | "description"> & Partial<Pick<RoleState, "customized" | "sourceChanged">> & { group?: string };
/** `canEdit` / `canDelete`: what the reader may do with it (`GET /api/agents`, `GET /api/skills`); older servers send neither. */
type Editable = { canEdit?: boolean; canDelete?: boolean };
type Skill = Editable & { replay?: SkillReplay; name: string; description: string; status: "active" | "draft"; group?: string | null; purpose?: string; enabled?: boolean; mark?: SkillMark; builtin?: { files: string[] } };
type SkillGroup = { id: string; title: string; enabled: boolean; count: number; enabledCount: number };
type Options = { unavailableBackends: UnavailableBackend[]; backends: { id: string; name: string; installed: boolean; transport?: string; model?: string; effort?: string; pluginBackend?: PluginBackend }[]; defaultBackend: string; globalDefaultBackend: string; tools: { name: string; description: string; write: boolean; roleOnly?: boolean }[]; toolGroups: { id: string; label: string; tools: string[] }[]; defaultTools: string[] };
type SpecDetail = Omit<Spec, "skills"> & ProfileDetail;
type SpecSummary = Pick<Spec, "name" | "description" | "status" | "group" | "agent" | "model" | "effort">;
type SpecRow = SpecSummary & Editable & { plugin?: string };
type RoleDetail = { defaults: { agent: string; byBackend: Record<string, { model?: string; effort?: string }> }; notice?: string | null; name: string; description: string; tools: string[]; toolSet: { tools: string[]; base: string[]; handIn: string[]; changed: boolean; fixed: boolean }; writes: boolean; body: string } & ProfileDetail & { role: RoleState & { source: string; own: string | null } };
type RoleSummary = Pick<RoleDetail, "name" | "description" | "defaults">;

const route = useRoute();
const router = useRouter();
const owner = computed(() => state.me?.role === "owner");
/** Whoever manages agents sees every tab; anyone else comes for the skills (the team's, read only, and their own) or 评审. */
const manager = computed(() => hasPerm("agents.manage"));
/** The team's skills, read only, need 查看技能与助手档案; one's own need only that they are one's own. */
const teamVisible = computed(() => manager.value || hasCap("agents.view"));
const tab = computed(() => {
  const t = route.query.tab;
  if (!manager.value) return t === "review" && hasCap("settings.assistant.view") ? "review" : "skills";
  return t === "mcp" && owner.value ? "mcp" : t === "skills" ? "skills" : t === "review" ? "review" : "agents";
});
/** 技能 → 我的 (`?tab=skills&mine=<名>`, lib/personal-skills.ts); without the team's to read there is only 我的. */
const view = computed(() => skillsView(route.query));
const mineView = computed(() => tab.value === "skills" && (view.value.mine || !teamVisible.value));
const mine = ref<MySkillsAnswer | null>(null);
let mineSeq = 0;
async function loadMine() {
  const seq = ++mineSeq;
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
const groupId = computed(() => (tab.value === "skills" && typeof route.query.group === "string" ? route.query.group : null));
const purposeQ = computed(() => (groupId.value && typeof route.query.purpose === "string" ? route.query.purpose : null));
const creating = computed(() => route.query.new === "1" && !mineView.value && (tab.value === "skills" ? manager.value : tab.value !== "agents" || owner.value));

const specs = ref<SpecRow[]>([]);
const roles = ref<RoleRow[]>([]);
const skills = ref<Skill[]>([]);
const skillGroups = ref<SkillGroup[]>([]);
/** Skills in a group are listed on the group's page, not one by one here. */
const looseSkills = computed(() => skills.value.filter((s) => !s.group));
const mcpServers = ref<McpServer[]>([]);
const mcpError = ref("");
const options = ref<Options>({ unavailableBackends: [], backends: [], defaultBackend: "", globalDefaultBackend: "", tools: [], toolGroups: [], defaultTools: [] });
/** Whether the profile's backend can run 完全访问 (by its last detection). */
const accessHint = (agent?: string) => fullAccessHint(options.value.backends.find((b) => b.id === (agent || options.value.defaultBackend)));
const loading = ref(true);
let listSeq = 0;
async function loadLists() {
  const seq = ++listSeq;
  try {
    const mcp = owner.value
      ? get<{ servers: McpServer[] }>("/api/mcp").then(r => ({ servers: r.servers, error: "" })).catch(e => ({ servers: [], error: (e as Error).message }))
      : { servers: [], error: "" };
    const result = await Promise.all([get<SpecRow[]>("/api/agents"), get<RoleRow[]>("/api/roles"), get<Skill[]>("/api/skills"), mcp, get<{ groups: SkillGroup[] }>("/api/skill-groups").then((r) => r.groups).catch(() => [] as SkillGroup[])]);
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

// ---- spec form ------------------------------------------------------------------
const blank = (): Spec => ({ name: "", description: "", status: "active", tools: [], writes: false, skills: [], mcpServers: [], mcp: {}, spaces: [], prompt: "" });
const form = ref<Spec>(blank());
const specDetail = ref<SpecDetail | SpecSummary | null>(null);
const fullSpec = computed(() => specDetail.value && "tools" in specDetail.value ? specDetail.value : null);
const raw = ref("");
const rawMode = ref(false);
const dirty = ref(false);
const detailLoading = ref(false);
const saving = ref(false);

/** `quiet`: refresh in place (after a change on the page), keeping the scroll position. */
let specSeq = 0, roleSeq = 0, skillSeq = 0;
async function loadSpec(quiet = false) {
  const seq = ++specSeq, name = specName.value;
  const current = () => seq === specSeq && name === specName.value && !creating.value;
  if (!quiet) specDetail.value = null;
  if (!specName.value) return;
  detailLoading.value = !quiet;
  try {
    const d = await get<SpecDetail | SpecSummary>(`/api/agents/${encodeURIComponent(specName.value)}`);
    if (!current()) return;
    specDetail.value = d;
    if ("tools" in d) {
      form.value = { ...d, tools: [...d.tools], spaces: [...(d.spaces ?? [])], skills: d.skills.map(s => s.name) };
      const file = await get<{ raw: string }>(`/api/library-files/agent/${encodeURIComponent(name!)}`);
      if (!current()) return;
      raw.value = file.raw;
    } else {
      form.value = { ...blank(), ...d };
    }
    dirty.value = false;
  } catch (e) {
    if (current()) toast((e as Error).message, "error");
  } finally {
    if (current()) detailLoading.value = false;
  }
}
function startNew() {
  form.value = { ...blank(), prompt: "你负责……\n\n## 做法\n\n1. ……\n\n## 输出\n\n……" };
  rawMode.value = false;
  dirty.value = false;
}
const NAME = /^[a-z0-9][a-z0-9-]{0,47}$/;
const reserved = computed(() => new Set(roles.value.map((r) => r.name)));
const nameError = computed(() => (!creating.value ? "" : !form.value.name ? "" : !NAME.test(form.value.name) ? "只能用小写字母、数字和连字符" : specs.value.some((s) => s.name === form.value.name) ? "已有同名档案" : reserved.value.has(form.value.name) ? "这是内置角色的名字" : ""));
async function saveSpec() {
  const name = creating.value ? form.value.name.trim() : specName.value!;
  if (creating.value && (!name || nameError.value)) return toast(nameError.value || "先填名称", "error");
  if (!form.value.description.trim()) return toast("写一句用途：做什么、什么时候交给它", "error");
  saving.value = true;
  try {
    if (!creating.value && !fullSpec.value) {
      await put(`/api/agents/${encodeURIComponent(name)}`, { description: form.value.description.trim(), status: form.value.status });
    } else if (rawMode.value && !creating.value) await put(`/api/library-files/agent/${encodeURIComponent(name)}`, { raw: raw.value });
    else {
      const f = form.value;
      // A category once written cannot be emptied (the file keeps its last value): the default one is written instead.
      const savedClass = fullSpec.value?.class;
      const cls = f.class && f.class !== "agents" ? f.class : savedClass ? "agents" : undefined;
      await put(`/api/agents/${encodeURIComponent(name)}`, {
        description: f.description.trim(),
        group: f.group?.trim() ?? "",
        agent: f.agent ?? "",
        model: f.model?.trim() ?? "",
        effort: f.effort ?? "",
        ...(cls ? { class: cls } : {}),
        ai: f.ai ?? {},
        tools: f.tools,
        mcpServers: f.mcpServers,
        writes: f.writes,
        fullAccess: !!f.fullAccess,
        space: f.space ?? "",
        spaces: f.spaces,
        cwd: f.cwd?.trim() ?? "",
        instructions: f.instructions?.trim() ?? "",
        prompt: f.prompt,
        ...(creating.value ? { status: "active", skills: f.skills } : {}),
      });
    }
    dirty.value = false;
    toast(creating.value ? "已创建" : "已保存（知识库 Git 中有历史）", "ok");
    await loadLists();
    if (creating.value) await router.replace({ query: { tab: "agents", name } });
    else await loadSpec();
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    saving.value = false;
  }
}
async function approveSpec() {
  await put(`/api/agents/${encodeURIComponent(specName.value!)}`, { status: "active" });
  toast("已启用", "ok");
  await Promise.all([loadLists(), loadSpec()]);
}
async function removeSpec() {
  if (!specName.value || !(await confirmDialog(`删除 ${specName.value}？`, { message: "文件的历史仍保留在知识库 Git 中；它的专属记忆不受影响。", okText: "删除", danger: true }))) return;
  await del(`/api/agents/${encodeURIComponent(specName.value)}`);
  dirty.value = false;
  await router.replace({ query: { tab: "agents" } });
  await loadLists();
}
function toggleRaw() {
  if (dirty.value) return toast("先保存或放弃当前修改，再切换", "error");
  rawMode.value = !rawMode.value;
}

const spaceOptions = computed(() => [{ value: "", label: "交办时所在的空间" }, ...state.spaces.map((s) => ({ value: s.id, label: s.name, hint: s.id }))]);
const readableOptions = computed(() => [{ value: "*", label: "全部空间" }, ...state.spaces.map((s) => ({ value: s.id, label: s.name, hint: s.id }))]);
const skillOptions = computed(() => skills.value.map((s) => ({ value: s.name, hint: s.description })));
const formTools = computed({ get: () => form.value.tools, set: (v) => ((form.value.tools = v), (dirty.value = true)) });
const formSpaces = computed({ get: () => form.value.spaces, set: (v) => ((form.value.spaces = v), (dirty.value = true)) });
const formSkills = computed({ get: () => form.value.skills, set: (v) => ((form.value.skills = v), (dirty.value = true)) });
const missingMcp = computed(() => (form.value.mcpServers ?? []).filter((name) => !mcpServers.value.some((s) => s.name === name)));
// A built-in role's tools: edited here as a list in the profile syntax, saved as an overlay (the role goes on following the source).
const roleToolList = ref<string[]>([]);
const roleToolsBusy = ref(false);
const roleToolsDirty = computed(() => !!roleDetail.value && JSON.stringify(roleToolList.value) !== JSON.stringify(roleDetail.value.toolSet.tools));
async function saveRoleTools(tools = roleToolList.value) {
  const name = roleName.value;
  if (!name || roleToolsBusy.value) return;
  roleToolsBusy.value = true;
  try {
    await put(`/api/roles/${encodeURIComponent(name)}/tools`, { tools });
    if (name === roleName.value) await loadRole(true);
    await loadLists();
  } catch (e) { toast((e as Error).message, "error"); }
  finally { roleToolsBusy.value = false; }
}
const roleMcpBusy = ref(false);
async function setRoleMcp(servers: string[]) {
  const name = roleName.value;
  if (!name || roleMcpBusy.value) return;
  roleMcpBusy.value = true;
  try {
    const result = await put<RoleState>(`/api/roles/${encodeURIComponent(name)}/mcp`, { servers });
    if (name === roleName.value && roleDetail.value) roleDetail.value.role = { ...roleDetail.value.role, ...result };
    await loadLists();
  } catch (e) { toast((e as Error).message, "error"); }
  finally { roleMcpBusy.value = false; }
}
const mcpNames = computed(() => Object.keys(form.value.mcp ?? {}));

// ---- built-in role ----------------------------------------------------------------
const selectedRole = ref<RoleDetail | RoleSummary | null>(null);
const roleDetail = computed(() => owner.value && selectedRole.value && "role" in selectedRole.value ? selectedRole.value : null);
const missingRoleMcp = computed(() => (roleDetail.value?.role.overlay?.mcp ?? []).filter((n) => !mcpServers.value.some((s) => s.name === n)));
const roleText = ref("");
const roleAi = ref({ agent: "", model: "", effort: "" });
/** 完全访问 of a built-in role: its runs for you (guests have their own switch under 设置 → 代你回复 → 访客提问). */
async function setRoleFullAccess(on: boolean) {
  try {
    const st = await put<RoleState>(`/api/roles/${encodeURIComponent(roleName.value!)}/full-access`, { on });
    if (roleDetail.value) roleDetail.value.role = { ...roleDetail.value.role, ...st };
    toast(on ? "已打开完全访问" : "已关闭完全访问", "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
/**
 * The category a built-in role's runs count as and what its rule allows; its default AI is its first
 * choice inside that, and a default the rule leaves out is said (those runs skip it).
 */
const roleScope = computed(() => {
  const name = roleName.value, view = aiPolicy.data;
  if (!name || !view || !owner.value) return null;
  const id = Object.keys(view.classes).find((c) => view.classes[c].roles.includes(name));
  if (!id) return null;
  const c = view.classes[id], rule = view.policy.classes[id];
  const groups = effectiveGroups(view.groups, aiOld.data?.tiers, aiOld.data?.candidates);
  const scope = rule?.use.length ? rule.use.map((r) => refText(r, groups, view.backends)).join(" → ") : "全部 AI";
  const deny = [...view.policy.deny.map((selector) => ({ selector, rule: "所有类别都" })), ...(rule?.deny ?? []).map((selector) => ({ selector, rule: c.name }))];
  const out = deny.map((d) => selectorText(d.selector, view.backends));
  const pick = { profile: roleAi.value.agent || options.value.globalDefaultBackend, ...(roleAi.value.model ? { model: roleAi.value.model } : {}), ...(roleAi.value.effort ? { effort: roleAi.value.effort } : {}) };
  const why = pick.profile ? scopeReason(pick, { name: c.name, use: rule?.use ?? [], deny }, groups, view.backends, options.value.backends) : undefined;
  return { line: `算“${c.name}”：能用 ${scope}${out.length ? `，不用 ${out.join("、")}` : ""}`, conflict: why ? `${aiText(pick, view.backends)}：${why}，运行时跳过它，换用范围里的` : "" };
});
const roleAiDirty = ref(false);
function updateRoleAi(v: { agent?: string; model?: string; effort?: string }) {
  if (v.agent !== roleAi.value.agent) {
    const saved = roleDetail.value?.defaults.byBackend[v.agent || options.value.globalDefaultBackend];
    roleAi.value = { agent: v.agent ?? "", model: saved?.model ?? "", effort: saved?.effort ?? "" };
  } else roleAi.value = { agent: v.agent ?? "", model: v.model ?? "", effort: v.effort ?? "" };
  roleAiDirty.value = true; dirty.value = true;
}
async function saveRoleAi() {
  saving.value = true;
  try {
    await put(`/api/roles/${encodeURIComponent(roleName.value!)}/defaults`, { ...roleAi.value, profile: roleAi.value.agent || options.value.globalDefaultBackend });
    roleAiDirty.value = false;
    dirty.value = roleText.value !== (roleDetail.value?.role.own ?? roleDetail.value?.role.source);
    if (roleDetail.value) roleDetail.value.defaults = { agent: roleAi.value.agent, byBackend: { ...roleDetail.value.defaults.byBackend, [roleAi.value.agent || options.value.globalDefaultBackend]: { model: roleAi.value.model, effort: roleAi.value.effort } } };
    toast("默认 AI 已保存", "ok");
    if (roleDetail.value && (roleAi.value.agent || roleAi.value.model)) roleDetail.value.notice = null;
  } catch (e) { toast((e as Error).message, "error"); }
  finally { saving.value = false; }
}
const showSource = ref(false);
async function loadRole(quiet = false) {
  const seq = ++roleSeq, name = roleName.value;
  const current = () => seq === roleSeq && name === roleName.value && !creating.value;
  if (!quiet) selectedRole.value = null;
  if (!roleName.value) return;
  detailLoading.value = !quiet;
  try {
    const result = await get<RoleSummary | RoleDetail>(`/api/roles/${encodeURIComponent(roleName.value)}`);
    if (!current()) return;
    selectedRole.value = result;
    const ai = result.defaults;
    const saved = ai.byBackend[ai.agent || options.value.globalDefaultBackend];
    roleAi.value = { agent: ai.agent, model: saved?.model ?? "", effort: saved?.effort ?? "" };
    roleAiDirty.value = false;
    if (roleDetail.value) {
      roleToolList.value = [...roleDetail.value.toolSet.tools];
      roleText.value = roleDetail.value.role.own ?? roleDetail.value.role.source;
    }
    dirty.value = false;
    showSource.value = false;
  } catch (e) {
    if (current()) toast((e as Error).message, "error");
  } finally {
    if (current()) detailLoading.value = false;
  }
}
async function roleAction(action: "customize" | "reset" | "merge" | "follow-source") {
  const name = roleName.value!;
  if (action === "reset" && !(await confirmDialog(`把 ${name} 恢复为源码版本？`, { message: "你的自定义内容会移出知识库（Git 历史里仍可找回）；它的专属记忆和挂载技能的记录不受影响，但挂载写在自定义文件里，恢复后需要重新挂。", okText: "恢复源码版本", danger: true }))) return;
  if (action === "follow-source" && !(await confirmDialog(`让 ${name} 的正文跟随源码？`, { message: "你对正文的改动会移出知识库（Git 历史里仍可找回），挂的技能和加的工具留着；以后源码更新直接生效，不用再合并。", okText: "正文跟随源码" }))) return;
  try {
    const r = await post<{ merged?: boolean; conflicts?: number; runId?: string }>(`/api/roles/${encodeURIComponent(name)}/${action}`);
    if (action === "merge") toast(r.merged ? "已合并源码更新，没有冲突" : `${r.conflicts} 处冲突，已交给模型合并`, "ok", r.runId ? `#/runs/${r.runId}` : undefined);
    else toast(action === "customize" ? "已复制到知识库，可以改了" : action === "follow-source" ? "正文已跟随源码，挂的技能和工具保留" : "已恢复源码版本", "ok");
    await Promise.all([loadLists(), loadRole(true)]);
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
async function saveRole() {
  saving.value = true;
  try {
    if (roleAiDirty.value) { await saveRoleAi(); if (roleAiDirty.value) return; }
    await put(`/api/roles/${encodeURIComponent(roleName.value!)}`, { raw: roleText.value });
    toast("已保存（之后的运行使用这个版本）", "ok");
    await Promise.all([loadLists(), loadRole()]);
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    saving.value = false;
  }
}
const sourceDiff = computed(() => (roleDetail.value ? compactDiff(diffLines(roleDetail.value.role.source, roleText.value)) : []));
const roleCustomized = computed(() => !!roleDetail.value?.role.customized);

// ---- skills ---------------------------------------------------------------------
const skillRaw = ref("");
const skillPath = ref("SKILL.md");
const skillFiles = ref<{ path: string; type: "file" | "directory" }[]>([]);
const collapsed = ref(new Set<string>());
const fileError = ref("");
const fileLoading = ref(false);
let fileRequest = 0;
const visibleFiles = computed(() => skillFiles.value.filter((f) => ![...collapsed.value].some((p) => f.path.startsWith(p + "/"))));
async function openSkillFile(path: string) {
  if (dirty.value && !(await confirmDialog("有未保存的修改，放弃吗？", { okText: "放弃修改", danger: true }))) return;
  const request = ++fileRequest;
  skillPath.value = path; skillRaw.value = ""; dirty.value = false; fileError.value = ""; fileLoading.value = true;
  try {
    const result = await get<{ raw: string }>(`/api/skills/${encodeURIComponent(skillName.value!)}/file?path=${encodeURIComponent(path)}`);
    if (request === fileRequest) skillRaw.value = result.raw;
  } catch (e) { if (request === fileRequest) fileError.value = (e as Error).message; }
  finally { if (request === fileRequest) fileLoading.value = false; }
}
function pickSkillFile(f: { path: string; type: string }) {
  if (f.type === "directory") { if (collapsed.value.has(f.path)) collapsed.value.delete(f.path); else collapsed.value.add(f.path); }
  else void openSkillFile(f.path);
}
async function newSkillFile() {
  const path = await promptDialog("新建技能文件", { message: "填写相对路径，如 references/checklist.md；目录会自动创建。", placeholder: "references/checklist.md" });
  if (!path) return;
  if (dirty.value && !(await confirmDialog("有未保存的修改，放弃吗？", { okText: "放弃修改", danger: true }))) return;
  try {
    await put(`/api/skills/${encodeURIComponent(skillName.value!)}/file`, { path, raw: "", create: true });
    skillFiles.value = await get(`/api/skills/${encodeURIComponent(skillName.value!)}/files`);
    dirty.value = false; await openSkillFile(path); await loadLists();
  } catch (e) { toast((e as Error).message, "error"); }
}
async function removeSkillFile() {
  if (!(await confirmDialog("删除这个文件？", { message: skillPath.value, danger: true, okText: "删除" }))) return;
  try {
    await del(`/api/skills/${encodeURIComponent(skillName.value!)}/file?path=${encodeURIComponent(skillPath.value)}`);
    dirty.value = false; await loadSkill(); await loadLists();
  } catch (e) { toast((e as Error).message, "error"); }
}
const newSkill = ref({ name: "", description: "", body: "## 什么时候用\n\n……\n\n## 步骤\n\n1. ……\n\n## 检查\n\n- ……" });
async function loadSkill() {
  const seq = ++skillSeq, name = skillName.value;
  ++fileRequest;
  const current = () => seq === skillSeq && name === skillName.value && !creating.value;
  skillRaw.value = "";
  if (!skillName.value) return;
  detailLoading.value = true;
  try {
    const result = await get<typeof skillFiles.value>(`/api/skills/${encodeURIComponent(skillName.value)}/files`);
    if (!current()) return;
    skillFiles.value = result;
    dirty.value = false; collapsed.value.clear();
    await openSkillFile("SKILL.md");
    if (current()) dirty.value = false;
  } finally {
    if (current()) detailLoading.value = false;
  }
}
async function saveSkill() {
  saving.value = true;
  try {
    if (creating.value) {
      const s = newSkill.value;
      if (!NAME.test(s.name)) throw new Error("名称只能用小写字母、数字和连字符");
      if (skills.value.some((x) => x.name === s.name)) throw new Error("已有同名技能");
      if (!s.description.trim()) throw new Error("写一句：做什么、什么时候用");
      await put(`/api/library-files/skill/${s.name}`, { raw: `---\nname: ${s.name}\ndescription: ${JSON.stringify(s.description.trim())}\n---\n\n${s.body.trim()}\n` });
      dirty.value = false;
      await loadLists();
      await router.replace({ query: { tab: "skills", name: s.name } });
    } else {
      await put(`/api/skills/${encodeURIComponent(skillName.value!)}/file`, { path: skillPath.value, raw: skillRaw.value });
      dirty.value = false;
      await loadLists();
    }
    toast("已保存（知识库 Git 中有历史）", "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    saving.value = false;
  }
}
const currentSkill = computed(() => skills.value.find((s) => s.name === skillName.value));
/** The open profile's row in the list: whether the reader may change or delete it. */
const currentSpec = computed(() => specs.value.find((s) => s.name === specName.value));
const groupTitleOf = (id: string) => skillGroups.value.find((g) => g.id === id)?.title ?? id;
async function moveCurrent() {
  const s = currentSkill.value;
  if (!s) return;
  try {
    const purposes = [...new Set(skills.value.filter((x) => x.group && x.group === s.group && x.purpose).map((x) => x.purpose!))];
    const to = await moveSkill(s.name, { group: s.group, purpose: s.purpose }, { groups: skillGroups.value, purposes });
    if (!to) return;
    await loadLists();
    toast(to.group ? `已放进 ${groupTitleOf(to.group)}${to.purpose ? ` · ${to.purpose}` : ""}` : "已移出分组");
  } catch (e) {
    toast((e as Error).message);
  }
}
async function approveSkill() {
  if (skillPath.value !== "SKILL.md") { await openSkillFile("SKILL.md"); if (skillPath.value !== "SKILL.md") return; }
  skillRaw.value = skillRaw.value.replace(/^status:\s*draft\s*\n/m, "").replace(/^tryout:\s*false\s*\n/m, "");
  await saveSkill();
}
/** Off: in no agent's list, and the nightly replay does not try it out (so cannot turn it back on). */
async function pauseSkill() {
  if (!skillName.value || (dirty.value && !(await confirmDialog("有未保存的修改，放弃并停用吗？", { okText: "放弃并停用", danger: true })))) return;
  try {
    await put(`/api/skills/${encodeURIComponent(skillName.value)}/status`, { status: "draft" });
    dirty.value = false;
    await loadLists();
    await openSkillFile("SKILL.md");
  } catch (e) { toast((e as Error).message, "error"); }
}
/** A built-in skill someone changed: omem's version over it (the old text stays in the library's Git). */
async function resetBuiltin() {
  const s = currentSkill.value;
  if (!s?.builtin || !(await confirmDialog(`把 ${s.name} 换成内置新版？`, { message: `${s.builtin.files.join("、")} 会换成 omem 自带的版本，现在的内容留在知识库 Git 历史里；只有这份技能里有的文件保留。之后它跟着 omem 更新。`, okText: "换成内置新版", danger: true }))) return;
  try {
    await post(`/api/skills/${encodeURIComponent(s.name)}/builtin-reset`, {});
    dirty.value = false;
    await loadLists();
    await loadSkill();
    toast("已换成内置新版", "ok");
  } catch (e) { toast((e as Error).message, "error"); }
}
async function removeSkill() {
  if (!skillName.value || !(await confirmDialog(`删除技能 ${skillName.value}？`, { message: "文件的历史仍保留在知识库 Git 中；挂载它的档案会显示为已不存在。", okText: "删除", danger: true }))) return;
  await del(`/api/skills/${encodeURIComponent(skillName.value)}`);
  dirty.value = false;
  await router.replace({ query: { tab: "skills" } });
  await loadLists();
}

// ---- navigation -------------------------------------------------------------------
async function go(query: Record<string, string>) {
  if ((dirty.value || mineDirty.value) && !(await confirmDialog("有未保存的修改，放弃吗？", { okText: "放弃修改", danger: true }))) return;
  dirty.value = false;
  mineDirty.value = false;
  // Pushed, so the browser's back returns from a skill to the group it was opened from.
  await router.push({ query });
}
onBeforeRouteLeave(async () => !(dirty.value || mineDirty.value) || (await confirmDialog("有未保存的修改，放弃吗？", { okText: "放弃修改", danger: true })));
async function loadCurrent() {
  ++specSeq; ++roleSeq; ++skillSeq; ++fileRequest;
  rawMode.value = false;
  if (creating.value) {
    if (tab.value === "agents") startNew();
    else newSkill.value = { name: "", description: "", body: newSkill.value.body };
    return;
  }
  await Promise.all([loadSpec(), loadRole(), loadSkill()]);
}
onMounted(async () => {
  void loadMine();
  if (!manager.value) {
    // The team's skills, names and descriptions only (GET /api/skills answers 查看技能与助手档案).
    if (teamVisible.value) skills.value = await get<Skill[]>("/api/skills").catch(() => []);
    loading.value = false;
    return;
  }
  // What the categories allow, beside each role's default AI and in a profile's “能用的 AI”.
  if (owner.value) { void loadAiPolicy(); void loadAiOld(); }
  await Promise.all([loadLists(), get<Options>("/api/profile-options").then((o) => (options.value = o)).catch(() => {})]);
  await loadCurrent();
});
watch(() => [route.query.tab, route.query.name, route.query.role, route.query.new], () => { if (manager.value) void loadCurrent(); });
const empty = computed(() => !mineView.value && !creating.value && !specName.value && !roleName.value && !skillName.value && !groupId.value);

/**
 * 收回成个人的: the owner takes a team skill back into his own layer (POST /api/skills/:name/take-back);
 * refused while a profile, a role or a space uses it, and the reason is the server's.
 */
async function takeBack() {
  const name = skillName.value;
  if (!name || !(await confirmDialog(`把 ${name} 收回成你个人的？`, { message: "收回后它只进为你跑的运行，成员和团队空间里的运行都用不到它。挂在档案、角色或空间上的要先摘掉。", okText: "收回" }))) return;
  try {
    await post(`/api/skills/${encodeURIComponent(name)}/take-back`, {});
    dirty.value = false;
    toast("已收回成你个人的技能", "ok");
    await Promise.all([loadLists(), loadMine()]);
    await router.replace({ query: mineQuery({ name }) });
  } catch (e) { toast((e as Error).message, "error"); }
}
</script>

<template>
  <ReviewSettings v-if="tab === 'review'">
    <template #tabs>
      <div v-if="hasPerm('agents.manage')" class="head row wrap">
        <button class="tab" @click="go({ tab: 'agents' })">Agent 档案</button>
        <button class="tab" @click="go({ tab: 'skills' })">技能</button>
        <button v-if="owner" class="tab" @click="go({ tab: 'mcp' })">MCP 服务</button>
        <button class="tab on">评审</button>
      </div>
    </template>
  </ReviewSettings>
  <div v-else-if="tab === 'mcp'">
    <div class="head row wrap">
      <button class="tab" @click="go({ tab: 'agents' })">Agent 档案</button>
      <button class="tab" @click="go({ tab: 'skills' })">技能</button>
      <button class="tab on">MCP 服务</button>
      <button v-if="hasCap('settings.assistant.view')" class="tab" @click="go({ tab: 'review' })">评审</button>
    </div>
    <McpServices :servers="mcpServers" :loading="loading" :error="mcpError" @changed="loadLists" @dirty="(on) => dirty = on" />
  </div>
  <div v-else class="agents">
    <aside class="list-col">
      <div class="head row wrap">
        <button v-if="manager" class="tab" :class="{ on: tab === 'agents' }" @click="go({ tab: 'agents' })">Agent 档案</button>
        <button class="tab" :class="{ on: tab === 'skills' }" @click="go({ tab: 'skills' })">技能</button>
        <button v-if="owner" class="tab" @click="go({ tab: 'mcp' })">MCP 服务</button>
        <button v-if="hasCap('settings.assistant.view')" class="tab" @click="go({ tab: 'review' })">评审</button>
      </div>
      <div v-if="tab === 'skills' && teamVisible" class="seg">
        <UiSegmented :model-value="segment" :options="segments" size="sm" aria-label="团队的技能还是我的" @update:model-value="setSegment" />
      </div>
      <div class="find">
        <input v-model="query" class="input sm" type="search" :placeholder="tab === 'agents' ? '搜索档案和角色' : mineView ? '搜索我的技能' : '搜索技能'" :aria-label="tab === 'agents' ? '搜索档案和角色' : '搜索技能'" />
      </div>
      <div class="items">
        <template v-if="mineView">
          <Skeleton v-if="!mine" :rows="4" />
          <template v-else>
            <div class="group row"><span>我的技能 · {{ usageLine(mine.skills.length, mine.limits.count, !owner) }}</span><span class="spacer" /><button v-if="mine.allowed && (owner || mine.skills.length < mine.limits.count)" class="add" @click="go(mineQuery({ creating: true }))"><Icon name="plus" :size="12" />新建</button></div>
            <p class="muted small hint">{{ mineLead(owner, ownerName) }}</p>
            <button v-for="x in mineHits" :key="x.name" class="li" :class="{ on: x.name === view.name }" @click="go(mineQuery({ name: x.name }))">
              <div class="grow">
                <div class="row"><strong class="ellipsis">{{ x.name }}</strong><span v-if="x.status === 'draft'" class="badge">停用</span><span v-if="x.shadowed" class="badge warn" title="团队里有同名的技能，运行时用团队的">被盖住</span></div>
                <div class="muted small clamp">{{ x.description }}</div>
              </div>
            </button>
            <p v-if="!mine.skills.length" class="muted small hint">{{ mine.allowed ? "还没有。点“新建”，或对助手说“把刚才的步骤存成我的技能”。" : `还没有开通，找${ownerName}在成员设置里打开“建自己的技能”。` }}</p>
            <p v-else-if="!mineHits.length" class="muted small hint">没有名字或说明里带“{{ query.trim() }}”的技能。</p>
          </template>
        </template>
        <Skeleton v-else-if="loading" :rows="6" />
        <template v-else-if="tab === 'agents'">
          <div class="group row"><span>{{ owner ? "我的档案" : "Agent 档案" }}</span><span class="spacer" /><button v-if="owner" class="add" @click="go({ tab: 'agents', new: '1' })"><Icon name="plus" :size="12" />新建</button></div>
          <template v-for="g in specGroups" :key="g.key">
            <button v-if="g.title" class="fold" :aria-expanded="unfolded(g.key)" @click="fold(g.key)">
              <Icon :name="unfolded(g.key) ? 'down' : 'right'" :size="13" /><span class="ellipsis">{{ g.title }}</span><span class="count">{{ g.list.length }}</span>
            </button>
            <template v-if="!g.title || unfolded(g.key)">
              <button v-for="x in g.list" :key="x.name" class="li" :class="{ on: x.name === specName, sub: !!g.title }" @click="go({ tab: 'agents', name: x.name })">
                <div class="grow">
                  <div class="row"><strong class="ellipsis">{{ x.name }}</strong><span v-if="x.status === 'draft'" class="badge">草稿</span><span v-if="x.plugin" class="badge" :title="`来自插件 ${x.plugin}`">插件</span></div>
                  <div class="muted small clamp">{{ x.description }}</div>
                </div>
              </button>
            </template>
          </template>
          <p v-if="!specs.length" class="muted small hint">还没有档案。<template v-if="owner">点“新建”，或对助理说“建一个负责代码评审的 Agent，用 codex，只读”。</template></p>
          <p v-else-if="!specGroups.length" class="muted small hint">没有名字、用途或分组里带“{{ query.trim() }}”的档案。</p>
          <div class="group">内置角色</div>
          <template v-for="g in roleGroups" :key="g.key">
            <button v-if="g.title" class="fold" :aria-expanded="unfolded(g.key)" @click="fold(g.key)">
              <Icon :name="unfolded(g.key) ? 'down' : 'right'" :size="13" /><span class="ellipsis">{{ g.title }}</span><span class="count">{{ g.list.length }}</span>
            </button>
            <template v-if="!g.title || unfolded(g.key)">
              <button v-for="r in g.list" :key="r.name" class="li" :class="{ on: r.name === roleName, sub: !!g.title }" @click="go({ tab: 'agents', role: r.name })">
                <div class="grow">
                  <div class="row">
                    <strong class="ellipsis mono">{{ r.name }}</strong>
                    <span v-if="r.sourceChanged" class="badge warn" title="自定义之后源码有更新">源码有更新</span>
                    <span v-else-if="r.customized" class="badge accent">已自定义</span>
                  </div>
                  <div class="muted small clamp">{{ r.description }}</div>
                </div>
              </button>
            </template>
          </template>
          <p v-if="needle && !roleGroups.length" class="muted small hint">没有匹配的内置角色。</p>
        </template>
        <template v-else-if="needle">
          <div class="group row"><span>找到 {{ skillHits.length }} 个技能</span><span class="spacer" /><button v-if="manager" class="add" @click="go({ tab: 'skills', new: '1' })"><Icon name="plus" :size="12" />新建</button></div>
          <button v-for="x in skillHits.slice(0, SKILL_HITS)" :key="x.name" class="li" :class="{ on: x.name === skillName }" @click="go({ tab: 'skills', name: x.name })">
            <div class="grow">
              <div class="row"><strong class="ellipsis">{{ x.name }}</strong><span v-if="x.status === 'draft' || x.enabled === false" class="badge">停用</span><span v-if="x.mark" class="badge accent" :title="markText(x.mark, relTime(x.mark.at))">{{ markShort(x.mark) }}</span><span v-if="x.builtin?.files.length" class="badge" :title="`和 omem 自带的版本不同：${x.builtin.files.join('、')}；omem 更新时合进新版、保留改动`">内置·已改过</span></div>
              <div v-if="x.groupTitle" class="muted small ellipsis">{{ x.groupTitle }}{{ x.purpose ? ` · ${x.purpose}` : "" }}</div>
              <div class="muted small clamp">{{ x.description }}</div>
            </div>
          </button>
          <p v-if="skillHits.length > SKILL_HITS" class="muted small hint">还有 {{ skillHits.length - SKILL_HITS }} 个没列出，把词写具体一些。</p>
          <p v-if="!skillHits.length" class="muted small hint">没有名字、说明、用途或分组里带“{{ query.trim() }}”的技能。</p>
        </template>
        <template v-else>
          <div class="group row"><span>{{ skillGroups.length ? "技能分组" : "团队的技能" }}</span><span class="spacer" /><button v-if="manager" class="add" @click="go({ tab: 'skills', new: '1' })"><Icon name="plus" :size="12" />新建</button></div>
          <template v-if="skillGroups.length">
            <SkillTree :skills="skills" :groups="skillGroups" :group="groupId" :purpose="purposeQ" :skill="skillName" @group="(id, p) => go(p === undefined ? { tab: 'skills', group: id } : { tab: 'skills', group: id, purpose: p })" @skill="(n) => go({ tab: 'skills', name: n })" />
            <div v-if="looseSkills.length" class="group">未分组</div>
          </template>
          <button v-for="x in looseSkills" :key="x.name" class="li" :class="{ on: x.name === skillName }" @click="go({ tab: 'skills', name: x.name })">
            <div class="grow">
              <div class="row"><strong class="ellipsis">{{ x.name }}</strong><span v-if="x.status === 'draft' || x.enabled === false" class="badge">停用</span><span v-if="x.mark" class="badge accent" :title="markText(x.mark, relTime(x.mark.at))">{{ markShort(x.mark) }}</span><span v-if="x.builtin?.files.length" class="badge" :title="`和 omem 自带的版本不同：${x.builtin.files.join('、')}；omem 更新时合进新版、保留改动`">内置·已改过</span></div>
              <div class="muted small clamp">{{ x.description }}</div>
              <div v-if="x.replay" class="muted small">复盘 {{ x.replay.wins }} 胜 {{ x.replay.losses }} 负<span v-if="x.replay.adopted"> · 回放后采纳</span></div>
            </div>
          </button>
          <p v-if="!skills.length" class="muted small hint">{{ manager ? "还没有技能。点“新建”，或对助理说“把刚才整理周报的做法记成技能”。" : "团队里还没有技能。" }}</p>
        </template>
      </div>
    </aside>

    <main class="detail">
      <MySkillPage v-if="mineView" :name="view.name" :creating="view.creating" :answer="mine" :owner="owner" :owner-name="ownerName" :taken="teamNames" @changed="loadMine" @dirty="(on) => (mineDirty = on)" @open="(n, c) => go(mineQuery({ name: n, creating: c }))" />
      <div v-else-if="empty" class="empty">
        <Icon name="layers" :size="34" />
        <h3>{{ tab === "agents" ? "Agent 档案" : "技能" }}</h3>
        <p v-if="tab === 'agents'">专门做某类事的 Agent：用途、提示词、后端与模型、工具和技能。内置角色是 omem 自己调用的，也可以自定义。</p>
        <p v-else>可复用的做法（SKILL.md）。挂到档案上，它做对应的事之前会先读全文照做。停用的技能不出现在目录里。</p>
        <button v-if="tab === 'skills' ? manager : owner" class="btn" @click="go({ tab, new: '1' })"><Icon name="plus" :size="14" />{{ tab === "agents" ? "新建 Agent 档案" : "新建技能" }}</button>
        <FeedbackStats v-if="tab === 'agents'" class="feedback" />
        <ReplayList v-if="tab === 'agents'" class="feedback" />
        <AgentSkillsPanel v-if="tab === 'skills' && manager" @changed="loadLists" />
      </div>
      <div v-else-if="detailLoading" class="pad"><Skeleton variant="lines" :rows="14" /></div>

      <!-- agent spec: new or existing -->
      <div v-else-if="tab === 'agents' && (creating || specDetail)" class="page">
        <header class="dh row">
          <h2 v-if="creating">新建 Agent 档案</h2>
          <h2 v-else class="mono">{{ specName }}</h2>
          <span v-if="specDetail?.status === 'draft'" class="badge">草稿</span>
          <span class="spacer" />
          <button v-if="fullSpec && !creating" class="btn ghost sm" @click="toggleRaw">{{ rawMode ? "表单" : "原文" }}</button>
          <button v-if="fullSpec?.status === 'draft' && !creating && currentSpec?.canEdit !== false" class="btn sm" @click="approveSpec"><Icon name="check" :size="14" />启用</button>
          <button v-if="creating || currentSpec?.canEdit !== false" class="btn sm primary" :disabled="saving || (!creating && !dirty)" @click="saveSpec">{{ creating ? "创建" : "保存" }}</button>
          <button v-if="!creating && currentSpec?.canDelete !== false" class="btn ghost sm icon danger" title="删除" @click="removeSpec"><Icon name="trash" :size="14" /></button>
        </header>

        <textarea v-if="rawMode" v-model="raw" class="editor mono raw" spellcheck="false" aria-label="档案原文" @input="dirty = true" />
        <div v-else class="form">
          <label v-if="creating" class="field">
            <span>名称</span>
            <input v-model.trim="form.name" class="input mono" placeholder="如 code-reviewer" autofocus @input="dirty = true" />
            <small v-if="nameError" class="error">{{ nameError }}</small>
            <small v-else class="muted">小写字母、数字和连字符；在聊天里用 <code>/as 名称</code> 叫它</small>
          </label>
          <label class="field">
            <span>用途</span>
            <textarea v-model="form.description" class="input" rows="2" placeholder="做什么、什么时候交给它（助理按这句挑人）" @input="dirty = true" />
          </label>
          <template v-if="specDetail && !creating && !fullSpec">
            <div class="field">
              <span>状态</span>
              <UiSelect v-model="form.status" :options="[{ value: 'active', label: '已启用' }, { value: 'draft', label: '草稿' }]" aria-label="档案状态" @change="dirty = true" />
            </div>
            <p v-if="form.agent || form.model || form.effort" class="muted small">默认 AI · {{ [form.agent, form.model, form.effort].filter(Boolean).join(" · ") }}</p>
          </template>
          <template v-else>
            <label class="field">
              <span>分组</span>
              <input v-model="form.group" class="input" maxlength="24" placeholder="不填就不分组；如 值班、写作" @input="dirty = true" />
              <small v-if="groupNames.some((g) => g !== (form.group ?? '').trim())" class="muted pick-group">
                已有的分组：<button v-for="g in groupNames.filter((g) => g !== (form.group ?? '').trim())" :key="g" type="button" class="chip-btn" @click="form.group = g; dirty = true">{{ g }}</button>
              </small>
              <small v-else class="muted">只影响这一页左边怎么排，Agent 自己看不到</small>
            </label>
            <div class="field">
              <span>能用的 AI</span>
              <AgentAiScope :value="form" :backends="options.backends" :unavailable-backends="options.unavailableBackends" :default-backend="options.defaultBackend" @change="(patch) => { Object.assign(form, patch); dirty = true; }" />
            </div>
            <div class="grid">
              <div class="field">
                <span>空间</span>
                <UiSelect :model-value="form.space ?? ''" :options="spaceOptions" aria-label="空间" @change="(v) => ((form.space = v || undefined), (dirty = true))" />
              </div>
            </div>
            <label class="field">
              <span>工作目录</span>
              <input v-model="form.cwd" class="input mono" placeholder="不填：空间关联的目录（代码仓库空间就是仓库）" @input="dirty = true" />
            </label>
            <div class="field">
              <span>omem 工具</span>
              <ToolPicker v-model="formTools" :tools="options.tools" :groups="options.toolGroups" />
              <small class="muted">不选时用默认的只读工具（{{ options.defaultTools.length }} 个：检索、读材料、读记忆和会话等）</small>
            </div>
            <div class="field">
              <span>还能读的空间</span>
              <ChipPicker v-model="formSpaces" :options="readableOptions" add-label="＋ 空间" />
            </div>
            <div v-if="creating" class="field">
              <span>技能</span>
              <ChipPicker v-model="formSkills" :options="skillOptions" add-label="＋ 技能" />
            </div>
            <div class="field switch">
              <UiCheckbox v-model="form.writes" switch @change="dirty = true">可以改工作目录里的文件</UiCheckbox>
            </div>
            <div class="field">
              <UiCheckbox :model-value="!!form.fullAccess" switch @change="(v: boolean) => { form.fullAccess = v; dirty = true; }">完全访问：命令不进沙箱、不经审批</UiCheckbox>
              <small class="muted">{{ accessHint(form.agent) }}</small>
            </div>
            <div class="field">
              <span>MCP 服务</span>
              <p v-if="mcpError" class="error">{{ mcpError }}</p>
              <p v-else-if="!mcpServers.length" class="muted small">还没有配置 MCP 服务。<button class="btn ghost sm" @click="go({ tab: 'mcp' })">添加</button></p>
              <UiCheckbox v-for="server in mcpServers" :key="server.name" v-model="form.mcpServers" :value="server.name" :aria-label="`${server.name} · ${server.description}`" @change="dirty = true">{{ server.name }}<span class="muted small"> · {{ server.description }}</span></UiCheckbox>
              <UiCheckbox v-for="name in missingMcp" :key="name" v-model="form.mcpServers" :value="name" :aria-label="name" @change="dirty = true">{{ name }}（服务已删除，取消勾选可移除）</UiCheckbox>
              <p v-if="mcpNames.length" class="muted small">{{ mcpNames.join("、") }} · 写在档案文件里</p>
            </div>
            <label class="field">
              <span>提示词</span>
              <textarea v-model="form.prompt" class="editor mono" spellcheck="false" @input="dirty = true" />
              <small class="muted">只写稳定的职责和工作原则；可复用的步骤做成技能，偏好和经验让它记成专属记忆。</small>
            </label>
            <details class="field" :open="!!form.instructions">
              <summary class="small">工作约定（AGENTS.md 式，可选）</summary>
              <textarea v-model="form.instructions" class="input mono" rows="5" @input="dirty = true" />
            </details>
          </template>
        </div>

        <ProfileLearning v-if="fullSpec && !creating" :name="specName!" :detail="fullSpec" :current-prompt="fullSpec.prompt" @changed="loadSpec(true)" />
      </div>

      <!-- built-in role -->
      <div v-else-if="tab === 'agents' && roleDetail" class="page">
        <header class="dh row">
          <h2 class="mono">{{ roleName }}</h2>
          <span class="badge">内置</span>
          <span v-if="roleDetail.role.sourceChanged" class="badge warn">源码有更新</span>
          <span v-else-if="roleCustomized" class="badge accent">已自定义</span>
          <span class="spacer" />
          <template v-if="!roleCustomized">
            <button class="btn sm primary" @click="roleAction('customize')"><Icon name="edit" :size="14" />自定义</button>
          </template>
          <template v-else>
            <button v-if="roleDetail.role.sourceChanged" class="btn sm" title="把源码的更新合并进你的版本；冲突交给模型" @click="roleAction('merge')">合并源码更新</button>
            <button class="btn ghost sm" @click="showSource = !showSource">{{ showSource ? "编辑" : "对比源码" }}</button>
            <button class="btn ghost sm" title="正文回到源码版本并跟着它更新，你挂的技能和加的工具留着；适合只是挂了技能、却每次更新都要合并的角色" @click="roleAction('follow-source')">正文跟随源码</button>
            <button class="btn ghost sm" @click="roleAction('reset')">恢复源码版本</button>
            <button class="btn sm primary" :disabled="saving || !dirty" @click="saveRole">保存</button>
          </template>
        </header>
        <div class="card pad role-ai">
          <div class="row wrap"><strong>默认 AI</strong><span class="spacer" /><button class="btn sm primary" :disabled="saving || !roleAiDirty" @click="saveRoleAi">保存默认 AI</button></div>
          <p class="muted small">这个角色平时用的 AI。助手为某个任务临时换用时不改这里。</p>
          <p v-if="roleDetail.notice" class="small role-notice">{{ roleDetail.notice }}</p>
          <AiDefaults :model-value="roleAi" :backends="options.backends" :unavailable-backends="options.unavailableBackends" :default-backend="options.globalDefaultBackend" @update:model-value="updateRoleAi" />
          <p v-if="roleScope" class="small muted">这个角色的运行{{ roleScope.line }}。<RouterLink :to="{ path: '/settings', query: { tab: 'agents', section: 'rules', card: 'ai-rules' } }">改类别规则</RouterLink></p>
          <p v-if="roleScope?.conflict" class="small warn-text">{{ roleScope.conflict }}</p>
          <div v-if="!['guest', 'gatekeeper'].includes(roleName!)" class="field">
            <UiCheckbox :model-value="!!roleDetail.role.overlay?.fullAccess" switch @change="setRoleFullAccess">完全访问：命令不进沙箱、不经审批</UiCheckbox>
            <small class="muted">只对你自己的运行生效（你的对话、后台任务）；别的用户和访客不受影响，规则里的运行看规则上的开关。{{ accessHint(roleAi.agent || options.globalDefaultBackend) }}</small>
          </div>
        </div>
        <div class="card pad stack">
          <strong>omem 工具</strong>
          <p v-if="roleDetail.toolSet.fixed" class="muted small">回答访客的角色只用它自带的这几个只读工具，不在这里加减：{{ roleDetail.tools.join("、") || "无" }}</p>
          <template v-else>
            <ToolPicker v-model="roleToolList" :tools="options.tools" :groups="options.toolGroups" :locked="roleDetail.toolSet.handIn" />
            <div v-if="roleToolsDirty || roleDetail.toolSet.changed" class="row wrap">
              <button v-if="roleToolsDirty" class="btn sm primary" :disabled="roleToolsBusy" @click="saveRoleTools()">保存工具</button>
              <button v-if="roleToolsDirty" class="btn ghost sm" :disabled="roleToolsBusy" @click="roleToolList = [...roleDetail.toolSet.tools]">撤销</button>
              <button v-if="!roleToolsDirty && roleDetail.toolSet.changed" class="btn ghost sm" :disabled="roleToolsBusy" @click="saveRoleTools(roleDetail.toolSet.base)">恢复成角色自带的</button>
            </div>
            <small class="muted">{{ roleDetail.toolSet.changed ? "你改过这个角色的工具。" : "现在是角色自带的工具。" }}加减的工具单独记着，不复制角色正文：omem 更新这个角色时它照常跟着更新，你的加减继续生效。现在一共 {{ roleDetail.tools.length }} 个。</small>
          </template>
        </div>
        <div v-if="owner && !['guest', 'gatekeeper'].includes(roleName!)" class="card pad stack">
          <strong>MCP 服务</strong>
          <p v-if="mcpError" class="error">{{ mcpError }}</p>
            <p v-else-if="!mcpServers.length" class="muted small">还没有配置 MCP 服务。<button class="btn ghost sm" @click="go({ tab: 'mcp' })">添加</button></p>
          <UiCheckbox v-for="server in mcpServers" :key="server.name" :model-value="roleDetail.role.overlay?.mcp ?? []" :value="server.name" :aria-label="`${server.name} · ${server.description}`" :disabled="roleMcpBusy" @update:model-value="(v) => setRoleMcp(v as string[])">{{ server.name }}<span class="muted small"> · {{ server.description }}</span></UiCheckbox>
          <UiCheckbox v-for="name in missingRoleMcp" :key="name" :model-value="roleDetail.role.overlay?.mcp ?? []" :value="name" :aria-label="name" :disabled="roleMcpBusy" @update:model-value="(v) => setRoleMcp(v as string[])">{{ name }}（服务已删除，取消勾选可移除）</UiCheckbox>
          <button v-if="missingRoleMcp.length > 1" class="btn ghost sm" :disabled="roleMcpBusy" @click="setRoleMcp((roleDetail.role.overlay?.mcp ?? []).filter((n) => !missingRoleMcp.includes(n)))">移除已删除的服务</button>
        </div>
        <p class="muted small meta">{{ roleDetail.description }}<span v-if="roleDetail.writes"> · 可改文件</span></p>
        <p v-if="!roleCustomized" class="muted small">这是 omem 源码里的版本。自定义会把它复制到知识库（<code>_roles/{{ roleName }}.md</code>），之后的运行用你的版本；omem 更新了这个角色时这里会提示，可以合并或恢复。</p>
        <div v-if="!roleCustomized" class="card pad doc"><Markdown :source="roleDetail.body" /></div>
        <div v-else-if="showSource" class="diff">
          <div v-for="(l, i) in sourceDiff" :key="i" :class="l.op === '+' ? 'a' : l.op === '-' ? 'r' : l.op === '…' ? 'gap' : ''">{{ l.op === "…" ? "…" : `${l.op === "=" ? " " : l.op} ${l.text}` }}</div>
          <p v-if="!sourceDiff.some((l) => l.op === '+' || l.op === '-')" class="muted small pad">和源码一样。</p>
        </div>
        <textarea v-else v-model="roleText" class="editor mono raw" spellcheck="false" aria-label="角色原文" @input="dirty = true" />
        <ProfileLearning :name="roleName!" :detail="roleDetail" :current-prompt="roleDetail.body" @changed="loadRole(true)" />
      </div>
      <div v-else-if="tab === 'agents' && selectedRole" class="page">
        <header class="dh row"><h2 class="mono">{{ selectedRole.name }}</h2><span class="badge">内置</span></header>
        <p>{{ selectedRole.description }}</p>
        <p class="muted small">默认 AI · {{ [roleAi.agent || "跟随全局", modelLabel(roleAi.model), roleAi.effort].filter(Boolean).join(" · ") }}</p>
      </div>

      <!-- skill group -->
      <SkillGroupPage v-else-if="tab === 'skills' && groupId" :id="groupId" :purpose="purposeQ" :groups="skillGroups" @open="(n) => go({ tab: 'skills', name: n })" @purpose="(p) => router.replace({ query: { tab: 'skills', group: groupId!, ...(p === null ? {} : { purpose: p }) } })" @changed="loadLists" />

      <!-- skill -->
      <div v-else-if="tab === 'skills' && creating" class="page">
        <header class="dh row">
          <h2>新建技能</h2>
          <span class="spacer" />
          <button class="btn sm primary" :disabled="saving" @click="saveSkill">创建</button>
        </header>
        <div class="form">
          <label class="field"><span>名称</span><input v-model.trim="newSkill.name" class="input mono" placeholder="如 weekly-report" autofocus @input="dirty = true" /></label>
          <label class="field"><span>说明</span><input v-model="newSkill.description" class="input" placeholder="做什么、什么时候用" @input="dirty = true" /></label>
          <label class="field"><span>正文</span><textarea v-model="newSkill.body" class="editor mono" spellcheck="false" @input="dirty = true" /></label>
        </div>
      </div>
      <!-- someone who reads the team's skills without managing them: what it is for, no text -->
      <div v-else-if="tab === 'skills' && skillName && !manager" class="page">
        <header class="dh row"><h2 class="mono">{{ skillName }}</h2><span class="badge">团队</span><span v-if="currentSkill?.status === 'draft' || currentSkill?.enabled === false" class="badge">已停用</span></header>
        <p v-if="currentSkill">{{ currentSkill.description }}</p>
        <p v-else class="muted">没有这个技能，或你读不到它。</p>
        <p class="muted small">团队技能的全文只有能管理技能的人在这里看；助手为你做这类事时会自己去读。</p>
      </div>
      <div v-else-if="tab === 'skills' && skillName" class="page">
        <nav v-if="currentSkill?.group" class="crumbs small" aria-label="所在分组">
          <button class="link" @click="go({ tab: 'skills', group: currentSkill.group })"><Icon name="left" :size="13" />{{ groupTitleOf(currentSkill.group) }}</button>
          <template v-if="currentSkill.purpose"><span class="muted">/</span><button class="link" @click="go({ tab: 'skills', group: currentSkill.group, purpose: currentSkill.purpose })">{{ currentSkill.purpose }}</button></template>
          <span class="spacer" />
          <span v-if="currentSkill.enabled === false && currentSkill.status !== 'draft'" class="badge">已停用</span>
          <button v-if="currentSkill.canEdit !== false" class="btn ghost sm" @click="moveCurrent">移动</button>
        </nav>
        <nav v-else-if="currentSkill" class="crumbs small">
          <span class="muted">未分组：单独出现在技能目录里</span>
          <span class="spacer" />
          <button v-if="currentSkill.canEdit !== false" class="btn ghost sm" @click="moveCurrent">放进分组</button>
        </nav>
        <header class="dh row">
          <h2 class="mono">{{ skillName }}</h2>
          <span v-if="currentSkill?.status === 'draft'" class="badge">已停用</span>
          <span v-if="currentSkill?.replay" class="muted small">复盘 {{ currentSkill.replay.wins }} 胜 {{ currentSkill.replay.losses }} 负<span v-if="currentSkill.replay.adopted"> · 回放后采纳</span></span>
          <span class="spacer" />
          <template v-if="currentSkill?.canEdit !== false">
            <button v-if="currentSkill?.status === 'draft'" class="btn sm" @click="approveSkill"><Icon name="check" :size="14" />启用</button>
            <button v-else-if="currentSkill" class="btn ghost sm" title="停用后不再出现在任何 Agent 的技能里，助手也不会自己把它改回启用" @click="pauseSkill">停用</button>
            <button class="btn sm primary" :disabled="saving || !dirty" @click="saveSkill">保存</button>
          </template>
          <button v-if="currentSkill && currentSkill.canDelete !== false" class="btn ghost sm icon danger" title="删除" @click="removeSkill"><Icon name="trash" :size="14" /></button>
          <MoreMenu v-if="owner && currentSkill">
            <template #default="{ pick }">
              <button role="menuitem" type="button" @click="pick(takeBack)">收回成个人的<span class="muted small">只进为你跑的运行，成员用不到</span></button>
            </template>
          </MoreMenu>
        </header>
        <p v-if="currentSkill?.mark" class="skill-mark muted small">
          <span :title="fmtTime(currentSkill.mark.at)">{{ markText(currentSkill.mark, relTime(currentSkill.mark.at)) }}</span>
          <a :href="`#/ui/${currentSkill.mark.askId}`">{{ currentSkill.mark.daysLeft === null ? "看改了什么" : "看改了什么、撤回" }}</a>
        </p>
        <p v-if="currentSkill?.builtin?.files.length" class="skill-mark muted small">
          <span>内置技能。{{ currentSkill.builtin.files.join("、") }} 有和 omem 自带版本不同的改动（最近的改动里看是谁改的）；omem 更新时把新版合进来、保留这些改动，同一处两边都改了就先不动</span>
          <button v-if="currentSkill.canEdit !== false" class="btn ghost sm" @click="resetBuiltin">换成内置新版</button>
        </p>
        <div class="skill-workspace">
          <nav class="file-tree" aria-label="技能文件目录">
            <button v-if="currentSkill?.canEdit !== false" class="btn ghost sm" @click="newSkillFile"><Icon name="plus" :size="14" />新建文件</button>
            <VirtualList :items="visibleFiles" :item-key="(f) => f.path" :estimate="34">
              <template #default="{ item: f }"><button class="file-row" :class="{ selected: f.path === skillPath }" :style="{ paddingLeft: `${8 + Math.min(f.path.split('/').length - 1, 6) * 12}px` }" :aria-expanded="f.type === 'directory' ? !collapsed.has(f.path) : undefined" :title="f.path" @click="pickSkillFile(f)"><span>{{ f.type === 'directory' ? (collapsed.has(f.path) ? '▸' : '▾') : '·' }}</span><span class="file-name">{{ f.path.split('/').at(-1) }}</span></button></template>
            </VirtualList>
          </nav>
          <div class="file-editor">
            <div class="row wrap small"><code class="file-name">{{ skillPath }}</code><span class="spacer" /><button v-if="skillPath !== 'SKILL.md' && !fileError && !fileLoading && currentSkill?.canEdit !== false" class="btn ghost sm danger" @click="removeSkillFile">删除文件</button></div>
            <Skeleton v-if="fileLoading" variant="lines" :rows="10" />
            <p v-else-if="fileError" class="muted">{{ fileError }}</p>
            <textarea v-else v-model="skillRaw" class="editor mono raw" spellcheck="false" :aria-label="`技能文件 ${skillPath}`" @input="dirty = true" />
          </div>
        </div>
        <section v-if="owner" class="skill-evo">
          <h3>最近的改动</h3>
          <p class="muted small">谁改过这个技能、每次变了什么；点开看依据和完整对照，撤回期内可以撤回。</p>
          <EvolutionFeed :key="skillName" :skill="skillName" short @changed="loadSkill" />
        </section>
      </div>
    </main>
  </div>
</template>

<style scoped>
.role-ai { margin-bottom: 20px; }
.skill-evo { margin-top: 22px; border-top: 1px solid var(--line); padding-top: 14px; display: grid; gap: 6px; min-width: 0; }
.skill-evo h3 { margin: 0; font-size: 14px; }
.skill-evo p { margin: 0; }
.role-notice { color: var(--warn); margin: 6px 0; }
.skill-workspace { display: grid; grid-template-columns: minmax(140px, 210px) minmax(0, 1fr); gap: 16px; }
.file-tree { max-height: 560px; overflow: auto; border-right: 1px solid var(--line); padding-right: 8px; }
.file-row { display: flex; gap: 6px; width: 100%; text-align: left; padding: 7px 8px; border: 0; background: transparent; color: var(--ink-2); border-radius: 4px; }
.file-row.selected { background: var(--accent-soft); color: var(--accent); }
.file-name { overflow-wrap: anywhere; min-width: 0; }
.file-editor { min-width: 0; }
.file-editor > .row { margin-bottom: 10px; }
.dh { flex-wrap: wrap; }
.crumbs { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-bottom: -6px; }
.crumbs .link { display: inline-flex; align-items: center; gap: 4px; background: none; border: 0; padding: 0; color: var(--accent); cursor: pointer; font: inherit; }
.dh h2 { overflow-wrap: anywhere; min-width: 0; }
.skill-mark { display: flex; flex-wrap: wrap; gap: 4px 12px; margin: -4px 0 0; overflow-wrap: anywhere; }
@media (max-width: 760px) { .skill-workspace { grid-template-columns: 1fr; } .file-tree { max-height: 220px; border-right: 0; border-bottom: 1px solid var(--line); padding-bottom: 10px; } }

.agents {
  display: flex;
  height: 100%;
}
.list-col {
  width: 300px;
  flex: none;
  border-right: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.head {
  padding: 10px 12px;
  border-bottom: 1px solid var(--line);
}
.tab {
  border: 0;
  background: none;
  padding: 4px 8px;
  border-radius: 6px;
  cursor: pointer;
  color: var(--ink-2);
  font-size: 13px;
}
.tab.on {
  background: var(--hover);
  color: var(--ink);
  font-weight: 600;
}
.find {
  padding: 8px 12px 0;
}
.seg {
  padding: 8px 12px 0;
}
.find .input {
  width: 100%;
}
.items {
  overflow-y: auto;
  padding: 6px;
  flex: 1;
}
.fold {
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  min-width: 0;
  border: 0;
  background: none;
  padding: 6px 8px 6px 6px;
  border-radius: 6px;
  color: var(--ink);
  font: inherit;
  font-size: 13px;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
}
.fold:hover {
  background: var(--hover);
}
.fold .count {
  margin-left: auto;
  flex: none;
  font-size: 11px;
  font-weight: 400;
  color: var(--muted);
}
.li.sub {
  padding-left: 24px;
}
.pick-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
}
.chip-btn {
  border: 1px solid var(--line);
  background: none;
  border-radius: 999px;
  padding: 1px 8px;
  color: var(--ink-2);
  font: inherit;
  cursor: pointer;
}
.chip-btn:hover {
  border-color: var(--accent);
  color: var(--accent);
}
.group {
  font-size: 11px;
  color: var(--muted);
  padding: 10px 10px 4px;
  letter-spacing: 0.04em;
}
.group .add {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  border: 0;
  background: none;
  padding: 0;
  color: var(--muted);
  font: inherit;
  letter-spacing: 0;
  cursor: pointer;
}
.group .add:hover {
  color: var(--accent);
}
.hint {
  padding: 2px 10px 6px;
  margin: 0;
}
.li {
  display: flex;
  width: 100%;
  text-align: left;
  border: 0;
  background: none;
  padding: 8px 10px;
  border-radius: 8px;
  cursor: pointer;
  color: var(--ink);
  min-width: 0;
}
.li:hover {
  background: var(--hover);
}
.li.on {
  background: var(--accent-soft);
}
.grow {
  min-width: 0;
  flex: 1;
}
.clamp {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.detail {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
}
.page {
  max-width: 920px;
  padding: 16px 24px 40px;
  display: grid;
  gap: 14px;
}
.dh {
  flex-wrap: wrap;
  gap: 8px;
}
.dh h2 {
  margin: 0;
  font-size: 18px;
}
.meta {
  margin: -6px 0 0;
}
.form {
  display: grid;
  gap: 12px;
}
.field {
  display: grid;
  gap: 4px;
  min-width: 0;
}
.field > span,
.field > summary {
  font-size: 12px;
  color: var(--ink-2);
}
.field.switch {
  display: flex;
}
.grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}
.error {
  color: var(--danger);
}
.editor {
  width: 100%;
  min-height: 280px;
  resize: vertical;
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 12px;
  font-size: 13px;
  line-height: 1.6;
  background: var(--panel, var(--bg));
  color: var(--ink);
}
.editor.raw {
  min-height: 420px;
}
.diff {
  font-family: var(--mono);
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-word;
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 6px 0;
  max-height: 520px;
  overflow: auto;
}
.diff > div {
  padding: 0 12px;
}
.diff .a {
  background: var(--ok-soft);
}
.diff .r {
  background: var(--danger-soft);
}
.diff .gap {
  color: var(--muted);
}
.doc {
  max-height: 420px;
  overflow: auto;
}
.empty {
  max-width: 560px;
  margin: 60px auto;
  text-align: center;
  color: var(--ink-2);
  padding: 0 16px;
}
.empty .feedback {
  margin-top: 28px;
}
@media (max-width: 760px) {
  .agents {
    flex-direction: column;
  }
  .list-col {
    width: 100%;
    max-height: 40vh;
    border-right: 0;
    border-bottom: 1px solid var(--line);
  }
  .page {
    padding: 12px 16px 32px;
  }
  .grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
