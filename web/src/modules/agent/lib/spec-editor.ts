import { computed, ref } from "vue";
import { del, get, put } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import { state, toast } from "../../../store";
import type { Spec, SpecDetail, SpecSummary, useAgentCatalog } from "./agent-catalog";
import { guestFrom } from "./guest-mode";

/** A refused profile comes back as the schema's issue list in JSON: its messages, one after another. */
function issueText(message: string) {
  try {
    const issues = JSON.parse(message) as { message?: string }[];
    if (Array.isArray(issues) && issues.every((i) => typeof i?.message === "string")) return issues.map((i) => i.message).join("；");
  } catch { /* plain text */ }
  return message;
}

export function useSpecEditor(catalog: ReturnType<typeof useAgentCatalog>) {
  const { specName, creating, roles, specs, loadLists, router, skills, mcpServers } = catalog;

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
  /** The server's message when the last save was refused (shown again next to 访客模式). */
  const saveError = ref("");

  /** `quiet`: refresh in place (after a change on the page), keeping the scroll position. */
  let specSeq = 0;
  function invalidateSpec() { ++specSeq; }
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
        form.value = { ...d, tools: [...d.tools], spaces: [...(d.spaces ?? [])], skills: d.skills.map(s => s.name), guest: guestFrom(d.guest) };
        const file = await get<{ raw: string }>(`/api/library-files/agent/${encodeURIComponent(name!)}`);
        if (!current()) return;
        raw.value = file.raw;
      } else {
        form.value = { ...blank(), ...d };
      }
      dirty.value = false;
      saveError.value = "";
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
    const g = form.value.guest;
    if (g && !(rawMode.value && !creating.value)) {
      if (!form.value.tools.length) return toast("访客档案要在 omem 工具里明确列出工具", "error");
      if (!(g.perDay > 0) || !(g.perChatDay > 0)) return toast("访客的提问上限要填正整数", "error");
    }
    saving.value = true;
    saveError.value = "";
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
          template: f.template ?? "",
          docTemplate: f.docTemplate ?? "",
          agent: f.agent ?? "",
          model: f.model?.trim() ?? "",
          effort: f.effort ?? "",
          ...(cls ? { class: cls } : {}),
          ai: f.ai ?? {},
          tools: f.tools,
          mcpServers: f.mcpServers,
          writes: f.writes,
          fullAccess: !f.guest && !!f.fullAccess,
          // null takes a stored guest block off (the server keeps fields that are left out).
          ...(f.guest ? { guest: f.guest } : fullSpec.value?.guest ? { guest: null } : {}),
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
      saveError.value = issueText((e as Error).message);
      toast(saveError.value, "error");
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

  return {
    form, specDetail, fullSpec, raw, rawMode, dirty, detailLoading, saving, loadSpec, startNew, NAME, nameError,
    saveSpec, approveSpec, removeSpec, toggleRaw, spaceOptions, readableOptions, skillOptions, formTools,
    formSpaces, formSkills, missingMcp, invalidateSpec, saveError,
  };
}
