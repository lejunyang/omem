<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { get, post, put } from "../../../api";
import { hasCap } from "../../../lib/caps";
import { canDigestSpace } from "../lib/digest-access";
import Skeleton from "../../../ui/Skeleton.vue";
import Icon from "../../../ui/Icon.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import { state, toast } from "../../../store";

/**
 * Backlog digestion of one space: jobs that go through stored material in batches — triage
 * (levels from titles and heads) and digest (read in full, into pages, notes and memories).
 */
type Job = { id: string; spaceId: string; mode: "triage" | "digest"; status: string; mine?: boolean; total: number; left: number; inflight: number; runId: string | null; label: string; body: { agent?: string; goal?: string; parallel?: number; batch?: number } };

const props = defineProps<{ space: string }>();
const emit = defineEmits<{ close: [] }>();

const space = props.space;
const user = state.me?.id;
let active = true;
const current = () => active && user === state.me?.id && space === props.space && space === state.space && canDigestSpace(space);
const closeButton = ref<HTMLButtonElement>();
const previous = document.activeElement;
onBeforeUnmount(() => {
  active = false;
  if (previous instanceof HTMLElement) previous.focus();
});

const jobs = ref<Job[]>([]);
const loading = ref(true);
const error = ref("");
const busy = ref(false);
type Options = { canDigest: boolean; canTriage: boolean };
const options = ref<Options>();
const modeOptions = computed(() => [
  { value: "triage" as const, label: "分级", title: "按标题和开头给每份定关注程度，快" },
  { value: "digest" as const, label: "精读整理", title: "读全文，提炼成知识页、案例页、标注和记忆；跳过仅检索和忽略的" },
].filter(o => (o.value === "triage" ? options.value?.canTriage : options.value?.canDigest) === true));
const kindOptions = [{ value: "", label: "全部类型" }, { value: "doc", label: "文档" }, { value: "chat", label: "聊天" }, { value: "meeting", label: "妙记" }, { value: "web", label: "网页" }];
const form = ref({ mode: "triage" as "triage" | "digest", title: "", goal: "", agent: "", kind: "", titleContains: "", wikiPath: "", parallel: 2, batch: "" });
const agents = ref<{ value: string; label: string }[]>([{ value: "", label: "不指定" }]);
const showAgents = computed(() => options.value?.canDigest && (state.me?.role === "owner" || !!state.me?.caps && hasCap("agents.view")));
async function load() {
  if (!current()) return;
  loading.value = true;
  error.value = "";
  options.value = undefined;
  try {
    const [modes, list] = await Promise.all([
      get<Options>(`/api/digest-jobs/options?space=${encodeURIComponent(space)}`),
      get<Job[]>("/api/digest-jobs?all=1"),
    ]);
    if (!current()) return;
    jobs.value = list.filter(j => j.spaceId === space);
    options.value = modes;
    if (modeOptions.value.length && !modeOptions.value.some(o => o.value === form.value.mode)) form.value.mode = modeOptions.value[0].value;
  } catch (e) {
    if (current()) error.value = (e as Error).message;
  } finally {
    if (current()) loading.value = false;
  }
}
onMounted(async () => {
  closeButton.value?.focus();
  await load();
  if (current() && showAgents.value) {
    const specs = await get<{ name: string }[]>("/api/agents").catch(() => []);
    if (current()) agents.value.push(...specs.map(s => ({ value: s.name, label: s.name })));
  }
});
const filter = computed(() => ({ kind: form.value.kind || undefined, title_contains: form.value.titleContains.trim() || undefined, wiki_path_contains: form.value.wikiPath.trim() || undefined }));
const matched = ref<number | null>(null);
const previewing = ref(false);
const request = computed(() => ({ space, mode: form.value.mode, filter: filter.value, goal: form.value.goal.trim() || undefined }));
const allowed = () => current() && !loading.value && !busy.value && modeOptions.value.some(o => o.value === form.value.mode);
watch(request, () => { matched.value = null; previewing.value = false; }, { flush: "sync" });
async function preview() {
  if (!allowed() || previewing.value) return;
  const body = request.value;
  const valid = () => current() && request.value === body;
  previewing.value = true;
  matched.value = null;
  try {
    const result = await post<{ matched: number }>("/api/digest-jobs/preview", body);
    if (valid()) matched.value = result.matched;
  } catch (e) {
    if (valid()) toast((e as Error).message, "error");
  } finally {
    if (valid()) previewing.value = false;
  }
}
async function change(send: () => Promise<unknown>, success?: string) {
  if (!current() || loading.value || busy.value) return;
  busy.value = true;
  try {
    await send();
    if (!current()) return;
    if (success) toast(success, "ok");
    matched.value = null;
    await load();
  } catch (e) {
    if (current()) toast((e as Error).message, "error");
  } finally {
    if (current()) busy.value = false;
  }
}
function start() {
  if (!allowed()) return;
  const f = form.value;
  const batch = Number(f.batch);
  void change(() => post("/api/digest-jobs", {
    ...request.value, title: f.title.trim() || undefined, goal: f.goal.trim(),
    agent: f.mode === "digest" && showAgents.value ? f.agent || undefined : undefined,
    parallel: clampParallel(f.parallel), batch: f.batch !== "" && batch >= 1 ? Math.min(300, Math.round(batch)) : undefined,
  }), "已开始，后台一批一批地做");
}
function control(j: Job, action: "pause" | "resume" | "stop") {
  if (jobs.value.includes(j)) void change(() => post(`/api/digest-jobs/${encodeURIComponent(j.id)}/${action}`));
}
const clampParallel = (n: number) => Math.max(1, Math.min(16, Math.round(Number(n) || 1)));
function setParallel(j: Job, raw: string) {
  if (jobs.value.includes(j)) void change(() => put(`/api/digest-jobs/${encodeURIComponent(j.id)}`, { parallel: clampParallel(Number(raw)) }));
}
const STATUS: Record<string, string> = { active: "进行中", paused: "已暂停", stopped: "已停止", done: "已完成" };
const spaceName = computed(() => state.spaces.find((s) => s.id === props.space)?.name ?? props.space);
</script>

<template>
  <Teleport to="body">
  <div class="modal-overlay" @mousedown.self="emit('close')">
    <div class="modal stack digest" role="dialog" aria-modal="true" aria-label="整理存量材料" @keydown.esc="emit('close')">
      <div class="row"><strong>整理存量材料 · {{ spaceName }}</strong><span class="spacer" /><button ref="closeButton" class="btn ghost sm icon" aria-label="关闭" @click="emit('close')"><Icon name="x" /></button></div>
      <p class="muted small">已入库的材料会在后台分批处理。分级按标题和开头判断关注程度，精读整理会读全文，跳过仅检索和忽略的材料。</p>

      <Skeleton v-if="loading" :rows="4" />
      <p v-else-if="error" role="alert">{{ error }} <button class="btn sm" @click="load">重试</button></p>
      <ul v-else-if="jobs.length" class="jobs" :inert="busy || undefined">
        <li v-for="j in jobs" :key="j.id">
          <div class="grow">
            <div class="ellipsis">{{ j.mode === "triage" ? "分级" : "精读整理" }} · {{ j.label }}<template v-if="j.mine === false"> · 成员发起</template></div>
            <div class="muted small">{{ STATUS[j.status] ?? j.status }} · {{ j.total - j.left }} / {{ j.total }}<template v-if="j.inflight"> · {{ j.inflight }} 批进行中</template><template v-if="j.body.agent"> · 经验写给 {{ j.body.agent }}</template><template v-if="j.runId"> · <router-link :to="`/runs/${j.runId}`">当前批次</router-link></template></div>
          </div>
          <label v-if="j.mine !== false && (j.status === 'active' || j.status === 'paused')" class="pace small muted">同时<input class="input sm num" type="number" inputmode="numeric" min="1" max="16" :value="j.body.parallel ?? 1" aria-label="同时跑几批" @change="setParallel(j, ($event.target as HTMLInputElement).value)" />批</label>
          <button v-if="j.status === 'active'" class="btn ghost sm" @click="control(j, 'pause')">暂停</button>
          <button v-if="j.mine !== false && (j.status === 'paused' || j.status === 'stopped')" class="btn ghost sm" @click="control(j, 'resume')">继续</button>
          <button v-if="j.status === 'active' || j.status === 'paused'" class="btn ghost sm danger" @click="control(j, 'stop')">停止</button>
        </li>
      </ul>

      <p v-if="options && !modeOptions.length" class="muted small">当前空间没有可用的整理方式：整理要在这个空间同时有「整理已有材料」「看材料」和角色里的「写记忆和事项」，分级还要「改材料」。请联系主人调整。</p>
      <template v-if="modeOptions.length">
        <div class="section-title">新的整理</div>
        <UiSegmented v-model="form.mode" size="sm" aria-label="整理方式" :options="modeOptions" />
        <div class="grid">
          <label class="field"><span>标题包含</span><input v-model="form.titleContains" class="input sm" placeholder="如“值班”“Oncall”" /></label>
          <label class="field"><span>知识库或目录包含</span><input v-model="form.wikiPath" class="input sm" placeholder="如“技术方案”" /></label>
          <div class="field"><span>类型</span><UiSelect v-model="form.kind" size="sm" :options="kindOptions" aria-label="类型" /></div>
          <label class="field"><span>同时跑几批</span><input v-model.number="form.parallel" class="input sm" type="number" inputmode="numeric" min="1" max="16" /></label>
          <label class="field"><span>每批最多几份</span><input v-model="form.batch" class="input sm" type="number" inputmode="numeric" min="1" max="300" :placeholder="form.mode === 'triage' ? '默认 150' : '默认 40，约 15 万字'" /></label>
          <div v-if="form.mode === 'digest' && showAgents" class="field"><span>经验写给哪个 Agent</span><UiSelect v-model="form.agent" size="sm" :options="agents" aria-label="经验写给哪个 Agent" /></div>
        </div>
        <label class="field"><span>这批是什么（可选）</span><input v-model="form.title" class="input sm" placeholder="如“值班群回溯”" /></label>
        <label class="field"><span>想得到什么</span><textarea v-model="form.goal" class="textarea" rows="3" placeholder="如：整理成值班排查手册，每类问题怎么判断、找谁、怎么处理；闲聊和机器人通知不用管" /></label>
        <div class="row wrap gap">
          <button class="btn ghost sm" :disabled="previewing || busy" @click="preview">{{ previewing ? "正在统计…" : "看看圈中多少份" }}</button>
          <span v-if="matched !== null" class="muted small">{{ matched }} 份</span>
          <span class="spacer" />
          <button class="btn primary sm" :disabled="busy || previewing" @click="start">开始</button>
        </div>
      </template>
    </div>
  </div>
  </Teleport>
</template>

<style scoped>
.modal-overlay {
  position: fixed;
  inset: 0;
  background: rgba(10, 12, 16, 0.35);
  z-index: 55;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding: 8vh 0 16px;
  overflow-y: auto;
}
.modal {
  background: var(--panel);
  border-radius: 14px;
  border: 1px solid var(--line);
  box-shadow: var(--shadow-lg);
  padding: 18px;
}
.digest {
  width: min(640px, calc(100vw - 32px));
}
.jobs {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 6px;
}
.digest strong, .jobs .grow { overflow-wrap: anywhere; }
.jobs li {
  flex-wrap: wrap;
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.grow {
  flex: 1;
  min-width: min(180px, 100%);
}
.pace {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}
.num {
  width: 56px;
}
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 8px;
}
.gap {
  gap: 8px;
}
</style>
