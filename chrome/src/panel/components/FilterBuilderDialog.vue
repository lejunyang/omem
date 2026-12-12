<script setup lang="ts">
import { computed } from "vue";
import type { AdvancedFilterField, AdvancedFilterOperator } from "../../shared/network/network-filters";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiCheckbox from "../../shared/ui/controls/UiCheckbox.vue";
import UiInput from "../../shared/ui/controls/UiInput.vue";
import UiSegmented from "../../shared/ui/controls/UiSegmented.vue";
import UiSelect from "../../shared/ui/controls/UiSelect.vue";
import type { AppendMode } from "../panel-types";
import { useInjectedPanelContext } from "../use-panel-context";

// 「添加筛选条件」：字段、对比方式、值，拼成一个筛选词追加到输入框。
const {
  addVisualFilterCondition,
  builderAppendMode,
  builderField,
  builderNegative,
  builderOperator,
  builderOperatorOptions,
  builderPlaceholder,
  builderValue,
  filterFieldOptions,
  filterValidation,
  showFilterBuilderDialog,
  updateBuilderField,
  visualConditionToken
} = useInjectedPanelContext();

const fieldOptions = computed(() => filterFieldOptions.map((option) => ({ value: option.value, label: option.label })));
const operatorOptions = computed(() => builderOperatorOptions.value.map((option) => ({ value: option.value, label: option.label })));
const appendOptions: Array<{ value: AppendMode; label: string; title: string }> = [
  { value: "and", label: "同时满足", title: "AND：追加在后面" },
  { value: "or", label: "满足其一", title: "OR：和已有的条件分组" }
];
</script>

<template>
  <div v-if="showFilterBuilderDialog" class="pn-dialog-backdrop" @click.self="showFilterBuilderDialog = false" @keydown.esc="showFilterBuilderDialog = false">
    <section class="pn-dialog is-wide" role="dialog" aria-modal="true" aria-label="添加筛选条件">
      <header class="pn-dialog-head">
        <strong>添加筛选条件</strong>
        <UiButton size="sm" variant="ghost" icon="x" label="关闭" @click="showFilterBuilderDialog = false" />
      </header>

      <div class="pn-form-grid">
        <label class="pn-field">
          <span>字段</span>
          <UiSelect :model-value="builderField" :options="fieldOptions" aria-label="字段" @change="(value) => updateBuilderField(value as AdvancedFilterField)" />
        </label>
        <div class="pn-field">
          <span class="pn-field-row">
            对比方式
            <UiCheckbox size="sm" :model-value="builderNegative" @change="(on) => (builderNegative = on)">取反</UiCheckbox>
          </span>
          <UiSelect :model-value="builderOperator" :options="operatorOptions" aria-label="对比方式" @change="(value) => (builderOperator = value as AdvancedFilterOperator)" />
        </div>
        <label class="pn-field is-wide">
          <span>值</span>
          <UiInput :model-value="builderValue" :placeholder="builderPlaceholder()" @update:model-value="(value) => (builderValue = value)" @enter="addVisualFilterCondition()" />
        </label>
        <div class="pn-field">
          <span>和已有条件</span>
          <UiSegmented :model-value="builderAppendMode" :options="appendOptions" aria-label="和已有条件" @change="(value) => (builderAppendMode = value as AppendMode)" />
        </div>
      </div>

      <p class="pn-dialog-preview">
        <span class="ui-muted">会加上：</span><code>{{ visualConditionToken || "（还没填值）" }}</code>
      </p>
      <div v-if="filterValidation.errors.length" class="pn-dialog-errors" role="alert">
        <span v-for="error in filterValidation.errors" :key="error">{{ error }}</span>
      </div>
      <footer class="pn-dialog-foot">
        <UiButton @click="showFilterBuilderDialog = false">取消</UiButton>
        <UiButton variant="primary" @click="addVisualFilterCondition()">添加条件</UiButton>
      </footer>
    </section>
  </div>
</template>
