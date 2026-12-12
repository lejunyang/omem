<script setup lang="ts">
import { computed } from "vue";
import type { TabApplyResult, TabSnapshot } from "../../shared/tabs/tab-tidy";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import { SKIPPED_TEXT, WARNING_TEXT } from "./tabs-view";

// 应用以后的结果：分组、关掉、收起各几个，没动的逐个写原因，「撤销上一次」。
// 刚应用完（snapshot 在）能写出每一页的标题；关掉侧边栏再打开时只有后台记的数量（compact），跳过的按原因数一下。
const props = defineProps<{
  result: TabApplyResult;
  snapshot: TabSnapshot | null;
  notes?: string[];
  declinedGroups?: boolean;
  compact?: boolean;
  undoBusy: boolean;
  undoText: string;
}>();
const emit = defineEmits<{ undo: []; close: [] }>();

const titles = computed(() => new Map((props.snapshot?.tabs ?? []).map((tab) => [tab.tabId, tab.title || tab.host])));
/** 你没勾的不算“没做成”：单独数，不逐条列 */
const unchecked = computed(() => props.result.skipped.filter((item) => item.why === "unchecked").length);
const skipped = computed(() => props.result.skipped.filter((item) => item.why !== "unchecked"));
const byReason = computed(() => {
  const counts = new Map<string, number>();
  for (const item of skipped.value) counts.set(item.why, (counts.get(item.why) ?? 0) + 1);
  return [...counts].map(([why, count]) => `${SKIPPED_TEXT[why as keyof typeof SKIPPED_TEXT]} ${count} 个`);
});
const warnings = computed(() => props.notes ?? (props.result.warnings ?? []).map((warning) => WARNING_TEXT[warning]));
</script>

<template>
  <section class="tabs-outcome side-card" :class="{ 'is-compact': props.compact }" aria-label="整理结果" data-testid="tabs-outcome">
    <div class="tabs-outcome-head">
      <b>{{ props.compact ? "上一次整理" : "整理好了" }}</b>
      <span class="ui-grow" data-testid="tabs-outcome-counts">分组 {{ props.result.grouped }} · 关掉 {{ props.result.closed }} · 收起 {{ props.result.stashed }}</span>
      <UiButton v-if="!props.compact" size="xs" variant="ghost" icon="x" label="收起结果" @click="emit('close')" />
    </div>
    <p v-if="props.declinedGroups" class="tabs-hint">没给「标签页分组」权限：分组建好了，但没有名字和颜色。</p>
    <p v-for="text in warnings" :key="text" class="tabs-hint is-warn">{{ text }}</p>
    <p v-if="unchecked" class="tabs-hint">你没勾的 {{ unchecked }} 个没动。</p>

    <template v-if="skipped.length">
      <ul v-if="props.snapshot && !props.compact" class="tabs-skipped" data-testid="tabs-skipped">
        <li v-for="item in skipped" :key="item.tabId">
          <span class="tabs-skipped-title" :title="titles.get(item.tabId)">{{ titles.get(item.tabId) ?? `标签页 #${item.tabId}` }}</span>
          <span class="tabs-skipped-why">{{ SKIPPED_TEXT[item.why] }}</span>
        </li>
      </ul>
      <p v-else class="tabs-hint">没动的：{{ byReason.join("，") }}</p>
    </template>

    <div class="tabs-actions">
      <UiButton v-if="!props.undoText" size="sm" icon="undo" :busy="props.undoBusy" data-testid="tabs-undo" @click="emit('undo')">撤销上一次</UiButton>
      <span v-if="props.undoText" class="tabs-actions-note" role="status" data-testid="tabs-undo-text">{{ props.undoText }}</span>
      <span v-else class="tabs-actions-note">关掉和收起的打开回来；分组不撤</span>
    </div>
  </section>
</template>
