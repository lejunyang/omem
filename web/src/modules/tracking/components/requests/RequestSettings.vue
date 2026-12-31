<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { get } from "../../../../api";
import RequestTrial from "./RequestTrial.vue";
import { confirmDialog } from "../../../../lib/dialog";
import UiCheckbox from "../../../../ui/UiCheckbox.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import UiSegmented from "../../../../ui/UiSegmented.vue";
import SetCard from "../../../settings/components/SetCard.vue";
import type { Pmo, Settings } from "../../lib/settings";

const props = defineProps<{ space: string; settings: Settings; busy: boolean; save: (p: Pmo) => Promise<boolean> }>();
const modes = [{ value: "off", label: "关闭" }, { value: "observe", label: "观察" }, { value: "assist", label: "协助" }] as const;
const mode = ref<Pmo["mode"]>("off"), tickets = ref(false), selected = ref<string[]>([]);
const conversations = ref<{ id: string; title: string }[]>([]), error = ref(""), loading = ref(false);
const saved = computed(() => props.settings.pmo);
const reviewing = ref(false);
const readable = computed(() => saved.value && saved.value.mode !== "off" && props.settings.pmoState?.ready
  ? conversations.value.filter(c => !saved.value?.conversations?.length || saved.value.conversations.includes(c.id)) : []);
watch(saved, p => {
  mode.value = p?.mode ?? "off";
  tickets.value = !!p?.tickets;
  selected.value = [...(p?.conversations ?? [])];
}, { immediate: true });
const options = computed(() => conversations.value.filter(c => !selected.value.includes(c.id)).map(c => ({ label: c.title || "未命名会话", value: c.id })));
const title = (id: string) => conversations.value.find(c => c.id === id)?.title || "已选会话（当前不可见）";
async function load() {
  loading.value = true;
  error.value = "";
  try { conversations.value = await get(`/api/conversations?space=${encodeURIComponent(props.space)}`); }
  catch { error.value = "无法读取可选会话。原有范围会保留。"; }
  finally { loading.value = false; }
}
watch(mode, value => { if (value !== "off" && !loading.value && !conversations.value.length) void load(); }, { immediate: true });
const disabled = computed(() => {
  if (props.busy || (saved.value?.mode ?? "off") !== mode.value) return props.busy;
  if (mode.value === "off") return true;
  return props.settings.pmoState?.here && tickets.value === !!saved.value?.tickets &&
    JSON.stringify(selected.value.slice().sort()) === JSON.stringify(saved.value?.conversations ?? []);
});
async function apply() {
  if (saved.value?.mode === "assist" && !await confirmDialog("更改需求受理设置？", {
    message: "原来的待确认卡会失效，尚未执行的受理操作会停止。已受理事项和独立流程保留。", okText: "更改设置",
  })) return;
  await props.save({ mode: mode.value, tickets: mode.value === "assist" && tickets.value, conversations: mode.value === "off" ? [] : selected.value });
}
</script>

<template>
  <SetCard title="需求受理">
    <template #help>只影响这个空间。订阅、手动建事项和已有流程继续按各自的设置运行。</template>
    <div class="set-row">
      <div class="set-row-text"><div class="set-row-label">助手怎样处理新需求</div>
        <div class="set-row-hint" v-if="mode === 'off'">不提供受理工具。普通任务仍然可以直接办。</div>
        <div class="set-row-hint" v-else-if="mode === 'observe'">只试算交付范围、级别和需要谁确认，不发受理卡，不建单。</div>
        <div class="set-row-hint" v-else>明确交办时才给出受理卡。确认后建本地事项并按所选级别启动流程。</div>
      </div>
      <div class="set-row-ctl"><UiSegmented v-model="mode" size="sm" aria-label="需求受理方式" :options="[...modes]" /></div>
    </div>
    <div v-if="mode !== 'off'" class="set-row">
      <div class="set-row-text">
        <div class="set-row-label">适用会话</div>
        <div class="set-row-hint">{{ selected.length ? "只在下列会话生效。其他会话即使在同一空间也不会受理。" : "未限定会话。本空间内的直接交办和私聊里明确指向本空间的交办都适用。" }}</div>
        <p v-if="error" class="warn small">{{ error }} <button type="button" class="btn ghost sm" @click="load">重试</button></p>
        <div v-for="id in selected" :key="id" class="chosen"><span>{{ title(id) }}</span>
          <button type="button" class="btn ghost sm" @click="selected = selected.filter(x => x !== id)">移除</button>
        </div>
      </div>
      <div class="set-row-ctl">
        <UiSelect :model-value="''" :options="options" size="sm" width="180px" aria-label="添加适用会话"
          :disabled="loading || selected.length >= 50 || !options.length" :placeholder="loading ? '读取会话中…' : options.length ? '添加会话或话题' : '暂无可选会话'"
          @change="id => { if (id) selected.push(String(id)); }" />
      </div>
    </div>
    <div v-if="mode === 'assist'" class="set-row">
      <div class="set-row-text"><div class="set-row-label">允许受理时申请建外部单据</div>
        <div class="set-row-hint">仍需在卡片上逐项确认，用确认人的登录执行。关闭时请选择不依赖外部单据的流程。</div>
      </div>
      <div class="set-row-ctl"><UiCheckbox v-model="tickets" switch aria-label="允许申请建外部单据" /></div>
    </div>
    <div class="set-row">
      <div class="set-row-text set-row-hint">
        <template v-if="saved?.mode && saved.mode !== 'off' && !settings.pmoState?.here">当前设备没有执行授权。要换到这里，请先在原设备停用。</template>
        <template v-else-if="saved?.mode === 'assist' && settings.pmoState?.enabled">当前由这台设备协助受理。</template>
        <template v-else-if="saved?.mode === 'assist'">缺少受理所需的模块，当前暂停。</template>
        <template v-else>当前{{ saved?.mode === "observe" ? "只观察" : "已关闭" }}。</template>
      </div>
      <div class="review-actions">
        <button v-if="readable.length" type="button" class="btn sm ghost" @click="reviewing = true">复核试点</button>
        <button type="button" class="btn sm" :disabled="disabled" @click="apply">保存受理设置</button>
      </div>
    </div>
  </SetCard>
  <RequestTrial v-if="reviewing && readable.length" :key="saved?.revision" :space="space" :conversations="readable" @close="reviewing = false" />
</template>

<style scoped>
.review-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.chosen { display: flex; align-items: center; gap: 8px; overflow-wrap: anywhere; }
</style>
