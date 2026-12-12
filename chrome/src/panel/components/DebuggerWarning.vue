<script setup lang="ts">
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiNotice from "../../shared/ui/feedback/UiNotice.vue";
import { useInjectedPanelContext } from "../use-panel-context";

const { clearDebuggerWarning, debuggerWarning } = useInjectedPanelContext();
</script>

<template>
  <UiNotice v-if="debuggerWarning" class="net-notice" tone="warn">
    <strong>调试接口用不了：</strong>{{ debuggerWarning }}
    <template #actions><UiButton size="xs" @click="clearDebuggerWarning">知道了</UiButton></template>
  </UiNotice>
</template>
