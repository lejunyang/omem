<script setup lang="ts">
import { onMounted, ref } from "vue";
import { get, put } from "../../../api";
import { hasPerm } from "../../../lib/caps";
import { fmtTime, relTime, toast } from "../../../store";
import SetCard from "../../settings/components/SetCard.vue";
import SetRow from "../../settings/components/SetRow.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";

/**
 * 设置 → 检索与记忆 → 给旧知识补写问法: the nightly `asks-backfill` task (docs/v2/context/asks.md#旧知识补写),
 * off by default. Its switch and its daily number of batches are the task's own (`PUT /api/schedules/asks-backfill`);
 * the same task is also listed under 定时任务.
 */
type Schedule = { id: string; kind: string; cron: string; enabled: boolean; lastRunAt: string | null; config?: Record<string, unknown> };
const job = ref<Schedule | null>(null);
const next = ref<string | null>(null);
const pending = ref<{ pages: number; memories: number } | null>(null);
onMounted(async () => {
  if (!hasPerm("agents.manage")) return;
  const r = await get<{ schedules: Schedule[]; next: Record<string, string | null>; pending?: { pages: number; memories: number } }>("/api/schedules").catch(() => null);
  job.value = r?.schedules.find((s) => s.id === "asks-backfill") ?? null;
  next.value = r?.next["asks-backfill"] ?? null;
  pending.value = r?.pending ?? null;
});
const batches = () => Number(job.value?.config?.batchesPerDay ?? 5);
async function save(body: { enabled?: boolean; config?: Record<string, unknown> }, note: string) {
  if (!job.value) return;
  try {
    job.value = { ...job.value, ...(await put<Schedule>("/api/schedules/asks-backfill", body)) };
    const r = await get<{ next: Record<string, string | null>; pending?: { pages: number; memories: number } }>("/api/schedules").catch(() => null);
    next.value = r?.next["asks-backfill"] ?? null;
    pending.value = r?.pending ?? null;
    toast(note, "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
function saveBatches(e: Event) {
  const n = Math.round(Number((e.target as HTMLInputElement).value));
  const v = Number.isFinite(n) && n >= 1 ? Math.min(50, n) : 5;
  (e.target as HTMLInputElement).value = String(v);
  if (v !== batches()) void save({ config: { ...(job.value?.config ?? {}), batchesPerDay: v } }, `每天最多补 ${v} 批`);
}
</script>

<template>
  <SetCard v-if="job" id="set-asks-backfill" title="给旧知识补写问法">
    <template #help>每晚给还没有问法的旧页面和事实、经验记忆补上“别人会怎么问到这里”，让换个说法也搜得到。每批最多 20 个，花的是“补写问法”这个角色所用 AI 的额度（在 Agent 页可换成便宜的模型）；近 30 天没人打开或引用过的先补，补两次没写成的跳过。</template>
    <p v-if="pending" class="hint set-pad">还有 {{ pending.pages }} 个页面、{{ pending.memories }} 条记忆没有问法</p>
    <SetRow label="每晚补写" :hint="job.enabled ? (next ? `下一次 ${fmtTime(next)}` : '已打开') : '默认关着；打开后每晚 04:20 跑'">
      <UiCheckbox :model-value="job.enabled" switch aria-label="每晚补写问法" @change="(v) => save({ enabled: v }, v ? '已打开补写问法' : '已关掉补写问法')" />
    </SetRow>
    <SetRow label="每天最多几批" hint="1–50；一批最多 20 个页面或记忆，手动跑的也算在里面" :off="!job.enabled">
      <input class="input set-num" type="number" min="1" max="50" aria-label="每天最多几批" :value="batches()" @change="saveBatches" />
    </SetRow>
    <SetRow label="上次运行" :hint="job.lastRunAt ? fmtTime(job.lastRunAt) : '还没跑过'">
      <span class="muted small">{{ job.lastRunAt ? relTime(job.lastRunAt) : "—" }}</span>
    </SetRow>
  </SetCard>
</template>
