<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { put } from "../../../api";
import { aiText, defaultOrder, parseAi, refText, scopeReason, selectorText, type AiGroup, type ClassRule, type Policy, type PolicyView } from "../lib/ai-policy";
import type { Probe } from "../lib/probes";
import { fmtTime, runKindLabel, toast } from "../../../store";
import { confirmDialog } from "../../../lib/dialog";
import { categoryIds, categoryInfo, copyPolicy, moveSource, previewUsage, removeCategory, validateNames } from "../lib/category-edit";
import UiSelect from "../../../ui/UiSelect.vue";
import AiDenyPicker from "./AiDenyPicker.vue";
import AiUseList from "./AiUseList.vue";
import Icon from "../../../ui/Icon.vue";
import SetCard from "../../settings/components/SetCard.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";

/**
 * 设置 → 后端与模型 → 规则, the categories: one compact line per kind of run (what it may use, what it
 * never uses, how it picks), opened to edit. The whole rule set is saved at once (PUT /api/ai/policy);
 * the server's refusal is shown as it said it. Roles of a category whose own default AI the rule leaves
 * out are pointed at: those runs skip it.
 */
type Backend = { id: string; name?: string; installed: boolean; transport?: string; model?: string; effort?: string; canProbe?: boolean; probe?: Probe | null };
const props = defineProps<{ view: PolicyView; groups: AiGroup[]; backends: Backend[]; agents: { default?: string; roles?: Record<string, string>; roleModels?: Record<string, Record<string, { model?: string; effort?: string }>> } }>();
const emit = defineEmits<{ saved: [] }>();

const draft = ref(copyPolicy(props.view.policy));
watch(() => JSON.stringify(props.view.policy), () => (draft.value = copyPolicy(props.view.policy)));
const ids = computed(() => categoryIds(props.view, draft.value));
const validation = computed(() => validateNames(props.view, draft.value));
const blank = (id: string): ClassRule => ({ use: [], deny: [], order: props.view.classes[id]?.order ?? defaultOrder(id), strict: false, said: [] });
const ruleOf = (id: string): ClassRule => draft.value.classes[id] ?? blank(id);
/** A rule back to how a category is without one is taken out: an empty entry still changes how runs pick. */
function update(id: string, patch: Partial<ClassRule>) {
  const next = { ...ruleOf(id), ...patch };
  if (!next.use.length) Object.assign(next, { strict: false, lend: undefined });
  const plain = !next.use.length && !next.deny.length && !next.strict && !next.memberOwn && next.order === defaultOrder(id);
  const classes = { ...draft.value.classes };
  if (plain) delete classes[id];
  else classes[id] = next;
  draft.value = { ...draft.value, classes };
}
const dirty = computed(() => JSON.stringify(draft.value) !== JSON.stringify(copyPolicy(props.view.policy)));

const open = ref<string | null>(null);
const denyFor = ref<string | null>(null);
function toggle(id: string) {
  open.value = open.value === id ? null : id;
  denyFor.value = null;
}

const info = (id: string) => categoryInfo(props.view, draft.value, id);
const name = (id: string) => info(id)?.name.trim() || "未命名类别";
const custom = (id: string) => !props.view.classes[id] || props.view.classes[id].builtin === false;
const routes = computed(() => props.view.routes ?? []);
const sourceName = (key: string) => routes.value.find(r => r.id === key)?.name ?? runKindLabel[key] ?? key;
const sources = (id: string) => routes.value.filter(r => (draft.value.assign[r.id] ?? r.home) === id);
const available = (id: string) => routes.value.flatMap(r => {
  const current = draft.value.assign[r.id] ?? r.home;
  return current === id ? [] : [{ value: r.id, label: sourceName(r.id), hint: "来自「" + name(current) + "」" }];
});
const moves = computed(() => routes.value.flatMap(r => {
  const from = props.view.policy.assign?.[r.id] ?? r.home, to = draft.value.assign[r.id] ?? r.home;
  return from === to ? [] : [{ id: r.id, from: props.view.classes[from]?.name, to: name(to) }];
}));
function move(key: string, id: string) {
  const route = routes.value.find(r => r.id === key);
  if (route) moveSource(draft.value, route, id);
}
function editInfo(id: string, key: "name" | "description", value: string) {
  const { name, description } = info(id);
  draft.value.categories[id] = { name, description, [key]: value };
}
async function addCategory() {
  const id = "custom-" + crypto.getRandomValues(new Uint32Array(2)).join("-");
  draft.value.categories[id] = { name: "", description: "" };
  toggle(id);
  await nextTick();
  const field = document.getElementById("category-" + id);
  field?.scrollIntoView({ block: "center" });
  field?.focus({ preventScroll: true });
}
async function drop(id: string) {
  const count = sources(id).length;
  if (!custom(id) || !await confirmDialog("删除「" + name(id) + "」？", {
    message: (count ? count + " 种任务会回到各自的默认类别。" : "") + "保存后生效。档案、规则或未结束的任务还在用时，无法删除。",
    danger: true, okText: "删除类别",
  })) return;
  removeCategory(draft.value, id);
  open.value = null;
  error.value = "";
}
const backendsUsed = computed(() => props.view.backends);
const scopeOf = (id: string, policy: Policy = draft.value) => {
  const r = policy.classes[id] ?? blank(id);
  return { name: name(id), use: r.use, deny: [...policy.deny.map((selector) => ({ selector, rule: "所有类别都" })), ...r.deny.map((selector) => ({ selector, rule: name(id) }))] };
};
const refs = (r: string) => refText(r, props.groups, backendsUsed.value);
const denyText = (sel: string) => selectorText(sel, backendsUsed.value);
function summaryOf(id: string) {
  const r = ruleOf(id);
  const scope = r.use.length ? r.use.map(refs).join(" → ") : "全部 AI";
  const deny = r.deny.length ? `不用 ${r.deny.slice(0, 2).map(denyText).join("、")}${r.deny.length > 2 ? ` 等 ${r.deny.length} 项` : ""}` : "";
  return { scope, deny, full: [scope, r.deny.length ? `不用 ${r.deny.map(denyText).join("、")}` : ""].filter(Boolean).join("；") };
}
const preview = computed(() => previewUsage(props.view, draft.value, (policy, id, ai) =>
  !!scopeReason(ai, scopeOf(id, policy), props.groups, backendsUsed.value, props.backends)));
const usageOf = (id: string) => preview.value.usage(id);
const totalOf = (id: string) => usageOf(id).reduce((s, u) => s + u.count, 0);
const outOf = (id: string, p: { profile: string; model?: string; effort?: string }) => scopeReason(p, scopeOf(id), props.groups, backendsUsed.value, props.backends);
/** A single AI the category may use that one of its own exclusions (or the global one) also names. */
function useMarks(id: string) {
  const scope = { ...scopeOf(id), use: [] };
  return Object.fromEntries(ruleOf(id).use.filter((r) => r.startsWith("ai:")).flatMap((r) => {
    const why = (deny: typeof scope.deny) => scopeReason(parseAi(r.slice(3)), { ...scope, deny }, props.groups, backendsUsed.value, props.backends);
    const nobody = why(scope.deny.filter((d) => !d.selector.startsWith("login:")));
    if (nobody) return [[r, `${nobody}，这一项不会用到`]];
    const owner = why(scope.deny);
    return owner ? [[r, `${owner}，只有成员自己登录的会用到`]] : [];
  }));
}

/** The roles of a category whose own default the rule leaves out, and the shared default when it is. */
function conflictsOf(id: string) {
  const roles = props.view.classes[id]?.roles ?? [];
  const fallback = props.agents.default || props.backends.find((b) => b.installed)?.id || "";
  const own: { role?: string; text: string; warn: boolean }[] = [];
  let following = 0;
  let followReason = "";
  for (const role of roles) {
    const explicit = props.agents.roles?.[role];
    const profile = explicit || fallback;
    if (!profile) continue;
    const pick = { profile, ...(props.agents.roleModels?.[role]?.[profile] ?? {}) };
    const why = outOf(id, pick);
    if (!why) continue;
    if (explicit) own.push({ role, text: `${role} 平时用 ${aiText(pick, backendsUsed.value)}：${why}，运行时跳过它`, warn: true });
    else { following++; followReason = why; }
  }
  // Roles that only follow the default Agent start from the rule's range: expected, said without alarm.
  if (following) own.push({ text: `${following} 个跟随默认 Agent（${aiText({ profile: fallback }, backendsUsed.value)}）的角色：${followReason}，从范围里的开始`, warn: false });
  return own;
}
const warnsOf = (id: string) => conflictsOf(id).filter((c) => c.warn);

function addDeny(where: string, sel: string) {
  if (where === "*") draft.value = { ...draft.value, deny: [...draft.value.deny, sel] };
  else update(where, { deny: [...ruleOf(where).deny, sel] });
}
function removeDeny(where: string, sel: string) {
  if (where === "*") draft.value = { ...draft.value, deny: draft.value.deny.filter((s) => s !== sel) };
  else update(where, { deny: ruleOf(where).deny.filter((s) => s !== sel) });
}

const saving = ref(false);
const error = ref("");
async function save() {
  if (validation.value || saving.value) return;
  saving.value = true;
  error.value = "";
  try {
    await put("/api/ai/policy", draft.value);
    toast("已保存 AI 规则", "ok");
    emit("saved");
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    saving.value = false;
  }
}
function discard() {
  draft.value = copyPolicy(props.view.policy);
  open.value = null;
  error.value = "";
}
const ORDER = [{ value: "choose" as const, label: "自动挑" }, { value: "fixed" as const, label: "按先后" }];
async function focusRow(id: string) {
  await nextTick();
  document.getElementById(`cls-${id}`)?.scrollIntoView({ block: "nearest" });
}
defineExpose({ focusRow });
</script>

<template>
  <SetCard id="set-ai-rules" title="任务类别" :keys="['agents']">
    <template #help>任务按来源归类。主动交办、后台任务、事件规则和定时规则可以各用一套 AI。规则单独指定的类别优先，其次看档案。本人点名的 AI 仍照用。</template>

    <div class="cls-global">
      <div class="cls-global-head">
        <span class="cls-global-label">所有类别都不用</span>
        <span v-for="s in draft.deny" :key="s" class="deny-chip" :title="`不用 ${denyText(s)}`">{{ denyText(s) }}<button type="button" class="deny-x" :aria-label="`不再排除 ${denyText(s)}`" @click="removeDeny('*', s)">×</button></span>
        <span v-if="!draft.deny.length && denyFor !== '*'" class="small muted">没有</span>
        <button v-if="denyFor !== '*'" class="btn ghost sm" @click="denyFor = '*'"><Icon name="plus" :size="13" />排除</button>
      </div>
      <AiDenyPicker v-if="denyFor === '*'" :policy="backendsUsed" :backends="backends" :taken="draft.deny" @add="(s) => addDeny('*', s)" @close="denyFor = null" />
    </div>

    <div class="category-actions">
      <span class="small muted grow">展开类别可改名、移入任务或调整 AI。自定义类别可以删除。</span>
      <button type="button" class="btn sm" @click="addCategory"><Icon name="plus" :size="14" />新增类别</button>
    </div>
    <div v-for="id in ids" :id="`cls-${id}`" :key="id" class="cls" :class="{ open: open === id }">
      <button type="button" class="cls-row" :aria-expanded="open === id" @click="toggle(id)">
        <span class="cls-main">
          <span class="cls-title">
            <span class="cls-name">{{ name(id) }}</span>
            <span v-if="custom(id)" class="badge">自定义</span>
            <span v-if="ruleOf(id).memberOwn" class="badge">成员优先用自己的</span>
            <span v-if="ruleOf(id).strict" class="badge">只用这些</span>
            <span v-if="ruleOf(id).lend" class="badge" title="成员的这类任务先用你的账号，花你的额度">成员先用我的</span>
            <span v-if="warnsOf(id).length" class="badge warn" :title="warnsOf(id).map((c) => c.text).join('\n')">角色默认 AI 被排除</span>
          </span>
          <span class="cls-meta" :title="summaryOf(id).full">{{ summaryOf(id).scope }}<template v-if="summaryOf(id).deny"> · {{ summaryOf(id).deny }}</template></span>
        </span>
        <span class="cls-end">
          <span class="cls-order">{{ ruleOf(id).order === "fixed" ? "按先后" : "自动挑" }}</span>
          <span v-if="totalOf(id)" class="cls-count">近 7 天 {{ totalOf(id) }} 次</span>
        </span>
        <Icon name="right" :size="14" class="chev" />
      </button>

      <div v-if="open === id" class="cls-body">
        <div class="cls-grid">
          <label class="field">
            <span>类别名称</span>
            <input :id="'category-' + id" class="input" :value="info(id).name" maxlength="40" placeholder="例如，项目总结" @input="editInfo(id, 'name', ($event.target as HTMLInputElement).value)" />
          </label>
          <label class="field">
            <span>说明</span>
            <input class="input" :value="info(id).description" maxlength="300" placeholder="这类任务什么时候用" @input="editInfo(id, 'description', ($event.target as HTMLInputElement).value)" />
          </label>
        </div>
        <div class="field">
          <span>任务来源</span>
          <div class="deny-list">
            <span v-for="r in sources(id)" :key="r.id" class="source-chip" :title="r.id">
              {{ sourceName(r.id) }}
              <button v-if="r.home !== id" type="button" class="deny-x" :aria-label="sourceName(r.id) + ' 移回' + name(r.home)" :title="'移回「' + name(r.home) + '」'" @click="move(r.id, r.home)">×</button>
            </span>
            <span v-if="!sources(id).length" class="small muted">{{ id === "other" ? "未识别的任务会归到这里。" : "还没有任务来源，也可以在规则或档案里单独选择。" }}</span>
          </div>
          <div class="category-tools">
            <UiSelect model-value="" :options="available(id)" size="sm" placeholder="从其他类别移入任务" aria-label="移入任务来源" :search-at="1" @change="v => move(v, id)" />
            <button v-if="custom(id)" type="button" class="btn ghost sm remove-category" @click="drop(id)">删除类别</button>
            <button v-else-if="draft.categories[id]" type="button" class="btn ghost sm" @click="delete draft.categories[id]">恢复名称和说明</button>
          </div>
          <details v-if="view.classes[id]?.roles.length" class="hint role-defaults">
            <summary>没有明确来源时，另有 {{ view.classes[id].roles.length }} 个角色默认归到这里</summary>
            {{ view.classes[id].roles.join("、") }}
          </details>
        </div>
        <div class="field">
          <span>能用的（按先后）</span>
          <AiUseList :model-value="ruleOf(id).use" :groups="groups" :policy="backendsUsed" :backends="backends" :marks="useMarks(id)" @update:model-value="(use) => update(id, { use })" />
        </div>
        <div class="field">
          <span>不用的</span>
          <div class="deny-list">
            <span v-for="s in ruleOf(id).deny" :key="s" class="deny-chip" :title="`不用 ${denyText(s)}`">{{ denyText(s) }}<button type="button" class="deny-x" :aria-label="`不再排除 ${denyText(s)}`" @click="removeDeny(id, s)">×</button></span>
            <span v-if="!ruleOf(id).deny.length && denyFor !== id" class="small muted">没有</span>
            <button v-if="denyFor !== id" class="btn ghost sm" @click="denyFor = id"><Icon name="plus" :size="13" />排除</button>
          </div>
          <AiDenyPicker v-if="denyFor === id" :policy="backendsUsed" :backends="backends" :taken="ruleOf(id).deny" @add="(s) => addDeny(id, s)" @close="denyFor = null" />
        </div>
        <div class="cls-grid">
          <div class="field">
            <span>先后</span>
            <UiSegmented :model-value="ruleOf(id).order" size="sm" aria-label="先后方式" :options="ORDER" @update:model-value="(order) => update(id, { order })" />
            <span class="hint">{{ ruleOf(id).order === "fixed" ? "按上面的先后，取第一个现在能用的" : "范围里有两个以上的组时，让决策模型挑组；拿不准就按先后" }}</span>
          </div>
          <div class="field">
            <span>用不了时</span>
            <UiCheckbox :model-value="ruleOf(id).strict" switch :disabled="!ruleOf(id).use.length" @update:model-value="(v) => update(id, { strict: v === true })">只用这些</UiCheckbox>
            <span class="hint">{{ ruleOf(id).use.length ? (ruleOf(id).strict ? "只在上面这些里换，都用不了就排队等，不换到别处" : "都用不了时照常换到兜底的后端") : "先选能用的组或 AI" }}</span>
          </div>
          <div v-if="id !== 'coding' && id !== 'review'" class="field">
            <span>成员的这类任务</span>
            <UiCheckbox :model-value="!!ruleOf(id).memberOwn" switch @update:model-value="v => update(id, { memberOwn: v === true || undefined, lend: v === true ? undefined : ruleOf(id).lend })">优先用成员自己的登录</UiCheckbox>
            <span class="hint">只对成员自己的登录放宽本类的 AI 范围。全局排除、档案限制和后台账号授权仍有效。</span>
            <UiCheckbox :model-value="!!ruleOf(id).lend" switch :disabled="!ruleOf(id).use.length" @update:model-value="v => update(id, { lend: v === true || undefined, memberOwn: v === true ? undefined : ruleOf(id).memberOwn })">先用我的账号</UiCheckbox>
            <span class="hint">{{ ruleOf(id).lend ? "先按上面的顺序用你的账号，花你的额度。" : "是否允许借用你的账号，按成员设置执行。" }}</span>
          </div>
        </div>
        <div v-if="conflictsOf(id).length" class="field">
          <span>和角色的默认 AI</span>
          <p v-for="c in conflictsOf(id)" :key="c.text" class="small" :class="c.warn ? 'warn-text' : 'muted'">{{ c.text }}<template v-if="c.role">。<RouterLink :to="{ path: '/agents', query: { tab: 'agents', role: c.role } }">改它的默认 AI</RouterLink></template></p>
        </div>
        <div v-if="ruleOf(id).said.length" class="field">
          <span>这条规则从哪来</span>
          <p v-for="s in ruleOf(id).said" :key="s.at + s.text" class="small said">“{{ s.text }}”<span class="muted"> · {{ fmtTime(s.at) }}</span></p>
        </div>
        <div class="field">
          <span>近 7 天的选型，按当前分类统计</span>
          <div v-if="usageOf(id).length" class="usage">
            <template v-for="u in usageOf(id)" :key="`${u.profile}|${u.model}|${u.effort}`">
              <span class="usage-ai" :title="aiText(u, backendsUsed)">{{ aiText(u, backendsUsed) }}</span>
              <span class="usage-n">{{ u.count }} 次<span v-if="outOf(id, u)" class="warn-text">，超出当前类别的范围</span></span>
            </template>
          </div>
          <p v-else class="small muted">近 7 天没有这一类的运行。</p>
        </div>
      </div>
    </div>

    <div v-if="dirty || error" class="cls-save">
      <div class="grow small" aria-live="polite">
        <span v-if="validation || error" class="warn-text" role="alert">{{ validation || error }}</span>
        <template v-else>
          <span>{{ preview.summary || "改动还没保存" }}</span>
          <p v-for="m in moves.slice(0, 3)" :key="m.id" class="muted">{{ sourceName(m.id) }} · {{ m.from }} → {{ m.to }}</p>
          <span v-if="moves.length > 3" class="muted">另有 {{ moves.length - 3 }} 种任务会移动</span>
        </template>
      </div>
      <button class="btn ghost sm" :disabled="saving" @click="discard">放弃</button>
      <button class="btn primary sm" :disabled="saving || !dirty || !!validation" @click="save">{{ saving ? "保存中…" : "保存" }}</button>
    </div>
  </SetCard>
</template>

<style scoped>
.grow {
  flex: 1;
  min-width: 0;
}
.cls-global {
  display: grid;
  gap: 8px;
  padding: 12px 18px;
  border-top: 1px solid var(--line);
  min-width: 0;
}
.category-actions,
.category-tools,
.cls-global-head,
.deny-list {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  min-width: 0;
}
.cls-global-label {
  font-size: 14px;
  margin-right: 4px;
}
.deny-chip {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  max-width: 100%;
  min-width: 0;
  height: 24px;
  padding: 0 2px 0 9px;
  border-radius: 999px;
  background: var(--sunken);
  color: var(--ink-2);
  font-size: 13px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.deny-x {
  flex: none;
  width: 20px;
  height: 20px;
  border: 0;
  border-radius: 50%;
  background: none;
  color: var(--muted);
  font: inherit;
  line-height: 1;
  cursor: pointer;
}
.deny-x:hover {
  color: var(--ink);
}
.cls {
  border-top: 1px solid var(--line);
  min-width: 0;
}
.cls-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 12px;
  width: 100%;
  padding: 10px 14px 10px 18px;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  min-width: 0;
}
.cls-row:hover {
  background-image: linear-gradient(var(--hover), var(--hover));
}
.cls-main {
  display: grid;
  gap: 2px;
  min-width: 0;
}
.cls-title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 8px;
  min-width: 0;
}
.cls-name {
  font-size: 14px;
  color: var(--ink);
}
.cls-meta {
  font-size: 13px;
  color: var(--ink-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cls-end {
  display: grid;
  justify-items: end;
  gap: 2px;
  white-space: nowrap;
}
.cls-order {
  font-size: 13px;
  color: var(--ink-2);
}
.cls-count {
  font-size: 12px;
  color: var(--muted);
}
.chev {
  color: var(--muted);
  transition: transform 0.15s ease;
}
.cls.open .chev {
  transform: rotate(90deg);
}
.cls-body {
  display: grid;
  gap: 16px;
  padding: 4px 18px 16px;
  min-width: 0;
}
.cls-body > .field,
.cls-grid > .field {
  display: grid;
  gap: 6px;
  min-width: 0;
  align-content: start;
}
.cls-body .field > span:first-child {
  font-size: 13px;
  color: var(--ink-2);
}
.cls-body :deep(.ui-seg) {
  justify-self: start;
  max-width: 100%;
}
.cls-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
  min-width: 0;
}
.said {
  margin: 0;
  color: var(--ink-2);
}
.usage {
  display: grid;
  grid-template-columns: minmax(0, max-content) auto;
  gap: 2px 16px;
  font-size: 13px;
  color: var(--ink-2);
  min-width: 0;
}
.usage-ai {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.usage-n {
  color: var(--muted);
  white-space: nowrap;
}
.category-actions {
  padding: 0 18px 12px;
}
.category-tools > :first-child { width: min(280px, 100%); }
.category-tools .remove-category { color: var(--danger); }
.role-defaults {
  overflow-wrap: anywhere;
}
.role-defaults summary {
  cursor: pointer;
}
.source-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border-radius: var(--radius-sm);
  background: var(--hover);
  color: var(--ink-2);
  font-size: 13px;
}
.cls-save p { margin: 3px 0 0; overflow-wrap: anywhere; }
.cls-save {
  position: sticky;
  bottom: 0;
  z-index: 1;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 18px;
  border-top: 1px solid var(--line);
  background: var(--panel);
  border-radius: 0 0 var(--radius) var(--radius);
  color: var(--ink-2);
}
@media (max-width: 640px) {
  .cls-row {
    grid-template-columns: minmax(0, 1fr) auto;
    padding: 10px 12px 10px 14px;
  }
  .cls-end {
    grid-column: 1;
    grid-row: 2;
    display: flex;
    gap: 8px;
    justify-items: start;
  }
  .chev {
    grid-column: 2;
    grid-row: 1 / span 2;
  }
  .cls-meta {
    white-space: normal;
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
  }
  .cls-body,
  .cls-global {
    padding-left: 14px;
    padding-right: 14px;
  }
  .cls-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .usage {
    grid-template-columns: minmax(0, 1fr) auto;
  }
}
</style>
