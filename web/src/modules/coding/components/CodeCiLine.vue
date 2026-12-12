<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { get, onServerEvent, post } from "../../../api";
import { relTime, toast } from "../../../store";

/**
 * The CI of what a delegation pushed (agents/code-ci.ts), beside its branches: the latest commit watched
 * on each branch, its checks and a link, and “重新检查”. Nothing shows while none was watched.
 */
const props = defineProps<{ rootId: string; rounds: string[]; editable: boolean; multiRepo: boolean; spaceName: (id: string) => string }>();
type Check = { name: string; state: "pending" | "success" | "failure" | "skipped"; url?: string };
type Watch = { id: string; spaceId: string; repo: string; branch: string; sha: string; lineage: string; state: string; attempt: number; checks: Check[]; url: string | null; note: string | null; updatedAt: string; createdAt: string };
const watches = ref<Watch[]>([]);
const busy = ref(false);
const STATE: Record<string, { text: string; cls: string }> = {
  watching: { text: "CI 在跑", cls: "accent" },
  passed: { text: "CI 通过", cls: "ok" },
  failed: { text: "CI 没过", cls: "danger" },
  fixing: { text: "CI 没过，在修", cls: "warn" },
  "gave-up": { text: "CI 等太久", cls: "warn" },
  stopped: { text: "不盯 CI 了", cls: "" },
  none: { text: "没有 CI", cls: "" },
};
let seq = 0;
async function load() {
  const mine = ++seq;
  try {
    const r = await get<{ watches: Watch[] }>(`/api/runs/${props.rootId}/ci`);
    if (mine === seq) watches.value = r.watches;
  } catch { if (mine === seq) watches.value = []; }
}
watch(() => props.rootId, () => void load(), { immediate: true });
let timer: ReturnType<typeof setTimeout> | undefined;
const off = onServerEvent((e) => {
  const ev = e as { type: string; runId?: string; event?: { data?: { ci?: unknown } } };
  if (ev.type === "run-event" && ev.runId && props.rounds.includes(ev.runId) && ev.event?.data?.ci) {
    clearTimeout(timer);
    timer = setTimeout(() => void load(), 500);
  }
});
onBeforeUnmount(() => { ++seq; off(); clearTimeout(timer); });

/** The latest watch of each line of pushes (one per repository and branch, mostly). */
const latest = computed(() => [...new Map([...watches.value].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((w) => [w.lineage, w])).values()]);
const counts = (w: Watch) => {
  const failed = w.checks.filter((c) => c.state === "failure").length;
  return w.checks.length ? `${w.checks.length} 项检查${failed ? `，没过 ${failed} 项` : ""}` : "";
};
async function recheck(w: Watch) {
  busy.value = true;
  try {
    const r = await post<{ text: string }>(`/api/runs/${props.rootId}/ci`, { action: "recheck", watch: w.id });
    toast(r.text, "ok");
    await load();
  } catch (e) { toast((e as Error).message, "error"); }
  finally { busy.value = false; }
}
</script>

<template>
  <div v-for="w in latest" :key="w.id" class="line ci small" :aria-label="`${w.branch} 的 CI`">
    <strong v-if="multiRepo">{{ spaceName(w.spaceId) }}</strong>
    <span class="badge" :class="STATE[w.state]?.cls">{{ STATE[w.state]?.text ?? w.state }}</span>
    <code>{{ w.sha.slice(0, 8) }}</code>
    <span v-if="counts(w)" class="muted">{{ counts(w) }}</span>
    <span v-if="w.attempt" class="muted">已修 {{ w.attempt }} 轮</span>
    <span v-if="w.note" class="muted note" :title="w.note">{{ w.note }}</span>
    <span class="muted">{{ relTime(w.updatedAt) }}</span>
    <a v-if="w.url" :href="w.url" target="_blank" rel="noopener">检查页</a>
    <button v-if="editable && w.state !== 'watching'" class="btn ghost sm" :disabled="busy" @click="recheck(w)">重新检查</button>
  </div>
</template>

<style scoped>
.ci {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  min-width: 0;
  margin-top: 4px;
}
.ci code {
  font-size: 12.5px;
  background: var(--sunken);
  padding: 0 5px;
  border-radius: 4px;
}
.ci .note {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 28em;
}
</style>
