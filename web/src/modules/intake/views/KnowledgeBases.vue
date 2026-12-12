<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { get, post } from "../../../api";
import Icon from "../../../ui/Icon.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import VirtualList from "../../../ui/VirtualList.vue";
import { confirmDialog } from "../../../lib/dialog";
import { fmtTime, loadSpaces, relTime, state, toast } from "../../../store";

/**
 * Feishu knowledge bases the owner can see (src/adapters/channels/lark/docs/lark-knowledge.ts): what the scout proposes
 * for each (a space, a new space, ignore, later), the owner's decision, and the nightly reading.
 */
type Status = "new" | "proposed" | "later" | "mapped" | "ignored";
type Priority = "high" | "normal" | "low";
type Level = "focus" | "normal" | "reference";
type NewSpace = { id: string; name: string; kind: "project" | "topic" | "learning"; description: string };
type Proposal = { action: "map" | "create" | "ignore" | "later"; space?: string; newSpace?: NewSpace; priority: Priority; level: Level; reason: string; at: string };
type Kb = {
  id: string;
  name: string;
  description: string;
  spaceType: string | null;
  goneAt: string | null;
  sample: { roots: { title: string; children?: string[] }[]; rootCount: number; more: boolean; error?: string } | null;
  status: Status;
  targetSpace: string | null;
  priority: Priority;
  level: Level;
  dailyShare: number | null;
  proposal: Proposal | null;
  decidedBy: string | null;
  paused: boolean;
  /** Its documents that sit in another space (文档里的链接跟着读进了别的空间、最近打开的留在个人空间); kept: put there by hand. */
  strays: { away: number; kept: number; spaces: Record<string, number> } | null;
  progress: {
    nodes: number; captured: number; read: number; known: number; skipped: number; failed: number; lastReadAt: string | null;
    /** Read and waiting to be handed to understanding. */
    pending: number;
    /** Pages still unread after a failure; `queued` of them are in the queue again. */
    missing: { total: number; queued: number; retryable: number; kinds: Record<string, number> } | null;
    crawl: { status: string; queued: number; halted?: string } | null;
  };
};
type Report = { at: string; found?: number; added?: number; gone?: number; walked?: number; errors?: string[]; skipped?: string; read?: number; budget?: number };
type Overview = {
  counts: Record<Status | "gone", number>;
  discovery: { running: boolean; last: Report | null };
  reading: { running: boolean; last: Report | null; day: number; hold: { until: string; reason: string } | null };
  digest: { pending: number; budget: number; last: { at: string; handed: number; left: number; waiting: string[] } | null };
  missing: { total: number; queued: number; retryable: number };
  settings: { direction: string; autoApply: "off" | "safe" | "all"; dailyDocs: number; readMode?: "nightly" | "steady"; steady?: { minutes: number; docs: number } };
  kbs: Kb[];
};
type Failures = {
  total: number;
  kinds: { kind: string; label: string; count: number; retry: boolean }[];
  rows: { url: string; title: string; kind: string; error: string; tries: number; at: string; queued: boolean }[];
};

const STATUS: Record<Status, string> = { new: "还没判断", proposed: "待确认", later: "先放着", mapped: "已归入", ignored: "不读" };
const PRIORITY: Record<Priority, string> = { high: "高", normal: "中", low: "低" };
const LEVEL: Record<Level, string> = { focus: "重点关注", normal: "一般关注", reference: "仅检索" };
const TYPE: Record<string, string> = { team: "团队", person: "个人", my_library: "个人文档库" };
const priorityOptions = (["high", "normal", "low"] as Priority[]).map((v) => ({ value: v, label: `优先级 ${PRIORITY[v]}` }));
const levelOptions = (["focus", "normal", "reference"] as Level[]).map((v) => ({ value: v, label: LEVEL[v] }));
const kindOptions = [{ value: "topic", label: "领域" }, { value: "project", label: "项目" }, { value: "learning", label: "学习" }];

const data = ref<Overview | null>(null);
const loading = ref(true);
const filter = ref<Status | "gone" | "all">("all");
const busy = ref<string | null>(null);

async function load() {
  try {
    data.value = await get<Overview>("/api/lark/kb");
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    loading.value = false;
  }
}
let firstLoad = true;
watch(data, (d) => {
  if (!d || !firstLoad) return;
  firstLoad = false;
  filter.value = d.counts.proposed ? "proposed" : d.counts.mapped ? "mapped" : "all";
});

// While discovery or reading runs in the background, look again every few seconds.
let timer: ReturnType<typeof setInterval> | null = null;
watch(
  () => !!(data.value?.discovery.running || data.value?.reading.running),
  (running) => {
    if (running && !timer) timer = setInterval(load, 5000);
    if (!running && timer) (clearInterval(timer), (timer = null));
  },
);
onMounted(load);
onBeforeUnmount(() => timer && clearInterval(timer));

// Search: every word must appear in the name, description, catalog titles, target space or the suggestion.
const query = ref("");
const terms = computed(() => query.value.trim().toLowerCase().split(/\s+/).filter(Boolean));
function haystack(k: Kb) {
  const p = k.proposal;
  return [
    k.name,
    k.description,
    ...(k.sample?.roots ?? []).flatMap((r) => [r.title, ...(r.children ?? [])]),
    spaceName(k.targetSpace),
    p ? `${proposalText(p)} ${p.newSpace?.name ?? ""} ${p.reason}` : "",
  ].join("\n").toLowerCase();
}
const matched = computed(() => {
  const list = data.value?.kbs ?? [];
  if (!terms.value.length) return list;
  return list.filter((k) => {
    const h = haystack(k);
    return terms.value.every((t) => h.includes(t));
  });
});
// Counts follow the search, so the tabs say where the matches are.
const counts = computed(() => {
  if (!terms.value.length) return data.value?.counts;
  const c: Partial<Record<Status | "gone", number>> = {};
  for (const k of matched.value) {
    const key = k.goneAt ? "gone" : k.status;
    c[key] = (c[key] ?? 0) + 1;
  }
  return c;
});

const filterOptions = computed(() => {
  const c = counts.value;
  const n = (k: Status | "gone") => (c?.[k] ? ` ${c[k]}` : "");
  return [
    { value: "proposed" as const, label: `待确认${n("proposed")}` },
    { value: "mapped" as const, label: `已归入${n("mapped")}` },
    { value: "new" as const, label: `还没判断${n("new")}` },
    { value: "later" as const, label: `先放着${n("later")}` },
    { value: "ignored" as const, label: `不读${n("ignored")}` },
    { value: "gone" as const, label: `已看不到${n("gone")}` },
    { value: "all" as const, label: "全部" },
  ];
});
const shown = computed(() => {
  const list = matched.value;
  if (filter.value === "all") return list.filter((k) => !k.goneAt);
  if (filter.value === "gone") return list.filter((k) => !!k.goneAt);
  return list.filter((k) => !k.goneAt && k.status === filter.value);
});

const spaceOptions = computed(() => state.spaces.filter((s) => s.kind !== "repo" && s.kind !== "worktree").map((s) => ({ value: s.id, label: s.name })));
const spaceName = (id: string | null | undefined) => (id ? (state.spaces.find((s) => s.id === id)?.name ?? id) : "");

function proposalText(p: Proposal) {
  if (p.action === "create") return `新建空间「${p.newSpace?.name}」`;
  if (p.action === "map") return `归入「${spaceName(p.space)}」`;
  return p.action === "ignore" ? "不读" : "先放着";
}
const sampleText = (k: Kb) => {
  const s = k.sample;
  if (!s) return "还没看过目录";
  if (s.error) return `目录读不了：${s.error}`;
  if (!s.roots.length) return "目录是空的";
  return `${s.roots.slice(0, 8).map((r) => r.title || "（未命名）").join("、")}${s.rootCount > 8 || s.more ? ` 等 ${s.rootCount}${s.more ? "+" : ""} 项` : ""}`;
};

async function act(k: Kb, body: Record<string, unknown>, done?: string) {
  busy.value = k.id;
  try {
    const r = await post<{ error?: string | null }>(`/api/lark/kb/${encodeURIComponent(k.id)}`, body);
    if (body.action === "create" || (body.action === "accept" && k.proposal?.action === "create")) await loadSpaces();
    toast(r?.error ? `已处理，目录暂时没读到：${r.error}（下一批读取时会再试）` : (done ?? "已处理"), r?.error ? "error" : "ok");
    editing.value = null;
    await load();
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = null;
  }
}
async function ignore(k: Kb) {
  if (k.status === "mapped" && !(await confirmDialog("不再读这个知识库？", { message: `《${k.name}》已经读进来的文档留在空间里；之后不再读新的。可以在“不读”里恢复。`, okText: "不读", danger: true }))) return;
  await act(k, { action: "ignore" }, "不再读这个知识库");
}

// Documents of a filed knowledge base that sit in another space: bring them to its space.
const strayTotal = computed(() => (data.value?.kbs ?? []).reduce((n, k) => n + (k.status === "mapped" && !k.goneAt ? (k.strays?.away ?? 0) : 0), 0));
const strayText = (k: Kb) => Object.entries(k.strays?.spaces ?? {}).sort((a, b) => b[1] - a[1]).map(([s, n]) => `${spaceName(s)} ${n}`).join("、");
type Rehome = { moved: number; merged: number; kept: number; failed: { title: string; error: string }[] };
async function rehome(k?: Kb) {
  const key = k?.id ?? "*";
  busy.value = key;
  try {
    const q = k ? `?kb=${encodeURIComponent(k.id)}` : "";
    const plan = await get<Rehome>(`/api/lark/kb-home${q}`);
    if (!plan.moved && !plan.merged) return toast("没有要收回的文档", "ok");
    const what = k ? `《${k.name}》` : "已归入空间的知识库";
    const ok = await confirmDialog(`把 ${plan.moved + plan.merged} 篇文档收回到知识库所在的空间？`, {
      message: `${what}有 ${plan.moved} 篇在别的空间，会移过去${plan.merged ? `；另有 ${plan.merged} 篇在目标空间已有同一篇，会并成一份` : ""}。材料的 id、标注和引用都不变，别的空间的页面照常能引用它们。${plan.kept ? `你手动放在别处的 ${plan.kept} 篇不动。` : ""}`,
      okText: "收回",
    });
    if (!ok) return;
    const r = await post<Rehome>("/api/lark/kb-home", k ? { kb: k.id } : {});
    toast(`移动 ${r.moved} 篇，合并 ${r.merged} 篇${r.failed.length ? `，${r.failed.length} 篇没成（${r.failed[0].error}）` : ""}`, r.failed.length ? "error" : "ok");
    await load();
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = null;
  }
}

// Changing the target: an existing space or a new one, with priority and initial level.
const editing = ref<string | null>(null);
const edit = reactive({ mode: "map" as "map" | "create", space: "", priority: "normal" as Priority, level: "normal" as Level, id: "", name: "", kind: "topic" as NewSpace["kind"], description: "" });
function startEdit(k: Kb) {
  const p = k.proposal;
  Object.assign(edit, {
    mode: p?.action === "create" && k.status !== "mapped" ? "create" : "map",
    space: k.targetSpace ?? (p?.action === "map" ? p.space : "") ?? "",
    priority: k.status === "mapped" ? k.priority : (p?.priority ?? "normal"),
    level: k.status === "mapped" ? k.level : (p?.level ?? "normal"),
    id: p?.newSpace?.id ?? "",
    name: p?.newSpace?.name ?? k.name,
    kind: p?.newSpace?.kind ?? "topic",
    description: p?.newSpace?.description ?? k.description,
  });
  editing.value = k.id;
}
function saveEdit(k: Kb) {
  if (edit.mode === "map") {
    if (!edit.space) return toast("选一个空间", "error");
    return act(k, { action: "map", space: edit.space, priority: edit.priority, level: edit.level }, `已归入「${spaceName(edit.space)}」，${steady.value ? "接下来会读到它" : "夜里开始读"}`);
  }
  if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(edit.id.trim())) return toast("空间 id 用小写字母、数字和连字符，至少两个字符", "error");
  if (!edit.name.trim() || !edit.description.trim()) return toast("写上新空间的名称和一句说明", "error");
  return act(k, { action: "create", newSpace: { id: edit.id.trim(), name: edit.name.trim(), kind: edit.kind, description: edit.description.trim() }, priority: edit.priority, level: edit.level }, `已新建空间「${edit.name.trim()}」并归入`);
}
async function setShare(k: Kb, raw: string) {
  const v = raw.trim();
  const n = v === "" ? null : Math.max(0, Math.min(2000, Math.round(Number(v))));
  if (n !== null && !Number.isFinite(n)) return;
  await act(k, { action: "update", dailyShare: n }, n === null ? "按优先级分篇数" : steady.value ? `每天最多读 ${n} 篇` : `每晚固定读 ${n} 篇`);
}

/** Reading goes on all day, a few docs at a time (设置 → 采集 → 飞书知识库), not in one nightly batch. */
const steady = computed(() => data.value?.settings.readMode === "steady");

// Read and waiting: handed to understanding by the nightly task, or now.
async function digestNow(k?: Kb) {
  const n = k ? k.progress.pending : (data.value?.digest.pending ?? 0);
  if (!n) return;
  const ok = await confirmDialog(`把 ${n} 篇交给助理整理？`, {
    message: `${k ? `《${k.name}》读到` : "读到"}还没整理的 ${n} 篇现在就排队整理（按空间一轮最多 40 篇，一轮接一轮），会用到模型额度。不点的话每晚交 ${data.value?.digest.budget ?? 0} 篇。`,
    okText: "现在整理",
  });
  if (!ok) return;
  busy.value = k?.id ?? "digest";
  try {
    const r = await post<{ handed: number; left: number }>("/api/lark/kb/digest", k ? { kb: k.id } : {});
    toast(`交给整理 ${r.handed} 篇${r.left ? `，还有 ${r.left} 篇等着` : ""}`, "ok");
    await load();
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = null;
  }
}

// Pages that could not be read: why, and trying them again.
const failuresOf = ref<string | null>(null);
const failures = ref<Failures | null>(null);
async function toggleFailures(k: Kb) {
  if (failuresOf.value === k.id) return void (failuresOf.value = null);
  failuresOf.value = k.id;
  failures.value = null;
  try {
    failures.value = await get<Failures>(`/api/lark/kb/${encodeURIComponent(k.id)}/failures`);
  } catch (e) {
    toast((e as Error).message, "error");
    failuresOf.value = null;
  }
}
type Retried = { requeued: number; busy: string[]; errors: string[] };
async function retry(k: Kb | null, kinds?: string[]) {
  busy.value = k?.id ?? "retry";
  try {
    const r = await post<Retried>("/api/lark/kb/retry", { ...(k ? { kb: k.id } : {}), ...(kinds ? { kinds } : {}) });
    const later = r.busy.length ? `；${r.busy.length} 个知识库正在读，等这一批读完再点` : "";
    toast(r.requeued ? `${r.requeued} 个页面排到了队列最前，${steady.value ? "接下来" : "下一批"}先读它们${later}` : `没有可以重试的页面${later}`, r.errors.length ? "error" : "ok");
    await load();
    if (k && failuresOf.value === k.id) failures.value = await get<Failures>(`/api/lark/kb/${encodeURIComponent(k.id)}/failures`);
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = null;
  }
}
const missingText = (m: { total: number; queued: number }) => `没读到 ${m.total} 篇${m.queued ? `（${m.queued === m.total ? "都" : `${m.queued} 篇`}已重新排队）` : ""}`;
async function discover() {
  try {
    const r = await post<{ started: boolean }>("/api/lark/kb/discover");
    toast(r.started ? "开始发现：列出知识库，新出现的浅读一层目录，然后交给助理提建议" : "已经在发现了", "ok");
    await load();
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
async function readNow() {
  try {
    const r = await post<{ started: boolean }>("/api/lark/kb/read", {});
    toast(r.started ? "开始读一批，读到的先存着等整理" : "已经在读了", "ok");
    await load();
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
const lastDiscovery = computed(() => {
  const d = data.value?.discovery.last;
  if (!d) return "还没发现过";
  if (d.skipped) return `${relTime(d.at)}：${d.skipped}`;
  return `${relTime(d.at)}发现 ${d.found ?? 0} 个，新出现 ${d.added ?? 0}${d.gone ? `，看不到了 ${d.gone}` : ""}`;
});
const lastReading = computed(() => {
  const d = data.value;
  if (!d) return "";
  if (steady.value) return `全天持续读，每 ${d.settings.steady?.minutes ?? 5} 分钟 ${d.settings.steady?.docs ?? 1} 篇 · 最近 24 小时读了 ${d.reading.day} 篇`;
  const r = d.reading.last;
  if (!r) return "还没读过";
  if (r.skipped) return `${relTime(r.at)}：${r.skipped}`;
  return `${relTime(r.at)}读了 ${r.read ?? 0} 篇（每晚 ${d.settings.dailyDocs} 篇）`;
});
const digestText = computed(() => {
  const g = data.value?.digest;
  if (!g) return "";
  const pace = g.budget ? `每晚交 ${g.budget} 篇` : "只在你点的时候整理";
  return g.pending ? `读到还没整理的 ${g.pending} 篇，${pace}` : `没有等整理的（${pace}）`;
});
</script>

<template>
  <div class="page kb-page">
    <div class="page-head">
      <div class="grow">
        <router-link to="/sources" class="back small"><Icon name="left" :size="14" />材料</router-link>
        <h1>飞书知识库</h1>
        <p>你在飞书里能看到的知识库：助理提议放进哪个空间，按设置的节奏读进来，再交给整理；只读，不改动知识库。</p>
      </div>
      <div class="row wrap gap">
        <button class="btn sm" :disabled="data?.discovery.running" @click="discover"><Icon name="search" :size="14" />{{ data?.discovery.running ? "发现中…" : "立即发现" }}</button>
        <button class="btn sm" :disabled="data?.reading.running || !data?.counts.mapped" @click="readNow"><Icon name="play" :size="14" />{{ data?.reading.running ? "读取中…" : "现在读一批" }}</button>
      </div>
    </div>

    <Skeleton v-if="loading" variant="cards" :rows="4" />
    <template v-else-if="data">
      <div class="card pad stack status">
        <div class="facts small">
          <div class="fact"><span class="muted k">发现</span><span class="v">{{ lastDiscovery }}</span></div>
          <div class="fact">
            <span class="muted k">读取</span><span class="v">{{ lastReading }}</span>
            <router-link class="btn ghost sm" :to="{ path: '/settings', query: { card: 'lark-kb' } }"><Icon name="settings" :size="14" />读取和整理的设置</router-link>
          </div>
          <div v-if="data.reading.hold" class="fact"><span class="muted k" /><span class="v warn-text">读取停住了：{{ data.reading.hold.reason }}（{{ fmtTime(data.reading.hold.until) }} 再试）</span></div>
          <div class="fact">
            <span class="muted k">整理</span><span class="v">{{ digestText }}</span>
            <button v-if="data.digest.pending" class="btn sm" :disabled="busy === 'digest'" @click="digestNow()">现在整理</button>
          </div>
          <div v-if="data.missing.total" class="fact">
            <span class="muted k">没读到</span><span class="v">{{ data.missing.total }} 篇{{ data.missing.queued ? `，${data.missing.queued === data.missing.total ? "都" : `${data.missing.queued} 篇`}已重新排队` : "" }}；原因在各知识库的“没读到”里</span>
            <button v-if="data.missing.retryable" class="btn sm" :disabled="busy === 'retry'" @click="retry(null)">全部重试</button>
          </div>
        </div>
        <div v-if="strayTotal" class="row wrap gap small strays">
          <span>已归入空间的知识库里，有 {{ strayTotal }} 篇文档在别的空间（被别处的文档链接带进去的，或你最近打开后留在个人空间的）。</span>
          <button class="btn sm" :disabled="busy === '*'" @click="rehome()">全部收回</button>
        </div>
        <p v-for="(e, i) in data.discovery.last?.errors ?? []" :key="i" class="muted small">{{ e }}</p>
      </div>

      <div class="toolbar row wrap">
        <label class="search row">
          <Icon name="search" :size="15" />
          <input v-model="query" placeholder="搜索名称、说明、目录、空间" aria-label="搜索知识库" @keydown.esc="query = ''" />
          <button v-if="query" type="button" class="btn ghost sm icon" aria-label="清空" @click="query = ''"><Icon name="x" :size="13" /></button>
        </label>
        <div class="filters">
          <UiSegmented v-model="filter" size="sm" aria-label="按状态筛选" :options="filterOptions" />
        </div>
      </div>

      <div v-if="!data.kbs.length" class="empty">
        <Icon name="book" :size="32" />
        <h3>还没有发现过知识库</h3>
        <p>点“立即发现”列出你能看到的知识库（需要运行 omem 的电脑上 lark-cli 已登录）。</p>
      </div>
      <div v-else-if="!shown.length" class="empty small">
        <template v-if="terms.length">
          <p>{{ matched.length ? "这一类里没有匹配的知识库。" : "没有匹配的知识库。" }}</p>
          <button v-if="matched.length && filter !== 'all'" class="btn ghost sm" @click="filter = 'all'">在全部里看</button>
        </template>
        <p v-else>这一类没有知识库。</p>
      </div>
      <VirtualList v-else :items="shown" :item-key="(k) => k.id" :estimate="150">
        <template #default="{ item: k }">
          <article class="card pad kb" :class="{ gone: !!k.goneAt }">
            <div class="row wrap gap head">
              <strong class="title">《{{ k.name || "（无名称）" }}》</strong>
              <span v-if="k.spaceType" class="badge">{{ TYPE[k.spaceType] ?? k.spaceType }}</span>
              <span v-if="k.goneAt" class="badge danger">已看不到</span>
              <span v-else class="badge" :class="{ accent: k.status === 'proposed', ok: k.status === 'mapped' }">{{ STATUS[k.status] }}</span>
              <span v-if="k.paused" class="badge warn">已暂停</span>
            </div>
            <p v-if="k.description" class="muted small desc">{{ k.description }}</p>
            <p class="muted small sample">目录：{{ sampleText(k) }}</p>

            <div v-if="k.proposal && (k.status === 'proposed' || k.status === 'later' || k.status === 'new')" class="proposal small">
              <div><strong>建议：{{ proposalText(k.proposal) }}</strong><template v-if="k.proposal.action === 'map' || k.proposal.action === 'create'"> · 优先级{{ PRIORITY[k.proposal.priority] }} · 初始{{ LEVEL[k.proposal.level] }}</template><span v-if="k.proposal.reason" class="muted"> — {{ k.proposal.reason }}</span></div>
              <div v-if="k.proposal.newSpace" class="muted">新空间：{{ k.proposal.newSpace.id }} · {{ k.proposal.newSpace.description }}</div>
            </div>

            <div v-if="k.status === 'mapped' && !k.goneAt" class="mapped small">
              <div class="row wrap gap">
                <span>归入「{{ spaceName(k.targetSpace) }}」</span>
                <UiSelect :model-value="k.priority" size="sm" width="110px" aria-label="优先级" :options="priorityOptions" :disabled="busy === k.id" @change="(v) => act(k, { action: 'update', priority: v }, '已改优先级')" />
                <UiSelect :model-value="k.level" size="sm" width="110px" aria-label="初始关注程度" :options="levelOptions" :disabled="busy === k.id" @change="(v) => act(k, { action: 'update', level: v }, '已改关注程度')" />
                <label class="pace muted">{{ steady ? "每天最多" : "每晚" }}<input class="input sm num" type="number" inputmode="numeric" min="0" max="2000" :value="k.dailyShare ?? ''" placeholder="自动" :aria-label="steady ? '每天最多读几篇，空着按优先级分' : '每晚固定读几篇，空着按优先级分'" @change="setShare(k, ($event.target as HTMLInputElement).value)" />篇</label>
              </div>
              <div class="muted">
                已读 {{ k.progress.read }} 篇<template v-if="k.progress.pending"> · 其中 {{ k.progress.pending }} 篇等整理</template><template v-if="k.progress.known"> · 空间里已有 {{ k.progress.known }}</template> · 目录里见过 {{ k.progress.nodes }} 个页面<template v-if="k.progress.crawl"> · {{ k.progress.crawl.status === "done" ? "已读完，下周再看有没有新页面" : `还有 ${k.progress.crawl.queued} 项待看` }}</template><template v-if="k.progress.lastReadAt"> · 最近 {{ fmtTime(k.progress.lastReadAt) }}</template>
              </div>
              <div v-if="k.progress.crawl?.halted" class="warn-text halted">读到一半停住了：{{ k.progress.crawl.halted }}。停住的那篇还在队列里，下一批从它接着读。</div>
              <div v-if="k.progress.missing" class="row wrap gap missing">
                <button class="linkish" :aria-expanded="failuresOf === k.id" @click="toggleFailures(k)">{{ missingText(k.progress.missing) }}<Icon name="down" :size="13" :class="{ flip: failuresOf === k.id }" /></button>
                <button v-if="k.progress.missing.retryable" class="btn ghost sm" :disabled="busy === k.id" @click="retry(k)">重试</button>
              </div>
              <div v-if="failuresOf === k.id" class="failures">
                <Skeleton v-if="!failures" :rows="3" />
                <template v-else>
                  <div class="row wrap gap kinds">
                    <span v-for="g in failures.kinds" :key="g.kind" class="kind">{{ g.label }} <strong>{{ g.count }}</strong><button v-if="g.retry && failures.kinds.filter((x) => x.retry).length > 1" class="btn ghost sm" :disabled="busy === k.id" @click="retry(k, [g.kind])">只重试这些</button><span v-else-if="!g.retry" class="muted">重试也读不了</span></span>
                  </div>
                  <ul class="fail-list">
                    <li v-for="f in failures.rows" :key="f.url">
                      <a :href="f.url" target="_blank" rel="noopener" class="ellipsis" :title="f.title || f.url">{{ f.title || f.url }}</a>
                      <span class="muted ellipsis why" :title="f.error">{{ failures.kinds.find((g) => g.kind === f.kind)?.label ?? f.kind }}{{ f.tries > 1 ? ` · 试过 ${f.tries} 次` : "" }}{{ f.queued ? " · 已重新排队" : "" }}</span>
                    </li>
                  </ul>
                  <p v-if="failures.total > failures.rows.length" class="muted">只列了最近的 {{ failures.rows.length }} 篇，共 {{ failures.total }} 篇。</p>
                </template>
              </div>
              <div v-if="k.strays?.away" class="row wrap gap strays">
                <span>另有 {{ k.strays.away }} 篇在别的空间：{{ strayText(k) }}</span>
                <button class="btn ghost sm" :disabled="busy === k.id" @click="rehome(k)">收回到「{{ spaceName(k.targetSpace) }}」</button>
              </div>
            </div>

            <div v-if="editing === k.id" class="edit stack">
              <UiSegmented v-model="edit.mode" size="sm" aria-label="放进哪里" :options="[{ value: 'map', label: '已有空间' }, { value: 'create', label: '新建空间' }]" />
              <div v-if="edit.mode === 'map'" class="row wrap gap">
                <UiSelect v-model="edit.space" size="sm" width="200px" aria-label="空间" placeholder="选空间" :options="spaceOptions" />
              </div>
              <div v-else class="grid">
                <label class="field"><span>空间 id</span><input v-model="edit.id" class="input sm" placeholder="如 refund" /></label>
                <label class="field"><span>名称</span><input v-model="edit.name" class="input sm" /></label>
                <div class="field"><span>类型</span><UiSelect v-model="edit.kind" size="sm" aria-label="空间类型" :options="kindOptions" /></div>
                <label class="field wide"><span>这个空间放什么</span><input v-model="edit.description" class="input sm" /></label>
              </div>
              <div class="row wrap gap">
                <UiSelect v-model="edit.priority" size="sm" width="110px" aria-label="优先级" :options="priorityOptions" />
                <UiSelect v-model="edit.level" size="sm" width="110px" aria-label="初始关注程度" :options="levelOptions" />
                <span class="spacer" />
                <button class="btn ghost sm" @click="editing = null">取消</button>
                <button class="btn primary sm" :disabled="busy === k.id" @click="saveEdit(k)">确定</button>
              </div>
            </div>

            <div v-else-if="!k.goneAt" class="row wrap gap actions">
              <template v-if="k.status === 'proposed'">
                <button class="btn primary sm" :disabled="busy === k.id" @click="act(k, { action: 'accept' }, k.proposal?.action === 'create' ? '已新建空间并归入' : '已采纳')">采纳</button>
                <button class="btn ghost sm" @click="startEdit(k)">改目标</button>
                <button v-if="k.proposal?.action !== 'ignore'" class="btn ghost sm" :disabled="busy === k.id" @click="ignore(k)">不读</button>
                <button v-if="k.proposal?.action !== 'later'" class="btn ghost sm" :disabled="busy === k.id" @click="act(k, { action: 'later' }, '先放着')">先放着</button>
              </template>
              <template v-else-if="k.status === 'mapped'">
                <button class="btn ghost sm" :disabled="busy === k.id || k.paused || data.reading.running" @click="act(k, { action: 'read' }, '开始读一批')"><Icon name="play" :size="13" />现在读一批</button>
                <button v-if="k.progress.pending" class="btn ghost sm" :disabled="busy === k.id" @click="digestNow(k)">整理这 {{ k.progress.pending }} 篇</button>
                <button class="btn ghost sm" :disabled="busy === k.id" @click="act(k, { action: k.paused ? 'resume' : 'pause' }, k.paused ? '继续读取' : '已暂停')">{{ k.paused ? "继续" : "暂停" }}</button>
                <button class="btn ghost sm" @click="startEdit(k)">改目标</button>
                <button class="btn ghost sm danger" :disabled="busy === k.id" @click="ignore(k)">不读</button>
              </template>
              <template v-else-if="k.status === 'ignored'">
                <button class="btn ghost sm" :disabled="busy === k.id" @click="act(k, { action: 'reset' }, '已交给助理重新判断')">重新判断</button>
                <button class="btn ghost sm" @click="startEdit(k)">归入空间</button>
              </template>
              <template v-else>
                <button class="btn ghost sm" @click="startEdit(k)">归入空间</button>
                <button class="btn ghost sm" :disabled="busy === k.id" @click="ignore(k)">不读</button>
              </template>
            </div>
          </article>
        </template>
      </VirtualList>
    </template>
  </div>
</template>

<style scoped>
.kb-page {
  max-width: 900px;
}
.grow {
  flex: 1 1 320px;
  min-width: 0;
}
.back {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  color: var(--muted);
  margin-bottom: 4px;
}
.gap {
  gap: 8px;
}
.status {
  margin-bottom: 14px;
  gap: 8px;
}
/* 发现 / 读取 / 整理 / 没读到: a label column, what is true now, and the one thing to do about it. */
.facts {
  display: grid;
  gap: 6px;
  min-width: 0;
}
.fact {
  display: grid;
  grid-template-columns: 3.5em minmax(0, 1fr) auto;
  align-items: center;
  gap: 4px 10px;
  min-width: 0;
}
.fact .v {
  min-width: 0;
  overflow-wrap: anywhere;
}
.warn-text {
  color: var(--warn);
}
.halted {
  overflow-wrap: anywhere;
}
.missing {
  align-items: center;
}
.linkish {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 0;
  border: 0;
  background: none;
  font: inherit;
  color: var(--warn);
  cursor: pointer;
}
.linkish .flip {
  transform: rotate(180deg);
}
.linkish:hover {
  text-decoration: underline;
}
.failures {
  display: grid;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  min-width: 0;
}
.kinds {
  gap: 4px 14px;
}
.kind {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.fail-list {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 260px;
  overflow-y: auto;
}
.fail-list li {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 10px;
  padding: 4px 0;
  min-width: 0;
}
.fail-list li + li {
  border-top: 1px solid var(--line);
}
.fail-list .why {
  text-align: right;
}
.ellipsis {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
@media (max-width: 640px) {
  .fact {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .fact .k {
    grid-column: 1 / -1;
  }
  .fact .k:empty {
    display: none;
  }
  .fail-list li {
    grid-template-columns: minmax(0, 1fr);
    gap: 0;
  }
  .fail-list .why {
    text-align: left;
  }
}
.toolbar {
  gap: 8px 12px;
  margin-bottom: 12px;
  align-items: center;
}
.search {
  flex: 1 1 220px;
  max-width: 340px;
  min-width: 0;
  gap: 6px;
  padding: 0 6px 0 10px;
  height: 32px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel);
  color: var(--muted);
}
.search:focus-within {
  border-color: var(--accent);
}
.search input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: 0;
  background: none;
  font: inherit;
  font-size: 14px;
  color: var(--ink);
}
.filters {
  min-width: 0;
  max-width: 100%;
  overflow-x: auto;
  scrollbar-width: none;
}
.kb {
  display: grid;
  gap: 4px;
  margin-bottom: 8px;
  min-width: 0;
  padding: 12px 14px;
}
.kb.gone {
  opacity: 0.65;
}
.head {
  align-items: center;
  min-width: 0;
}
.title {
  min-width: 0;
  overflow-wrap: anywhere;
}
.desc,
.sample {
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.proposal {
  margin-top: 2px;
  padding-left: 10px;
  border-left: 2px solid var(--line-strong);
  display: grid;
  gap: 2px;
  overflow-wrap: anywhere;
}
.strays {
  align-items: center;
}
.mapped {
  display: grid;
  gap: 6px;
  align-items: center;
}
.pace {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}
.num {
  width: 64px;
}
.edit {
  gap: 8px;
  padding: 10px;
  border: 1px dashed var(--line);
  border-radius: 8px;
}
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: 8px;
}
.grid .wide {
  grid-column: 1 / -1;
}
.actions {
  padding-top: 4px;
  gap: 4px;
}
</style>
