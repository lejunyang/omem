<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { ApiError, get, onServerEvent, onServerResync, post } from "../../../../api";
import { state, toast } from "../../../../store";
import { fmt } from "../../../../lib/time";
import UiSelect from "../../../../ui/UiSelect.vue";
import MonoLine from "../../../../ui/MonoLine.vue";
import Skeleton from "../../../../ui/Skeleton.vue";
import EnvironmentApproval from "./EnvironmentApproval.vue";

type Tool = { need: { name: string }; source: "osdk" | "npm" | "plugin" | "path"; version: string };
type Environment = {
  space: string; status: "inspecting" | "checking" | "preparing" | "ready" | "waiting";
  command?: string; tools?: Tool[]; evidence?: string[]; origin?: "configured" | "agent" | "declaration" | "lock" | "none";
};
type Overview = {
  runId: string; environments: Environment[]; active?: string; checkable: string[]; canCheck: boolean; waitingRun?: string;
  wait?: { space: string; message: string; approval?: string; retryAt?: string; requestedAt?: string; phase: string };
  check?: { id: string; status: string; passed?: boolean; results?: { space: string; head: string; passed: boolean }[]; error?: string };
};
const props = defineProps<{ runId: string; spaceName: (id: string) => string; busy: boolean }>();
const emit = defineEmits<{ changed: []; checking: [active: boolean] }>();
const data = ref<Overview | null>(null), loading = ref(true), error = ref(""), sending = ref(""), selected = ref(""), ask = ref("");
const owner = computed(() => !state.me || state.me.role === "owner");
const wait = computed(() => data.value?.wait);
const repositories = computed(() => [{ value: "", label: "全部仓库" }, ...(data.value?.checkable ?? []).map(value => ({ value, label: props.spaceName(value) }))]);
const titles = { inspecting: "识别项目要求", checking: "检查工具", preparing: "准备依赖", ready: "环境就绪", waiting: "等待处理" };
const origins = { configured: "空间设置", agent: "项目说明", declaration: "项目清单", lock: "锁文件", none: "" };
const phases: Record<string, string> = { prepare: "准备依赖", coding: "编码", check: "仓库检查", review: "评审", sync: "同步后检查", recheck: "重新检查" };
const summary = computed(() => {
  const value = data.value;
  if (wait.value) return wait.value.requestedAt ? "正在恢复" : `${phases[wait.value.phase] ?? "交办"}暂停`;
  if (value?.active) return value.check?.status === "queued" ? "重查已排队" : "正在重新检查";
  if (value?.check) return value.check.status === "cancelled" ? "已取消重查" : value.check.passed ? "重查通过" : "重查未通过";
  const current = value?.environments.find(r => r.status !== "ready");
  return current ? titles[current.status] : value?.environments.length ? "环境就绪" : "仓库检查";
});
let sequence = 0, timer: ReturnType<typeof setTimeout> | undefined;
async function load() {
  const ticket = ++sequence, id = props.runId;
  try {
    const fresh = await get<Overview>(`/api/coding/runs/${encodeURIComponent(id)}/environment`);
    if (sequence !== ticket || props.runId !== id) return;
    const finished = data.value?.active && !fresh.active;
    data.value = fresh;
    if (!fresh.checkable.includes(selected.value)) selected.value = "";
    emit("checking", !!fresh.active);
    if (finished) emit("changed");
    error.value = "";
  } catch (e) {
    if (sequence !== ticket) return;
    if (e instanceof ApiError && [403, 404, 409].includes(e.status)) { data.value = null; emit("checking", false); }
    else error.value = (e as Error).message;
  } finally { if (sequence === ticket) loading.value = false; }
}
function refresh() {
  clearTimeout(timer);
  timer = setTimeout(() => void load(), 350);
}
watch(() => props.runId, () => {
  loading.value = true;
  data.value = null;
  error.value = selected.value = ask.value = sending.value = "";
  emit("checking", false);
  void load();
}, { immediate: true });
watch(() => props.busy, refresh);
const off = onServerEvent(e => {
  if (e.type === "run" && [props.runId, data.value?.active, data.value?.waitingRun].includes(e.runId) || e.type === "ask" && wait.value?.approval) refresh();
});
const resync = onServerResync(refresh);
onBeforeUnmount(() => { ++sequence; off(); resync(); clearTimeout(timer); emit("checking", false); });

async function act(action: "check" | "repair" | "resume") {
  if (sending.value) return;
  const id = props.runId;
  error.value = "";
  sending.value = action;
  try {
    const request = { action, ...(!wait.value && selected.value && { spaces: [selected.value] }) };
    const result = await post<{ text: string }>(`/api/coding/runs/${encodeURIComponent(id)}/environment`, request);
    if (props.runId !== id) return;
    toast(result.text, "ok");
    await load();
    emit("changed");
  } catch (e) { if (props.runId === id) error.value = (e as Error).message; }
  finally { if (props.runId === id) sending.value = ""; }
}
</script>

<template>
  <Skeleton v-if="loading" :rows="1" />
  <section v-else-if="data && (data.canCheck || wait || data.active || data.check || data.environments.length) || error" class="environment" aria-label="编码环境">
    <div v-if="data" class="row wrap env-head">
      <span class="state" :class="{ waiting: wait, failed: !wait && !data.active && data.check && !data.check.passed, live: !wait && data.active }" role="status">{{ summary }}</span>
      <span v-if="data.environments.length > 1" class="muted small">{{ data.environments.length }} 个仓库</span>
      <div class="spacer" />
      <template v-if="wait && !wait.requestedAt">
        <button v-if="owner && wait.approval" class="btn primary sm" @click="ask = wait.approval">处理安装申请</button>
        <template v-else-if="!wait.approval">
          <button class="btn sm" :disabled="!!sending" @click="act('repair')">重新准备后继续</button>
          <button class="btn primary sm" :disabled="!!sending" @click="act('resume')">从原步骤继续</button>
        </template>
      </template>
      <template v-else-if="data.canCheck">
        <UiSelect v-if="data.checkable.length > 1" v-model="selected" :options="repositories" size="sm" width="auto" aria-label="要重查的仓库" />
        <button class="btn ghost sm" :disabled="!!sending" @click="act('repair')">重新准备并检查</button>
        <button class="btn sm" :disabled="!!sending" @click="act('check')">重新检查</button>
      </template>
    </div>
    <p v-if="wait" class="small reason">{{ spaceName(wait.space) }} · {{ wait.message }}
      <span v-if="wait.retryAt && !wait.requestedAt">将于 {{ fmt(wait.retryAt, { hour: "2-digit", minute: "2-digit", second: "2-digit" }) }} 重试。</span>
    </p>
    <div v-if="data?.check?.results?.length && !data.active" class="row wrap small results">
      <span v-for="r in data.check.results" :key="r.space">{{ spaceName(r.space) }} · <code>{{ r.head.slice(0, 8) }}</code> · {{ r.passed ? "通过" : "未通过" }}</span>
    </div>
    <p v-if="data?.check?.error && !data.active" class="err small">{{ data.check.error }}</p>
    <details v-if="data?.environments.length" class="small">
      <summary>工具版本与安装依据</summary>
      <div v-for="repo in data.environments" :key="repo.space" class="repo">
        <div class="row wrap"><strong>{{ spaceName(repo.space) }}</strong><span class="muted">{{ titles[repo.status] }}</span>
          <span v-for="tool in repo.tools" :key="tool.need.name" class="badge">{{ tool.need.name }} {{ tool.version }} · {{ tool.source === "path" ? "当前环境" : tool.source === "plugin" ? "插件" : tool.source }}</span>
        </div>
        <div v-if="repo.command" class="row cmd"><span class="muted">{{ repo.origin ? origins[repo.origin] : "准备命令" }}</span><MonoLine :text="repo.command" /></div>
        <div v-if="repo.evidence?.length" class="muted">依据 {{ repo.evidence.join("、") }}</div>
      </div>
    </details>
    <div v-if="error" class="row wrap small err" role="alert">{{ error }} <button class="btn sm" @click="load">刷新</button></div>
    <EnvironmentApproval v-if="ask" :id="ask" @close="ask = ''" @answered="ask = ''; refresh()" />
  </section>
</template>

<style scoped>
.environment { margin: 12px 0; padding: 10px 13px; border: 1px solid var(--line); border-radius: 10px; overflow-wrap: anywhere; }
.env-head { gap: 6px; }
.state { display: inline-flex; align-items: center; gap: 7px; font-weight: 600; font-size: 13px; }
.state::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: var(--ok); }
.state.waiting::before { background: var(--warn); }
.state.failed::before { background: var(--danger); }
.state.live::before { background: var(--accent); }
.spacer { flex: 1; }
.results, details, .reason { margin: 6px 0 0; }
summary { color: var(--muted); cursor: pointer; }
.repo { display: grid; gap: 5px; padding: 9px 0 2px; border-top: 1px solid var(--line); margin-top: 8px; }
.cmd { min-width: 0; }
.cmd > span { flex-shrink: 0; }
@media (max-width: 600px) {
  .spacer { flex-basis: 100%; }
  .env-head { gap: 4px; }
}
</style>
