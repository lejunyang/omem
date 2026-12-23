<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from "vue";
import { useRoute } from "vue-router";
import { get } from "../../../api";
import Skeleton from "../../../ui/Skeleton.vue";
import HelpText from "../../../ui/HelpText.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import BarChart from "../../../ui/charts/BarChart.vue";
import RankBars from "../../../ui/charts/RankBars.vue";
import IncidentList from "./IncidentList.vue";

/**
 * 服务状态 (GET /api/health, core/health.ts): whether the long-running service is fine. Fine reads as
 * one line; what got worse (the same words the owner's notification has) comes first, with the hours
 * and days of stalls and slow searches, where the stalls came from, and memory under it.
 */
type Bucket = {
  at: string; stalls: number; stallMs: number; long: number; maxMs: number; p99Ms: number | null;
  searches: number; slow: number; searchMs: number; crashes: number;
  mainRssMb: number | null; heapMb: number | null; searchRssMb: number | null;
  chatWaitS: number | null; backgroundWaitS: number | null; failed: number;
};
type Report = {
  status: "ok" | "degraded";
  alerts: { kind: string; since: string; title: string; body: string }[];
  since: string | null;
  restarts: { days14: number; last: { at: string; reason: string } | null };
  hours: Bucket[];
  days: Bucket[];
  sources: { name: string; label: string; n: number; ms: number; avgMs: number }[];
  searchStages: { stage: string; n: number; avgMs: number }[];
  memory: { mainRssMb: number; heapUsedMb: number; heapShare: number; searchRssMb: number; availableShare: number | null };
  thresholds: { slowSearchMs: number };
};

const route = useRoute();
const data = ref<Report | null>(null);
const error = ref("");
const hidden = ref(false);
/** The error records answer to `settings.system.view`, not only the owner: each part hides on its own. */
const incidentsHidden = ref(false);
const open = ref(false);
const span = ref<"hours" | "days">("hours");
const root = ref<HTMLElement | null>(null);

async function load() {
  error.value = "";
  try {
    data.value = await get<Report>("/api/health");
    if (data.value.status !== "ok") open.value = true;
  } catch (e) {
    // Only the owner sees the service's health; for anyone else the section is not there.
    if (/403|只有本人/.test((e as Error).message)) hidden.value = true;
    else error.value = (e as Error).message;
  }
}
onMounted(async () => {
  await load();
  // From the notification's link: open and in view.
  if (route.query.health) {
    open.value = true;
    await nextTick();
    root.value?.scrollIntoView({ block: "start" });
  }
});

const sec = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} 分钟` : ms >= 10_000 ? `${Math.round(ms / 1000)} 秒` : `${(ms / 1000).toFixed(1)} 秒`);
const day = computed(() => {
  const h = data.value?.hours ?? [];
  return { stalls: h.reduce((a, b) => a + b.stalls, 0), stallMs: h.reduce((a, b) => a + b.stallMs, 0), long: h.reduce((a, b) => a + b.long, 0), searches: h.reduce((a, b) => a + b.searches, 0), slow: h.reduce((a, b) => a + b.slow, 0) };
});
const recorded = computed(() => !!data.value && (data.value.hours.some((h) => h.stalls || h.searches || h.mainRssMb) || data.value.days.some((d) => d.stalls || d.searches)));
const summary = computed(() => {
  const d = day.value;
  if (!recorded.value) return "还没有记录：服务启动后每 5 分钟记一次。";
  const parts = [d.stalls ? `主线程卡了 ${d.stalls} 次，合计 ${sec(d.stallMs)}` : "主线程没有卡过", d.searches ? `检索 ${d.searches} 次${d.slow ? `，其中 ${d.slow} 次超过 ${(data.value!.thresholds.slowSearchMs / 1000)} 秒` : "，都不慢"}` : ""];
  return `最近 24 小时${parts.filter(Boolean).join("；")}。`;
});

const buckets = computed(() => (span.value === "hours" ? data.value?.hours : data.value?.days) ?? []);
const label = (at: string) => (span.value === "hours" ? `${new Date(at).getHours()} 时` : at.slice(5).replace("-", "/"));
const labels = computed(() => buckets.value.map((b) => label(b.at)));
const stallSeries = computed(() => [{ name: "卡顿", values: buckets.value.map((b) => b.stalls) }]);
const slowSeries = computed(() => [{ name: "慢检索", values: buckets.value.map((b) => b.slow) }]);
const sources = computed(() => (data.value?.sources ?? []).map((s) => ({ label: s.label, value: s.n })));
const sourceExtras = computed(() => [{ name: "平均每次", values: (data.value?.sources ?? []).map((s) => sec(s.avgMs)) }]);
const stages = computed(() => (data.value?.searchStages ?? []).slice(0, 6).map((s) => ({ label: s.stage, value: Math.round(s.avgMs / 100) / 10 })));
const lastMem = computed(() => {
  const m = data.value?.memory;
  if (!m) return "";
  return `主进程 ${m.mainRssMb} MB（V8 堆 ${m.heapUsedMb} MB，上限的 ${Math.round(m.heapShare * 100)}%）· 检索进程合计 ${m.searchRssMb} MB${m.availableShare !== null ? ` · 这台机器可用内存 ${Math.round(m.availableShare * 100)}%` : ""}`;
});
const waits = computed(() => {
  const h = (data.value?.hours ?? []).filter((b) => b.chatWaitS !== null || b.backgroundWaitS !== null);
  const avg = (k: "chatWaitS" | "backgroundWaitS") => {
    const xs = h.map((b) => b[k]).filter((x): x is number => x !== null);
    return xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null;
  };
  const failed = (data.value?.hours ?? []).reduce((a, b) => a + b.failed, 0);
  const c = avg("chatWaitS"), b = avg("backgroundWaitS");
  return [c !== null ? `对话平均排队 ${c} 秒` : "", b !== null ? `后台平均排队 ${b} 秒` : "", `失败的运行 ${failed} 个`].filter(Boolean).join(" · ");
});
const stamp = (iso: string) => new Date(iso).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
</script>

<template>
  <section v-if="!hidden || !incidentsHidden" id="chapter-health" ref="root" class="health" aria-labelledby="h-health">
    <div class="head">
      <h3 id="h-health">服务状态</h3>
      <HelpText>常驻服务最近的卡顿、慢检索、内存和出错记录；变差时 omem 会提醒你一次，好了再说一声。</HelpText>
    </div>
    <template v-if="hidden" />
    <p v-else-if="error" role="alert" class="muted">服务状态没拿到：{{ error }} <button class="btn sm" @click="load">重试</button></p>
    <Skeleton v-else-if="!data" :rows="2" />
    <template v-else>
      <div v-for="a in data.alerts" :key="a.kind" class="alert" role="status">
        <strong>{{ a.title }}</strong>
        <p class="body">{{ a.body }}</p>
        <span class="muted small">{{ stamp(a.since) }} 开始</span>
      </div>
      <div class="line">
        <span class="dot" :class="data.status === 'ok' ? 'ok' : 'warn'" aria-hidden="true" />
        <span class="state">{{ data.status === "ok" ? "正常" : "有问题" }}</span>
        <span class="muted">{{ summary }}</span>
        <button v-if="recorded" type="button" class="linkish" :aria-expanded="open" @click="open = !open">{{ open ? "收起" : "看走势和来源" }}</button>
      </div>
      <p v-if="data.restarts.days14" class="restarts">最近 14 天异常重启 {{ data.restarts.days14 }} 次<template v-if="data.restarts.last">，最近一次 {{ stamp(data.restarts.last.at) }}：{{ data.restarts.last.reason }}</template></p>
      <div v-if="open && recorded" class="detail">
        <div class="row-head">
          <HelpText>常驻服务只有一个主线程：它卡住时网页、机器人和工具调用都在等。卡顿是超过半秒的停顿，慢检索是超过 3 秒或有通道没查完的检索。变差时 omem 会提醒你一次，好了再说一声。</HelpText>
          <UiSegmented v-model="span" :options="[{ value: 'hours', label: '24 小时' }, { value: 'days', label: '14 天' }]" aria-label="时间范围" />
        </div>
        <div class="charts">
          <BarChart title="主线程卡顿" :labels="labels" :series="stallSeries" unit="次" :caption="span === 'hours' ? '一根一小时' : '一根一天'" />
          <BarChart title="慢检索" :labels="labels" :series="slowSeries" unit="次" :caption="span === 'hours' ? '一根一小时' : '一根一天'" />
        </div>
        <RankBars v-if="sources.length" title="最近 24 小时卡在哪" name="次数" :items="sources" :extras="sourceExtras" note="按卡住的合计时长排；名字是最慢的那一步，说不出时写期间开始的请求或定时任务" />
        <p v-else class="muted small">最近 24 小时没有卡顿。</p>
        <RankBars v-if="stages.length" title="慢检索的时间花在哪" name="平均秒数" :items="stages" note="慢检索里每一步平均用了几秒（几步同时跑，加起来会超过总时长）" />
        <p class="muted small">{{ lastMem }}</p>
        <p class="muted small">最近 24 小时：{{ waits }}</p>
      </div>
    </template>
    <IncidentList v-if="!incidentsHidden" class="errors" @hidden="incidentsHidden = true" />
  </section>
</template>

<style scoped>
.health { display: flex; flex-direction: column; gap: 12px; min-width: 0; scroll-margin-top: 60px; }
.head { display: grid; gap: 4px; max-width: 56em; min-width: 0; margin-bottom: 4px; }
.head h3 { margin: 0; font-size: 15px; font-weight: 650; }
.alert { display: grid; gap: 4px; padding: 12px 14px; border-radius: 8px; background: var(--warn-soft); min-width: 0; }
.alert strong { color: var(--warn); font-size: 14px; }
.alert .body { margin: 0; white-space: pre-line; overflow-wrap: anywhere; font-size: 13px; }
.line { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 10px; min-width: 0; }
.line .muted { min-width: 0; overflow-wrap: anywhere; }
.dot { width: 8px; height: 8px; border-radius: 50%; align-self: center; flex: none; }
.dot.ok { background: var(--ok); }
.dot.warn { background: var(--warn); }
.state { font-weight: 650; }
.restarts { margin: 0; font-size: 13px; color: var(--warn); overflow-wrap: anywhere; }
.linkish { font: inherit; font-size: 13px; color: var(--accent); background: none; border: 0; padding: 0; cursor: pointer; }
.linkish:hover { text-decoration: underline; text-underline-offset: 3px; }
.detail { display: flex; flex-direction: column; gap: 20px; min-width: 0; }
.row-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 8px 16px; min-width: 0; }
.row-head > :first-child { flex: 1 1 280px; min-width: 0; }
.errors { margin-top: 8px; }
.charts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr)); gap: 20px; min-width: 0; }
</style>
