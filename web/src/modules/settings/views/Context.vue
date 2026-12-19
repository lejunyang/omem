<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { get, post, put, ApiError } from "../../../api";
import { contextSettings, runningModules, settingsArea, type ContextKind, type ContextSettings, type ModuleSwitch } from "../../../lib/caps";
import { confirmDialog } from "../../../lib/dialog";
import { state } from "../../../store";
import { useSettings } from "../lib/ctx";
import { scheduleNames } from "../lib/schedule-names";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import SetCard from "../components/SetCard.vue";
import SetRow from "../components/SetRow.vue";

type Catalog = { presets: { id: string; label: string }[]; presetId: string | null; pendingSchedules: boolean };
type Value = string | boolean | null;
type Phase = "config" | "schedules";
type Preview = {
  presetId: string; revision: string; status: "ready" | "unchanged" | "blocked"; requiresRestart: boolean;
  changes: { phase: Phase; path: string; previous: Value; next: Value }[];
  conflicts: { phase: Phase; path: string; code: string; blocking: boolean }[];
  warnings: string[]; channels: { id: string; connected: boolean }[];
};
type Receipt = { status: "saved" | "unchanged"; requiresRestart: boolean; pendingSchedules: boolean };
const { load } = useSettings();
const editable = computed(() => settingsArea("system", "edit"));
const presetsAllowed = computed(() => state.me?.role === "owner" && editable.value);
const catalog = ref<Catalog>();
const selected = ref("");
const preview = ref<Preview>();
const busy = ref(false), loading = ref(true);
const problem = ref(""), contextProblem = ref(""), notice = ref("");
const choices = computed(() => catalog.value?.presets.map(entry => ({ value: entry.id, label: entry.label })) ?? []);
const presetName = (id: string) => choices.value.find(entry => entry.value === id)?.label ?? id;
const kindName = (id: string) => contextSettings.value?.kinds.find(kind => kind.id === id)?.label ?? id;
const moduleName = (id: string) => (contextSettings.value?.modules ?? runningModules.value)?.find(entry => entry.id === id)?.label ?? kindName(id);
/** Modules that go off with this one at the next start: whatever requires it, directly or through another. */
function dependants(id: string) {
  const out = new Set<string>();
  const list = contextSettings.value?.modules ?? [];
  for (let grew = true; grew;) {
    grew = false;
    for (const entry of list) {
      if (out.has(entry.id) || !entry.nextEnabled || !entry.requires.some(need => need === id || out.has(need))) continue;
      out.add(entry.id); grew = true;
    }
  }
  return list.filter(entry => out.has(entry.id));
}
/** Says something only when there is something to know: a pending change, or a module another one keeps off. */
function moduleState(entry: ModuleSwitch) {
  const why = !entry.nextEnabled && entry.blockedBy ? `依赖的「${moduleName(entry.blockedBy)}」关着` : "";
  if (entry.effectiveEnabled === entry.nextEnabled) return why;
  return `重启后${entry.nextEnabled ? "打开" : "关闭"}${why && `（${why}）`}`;
}
const onOff = (enabled: boolean) => enabled ? "开" : "关";
function reason(kind: ContextKind, next: boolean) {
  const cause = next ? kind.nextReason : kind.effectiveReason;
  if (cause === "module") return `（模块「${moduleName(next ? kind.blockedBy ?? kind.owner : kind.owner)}」未启用）`;
  if (cause?.startsWith("requires ")) return `（需要${kindName(cause.slice(9))}）`;
  return cause === "config" ? "（设置关闭）" : "";
}
const labels: Record<string, string> = {
  presetId: "上次保存的预设", "embeddings.provider": "向量模型来源", "rerank.enabled": "检索重排",
  "memory.review.enabled": "记忆复核", "notes.review.enabled": "标注复核", "replies.outcome.enabled": "回复效果跟踪",
  "replies.outcome.review.enabled": "回复复盘",
};
function field(phase: Phase, path: string) {
  if (phase === "schedules") return `定时 · ${scheduleNames[path] ?? path}`;
  if (path.startsWith("modules.")) return `模块 · ${moduleName(path.slice(8))}`;
  if (path.startsWith("context.")) return `知识 · ${kindName(path.slice(8))}`;
  return labels[path] ?? path;
}
const valueText = (value: Value) => value === null ? "未设置" : typeof value === "boolean" ? onOff(value) : value === "none" ? "不用" : presetName(value);
const issues: Record<string, string> = {
  "invalid-config": "设置格式有误", unavailable: "缺少必要的功能或依赖", "schedule-kind": "定时任务类型不符", "schedule-space": "已有同名空间定时任务",
};
const blocked = computed(() => preview.value?.status === "blocked" || preview.value?.conflicts.some(issue => issue.blocking));
const overrides = computed(() => new Set(preview.value?.conflicts.filter(issue => !issue.blocking).map(issue => `${issue.phase}:${issue.path}`)));

async function refreshContext() {
  contextProblem.value = "";
  try { contextSettings.value = await get<ContextSettings>("/api/context"); }
  catch (error) { contextProblem.value = (error as Error).message; }
}
async function refreshPresets() {
  if (!presetsAllowed.value) return;
  problem.value = "";
  try {
    catalog.value = await get<Catalog>("/api/presets");
    selected.value = catalog.value.presetId ?? choices.value[0]?.value ?? "";
  } catch (error) { problem.value = (error as Error).message; }
}
onMounted(async () => {
  await Promise.all([refreshPresets(), refreshContext()]);
  loading.value = false;
});
async function toggle(kind: ContextKind, enabled: boolean) {
  if (busy.value || !editable.value || !kind.switchable) return;
  busy.value = true;
  notice.value = "";
  preview.value = undefined;
  try {
    contextSettings.value = await put<ContextSettings>("/api/context", { id: kind.id, enabled });
    notice.value = `已保存「${kind.label}」的开关。`;
  } catch (error) { contextProblem.value = (error as Error).message; }
  finally { busy.value = false; }
}
async function toggleModule(entry: ModuleSwitch, enabled: boolean) {
  if (busy.value || !editable.value) return;
  busy.value = true;
  notice.value = "";
  preview.value = undefined;
  try {
    const pulled = enabled ? [] : dependants(entry.id);
    if (pulled.length && !await confirmDialog(`关闭「${entry.label}」？`, {
      message: `${pulled.map(other => `「${other.label}」`).join("、")}依赖它，重启后会一起关。数据和设置都留着。`, okText: "关闭",
    })) return;
    contextSettings.value = await put<ContextSettings>("/api/context", { module: entry.id, enabled });
    notice.value = `已保存「${entry.label}」的开关，重启服务后生效。`;
  } catch (error) { contextProblem.value = (error as Error).message; }
  finally { busy.value = false; }
}
async function inspect() {
  if (!presetsAllowed.value || busy.value || !selected.value) return;
  busy.value = true;
  problem.value = notice.value = "";
  preview.value = undefined;
  try { preview.value = await post<Preview>(`/api/presets/${encodeURIComponent(selected.value)}/preview`); }
  catch (error) { problem.value = (error as Error).message; }
  finally { busy.value = false; }
}
async function apply() {
  const plan = preview.value;
  if (!presetsAllowed.value || busy.value || !plan || plan.presetId !== selected.value || plan.status !== "ready" || blocked.value) return;
  busy.value = true;
  try {
    if (!await confirmDialog(`保存「${presetName(plan.presetId)}」？`, {
      message: `确认版本 ${plan.revision.slice(0, 12)} 的 ${plan.changes.length} 项改动。不会启用渠道或自动重启。`, okText: "确认保存",
    })) return;
    preview.value = undefined;
    const result = await post<Receipt>(`/api/presets/${encodeURIComponent(plan.presetId)}/apply`, { revision: plan.revision });
    notice.value = (result.status === "saved" ? "预设已保存。" : "设置没有变化。") + (result.requiresRestart || result.pendingSchedules ? "请手动重启服务后刷新页面。" : "");
    await Promise.all([refreshContext(), refreshPresets(), load().catch(() => { notice.value += " 其他设置未能刷新，请重新加载页面。"; })]);
  } catch (error) {
    problem.value = (error as Error).message;
    if (error instanceof ApiError && error.status === 409) {
      problem.value += "。请重新预览并确认，不会自动保存。";
      await refreshContext();
    }
  } finally { busy.value = false; }
}
</script>

<template>
  <Skeleton v-if="loading" :rows="6" />
  <section v-else class="stack runtime">
    <SetCard v-if="presetsAllowed" id="set-presets" title="启动预设">
      <template #help>不会启用渠道，也不会自动重启。只改预览里列出的设置和定时任务。</template>
      <div class="set-pad stack">
        <template v-if="catalog">
          <div class="row wrap" :inert="busy || undefined">
            <UiSegmented size="sm" aria-label="启动预设" :model-value="selected" :options="choices" @change="selected = $event; preview = undefined; problem = ''" />
            <button class="btn sm" :disabled="busy" @click="inspect">{{ problem || preview ? '重新预览' : '预览差异' }}</button>
          </div>
          <div v-if="catalog.presetId" class="muted small">上次保存：{{ presetName(catalog.presetId) }}。{{ catalog.pendingSchedules ? '定时任务等待重启生效。' : '' }}</div>
        </template>
        <p v-if="problem" role="alert" class="err">{{ problem }} <button v-if="!catalog" class="btn sm" @click="refreshPresets">重试</button></p>
        <template v-if="preview">
          <div class="small muted">预览版本 {{ preview.revision.slice(0, 12) }} · {{ preview.changes.length }} 项改动{{ preview.requiresRestart ? ' · 重启后生效' : '' }}</div>
          <div v-if="blocked" role="alert" class="err">以下冲突会阻止保存，请先处理：</div>
          <div v-for="issue in preview.conflicts.filter(entry => entry.blocking)" :key="issue.phase + issue.path + issue.code" class="err small">{{ field(issue.phase, issue.path) }}：{{ issues[issue.code] ?? issue.code }}</div>
          <div v-for="channel in preview.channels" :key="channel.id" class="small">{{ channel.id === 'lark' ? '飞书' : channel.id }}{{ channel.connected ? '已连接' : '尚未连接，需要时请另行配置' }}。</div>
          <div v-if="preview.warnings.includes('existing-reply-authorization')" class="warning">已有飞书回复授权。启用「有人找你」后，原来的草稿或自动回复设置仍然有效。</div>
          <div v-if="preview.status === 'unchanged'">没有需要保存的改动。</div>
          <div v-else class="small">
            <div v-for="change in preview.changes" :key="change.phase + change.path" class="difference">
              <span>{{ field(change.phase, change.path) }} <span v-if="overrides.has(`${change.phase}:${change.path}`)" class="warning">覆盖已有设置</span></span>
              <span>{{ valueText(change.previous) }} → {{ valueText(change.next) }}</span>
            </div>
          </div>
          <div v-if="preview.status !== 'unchanged'"><button class="btn primary sm" :disabled="busy || blocked" @click="apply">保存预设</button></div>
        </template>
      </div>
    </SetCard>
    <div v-if="notice" role="status" class="small">{{ notice }}</div>
    <SetCard v-if="contextSettings?.modules" id="set-modules" title="模块">
      <template #aside><span v-if="!editable" class="badge">只读</span></template>
      <template #help>模块是一组功能：关掉后它的工具、定时任务和页面不再提供，数据和设置留着。改动在重启服务后生效。</template>
      <div v-if="contextSettings.unknownModules?.length" class="set-pad warning">设置里还写着不是内置模块的名字：{{ contextSettings.unknownModules.join('、') }}</div>
      <SetRow v-for="entry in contextSettings.modules" :key="entry.id" :label="entry.label" :off="!entry.nextEnabled">
        <template v-if="entry.description" #hint>{{ entry.description }}</template>
        <span v-if="moduleState(entry)" class="small" :class="entry.effectiveEnabled !== entry.nextEnabled ? 'warning' : 'muted'">{{ moduleState(entry) }}</span>
        <UiCheckbox switch :aria-label="entry.label" :model-value="entry.configuredEnabled" :disabled="!editable || busy" @change="toggleModule(entry, $event)" />
      </SetRow>
    </SetCard>
    <SetCard id="set-context" title="知识种类">
      <template #aside><span v-if="!editable" class="badge">只读</span></template>
      <template #help>开关表示保存的选择。关闭不删除数据，重新打开也不会自动开启所需的模块或其他种类。</template>
      <div v-if="contextProblem" class="set-pad err" role="alert">{{ contextProblem }} <button class="btn sm" @click="refreshContext">重新读取</button></div>
      <template v-else-if="contextSettings">
        <div v-if="contextSettings.unknown?.length" class="set-pad warning">无法识别的种类：{{ contextSettings.unknown.join('、') }}</div>
        <div v-if="contextSettings.refused?.length" class="set-pad warning">以下种类不能关闭，设置未生效：{{ contextSettings.refused.map(entry => kindName(entry.id)).join('、') }}</div>
        <div v-if="contextSettings.restartRequired" class="set-pad warning" role="status">已保存的设置与当前运行状态不同，请手动重启服务后刷新页面。</div>
        <SetRow v-for="kind in contextSettings.kinds" :key="kind.id" :label="kind.label">
          <template #hint>当前{{ onOff(kind.effectiveEnabled) }}{{ reason(kind, false) }} · 重启后{{ onOff(kind.nextEnabled) }}{{ reason(kind, true) }}</template>
          <span class="small muted">{{ kind.switchable ? `设置：${onOff(kind.configuredEnabled)}` : '核心项' }}</span>
          <UiCheckbox switch :aria-label="kind.label" :model-value="kind.switchable ? kind.configuredEnabled : kind.effectiveEnabled" :disabled="!kind.switchable || !editable || busy" @change="toggle(kind, $event)" />
        </SetRow>
      </template>
    </SetCard>
  </section>
</template>

<style scoped>
.runtime { overflow-wrap: anywhere; }
.warning { color: var(--warn); }
.difference { display: flex; justify-content: space-between; gap: 6px 16px; flex-wrap: wrap; padding: 6px 0; border-bottom: 1px solid var(--line); }
</style>
