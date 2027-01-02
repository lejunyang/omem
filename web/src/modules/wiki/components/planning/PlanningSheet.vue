<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref } from "vue";
import { ApiError, get, post } from "../../../../api";
import { capIn } from "../../../../lib/caps";
import { fmtTime } from "../../../../store";
import SideSheet from "../../../../ui/SideSheet.vue";
import Skeleton from "../../../../ui/Skeleton.vue";
import RichText from "../../../../ui/RichText.vue";
import UiSegmented from "../../../../ui/UiSegmented.vue";
import { maxBranches, maxWrites, pendingPlan, scopeFor, selectedPages, type BranchChoice, type Domain, type Planning } from "../../lib/planning";
import PlanBranches from "./PlanBranches.vue";
import PlanFindings from "./PlanFindings.vue";
import PlanPages from "./PlanPages.vue";

// Wiki keys this sheet by viewer, space and requested run. A deep link never falls back to another plan.
const props = defineProps<{ space: string; name: string; run?: string }>();
const emit = defineEmits<{ close: []; open: [id: string]; started: [] }>();
const api = `/api/wiki/${encodeURIComponent(props.space)}`;
const data = ref<Planning>();
const plan = computed(() => data.value?.plan);
const running = computed(() => pendingPlan(plan.value));
const branches = ref<BranchChoice[]>([]), selected = ref<string[]>([]);
const focus = ref(""), input = ref<HTMLTextAreaElement>();
const loading = ref(false), submitting = ref<"plan" | "write">();
const refresh = ref(0), error = ref(""), warning = ref(""), notice = ref("");
const busy = computed(() => loading.value || !!submitting.value);
const tab = ref<"pages" | "domains" | "other">("pages");
const stateLabel: Record<string, string> = { queued: "等待调查", running: "正在调查", done: "规划完成", failed: "规划失败", cancelled: "规划已取消" };
const tabs = computed(() => [
  { value: "pages" as const, label: "计划页 " + (plan.value?.pages.length ?? 0) },
  { value: "domains" as const, label: "业务 " + (plan.value?.domains.length ?? 0) },
  { value: "other" as const, label: "复用与遗漏 " + ((plan.value?.reuse.length ?? 0) + (plan.value?.skipped.length ?? 0)) },
]);
const slugs = computed(() => plan.value ? selectedPages(plan.value, selected.value) : []);
const canStart = computed(() => !busy.value && !running.value && !error.value && branches.value.length <= maxBranches);
let turn = 0, misses = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
async function load(id = props.run) {
  clearTimeout(timer);
  const mine = ++turn;
  loading.value = true;
  error.value = "";
  try {
    const got = await get<Planning>(api + "/planning" + (id ? "?run=" + encodeURIComponent(id) : ""));
    if (mine !== turn) return;
    if (id && !got.plan) throw new ApiError(404, "找不到这份规划或你已无权查看。");
    if (id && got.plan?.id !== id) throw new Error("规划与当前地址不符。");
    if (plan.value?.id !== got.plan?.id || plan.value?.revision !== got.plan?.revision) selected.value = [];
    data.value = got;
    misses = 0;
    if (got.plan) selected.value = selectedPages(got.plan, selected.value);
    if (running.value) timer = setTimeout(() => void load(got.plan!.id), 3500);
    ++refresh.value;
  } catch (e) {
    if (mine !== turn) return;
    data.value = undefined;
    selected.value = [];
    if (id && e instanceof ApiError && e.status === 404 && ++misses < 3) {
      timer = setTimeout(() => void load(id), 1200);
    } else error.value = (e as Error).message;
  } finally {
    if (mine === turn) loading.value = false;
  }
}
void load();
onBeforeUnmount(() => { ++turn; clearTimeout(timer); });

async function investigate(d: Domain) {
  const target = scopeFor(d);
  branches.value = target.branches;
  focus.value = target.focus;
  await nextTick();
  input.value?.focus();
  input.value?.scrollIntoView({ block: "center" });
}
async function submit(action: "plan" | "write") {
  if (action === "plan" ? !canStart.value : busy.value || !slugs.value.length || slugs.value.length > maxWrites) return;
  const mine = ++turn;
  clearTimeout(timer);
  submitting.value = action;
  warning.value = notice.value = "";
  try {
    if (action === "plan") {
      const result = await post<{ id: string }>(api + "/plan", {
        autoWrite: false, focus: focus.value.trim() || undefined,
        branches: branches.value.length ? branches.value.map(b => b.under) : undefined,
      });
      if (mine !== turn) return;
      emit("started");
      emit("open", result.id);
    } else {
      const runId = plan.value!.id;
      const result = await post<{ writes: number; generation: string }>(api + "/planning/write", {
        runId, revision: plan.value!.revision, slugs: slugs.value,
      });
      if (mine !== turn) return;
      selected.value = [];
      notice.value = `已安排写作 ${result.writes} 页。可以继续选其他页面。`;
      emit("started");
      submitting.value = undefined;
      void load(runId);
    }
  } catch (e) {
    if (mine !== turn) return;
    submitting.value = undefined;
    warning.value = (e as Error).message;
    if (e instanceof ApiError && [403, 404, 409].includes(e.status)) {
      selected.value = [];
      void load(plan.value?.id);
    }
  }
}
</script>

<template>
  <SideSheet label="规划 Wiki 目录" tag="规划 Wiki 目录" :width="840" @close="emit('close')">
    <template #head><strong class="ellipsis">{{ name }}</strong></template>
    <template #tools>
      <button v-if="run && !running" class="btn ghost sm" type="button" :disabled="busy" @click="emit('open','1')">最近规划</button>
      <button class="btn sm" type="button" :disabled="busy" @click="load()">刷新</button>
    </template>
    <div class="planning">
      <p v-if="error" class="error" role="alert">{{ error }} <button class="btn sm" type="button" @click="load()">重试</button></p>
      <Skeleton v-else-if="!data" variant="lines" :rows="5" />
      <template v-else>
        <div v-if="plan" class="status">
          <div class="row wrap">
            <strong role="status">{{ stateLabel[plan.status] ?? "查看规划" }}</strong>
            <span class="small muted">{{ fmtTime(plan.createdAt) }}</span>
            <router-link v-if="capIn('runs.view',space,{own:true})" :to="`/runs/${encodeURIComponent(plan.id)}`" class="small">看运行</router-link>
          </div>
          <p v-if="plan.focus" class="small muted"><RichText :space="space" :text="plan.focus" :lines="3" /></p>
          <p v-if="plan.error || plan.status === 'done' && plan.reason" class="small warn-text"><RichText :space="space" :text="plan.error || plan.reason || ''" /></p>
        </div>
        <PlanBranches v-if="capIn('sources.view', space)" v-model="branches" :space="space" :disabled="running || busy" :refresh="refresh" />
        <p v-if="running" class="small muted">调查完成后会在这里列出页面计划。可先关闭，下次打开查看进度。</p>
        <form v-else class="compose" @submit.prevent="submit('plan')">
          <textarea ref="input" v-model="focus" :disabled="busy" rows="2" class="textarea" aria-label="规划重点" placeholder="规划重点（选填），例如按下单、退款、对账三个业务梳理流程和例外。" />
          <div class="row wrap">
            <p class="small muted">{{ branches.length ? `调查所选 ${branches.length} 个分支的新增和变化` : "先看本空间的材料目录，再抽读原件" }}。勾选计划页后才写作。</p>
            <button class="btn primary sm" :disabled="!canStart">{{ submitting === "plan" ? "正在提交…" : branches.length ? "调查所选分支" : "只做规划" }}</button>
          </div>
          <p v-if="branches.length > maxBranches" class="small warn-text">一次最多调查 {{ maxBranches }} 个分支，请先移除部分分支。</p>
        </form>
        <p v-if="warning" class="error" role="alert">{{ warning }}</p>
        <p v-if="notice" class="small" role="status">{{ notice }}</p>
        <template v-if="plan && (plan.status === 'done' || plan.domains.length || plan.pages.length || plan.skipped.length || plan.reuse.length)">
          <UiSegmented v-model="tab" aria-label="规划内容" size="sm" :options="tabs" />
          <PlanPages v-if="tab === 'pages'" v-model="selected" :plan="plan" :space="space" :disabled="busy || running || plan.status !== 'done'" />
          <PlanFindings v-else :data="data" :space="space" :name="name" :domains="tab === 'domains'" :disabled="busy || running" @investigate="investigate" />
        </template>
      </template>
    </div>
    <template v-if="plan?.status === 'done' && plan.canWrite && plan.pages.length && (tab === 'pages' || slugs.length)" #foot>
      <span class="small muted">已选 {{ slugs.length }} 页，每次最多 {{ maxWrites }} 页</span>
      <span class="spacer" />
      <button class="btn primary sm" type="button" :disabled="busy || !slugs.length" @click="submit('write')">{{ submitting === "write" ? "正在安排…" : "写选中的页面" }}</button>
    </template>
  </SideSheet>
</template>

<style scoped>
.planning, .compose, .status { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; min-width: 0; overflow-wrap: anywhere; }
.planning { gap: 15px; font-size: 14px; line-height: 1.55; }
.compose { border-bottom: 1px solid var(--line); padding-bottom: 14px; }
.compose p { flex: 1 1 210px; }
p { margin: 0; }
.error { color: var(--danger); }
.ellipsis { min-width: 0; }
</style>
