<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { post } from "../../../../api";
import { CHECK_STATUS, PLAN_STATUS, conformanceParts, conformancePlans, fmtDuration, type ConformanceReport } from "../../lib/security/sandbox";
import { fmt } from "../../../../lib/time";
import Icon from "../../../../ui/Icon.vue";

/**
 * 设置 → 安全 → 运行的沙箱 → 兼容矩阵 (src/kernel/agent/sandbox/sandbox-conformance.ts): the last time omem ran its fixed
 * checks inside the real mount plans, the counts, and per plan its checks (failures first; plans with one
 * open). 重新检查 posts `POST /api/security/sandbox/conformance`, which can take up to two minutes; the button
 * says how long it has been waiting. The new report is handed up (`update`).
 */
const props = defineProps<{ report: ConformanceReport | null }>();
const emit = defineEmits<{ update: [ConformanceReport] }>();
const running = ref(false);
const waited = ref(0);
const error = ref("");
let timer = 0;
/** Plans opened or closed by hand, by id; the rest follow whether they have trouble. */
const opened = ref<Record<string, boolean>>({});
watch(() => props.report?.at, () => { opened.value = {}; });

const plans = computed(() => (props.report ? conformancePlans(props.report) : []));
const isOpen = (id: string, trouble: boolean) => opened.value[id] ?? trouble;
/** A plan with nothing failing: how many passed, and how many were skipped (a tool or folder not on this machine). */
function passed(checks: { status: string }[]) {
  const skipped = checks.filter((c) => c.status === "skipped").length;
  return `${checks.length - skipped} 项通过${skipped ? `，${skipped} 项跳过` : ""}`;
}
const when = (t: string) => fmt(t, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

async function rerun() {
  if (running.value) return;
  running.value = true;
  error.value = "";
  waited.value = 0;
  const started = Date.now();
  timer = window.setInterval(() => { waited.value = Math.round((Date.now() - started) / 1000); }, 1000);
  try {
    emit("update", await post<ConformanceReport>("/api/security/sandbox/conformance"));
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    clearInterval(timer);
    running.value = false;
  }
}
onBeforeUnmount(() => clearInterval(timer));
</script>

<template>
  <div class="cf">
    <div class="cf-head">
      <p v-if="!report" class="small muted cf-sum">还没跑过。服务启动几分钟后、没有运行在跑的时候会跑一次，也可以现在检查。</p>
      <p v-else-if="!report.available" class="small warn-text cf-sum">{{ when(report.at) }} 检查过：{{ report.reason || "这台机器用不了沙箱" }}</p>
      <p v-else class="small cf-sum">
        <span class="muted">{{ when(report.at) }} 跑过，用时 {{ fmtDuration(report.durationMs) }}：</span>
        <template v-for="(part, i) in conformanceParts(report)" :key="i"><template v-if="i"> · </template><span :class="{ 'cf-bad': part.bad }">{{ part.text }}</span></template>
        <span v-if="report.stale" class="warn-text"> · 之后升级过或改过设置，等重跑</span>
      </p>
      <button type="button" class="btn ghost sm cf-run" :disabled="running" :aria-busy="running || undefined" @click="rerun">
        <Icon v-if="!running" name="refresh" :size="13" />{{ running ? `检查中… ${waited} 秒` : "重新检查" }}
      </button>
    </div>
    <p v-if="running && waited >= 10" class="small muted" role="status">每个计划起一个沙箱跑一遍，最多两分钟，可以先去做别的。</p>
    <p v-if="error" class="sbx-err" role="alert">没有检查完：{{ error }}</p>
    <ul v-if="report?.available && plans.length" class="cf-plans" aria-label="兼容矩阵的计划">
      <li v-for="p in plans" :key="p.id" class="cf-plan">
        <button type="button" class="cf-plan-head" :aria-expanded="isOpen(p.id, p.trouble)" :aria-controls="`cf-${p.id}`" @click="opened[p.id] = !isOpen(p.id, p.trouble)">
          <Icon :name="isOpen(p.id, p.trouble) ? 'down' : 'right'" :size="13" />
          <span class="cf-plan-name">{{ p.name }}</span>
          <span v-if="p.status !== 'done'" class="cf-state" :class="p.status === 'error' ? 'st-fail' : 'st-skipped'">{{ PLAN_STATUS[p.status] }}</span>
          <span v-else-if="p.failed" class="cf-state st-fail">{{ p.failed }} 项没通过</span>
          <span v-else class="cf-state st-ok">{{ passed(p.checks) }}</span>
        </button>
        <div v-if="isOpen(p.id, p.trouble)" :id="`cf-${p.id}`" class="cf-body">
          <p v-if="p.reason" class="cf-reason" :class="{ 'cf-bad': p.status === 'error' }">{{ p.reason }}</p>
          <ul v-if="p.checks.length" class="cf-checks">
            <li v-for="c in p.checks" :key="c.id" class="cf-check">
              <span class="cf-state" :class="`st-${c.status}`">{{ CHECK_STATUS[c.status] }}</span>
              <span class="cf-check-text">
                <span class="cf-name">{{ c.name || c.id }}</span>
                <span v-if="c.reason" class="cf-reason" :class="{ 'cf-bad': c.status === 'fail' }">{{ c.reason }}</span>
              </span>
            </li>
          </ul>
        </div>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.cf {
  display: grid;
  gap: 8px;
  min-width: 0;
}
.cf-head {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}
.cf-sum {
  flex: 1 1 260px;
  min-width: 0;
  margin: 0;
  line-height: 1.6;
  padding-top: 3px;
}
.cf-run {
  flex: none;
  font-variant-numeric: tabular-nums;
}
.cf-bad {
  color: var(--danger);
}
.cf-plans,
.cf-checks {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  min-width: 0;
}
.cf-plans {
  gap: 2px;
}
.cf-plan {
  min-width: 0;
}
.cf-plan-head {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: 28px;
  padding: 2px 0;
  border: 0;
  background: none;
  font: inherit;
  font-size: 13px;
  color: var(--ink-2);
  text-align: left;
  cursor: pointer;
  min-width: 0;
}
.cf-plan-head:hover .cf-plan-name {
  text-decoration: underline;
}
.cf-plan-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cf-body {
  display: grid;
  gap: 6px;
  margin: 2px 0 8px 6px;
  padding-left: 12px;
  border-left: 2px solid var(--line);
  min-width: 0;
}
.cf-checks {
  gap: 6px;
}
.cf-check {
  display: grid;
  grid-template-columns: 5.5em minmax(0, 1fr);
  gap: 8px;
  align-items: baseline;
  min-width: 0;
}
.cf-check-text {
  display: grid;
  gap: 1px;
  min-width: 0;
}
.cf-name {
  font-size: 13px;
  color: var(--ink-2);
  line-height: 1.5;
}
.cf-reason {
  margin: 0;
  font-size: 12px;
  color: var(--muted);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.cf-state {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
  font-size: 12px;
  white-space: nowrap;
  color: var(--muted);
}
.cf-state::before {
  content: "";
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}
.cf-state.st-ok {
  color: var(--ok);
}
.cf-state.st-fail {
  color: var(--danger);
}
</style>
