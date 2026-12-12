<script setup lang="ts">
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiNotice from "../../shared/ui/feedback/UiNotice.vue";
import { useInjectedPanelContext } from "../use-panel-context";
import DebuggerWarning from "./DebuggerWarning.vue";
import FilterBuilderDialog from "./FilterBuilderDialog.vue";
import FilterManagerPanel from "./FilterManagerPanel.vue";
import FilterSyntaxDialog from "./FilterSyntaxDialog.vue";
import MoreActionsPanel from "./MoreActionsPanel.vue";
import PanelToolbar from "./PanelToolbar.vue";
import RequestDetail from "./RequestDetail.vue";
import RequestTable from "./RequestTable.vue";
import SavePresetDialog from "./SavePresetDialog.vue";

// 「网络」页（设计说明第 4 节、稿子 panel-network）：一行工具条，下面请求表和详情，底部一行计数和提示。
// 请求列表、筛选、Mock 标记的数据都在 use-panel-context.ts，这里只摆位置。
// mockOn：被检查的标签页开着 Mock 集（App 里读的运行状态）。
defineProps<{ mockOn: boolean }>();
const { footerMessage, footerMessageIsError, grantSitePermission, hookMode, sitePermission, statsText } = useInjectedPanelContext();
</script>

<template>
  <section class="pn-page net-page">
    <PanelToolbar />
    <!-- “更多”和“筛选方案”两块展开时排在工具条下面，“更多”在前：它是全局的低频操作，不能被筛选方案挤到下面去。 -->
    <MoreActionsPanel />
    <FilterManagerPanel />
    <DebuggerWarning />
    <!-- 不用 CDP 时 Mock 靠页面钩子：站点没授权就只能在面板打开后注入，页面最早的请求赶不上。 -->
    <UiNotice v-if="hookMode && mockOn && sitePermission === 'missing'" class="net-notice" tone="warn">
      Mock 由页面钩子处理（只改 fetch / XHR）。授权这个站点以后，刷新页面时从第一个请求开始生效，不开 DevTools 也生效。
      <template #actions><UiButton size="xs" @click="grantSitePermission">授权这个站点</UiButton></template>
    </UiNotice>

    <main class="net-content">
      <RequestTable />
      <RequestDetail />
    </main>

    <footer class="net-footer">
      <span>{{ statsText }}</span>
      <span class="net-footer-msg" :class="{ 'is-error': footerMessageIsError }" :title="footerMessage">{{ footerMessage }}</span>
    </footer>

    <FilterSyntaxDialog />
    <FilterBuilderDialog />
    <SavePresetDialog />
  </section>
</template>
