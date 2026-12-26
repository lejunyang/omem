<script setup lang="ts">
import { computed } from "vue";
import { useSettings } from "../../settings/lib/ctx";
import SetCard from "../../settings/components/SetCard.vue";
import SetRow from "../../settings/components/SetRow.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";

type Mode = "full" | "backup" | "relay";
const { config, saveConfig } = useSettings();
const mode = computed<Mode>(() => ((config.value.node ?? {}) as { mode?: Mode }).mode ?? "full");
const LABEL: Record<Mode, string> = { full: "完整", backup: "仅备份", relay: "纯中继" };
const HINT: Record<Mode, string> = {
  full: "定时任务、后台整理、渠道和各种后台检查照常运行",
  backup: "保留自动备份、手动对话、Agent 借用和其他设备派来的研究试验",
  relay: "重启后只转发设备请求。本机网页也会关闭，恢复时运行 omem peer mode full 并重启服务。",
};
const options = (["full", "backup", "relay"] as const).map((v) => ({ value: v, label: LABEL[v] }));
function setMode(v: Mode) {
  void saveConfig({ node: { mode: v } }, `这台的用途改为：${LABEL[v]}`);
}
</script>

<template>
  <SetCard v-if="config" id="set-node-mode" title="这台的用途" :keys="['node']">
    <template #help>仅备份会暂停一般的定时任务和后台运行。纯中继连备份和额度检查也会关闭，不运行本机 Agent。切换后请重启服务。</template>
    <SetRow label="用途" :hint="HINT[mode]">
      <UiSegmented :model-value="mode" size="sm" aria-label="这台的用途" :options="options" @change="setMode" />
    </SetRow>
  </SetCard>
</template>
