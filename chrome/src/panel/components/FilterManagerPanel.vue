<script setup lang="ts">
import type { StatusFilter, TypeFilter } from "../../shared/network/network-filters";
import { confirmDialog } from "../../shared/ui/dialog";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiCheckbox from "../../shared/ui/controls/UiCheckbox.vue";
import UiExtraIcon from "../../shared/ui/icons/UiExtraIcon.vue";
import UiEmpty from "../../shared/ui/feedback/UiEmpty.vue";
import UiInput from "../../shared/ui/controls/UiInput.vue";
import UiSelect from "../../shared/ui/controls/UiSelect.vue";
import { useInjectedPanelContext } from "../use-panel-context";

// 工具条「筛选方案」展开的一块：存下的筛选，一行一个；开着的和输入框里临时写的按 AND 一起生效。
const { deletePreset, movePreset, presets, saveCurrentPreset, showPresetManager, statusFilters, typeFilters, updatePreset } = useInjectedPanelContext();

const typeOptions = typeFilters.map((item) => ({ value: item.value, label: item.label }));
const statusOptions = statusFilters.map((item) => ({ value: item.value, label: item.label }));

async function remove(id: string, name: string): Promise<void> {
  if (await confirmDialog(`删除筛选方案“${name}”？`, { message: "删掉以后不能恢复。", okText: "删除", danger: true })) await deletePreset(id);
}
</script>

<template>
  <section v-if="showPresetManager" class="net-presets" data-testid="panel-preset-panel" aria-label="筛选方案">
    <header class="net-presets-head">
      <strong>筛选方案</strong>
      <span class="ui-muted">开着的方案和输入框里写的一起生效（同时满足）。</span>
      <span class="ui-grow" />
      <UiButton size="sm" icon="plus" data-testid="panel-save-preset" @click="saveCurrentPreset">把现在的筛选存成方案</UiButton>
    </header>
    <UiEmpty v-if="!presets.length" title="还没有筛选方案">先在输入框里写好条件，再点“把现在的筛选存成方案”。</UiEmpty>
    <div v-else class="net-presets-list">
      <div v-for="(preset, index) in presets" :key="preset.id" class="net-preset-row" data-testid="panel-preset-row">
        <UiCheckbox switch size="sm" :model-value="preset.enabled" :aria-label="`开着：${preset.name}`" @change="(on) => updatePreset(preset.id, { enabled: on })" />
        <UiInput size="sm" class="net-preset-name" :model-value="preset.name" :title="preset.name" aria-label="名字" @change="updatePreset(preset.id, { name: ($event.target as HTMLInputElement).value })" />
        <UiInput
          size="sm"
          mono
          class="net-preset-query"
          :model-value="preset.query"
          :title="preset.query"
          placeholder="例如 url:/api/users status>=400"
          aria-label="条件"
          @change="updatePreset(preset.id, { query: ($event.target as HTMLInputElement).value })"
        />
        <UiSelect size="sm" :model-value="preset.typeFilter" :options="typeOptions" aria-label="类型" @change="(value) => updatePreset(preset.id, { typeFilter: value as TypeFilter })" />
        <UiSelect size="sm" :model-value="preset.statusFilter" :options="statusOptions" aria-label="状态" @change="(value) => updatePreset(preset.id, { statusFilter: value as StatusFilter })" />
        <UiButton size="xs" variant="ghost" aria-label="上移" title="上移" :disabled="index === 0" @click="movePreset(preset.id, 'up')"><UiExtraIcon name="up" size="xs" /></UiButton>
        <UiButton size="xs" variant="ghost" aria-label="下移" title="下移" :disabled="index === presets.length - 1" @click="movePreset(preset.id, 'down')"><UiExtraIcon name="down" size="xs" /></UiButton>
        <UiButton size="xs" variant="ghost" icon="trash" label="删除" class="is-danger" @click="remove(preset.id, preset.name)" />
      </div>
    </div>
  </section>
</template>
