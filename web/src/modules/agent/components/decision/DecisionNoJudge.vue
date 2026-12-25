<script setup lang="ts">
import { computed } from "vue";
import { moduleOn } from "../../../../lib/caps";
import UiSegmented from "../../../../ui/UiSegmented.vue";

/**
 * 决策模型没判断出来时怎么办（`ai.decision.tasks.<任务>.onNoJudge`，src/kernel/config/providers.ts）：
 * 多数地方没有待判队列，只能选“照常往下做”（run）或“这次跳过”（skip）；细读新消息有批次可等，选“先等着”（hold）或照常读，
 * 跳过会漏读，服务端不收。默认值和各模块登记的一致。
 * 保存时带上整份 `tasks`，别的任务已有的设置原样留着。
 */
type Action = "run" | "skip" | "hold";
const props = defineProps<{ tasks?: Record<string, { onNoJudge: string }> }>();
const emit = defineEmits<{ save: [tasks: Record<string, { onNoJudge: string }>] }>();

const TASKS: { id: string; module?: string; label: string; fallback: Action; run: string; skip?: string; hold?: string }[] = [
  { id: "ingest-precheck", label: "群里的新消息要不要细读", fallback: "hold", run: "不等，照常细读", hold: "常规和汇总档的先等模型恢复，最多一天；跟档照常读" },
  { id: "watch", module: "intake", label: "关注的群有新消息要不要看", fallback: "run", run: "这一批照常交给关注", skip: "这一批不看" },
  { id: "follow", module: "flows", label: "事项有新动静要不要跟进", fallback: "run", run: "把新材料交给助手", skip: "跳过这一批，从下一批接着看" },
  { id: "step-ask", module: "flows", label: "下一步要不要来问你", fallback: "skip", run: "照样发卡问你", skip: "只记在事项上" },
  { id: "meeting-outcomes", module: "improve", label: "会议结果要不要记到事项上", fallback: "skip", run: "记到事项上", skip: "没确认关联的留在会议纪要里" },
  { id: "meeting", module: "lark", label: "会上这一段要不要听", fallback: "run", run: "把这段发言交给旁听的 Agent", skip: "这次跳过，随下一段一起看" },
  { id: "situation", module: "situations", label: "持续跟进归属", fallback: "skip", run: "当作新的一回", skip: "按无关信号跳过" },
];
const shown = computed(() => TASKS.filter((t) => !t.module || moduleOn(t.module)));
const WORDS: Record<Action, string> = { run: "照常做", skip: "跳过", hold: "先等着" };
type Task = (typeof TASKS)[number];
const actions = (t: Task) => (["run", "skip", "hold"] as const).filter((a) => t[a]);
const value = (t: Task): Action => actions(t).find((a) => a === props.tasks?.[t.id]?.onNoJudge) ?? t.fallback;
const options = (t: Task) => actions(t).map((a) => ({ value: a, label: WORDS[a] + (a === t.fallback ? "（默认）" : "") }));
function pick(id: string, v: Action) {
  emit("save", { ...(props.tasks ?? {}), [id]: { onNoJudge: v } });
}
</script>

<template>
  <div v-if="shown.length" class="no-judge">
    <span class="small"><strong>没判断出来时</strong><span class="muted"> · 决策模型出错、超时或额度用完时，这几处怎么办</span></span>
    <div v-for="t in shown" :key="t.id" class="nj-row">
      <span class="small nj-name">{{ t.label }}</span>
      <UiSegmented :model-value="value(t)" size="sm" :aria-label="`${t.label}：没判断出来时`" :options="options(t)" @change="(v) => pick(t.id, v as Action)" />
      <span class="small muted nj-hint">{{ t[value(t)] }}</span>
    </div>
  </div>
</template>

<style scoped>
.no-judge {
  display: grid;
  gap: 6px;
  min-width: 0;
}
.nj-row {
  display: grid;
  grid-template-columns: 13em auto minmax(0, 1fr);
  align-items: center;
  gap: 4px 10px;
  min-width: 0;
}
.nj-row :deep(.ui-seg) {
  justify-self: start;
}
.nj-hint {
  overflow-wrap: anywhere;
}
@media (max-width: 640px) {
  .nj-row {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
