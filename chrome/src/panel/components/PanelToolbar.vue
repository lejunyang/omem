<script setup lang="ts">
import { computed } from "vue";
import type { StatusFilter, TypeFilter } from "../../shared/network/network-filters";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiCheckbox from "../../shared/ui/controls/UiCheckbox.vue";
import UiCountDot from "../../shared/ui/feedback/UiCountDot.vue";
import UiExtraIcon from "../../shared/ui/icons/UiExtraIcon.vue";
import UiSegmented from "../../shared/ui/controls/UiSegmented.vue";
import UiSelect from "../../shared/ui/controls/UiSelect.vue";
import { useInjectedPanelContext } from "../use-panel-context";

// 网络页的工具条（设计说明第 8 节那一行）：留 记录中、清空、筛选输入、筛选方案、类型、状态、保留日志；
// 读取响应、禁用缓存、限速、HAR、筛选语法收进“更多”（MoreActionsPanel）；Mock 按钮去掉（导航里有 Mock 页），CDP 开关在导航底部。
const {
  clearRecords,
  enabledFilterSummaryText,
  enabledPresets,
  filter,
  filterValidation,
  isRecording,
  preserveLog,
  selectedStatusFilter,
  selectedTypeFilter,
  showFilterBuilderDialog,
  showFilterSyntaxDialog,
  showMoreActions,
  showPresetManager,
  statusFilters,
  typeFilters,
  updatePreserveLog
} = useInjectedPanelContext();

const typeOptions = computed(() => typeFilters.map((item) => ({ value: item.value, label: item.label })));
const statusOptions = computed(() => statusFilters.map((item) => ({ value: item.value, label: item.label })));
</script>

<template>
  <header class="net-toolbar">
    <UiButton
      size="sm"
      variant="ghost"
      class="net-rec"
      :class="{ 'is-recording': isRecording }"
      :title="isRecording ? '点一下暂停记录' : '点一下继续记录'"
      data-testid="panel-recording-toggle"
      @click="isRecording = !isRecording"
    >
      <span class="net-rec-dot" aria-hidden="true" />{{ isRecording ? "记录中" : "已暂停" }}
    </UiButton>
    <UiButton size="sm" variant="ghost" icon="trash" label="清空列表" data-testid="panel-clear" @click="clearRecords" />
    <span class="net-divider" aria-hidden="true" />

    <div class="net-filter" :class="{ 'is-invalid': !filterValidation.valid }">
      <UiExtraIcon name="filter" size="sm" />
      <input
        class="net-filter-input"
        :value="filter"
        placeholder="筛选：/api/ method:POST status:2xx"
        aria-label="筛选请求"
        data-testid="panel-filter"
        :title="'例如：/api/users method:POST status:2xx keyword:traceId url~/api\\/users/i'"
        @input="filter = ($event.target as HTMLInputElement).value"
      />
      <UiButton size="xs" variant="ghost" icon="plus" label="添加筛选条件" @click="showFilterBuilderDialog = true" />
      <UiButton size="xs" variant="ghost" icon="info" label="筛选语法" @click="showFilterSyntaxDialog = true" />
    </div>

    <UiButton
      size="sm"
      :aria-expanded="showPresetManager"
      :title="enabledFilterSummaryText || '还没有开着的筛选方案'"
      data-testid="panel-presets"
      @click="showPresetManager = !showPresetManager"
    >
      筛选方案
      <UiCountDot v-if="enabledPresets.length" :count="enabledPresets.length" label="个开着" data-testid="panel-presets-count" />
      <span v-else class="ui-muted">没开</span>
    </UiButton>

    <UiSegmented
      size="xs"
      :model-value="selectedTypeFilter"
      :options="typeOptions"
      aria-label="请求类型"
      @change="(value) => (selectedTypeFilter = value as TypeFilter)"
    />
    <UiSelect
      size="sm"
      :model-value="selectedStatusFilter"
      :options="statusOptions"
      aria-label="状态码"
      data-testid="panel-status-filter"
      @change="(value) => (selectedStatusFilter = value as StatusFilter)"
    />

    <span class="ui-grow" />
    <UiCheckbox :model-value="preserveLog" data-testid="panel-preserve-log" @change="updatePreserveLog">保留日志</UiCheckbox>
    <UiButton
      size="sm"
      variant="ghost"
      icon="more"
      label="更多"
      :aria-expanded="showMoreActions"
      data-testid="panel-more"
      @click="showMoreActions = !showMoreActions"
    />
  </header>
</template>
