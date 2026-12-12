<script setup lang="ts">
import { onMounted, ref } from "vue";
import { useCdpMode } from "../shared/network/use-cdp-mode";
import UiButton from "../shared/ui/controls/UiButton.vue";
import UiCheckbox from "../shared/ui/controls/UiCheckbox.vue";
import UiSetRow from "../shared/ui/UiSetRow.vue";
import type { AdminSettings } from "./use-admin-settings";

// 管理页「其他」：录制时页面上的控制条和红框（shared/recording/record-overlay.ts，录制脚本 inject/recorder.ts 读）、CDP 增强（和 popup、DevTools 面板里是同一个开关 omem.cdpMode）、快捷键（只读）、版本号。
// 快捷键只能在 Chrome 自己的页面 chrome://extensions/shortcuts 改，扩展打不开 chrome:// 的地址，所以给一段可以复制的文字。
defineProps<{ settings: AdminSettings }>();
const cdp = useCdpMode();
const commands = ref<chrome.commands.Command[]>([]);
const copied = ref(false);
const version = chrome.runtime.getManifest().version;
const SHORTCUTS_URL = "chrome://extensions/shortcuts";

onMounted(async () => {
  commands.value = (await chrome.commands.getAll().catch(() => [])).filter((command) => command.description);
});

async function copy(): Promise<void> {
  await navigator.clipboard.writeText(SHORTCUTS_URL).catch(() => undefined);
  copied.value = true;
  setTimeout(() => (copied.value = false), 1800);
}
</script>

<template>
  <section class="adm-card" aria-labelledby="adm-rec-title" data-testid="admin-record">
    <h2 id="adm-rec-title">录制</h2>
    <p class="adm-lead">录制中网页上显示什么。两样都不会进步骤截图，点控制条也不算一步。</p>
    <div>
      <UiSetRow bare wrap title="右下角的控制条" sub="计时、记了几步、加标记、停止。关了以后在侧边栏「录制」页里操作。">
        <UiCheckbox :model-value="settings.recordOverlay.value.bar" switch aria-label="录制时显示右下角的控制条" data-testid="admin-record-bar" @change="(on) => settings.setRecordOverlay({ bar: on })" />
      </UiSetRow>
      <UiSetRow bare wrap divided title="网页四周的细红框" sub="提醒这个标签页正在录。">
        <UiCheckbox :model-value="settings.recordOverlay.value.frame" switch aria-label="录制时显示网页四周的红框" data-testid="admin-record-frame" @change="(on) => settings.setRecordOverlay({ frame: on })" />
      </UiSetRow>
    </div>
  </section>

  <section class="adm-card" aria-labelledby="adm-cdp-title" data-testid="admin-other">
    <h2 id="adm-cdp-title">CDP 增强</h2>
    <div>
      <UiSetRow bare wrap title="开启 CDP 增强" sub="DevTools 面板里的 Initiator、禁用缓存、限速和一部分 Mock 要用它。开着时 Chrome 会在所有窗口顶部显示调试提示条，没有功能要用时自动断开。">
        <UiCheckbox :model-value="cdp.mode.value === 'on'" switch :disabled="!cdp.loaded.value" aria-label="开启 CDP 增强" data-testid="admin-cdp" @change="(on) => cdp.setMode(on ? 'on' : 'off')" />
      </UiSetRow>
    </div>
  </section>

  <section class="adm-card" aria-labelledby="adm-keys-title">
    <h2 id="adm-keys-title">快捷键</h2>
    <div>
      <UiSetRow bare wrap v-for="(command, index) in commands" :key="command.name" :divided="index > 0" :title="command.description!">
        <kbd v-if="command.shortcut" class="adm-kbd">{{ command.shortcut }}</kbd>
        <span v-else class="ui-muted">没设</span>
      </UiSetRow>
    </div>
    <p class="adm-lead">
      要改快捷键，在地址栏打开 <code>{{ SHORTCUTS_URL }}</code>（扩展不能直接打开这个地址）。
      <UiButton size="xs" variant="ghost" :icon="copied ? 'check' : 'copy'" @click="copy">{{ copied ? "已复制" : "复制地址" }}</UiButton>
    </p>
  </section>

  <section class="adm-card" aria-labelledby="adm-ver-title">
    <h2 id="adm-ver-title">版本</h2>
    <p class="adm-lead">omem 助手 <span data-testid="admin-version">{{ version }}</span></p>
  </section>
</template>
