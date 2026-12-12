<script setup lang="ts">
import { computed } from "vue";
import UiBadge from "../../shared/ui/feedback/UiBadge.vue";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiCheckbox from "../../shared/ui/controls/UiCheckbox.vue";
import UiInput from "../../shared/ui/controls/UiInput.vue";
import UiNotice from "../../shared/ui/feedback/UiNotice.vue";
import TabsRow from "./TabsRow.vue";
import { GROUP_COLOR, planNeedsGroups, planSummary, planView, sourceText, type PlanRow } from "./tabs-view";
import type { TabsContext } from "./use-tabs";

// 「标签页」页中间那块：一份方案（本地规则、本人让助手整理的、助手在对话里提的），分组、收起、关掉三块。
// 组名、收起的名字就地改；每一页可勾选，固定、出声、当前的默认不勾。点「应用」才真的动标签页（use-tabs.ts 的 apply）。
const props = defineProps<{ tabs: TabsContext }>();
const tabs = props.tabs;
const draft = computed(() => tabs.draft.value!);
const view = computed(() => planView(draft.value.plan, draft.value.snapshot));
const summary = computed(() => planSummary(draft.value.plan, draft.value.checked));
const total = computed(() => summary.value.grouped + summary.value.closed + summary.value.stashed);
const empty = computed(() => !view.value.groups.length && !view.value.stash.length && !view.value.close.length);
const needsPermission = computed(() => planNeedsGroups(draft.value.plan, draft.value.checked) && !tabs.tabGroupsGranted.value);
const source = computed(() => sourceText(draft.value.source, tabs.settings.value));
const fromAssistant = computed(() => draft.value.source.kind !== "rule");

const PHASE: Record<string, string> = { group: "正在分组", stash: "正在收起", close: "正在关掉", done: "收尾" };
const progressText = computed(() => {
  const step = tabs.progress.value;
  if (!step) return "正在应用…";
  return step.phase === "done" ? "收尾…" : `${PHASE[step.phase]} ${step.done} / ${step.total}`;
});

/** 一块的勾选状态：全勾、全没勾、部分勾（mixed） */
function blockState(rows: PlanRow[]): { on: boolean; mixed: boolean } {
  const count = rows.filter((row) => draft.value.checked.has(row.tabId)).length;
  return { on: count === rows.length && count > 0, mixed: count > 0 && count < rows.length };
}

function setTitle(index: number, value: string): void {
  draft.value.titles = { ...draft.value.titles, [index]: value };
}
function setName(index: number, value: string): void {
  draft.value.names = { ...draft.value.names, [index]: value };
}
</script>

<template>
  <section class="tabs-plan side-card" aria-label="整理方案" data-testid="tabs-plan">
    <div class="tabs-plan-head">
      <UiBadge :tone="fromAssistant ? 'accent' : 'outline'" size="sm" data-testid="tabs-plan-source">{{ source }}</UiBadge>
    </div>
    <p v-if="view.note" class="tabs-plan-note">{{ view.note }}</p>

    <p v-if="empty" class="tabs-plan-empty" data-testid="tabs-plan-empty">没有要整理的：现在开着的标签页都不符合这条规则。</p>

    <!-- 分组：组名可改，颜色点照 Chrome 的分组颜色 -->
    <div v-for="group in view.groups" :key="`g${group.index}`" class="tabs-block" data-testid="tabs-plan-group">
      <div class="tabs-block-head">
        <UiCheckbox
          size="sm"
          :model-value="blockState(group.rows).on"
          :mixed="blockState(group.rows).mixed"
          :aria-label="`整组：${group.title}`"
          @change="(on) => tabs.toggleMany(group.rows.map((row) => row.tabId), on)"
        />
        <span class="tabs-color" :style="{ background: group.color ? GROUP_COLOR[group.color] : 'var(--line-strong)' }" aria-hidden="true" />
        <UiInput
          class="tabs-name"
          size="sm"
          :model-value="draft.titles[group.index] ?? group.title"
          maxlength="60"
          aria-label="组名"
          data-testid="tabs-group-title"
          @update:model-value="(value) => setTitle(group.index, value)"
        />
        <span class="tabs-block-kind">分组 · {{ group.rows.length }}</span>
      </div>
      <ul class="tabs-rows">
        <TabsRow v-for="row in group.rows" :key="row.tabId" :row="row" :checked="draft.checked.has(row.tabId)" :disabled="tabs.applying.value" @toggle="(on) => tabs.toggle(row.tabId, on)" />
      </ul>
    </div>

    <!-- 收起：整组存进扩展再关掉，名字可改 -->
    <div v-for="set in view.stash" :key="`s${set.index}`" class="tabs-block" data-testid="tabs-plan-stash">
      <div class="tabs-block-head">
        <UiCheckbox
          size="sm"
          :model-value="blockState(set.rows).on"
          :mixed="blockState(set.rows).mixed"
          :aria-label="`整组：${set.name}`"
          @change="(on) => tabs.toggleMany(set.rows.map((row) => row.tabId), on)"
        />
        <UiInput
          class="tabs-name"
          size="sm"
          :model-value="draft.names[set.index] ?? set.name"
          maxlength="60"
          aria-label="收起的名字"
          data-testid="tabs-stash-name"
          @update:model-value="(value) => setName(set.index, value)"
        />
        <span class="tabs-block-kind">收起 · {{ set.rows.length }}</span>
      </div>
      <p v-if="set.reason" class="tabs-block-reason">{{ set.reason }}</p>
      <ul class="tabs-rows">
        <TabsRow v-for="row in set.rows" :key="row.tabId" :row="row" :checked="draft.checked.has(row.tabId)" :disabled="tabs.applying.value" @toggle="(on) => tabs.toggle(row.tabId, on)" />
      </ul>
    </div>

    <!-- 关掉：同时记进「最近关掉的」，7 天内能打开回来 -->
    <div v-if="view.close.length" class="tabs-block" data-testid="tabs-plan-close">
      <div class="tabs-block-head">
        <UiCheckbox
          size="sm"
          :model-value="blockState(view.close).on"
          :mixed="blockState(view.close).mixed"
          aria-label="全部关掉的"
          @change="(on) => tabs.toggleMany(view.close.map((row) => row.tabId), on)"
        />
        <b class="tabs-block-title">关掉</b>
        <span class="tabs-block-kind">{{ view.close.length }} 个 · 在「最近关掉的」里留 7 天</span>
      </div>
      <ul class="tabs-rows">
        <TabsRow v-for="row in view.close" :key="row.tabId" :row="row" :checked="draft.checked.has(row.tabId)" :disabled="tabs.applying.value" @toggle="(on) => tabs.toggle(row.tabId, on)" />
      </ul>
    </div>

    <div class="tabs-plan-foot">
      <p class="tabs-summary" data-testid="tabs-summary">分组 {{ summary.grouped }} · 关掉 {{ summary.closed }} · 收起 {{ summary.stashed }}</p>
      <p v-if="needsPermission" class="tabs-hint" data-testid="tabs-permission-hint">分组要用 Chrome 的「标签页分组」权限写组名和颜色，点「应用」时会问你一次。</p>
      <UiNotice v-if="tabs.planError.value" tone="danger" data-testid="tabs-plan-error">{{ tabs.planError.value }}</UiNotice>
      <div v-if="tabs.applying.value" class="tabs-progress" role="status" data-testid="tabs-progress">
        <span class="tabs-progress-bar"><span :style="{ width: tabs.progress.value?.total ? `${Math.round((tabs.progress.value.done / tabs.progress.value.total) * 100)}%` : '8%' }" /></span>
        <span>{{ progressText }}</span>
      </div>
      <div class="tabs-actions">
        <UiButton variant="primary" size="sm" :busy="tabs.applying.value" :disabled="!total" data-testid="tabs-apply" @click="tabs.apply()">应用</UiButton>
        <UiButton size="sm" :disabled="tabs.applying.value" data-testid="tabs-dismiss" @click="tabs.dismiss()">不用了</UiButton>
        <span class="tabs-actions-note">只有点了「应用」才会动标签页</span>
      </div>
    </div>
  </section>
</template>
