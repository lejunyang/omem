<script setup lang="ts">
import { ref, watch } from "vue";
import { get } from "../../../api";
import { fmtTime, relTime } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import { ruleAccess, type Wake } from "../lib/rule-access";
import type { Firing } from "../lib/rule-model";

const props = defineProps<{ selectedWake: Wake }>();
const emit = defineEmits<{ cancel: [wake: Wake] }>();
const openFirings = ref(new Set<number>());
const longSummary = (t: string) => t.length > 180 || t.split("\n").length > 3;
function toggleFiring(id: number) {
  if (!openFirings.value.delete(id)) openFirings.value.add(id);
}
// The temporary rule's history is available only to global rule editors.
type History = { canEdit?: boolean; conditionText?: string; firings?: Firing[] };
const wakeRule = ref<History>();
watch(() => props.selectedWake, async (w, _, cleanup) => {
  wakeRule.value = undefined;
  if (!ruleAccess().globalEdit || w.kind !== "event") return;
  let current = true;
  cleanup(() => { current = false; });
  const rule = await get<History>(`/api/rules/${encodeURIComponent(w.id)}`).catch(() => null);
  if (current && rule && rule.canEdit !== false) wakeRule.value = rule;
}, { immediate: true });
</script>

<template>
  <div class="page">
    <header class="dh row">
      <span class="badge accent">{{ selectedWake.kind === "timed" ? "定时唤醒" : "消息唤醒" }}</span>
      <strong class="grow">临时唤醒</strong>
      <button class="btn sm danger" @click="emit('cancel', selectedWake)"><Icon name="x" :size="14" />取消唤醒</button>
    </header>
    <p class="muted small">Agent 为自己后续的工作设的：{{ selectedWake.kind === "timed" ? "到时间" : "等到符合条件的消息" }}就在原来的会话里接着做，触发一次或到期后自动删除。这里只能查看和取消。</p>
    <section class="block">
      <div class="block-head"><h3>要做什么</h3></div>
      <div class="note">{{ selectedWake.note }}</div>
    </section>
    <section class="block">
      <div class="block-head"><h3>什么时候</h3></div>
      <div v-if="selectedWake.kind === 'timed'" class="small">{{ fmtTime(selectedWake.at!) }}（{{ relTime(selectedWake.at!) }}）</div>
      <template v-else>
        <div class="small">{{ wakeRule?.conditionText || selectedWake.detail }}</div>
        <div class="muted small">{{ fmtTime(selectedWake.expiresAt!) }} 前没等到就失效（{{ relTime(selectedWake.expiresAt!) }}）</div>
      </template>
    </section>
    <section class="block">
      <div class="block-head"><h3>谁设的、唤醒谁</h3></div>
      <div class="small">{{ selectedWake.setBy.agent }} 设的<template v-if="selectedWake.setBy.runId"> · <router-link :to="`/runs/${selectedWake.setBy.runId}`">设它的运行</router-link></template></div>
      <div class="small">
        <template v-if="selectedWake.target.spec">唤醒 Agent 档案 {{ selectedWake.target.spec }}，结果发回原会话</template>
        <template v-else>在原会话里接着做</template>
        <template v-if="selectedWake.target.conversationId"> · <router-link :to="`/ask/${selectedWake.target.conversationId}`">打开会话</router-link></template>
      </div>
    </section>
    <section v-if="wakeRule?.firings?.length" class="block">
      <div class="block-head"><h3>触发记录</h3></div>
      <div v-for="f in wakeRule.firings" :key="f.id" class="firing small">
        <div class="muted">{{ fmtTime(f.at) }}</div>
        <div class="f-sum" :class="{ open: openFirings.has(f.id) }">{{ f.summary }}</div>
        <button v-if="longSummary(f.summary)" type="button" class="lnk small" :aria-expanded="openFirings.has(f.id)" @click="toggleFiring(f.id)">{{ openFirings.has(f.id) ? "收起" : "展开全部" }}</button>
      </div>
    </section>
  </div>
</template>

<style scoped src="../styles/rules.css"></style>
