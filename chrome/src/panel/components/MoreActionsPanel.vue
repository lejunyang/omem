<script setup lang="ts">
import type { ThrottlingProfileId } from "../../shared/network/network-controls";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiCheckbox from "../../shared/ui/controls/UiCheckbox.vue";
import UiSelect from "../../shared/ui/controls/UiSelect.vue";
import { useInjectedPanelContext } from "../use-panel-context";

// 工具条“更多”展开的一块：低频的读取响应、禁用缓存、限速、HAR、筛选语法。
// 禁用缓存和限速只能靠 CDP：关着时置灰并说明（chrome/AGENTS.md「CDP」一节）。
const {
  cdpEnabled,
  disableCache,
  exportHar,
  loadAllVisibleResponses,
  loadExistingHar,
  showFilterSyntaxDialog,
  showMoreActions,
  throttlingProfile,
  throttlingProfiles,
  updateDisableCache,
  updateThrottlingProfile
} = useInjectedPanelContext();

const CDP_ONLY_TITLE = "要开 CDP 增强（左下角）。也可以用 DevTools 自带 Network 面板的同名开关，效果一样。";
</script>

<template>
  <section v-if="showMoreActions" class="net-strip" data-testid="panel-more-panel" aria-label="更多操作">
    <strong class="net-strip-title">更多操作</strong>
    <UiButton size="sm" title="读取当前列表里所有响应体，之后可以用 keyword: 搜正文" @click="loadAllVisibleResponses">读取响应</UiButton>
    <UiCheckbox
      :model-value="disableCache && cdpEnabled"
      :disabled="!cdpEnabled"
      :title="cdpEnabled ? '' : CDP_ONLY_TITLE"
      data-testid="panel-disable-cache"
      @change="updateDisableCache"
    >
      禁用缓存
    </UiCheckbox>
    <span class="net-strip-field" :title="cdpEnabled ? '' : CDP_ONLY_TITLE">
      <span class="ui-muted">限速</span>
      <UiSelect
        size="sm"
        :model-value="cdpEnabled ? throttlingProfile : 'none'"
        :options="throttlingProfiles.map((profile) => ({ value: profile.id, label: profile.label }))"
        :disabled="!cdpEnabled"
        aria-label="网络限速"
        @change="(id) => updateThrottlingProfile(id as ThrottlingProfileId)"
      />
    </span>
    <span v-if="!cdpEnabled" class="ui-muted net-strip-note">禁用缓存和限速要开 CDP 增强</span>
    <span class="ui-grow" />
    <UiButton size="sm" variant="ghost" @click="showFilterSyntaxDialog = true">筛选语法</UiButton>
    <UiButton size="sm" variant="ghost" icon="download" @click="exportHar">导出 HAR</UiButton>
    <UiButton size="sm" variant="ghost" icon="refresh" title="重新读取 DevTools 记下的 HAR" @click="loadExistingHar">刷新 HAR</UiButton>
  </section>
</template>
