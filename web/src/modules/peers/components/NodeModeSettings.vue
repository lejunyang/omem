<script setup lang="ts">
import { computed } from "vue";
import { useSettings } from "../../settings/lib/ctx";
import SetCard from "../../settings/components/SetCard.vue";
import SetRow from "../../settings/components/SetRow.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";

/**
 * 设置 → 设备 → 这台的用途 (src/kernel/base/node-mode.ts): a full omem, or one kept only to back up other devices and
 * lend them its agents (`node.mode: "backup"`). Only `node` is sent; the server merges it with the rest of `node`.
 */
type Mode = "full" | "backup";
const { config, saveConfig } = useSettings();
const mode = computed<Mode>(() => ((config.value.node ?? {}) as { mode?: Mode }).mode ?? "full");
const LABEL: Record<Mode, string> = { full: "完整", backup: "仅备份" };
const HINT: Record<Mode, string> = {
  full: "定时任务、后台整理、渠道和各种后台检查照常运行",
  backup: "只做备份，配对的设备照常能用这台的 Agent；你在这台网页上手动发起的对话照常跑",
};
const options = (["full", "backup"] as const).map((v) => ({ value: v, label: LABEL[v] }));
function setMode(v: Mode) {
  void saveConfig({ node: { mode: v } }, `这台的用途改为：${LABEL[v]}`);
}
</script>

<template>
  <SetCard v-if="config" id="set-node-mode" title="这台的用途" :keys="['node']">
    <template #help>只用来备份别的设备、或借 Agent 给别的设备时，选“仅备份”：除了备份，其他定时任务都不跑，后台和批量运行留在队列里不开始（别的设备派到这台上跑的研究试验照常跑），飞书等渠道和后台检查也不启动。定时任务和运行队列改了马上生效，渠道和后台检查要重启服务。</template>
    <SetRow label="用途" :hint="HINT[mode]">
      <UiSegmented :model-value="mode" size="sm" aria-label="这台的用途" :options="options" @change="setMode" />
    </SetRow>
  </SetCard>
</template>
