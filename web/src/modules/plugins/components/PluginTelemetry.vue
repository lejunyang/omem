<script setup lang="ts">
import { computed, ref } from "vue";
import { put } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import { CONTENT_NAME, LEVELS, LEVEL_HINT, LEVEL_NAME, contents, domains, type PluginTelemetry, type TelemetryContent, type TelemetryGrant, type TelemetryLevel } from "../lib/telemetry";
import { state, toast } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import MonoLine from "../../../ui/MonoLine.vue";
import SetRow from "../../settings/components/SetRow.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";

/**
 * 插件上报 on a plugin's card (docs/v2/kernel/plugin-telemetry.md 五): one line that is always there (level, domains,
 * scope, the last 24 hours' counts), and the grant under it (PUT /api/plugins/:id/telemetry, the whole object
 * each time). Raising to the content level or adding a content category asks first and sends `confirmContent`.
 */
const props = defineProps<{ plugin: { id: string; name: string }; telemetry: PluginTelemetry; readonly?: boolean }>();
const emit = defineEmits<{ changed: [telemetry: PluginTelemetry] }>();

/** src/kernel/modules/plugins/telemetry/telemetry-destinations.ts UNSET_DESTINATION. */
const UNSET_DESTINATION = "还没填地址";
const open = ref(false);
const busy = ref(false);
const error = ref("");

const t = computed(() => props.telemetry);
const g = computed(() => t.value.grant);
const on = computed(() => g.value.enabled && t.value.effective.events.length > 0);
const content = computed(() => on.value && t.value.effective.level === "content");
const scope = computed(() => {
  const n = g.value.spaces.length;
  if (g.value.service) return n ? `服务级和 ${n} 个空间` : "服务级";
  return n ? `${n} 个空间` : "还没选范围";
});
/** “概况 · 运行、工具、错误 · 服务级和 3 个空间”, or what it asks for while off. */
const face = computed(() => on.value
  ? [LEVEL_NAME[t.value.effective.level], domains(t.value.effective.events), scope.value].join(" · ")
  : "未开启");
const asks = computed(() => `插件申请：${LEVEL_NAME[t.value.declared.level]} · ${domains(t.value.declared.events)}`);
const s = computed(() => t.value.stats);
const counted = computed(() => on.value || s.value.delivered + s.value.failed + s.value.dropped > 0);
const nothingGoes = computed(() => g.value.enabled && !g.value.service && !g.value.spaces.length);

const levelOptions = computed(() => LEVELS.slice(0, LEVELS.indexOf(t.value.declared.level) + 1).map((l) => ({ value: l, label: LEVEL_NAME[l], title: LEVEL_HINT[l] })));
const spaceOptions = computed(() => {
  const known = state.spaces.map((sp) => ({ value: sp.id, label: sp.name, hint: sp.id }));
  // A granted space this page does not list (deleted, or not loaded yet) stays visible and removable.
  const extra = g.value.spaces.filter((id) => !known.some((o) => o.value === id)).map((id) => ({ value: id, label: id }));
  return [...known, ...extra];
});

/** Same test as the server: content level newly on, re-enabled at content level, or a category added. */
function needsConfirm(before: TelemetryGrant, next: TelemetryGrant) {
  return next.level === "content" && (before.level !== "content" || (!before.enabled && next.enabled) || next.content.some((c) => !before.content.includes(c)));
}
async function save(patch: Partial<TelemetryGrant>) {
  if (props.readonly || busy.value) return;
  const before = g.value;
  const next: TelemetryGrant = { ...before, ...patch };
  // Choosing the content level with nothing ticked would send no content: start from what it declared.
  if (next.level === "content" && !next.content.length) next.content = [...t.value.declared.content];
  if (next.level !== "content") next.content = [];
  const confirmContent = needsConfirm(before, next);
  if (confirmContent && !(await confirmDialog(`让“${props.plugin.name}”收到会话内容？`, {
    message: [
      `打开后，这个插件会收到：${contents(next.content)}。`,
      "这些是原文：可能有你和成员的提问、模型的回答、命令和文件内容。omem 只遮盖认得出的密钥。",
      t.value.declared.sendsTo.length ? `插件声明发到：${t.value.declared.sendsTo.join("、")}` : "插件没有声明发到哪里。",
      "隔离运行的插件网络不受限，omem 核对不了它实际发去哪。",
    ].join("\n\n"),
    okText: "允许上报内容",
    danger: true,
  }))) return;
  busy.value = true;
  error.value = "";
  try {
    emit("changed", await put<PluginTelemetry>(`/api/plugins/${props.plugin.id}/telemetry`, { ...next, ...(confirmContent ? { confirmContent: true } : {}) }));
  } catch (e) {
    error.value = (e as Error).message;
    toast("上报设置没有保存", "error");
  } finally {
    busy.value = false;
  }
}
function toggleContent(c: TelemetryContent, v: boolean) {
  void save({ content: v ? [...g.value.content, c] : g.value.content.filter((x) => x !== c) });
}
</script>

<template>
  <div class="tele" :class="{ on }">
    <div class="tele-line">
      <span class="tele-k">上报</span>
      <span class="tele-face" :class="{ muted: !on }">{{ face }}</span>
      <span v-if="content" class="badge warn" :title="`会收到会话内容：${contents(t.effective.content)}`">
        <Icon name="alert" :size="12" />含会话内容
      </span>
      <span v-if="counted" class="tele-stats small" :title="'最近 24 小时交给插件的、处理失败的、因来不及处理丢掉的条数；重启后从零算'">
        24 小时 交出 {{ s.delivered }}<template v-if="s.failed"> · <span class="danger-text">失败 {{ s.failed }}</span></template><template v-if="s.dropped"> · <span class="warn-text">丢弃 {{ s.dropped }}</span></template>
      </span>
      <button class="lnk small tele-more" :aria-expanded="open" :aria-controls="`tele-${plugin.id}`" @click="open = !open">
        {{ open ? "收起" : readonly ? "上报范围" : "上报设置" }}<Icon name="down" :size="13" :class="{ up: open }" />
      </button>
    </div>
    <p v-if="!on" class="tele-asks">{{ asks }}</p>
    <p v-if="s.failed || s.dropped" class="hint tele-why">
      失败的持久事件（运行、错误）可以用 <code>omem plugin failed-events {{ telemetry.subscriptions?.[0] ?? `${plugin.id}:telemetry:<订阅>` }}</code> 查看后重放；丢弃的工具调用、采样这类事件不会补发。
    </p>

    <div v-if="open" :id="`tele-${plugin.id}`" class="tele-body" :inert="readonly || undefined" :aria-busy="busy">
      <p v-if="readonly" class="muted small">只有本人能改上报设置。</p>
      <SetRow label="允许上报" hint="默认关；关着时插件收不到任何运行数据和错误">
        <UiCheckbox :model-value="g.enabled" switch size="sm" :disabled="busy" :aria-label="`允许${plugin.name}上报`" @change="(v) => save({ enabled: v })" />
      </SetRow>
      <SetRow label="级别" :hint="LEVEL_HINT[g.level]" :off="!g.enabled">
        <UiSegmented v-if="levelOptions.length > 1" :model-value="g.level" size="sm" :options="levelOptions" aria-label="上报级别" @change="(v) => save({ level: v as TelemetryLevel })" />
        <span v-else class="small">{{ LEVEL_NAME[g.level] }}</span>
      </SetRow>
      <SetRow v-if="g.level === 'content'" label="会话内容" hint="只交出勾选的类别" :off="!g.enabled">
        <div class="tele-checks">
          <UiCheckbox v-for="c in t.declared.content" :key="c" :model-value="g.content.includes(c)" size="sm" :disabled="busy" @change="(v) => toggleContent(c, v)">{{ CONTENT_NAME[c] }}</UiCheckbox>
        </div>
      </SetRow>
      <SetRow label="服务级事件（不属于任何空间）" hint="服务状态、进程错误、定时任务和同步失败这类" :off="!g.enabled">
        <UiCheckbox :model-value="g.service" switch size="sm" :disabled="busy" aria-label="上报服务级事件" @change="(v) => save({ service: v })" />
      </SetRow>
      <SetRow label="哪些空间的事件" hint="运行、工具调用和错误按它所在的空间算；不选就不发任何空间的" block :off="!g.enabled">
        <UiSelect :model-value="g.spaces" multiple :options="spaceOptions" :disabled="busy" placeholder="不发任何空间的事件" aria-label="上报哪些空间的事件" @change="(v) => save({ spaces: v as string[] })" />
      </SetRow>
      <SetRow v-if="t.declared.members" label="包含成员的运行" hint="关着时只发你自己的和服务级的；打开后成员在账号页能看到这一条" :off="!g.enabled">
        <UiCheckbox :model-value="g.members" switch size="sm" :disabled="busy" aria-label="上报成员的运行" @change="(v) => save({ members: v })" />
      </SetRow>
      <SetRow label="发到哪里" hint="插件自己写的；隔离运行的插件网络不受限，omem 核对不了它实际发去哪" block>
        <div v-if="t.declared.sendsTo.length" class="tele-dest">
          <template v-for="u in t.declared.sendsTo" :key="u">
            <!-- The server puts this placeholder where a setting-held address is still empty. -->
            <span v-if="u === UNSET_DESTINATION" class="muted small">还没填地址，在插件的“设置”里填</span>
            <MonoLine v-else :text="u" copy />
          </template>
        </div>
        <span v-else class="muted small">插件没有写</span>
      </SetRow>
      <p v-if="nothingGoes" class="hint warn-text">开着，但没选服务级事件也没选空间：现在什么都不会发。</p>
      <p v-if="error" role="alert" class="hint danger-text">{{ error }}</p>
    </div>
  </div>
</template>

<style scoped>
.tele {
  display: grid;
  gap: 6px;
  min-width: 0;
  font-size: 13px;
}
.tele-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  min-width: 0;
  color: var(--ink-2);
}
.tele-k {
  color: var(--ink);
  font-weight: 500;
}
.tele-face {
  min-width: 0;
  overflow-wrap: anywhere;
}
.tele-asks {
  margin: 0;
  min-width: 0;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.tele-stats {
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.tele-more {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  margin-left: auto;
}
.tele-more .up {
  transform: rotate(180deg);
}
.tele-why {
  margin: 0;
  color: var(--muted);
}
.tele-why code {
  font-family: var(--mono);
  font-size: 12px;
  overflow-wrap: anywhere;
  word-break: break-all;
}
.tele-body {
  display: grid;
  min-width: 0;
  padding: 0 0 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
}
.tele-body > p {
  margin: 8px 14px 0;
}
.tele-body > .set-row {
  padding-left: 14px;
  padding-right: 14px;
}
/* The box's own border is the line above the first row. */
.tele-body > .set-row:first-of-type {
  border-top: 0;
}
.tele-checks {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 14px;
}
.danger-text {
  color: var(--danger);
}
.tele-dest {
  display: grid;
  gap: 4px;
  min-width: 0;
}
</style>
