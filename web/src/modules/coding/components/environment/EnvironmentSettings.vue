<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { del, get, onServerEvent, onServerResync } from "../../../../api";
import { confirmDialog } from "../../../../lib/dialog";
import { fmtTime, relTime, toast } from "../../../../store";
import Skeleton from "../../../../ui/Skeleton.vue";
import MonoLine from "../../../../ui/MonoLine.vue";
import SetCard from "../../../settings/components/SetCard.vue";
import EnvironmentApproval from "./EnvironmentApproval.vue";

type Wait = { id: string; title: string; space: string; person: string; message: string; since: string; retryAt?: string; ask?: string };
type Tool = { name: string; spec: string; version: string; source: "osdk" | "npm" | "plugin"; available: boolean; used?: string };
type Decision = { id: string; scope: "once" | "repository" | "all" | "deny"; label: string; space: string; person: string; at: string };
type Overview = { waiting: Wait[]; osdk: boolean; tools: Tool[]; cached: number; providers: string[]; decisions: Decision[] };
const data = ref<Overview | null>(null), error = ref(""), updating = ref(false), ask = ref(""), busy = ref("");
const grantError = ref<{ id: string; message: string } | null>(null);
const scopes = { once: "只允许这次", repository: "这个仓库", all: "所有仓库", deny: "已拒绝" };
let ticket = 0, timer: ReturnType<typeof setTimeout> | undefined;
async function load() {
  const mine = ++ticket;
  updating.value = true;
  try {
    const current = await get<Overview>("/api/coding/environment");
    if (mine !== ticket) return;
    data.value = current;
    error.value = "";
  } catch (e) { if (mine === ticket) error.value = (e as Error).message; }
  finally { if (mine === ticket) updating.value = false; }
}
function refresh() {
  clearTimeout(timer);
  timer = setTimeout(() => void load(), 400);
}
const off = onServerEvent(event => {
  if (event.type === "ask" || event.type === "run" && data.value?.waiting.some(row => row.id === event.runId)) refresh();
});
const resync = onServerResync(refresh);
onMounted(load);
onBeforeUnmount(() => { ++ticket; off(); resync(); clearTimeout(timer); });
const tools = computed(() => {
  const groups = new Map<string, Tool[]>();
  for (const item of data.value?.tools ?? []) {
    const key = item.source === "osdk" ? item.name : item.spec;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return [...groups].map(([key, rows]) => ({ key, name: rows[0].name, source: rows[0].source, rows }));
});
const filter = ref("");
const visible = computed(() => data.value?.decisions.filter(row =>
  [row.label, row.space, row.person, scopes[row.scope]].join(" ").toLowerCase().includes(filter.value.trim().toLowerCase())) ?? []);
async function revoke(row: Decision) {
  if (busy.value || !await confirmDialog("撤回这条安装决定？", {
    message: `${row.label}。下次需要授权时会重新询问。已安装的文件会保留，正在运行的命令不受影响。`, okText: "撤回决定", danger: true,
  })) return;
  busy.value = row.id;
  grantError.value = null;
  try {
    await del(`/api/coding/environment/decisions/${encodeURIComponent(row.id)}`);
    toast("已撤回安装决定", "ok");
    await load();
  } catch (e) { grantError.value = { id: row.id, message: (e as Error).message }; }
  finally { busy.value = ""; }
}
</script>

<template>
  <div class="stack">
    <div v-if="error" class="err row wrap" role="alert">{{ error }}<button class="btn sm" @click="load">重试</button></div>
    <Skeleton v-if="!data && updating" :rows="6" />
    <template v-if="data">
      <SetCard id="set-code-waiting" title="等待处理">
        <template #aside><button class="btn ghost sm" :disabled="updating" @click="load">{{ updating ? "刷新中" : "刷新" }}</button></template>
        <template #help>批准安装后，交办会自动从等待的步骤继续。手动处理的问题可以回到原交办继续。</template>
        <div class="set-pad">
          <div v-for="row in data.waiting" :key="row.id" class="entry">
            <div class="main">
              <router-link :to="'/code/' + row.id" class="name">{{ row.title }}</router-link>
              <div class="meta">{{ row.person }} · {{ row.space }} · {{ relTime(row.since) }}</div>
              <div class="reason">{{ row.message }}</div>
            </div>
            <button v-if="row.ask" class="btn sm primary" @click="ask = row.ask">处理申请</button>
            <router-link v-else class="btn sm" :to="'/code/' + row.id">查看交办</router-link>
          </div>
          <div v-if="!data.waiting.length" class="muted small">目前没有交办在等环境恢复。</div>
        </div>
      </SetCard>

      <SetCard id="set-code-versions" title="工具和缓存">
        <template #help>交办按仓库选版本。这里列出 osdk 已安装的 SDK 和 omem 缓存的专用工具。</template>
        <div class="set-pad">
          <div v-if="!data.osdk" class="warn small">本机暂时查不到 osdk，SDK 列表可能不完整。</div>
          <div v-for="group in tools" :key="group.key" class="entry tool">
            <div class="main">
              <div class="row wrap"><strong class="name">{{ group.name }}</strong><span class="muted small">{{ group.source === "plugin" ? "私有插件" : group.source }}</span></div>
              <MonoLine v-if="group.source !== 'osdk'" class="small muted" :text="group.key" />
            </div>
            <div class="versions">
              <span v-for="tool in group.rows" :key="tool.spec" class="version mono" :class="{ missing: !tool.available }" :title="tool.used ? '最近核对 ' + fmtTime(tool.used) : ''">{{ tool.version }}{{ tool.available ? "" : " · 不可用" }}</span>
            </div>
          </div>
          <p v-if="!tools.length" class="muted small">尚未检测到受管工具。首次交办时会按项目要求核对。</p>
          <div class="cache muted small">已缓存 {{ data.cached }} 份项目安装说明。项目依据变更后会重新识别。</div>
          <div v-if="data.providers.length" class="muted small">私有安装器 · {{ data.providers.join("、") }}</div>
        </div>
      </SetCard>

      <SetCard id="set-code-decisions" title="安装决定">
        <template #help>工具来源、版本要求和安装动作相同时才会使用之前的决定。撤回后可重新申请。</template>
        <div class="set-pad">
          <input v-if="data.decisions.length > 6" v-model="filter" class="input filter" aria-label="搜索安装决定" placeholder="搜索工具、仓库或申请人" />
          <div v-for="row in visible" :key="row.id" class="entry">
            <div class="main">
              <div class="name">{{ row.label }}</div>
              <div class="meta">{{ row.person }} · {{ row.space }} · {{ fmtTime(row.at) }}</div>
              <div v-if="grantError?.id === row.id" class="err small" role="alert">{{ grantError.message }}</div>
            </div>
            <div class="row">
              <span class="scope small" :class="{ allowed: row.scope !== 'deny' }">{{ scopes[row.scope] }}</span>
              <button class="btn sm ghost" :disabled="!!busy" @click="revoke(row)">撤回</button>
            </div>
          </div>
          <div v-if="!visible.length" class="muted small">{{ filter ? "没有匹配的安装决定。" : "处理过的工具申请会列在这里。" }}</div>
        </div>
      </SetCard>
    </template>
    <EnvironmentApproval v-if="ask" :id="ask" @close="ask = ''" @answered="ask = ''; refresh()" />
  </div>
</template>

<style scoped>
.entry { display: flex; align-items: center; gap: 12px; padding: 12px 0; }
.entry + .entry { border-top: 1px solid var(--line); }
.entry:first-child { padding-top: 0; }
.entry:last-child { padding-bottom: 0; }
.main { min-width: 0; flex: 1; overflow-wrap: anywhere; }
.name { font-size: 14px; font-weight: 550; }
.meta, .reason { font-size: 13px; line-height: 1.55; margin-top: 4px; }
.meta { color: var(--muted); }
.scope { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
.scope::before { content: ""; border-radius: 50%; background: var(--muted); width: 7px; height: 7px; }
.allowed::before { background: var(--ok); }
.versions { display: flex; flex-wrap: wrap; gap: 6px; justify-content: flex-end; max-width: 62%; }
.version { border: 1px solid var(--line); padding: 2px 7px; border-radius: 6px; font-size: 12px; }
.missing, .warn { color: var(--warn); }
.filter { max-width: 100%; width: 100%; }
.cache { border-top: 1px solid var(--line); padding-top: 12px; line-height: 1.65; }
@media (max-width: 650px) {
  .entry:not(.tool) { align-items: flex-start; flex-direction: column; gap: 8px; }
  .main { width: 100%; }
  .versions { max-width: 55%; }
}
</style>
