<script setup lang="ts">
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiInput from "../../shared/ui/controls/UiInput.vue";
import { useInjectedPanelContext } from "../use-panel-context";

const { cancelSavePreset, confirmSavePreset, filter, saveDialogVisible, savePresetName, selectedStatusFilter, selectedTypeFilter, statusFilters, typeFilters } =
  useInjectedPanelContext();

const labelOf = (list: Array<{ value: string; label: string }>, value: string) => list.find((item) => item.value === value)?.label ?? value;

// 确认保存会触发异步 storage 持久化；组件显式 await，确保成功后的关闭状态在交互路径中稳定生效。
async function handleConfirmSavePreset(): Promise<void> {
  await confirmSavePreset();
}
</script>

<template>
  <div v-if="saveDialogVisible" class="pn-dialog-backdrop" data-testid="save-preset-dialog" @click.self="cancelSavePreset" @keydown.esc="cancelSavePreset">
    <section class="pn-dialog" role="dialog" aria-modal="true" aria-label="存成筛选方案">
      <header class="pn-dialog-head">
        <strong>存成筛选方案</strong>
        <UiButton size="sm" variant="ghost" icon="x" label="关闭" @click="cancelSavePreset" />
      </header>
      <label class="pn-field">
        <span>名字</span>
        <UiInput
          :model-value="savePresetName"
          data-testid="save-preset-name"
          placeholder="起一个不重复的名字"
          autofocus
          @update:model-value="(value) => (savePresetName = value)"
          @enter="handleConfirmSavePreset"
        />
      </label>
      <dl class="pn-dialog-summary">
        <dt>条件</dt><dd><code>{{ filter || "（全部）" }}</code></dd>
        <dt>类型</dt><dd>{{ labelOf(typeFilters, selectedTypeFilter) }}</dd>
        <dt>状态</dt><dd>{{ labelOf(statusFilters, selectedStatusFilter) }}</dd>
      </dl>
      <footer class="pn-dialog-foot">
        <UiButton @click="cancelSavePreset">取消</UiButton>
        <UiButton variant="primary" data-testid="save-preset-confirm" @click="handleConfirmSavePreset">保存</UiButton>
      </footer>
    </section>
  </div>
</template>
