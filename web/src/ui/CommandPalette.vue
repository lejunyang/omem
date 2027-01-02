<script setup lang="ts">
import UiCheckbox from "./UiCheckbox.vue";
import UiSelect from "./UiSelect.vue";
import { computed, nextTick, ref, watch } from "vue";
import { idQuery } from "../../../src/kernel/base/id-query";
import { scopeQuery } from "../../../src/kernel/base/erase-scope";
import { useRouter } from "vue-router";
import { pageOn } from "../modules/pages";
import { get, post, type Hit, type IdHit } from "../api";
import { lineRoute } from "../lib/cite-click";
import { openCitation, sourceKindLabel, state } from "../store";
import HitText from "./HitText.vue";
import Icon from "./Icon.vue";

const router = useRouter();
const q = ref("");
const hits = ref<Hit[]>([]);
const idHits = ref<IdHit[]>([]);
/** 只看哪一类，取值就是 `/api/search` 的 kinds。事项和画像不点名时每样只有一条。 */
const kind = ref("all");
const kinds = computed(() => [
  { value: "all", label: "全部种类" }, { value: "sources", label: "材料" }, { value: "definitions", label: "数据口径" }, { value: "work", label: "工作文件" },
  { value: "pages", label: "Wiki 和案例" }, { value: "memory", label: "记忆" },
  ...(pageOn("/items") ? [{ value: "items", label: "事项和工作线" }] : []), { value: "people", label: "人物和群聊" },
  ...(pageOn("/code/reqs") ? [{ value: "requirements", label: "需求" }] : []),
]);
const active = ref(0);
const input = ref<HTMLInputElement>();
const resultList = ref<HTMLElement>();
const scopeAll = ref(true);
const searching = ref(false);
const failure = ref(""), gaps = ref("");
const retry = ref(0);
let opener: Element | null = null;

watch(
  () => state.palette,
  async (open) => {
    if (open) {
      opener = document.activeElement;
      q.value = "";
      kind.value = "all";
      stopPicking();
      await nextTick();
      input.value?.focus();
    } else if (opener instanceof HTMLElement) opener.focus();
  },
);
async function searchHits<T>(path: string) {
  const data = await get<{ hits: T[] }>(path).catch(() => null);
  return Array.isArray(data?.hits) ? data.hits : null;
}
watch([q, scopeAll, kind, () => state.space, () => state.palette, retry], (_, __, onCleanup) => {
  const query = q.value.trim();
  hits.value = [];
  idHits.value = [];
  active.value = 0;
  failure.value = gaps.value = "";
  searching.value = state.palette && !!query;
  if (!searching.value) return;
  const id = idQuery(query);
  const space = scopeAll.value ? "" : `&space=${encodeURIComponent(state.space)}`;
  let stale = false;
  const timer = setTimeout(async () => {
    // Publish the indexed result before starting the more expensive text/vector search.
    const ids = id ? await searchHits<IdHit>(`/api/lookup?id=${encodeURIComponent(id)}`) : [];
    if (stale) return;
    if (ids) idHits.value = ids;
    const only = kind.value === "all" ? "" : `&kinds=${kind.value}`;
    const data = await get<{ hits: Hit[]; /** 按检索方式没查的。 */ gaps?: string }>(`/api/search?q=${encodeURIComponent(id ?? query)}&limit=14${space}${only}`).catch(() => null);
    const found = Array.isArray(data?.hits) ? data.hits : null;
    if (stale) return;
    gaps.value = data?.gaps ?? "";
    if (found) hits.value = found.filter(h => h.type === "requirement" ? pageOn("/code/reqs") : h.type !== "item" || pageOn("/items"));
    if (!found) failure.value = id && ids ? "正文搜索失败。" : "搜索失败。";
    else if (!ids) failure.value = "按编号查找失败。";
    searching.value = false;
  }, id ? 0 : 180);
  onCleanup(() => { stale = true; clearTimeout(timer); });
});

// Ticking hits to delete: materials only (a chat's lines, any other whole), kept while the words change; what happens is seen on `/erase` first.
// What omem made itself (talks with the assistant, code, run outputs) is deleted on its own pages.
const OWN_KINDS = ["conversation", "activity", "work", "code"];
type Picked = { key: string; id: string; from?: number; to?: number };
const picking = ref(false), picked = ref<Picked[]>([]);
function stopPicking() { picking.value = false; picked.value = []; }
watch(picking, () => { if (picking.value && kind.value !== "sources") kind.value = "all"; active.value = 0; input.value?.focus(); });
function cancel() {
  if (picking.value) stopPicking();
  else state.palette = false;
}
const material = (h: Hit): Picked | null => (h.sourceId && h.type === "chunk" && !OWN_KINDS.includes(h.sourceKind ?? "")
  ? h.sourceKind === "chat" && h.lineStart ? { key: `${h.sourceId}:${h.lineStart}`, id: h.sourceId, from: h.lineStart, to: h.lineEnd ?? h.lineStart } : { key: h.sourceId, id: h.sourceId } : null);
const isPicked = (h: Hit) => { const m = material(h); return !!m && picked.value.some((x) => x.key === m.key); };
function pickHit(h: Hit) {
  const m = material(h);
  if (m) picked.value = isPicked(h) ? picked.value.filter((x) => x.key !== m.key) : [...picked.value, m];
}
function erasePicked() {
  const sources = picked.value.map(({ key: _key, ...s }) => s);
  state.palette = false;
  void router.push({ path: "/erase", query: scopeQuery({ kind: "sources", sources }) });
}

const navs = [
  { label: "首页", to: "/", icon: "home" },
  { label: "问答", to: "/ask", icon: "chat" },
  { label: "Wiki", to: "/wiki", icon: "book" },
  { label: "事项", to: "/items", icon: "checkbox" },
  { label: "记忆", to: "/memory", icon: "brain" },
  { label: "材料", to: "/sources", icon: "file" },
  { label: "编码", to: "/code", icon: "code" },
  { label: "方案", to: "/code/designs", icon: "layers" },
  { label: "需求", to: "/code/reqs", icon: "target" },
  { label: "运行记录", to: "/runs", icon: "activity" },
  { label: "学习", to: "/learn", icon: "cap" },
  { label: "设置", to: "/settings", icon: "settings" },
];
const actions = computed(() => {
  const t = q.value.trim();
  const list: { label: string; icon: string; run: () => void }[] = [];
  if (t) list.push({ label: `问助理：${t}`, icon: "sparkles", run: () => askAssistant(t) });
  for (const n of navs) if (state.me && pageOn(n.to) && (!t || n.label.includes(t))) list.push({ label: `前往 ${n.label}`, icon: n.icon, run: () => router.push(n.to) });
  return list;
});
// An exact id goes first: that is what was asked for.
/** Hits whose identical copies (“另有 N 份相同内容”) are unfolded. */
const unfolded = ref(new Set<string>());
const hitRows = computed(() =>
  hits.value.flatMap((h) => {
    const out: ({ hit: Hit; twin?: boolean } | { twins: Hit })[] = [{ hit: h }];
    if (!h.sameAs?.length) return out;
    out.push({ twins: h });
    if (unfolded.value.has(h.id)) for (const s of h.sameAs) out.push({ hit: { ...h, ...s, id: `${h.id}:${s.sourceId}`, sameAs: undefined }, twin: true });
    return out;
  }),
);
const rows = computed(() => picking.value ? hitRows.value.filter((r) => "twins" in r || material(r.hit)) : [...idHits.value.map((h) => ({ idHit: h })), ...actions.value.slice(0, 1), ...hitRows.value, ...actions.value.slice(1)] as ({ idHit: IdHit } | { hit: Hit; twin?: boolean } | { twins: Hit } | (typeof actions.value)[number])[]);
const idLabel: Record<IdHit["type"], string> = { run: "运行", memory: "记忆", source: "材料", item: "事项", message: "消息", conversation: "对话", rule: "规则", page: "页面", notification: "通知" };
function openId(h: IdHit) {
  if (h.type === "run") router.push(`/runs/${h.id}`);
  else if (h.type === "item") router.push(`/items/${h.id}`);
  else if (h.type === "conversation") router.push(`/ask/${h.id}`);
  else if (h.type === "rule") router.push({ path: "/rules", query: { id: h.id } });
  else if (h.type === "notification") router.push("/notifications");
  else if (h.type === "page") openCitation({ kind: "page", space: h.spaceId!, slug: h.slug! }, true);
  else if (h.type === "memory") openCitation({ kind: "memory", id: h.id }, true);
  else if (h.type === "message") openCitation({ kind: "message", id: h.id }, true);
  else openCitation({ kind: "source", id: h.id }, true);
}

async function askAssistant(text: string) {
  const r = await post<{ conversationId: string }>("/api/ask", { text, space: state.space });
  router.push(`/ask/${r.conversationId}`);
}
function choose(i: number) {
  const row = rows.value[i];
  if (!row) return;
  if ("twins" in row) {
    const next = new Set(unfolded.value);
    next.has(row.twins.id) ? next.delete(row.twins.id) : next.add(row.twins.id);
    unfolded.value = next;
    return;
  }
  if (picking.value) return void ("hit" in row && pickHit(row.hit));
  state.palette = false;
  if ("idHit" in row) openId(row.idHit);
  else if ("hit" in row) {
    const h = row.hit;
    if (h.type === "page") router.push(`/wiki/${h.spaceId}/${h.path}`);
    else if (h.type === "requirement") router.push(`/code/reqs/${encodeURIComponent(h.id)}`);
    else if (h.type === "memory") openCitation({ kind: "memory", id: h.id }, true);
    else if (h.type === "item") router.push(h.kind === "lines" ? lineRoute(h.spaceId, h.id) : `/items/${encodeURIComponent(h.id)}`);
    else if (h.type === "profile") openCitation({ kind: "record", href: h.uri! }, true);
    else openCitation({ kind: "source", id: h.sourceId, from: h.lineStart, to: h.lineEnd }, true);
  } else row.run();
}
function onKey(e: KeyboardEvent) {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const next = active.value + (e.key === "ArrowDown" ? 1 : -1);
    active.value = Math.max(0, Math.min(rows.value.length - 1, next));
    void nextTick(() => resultList.value?.querySelector(".row-item.on")?.scrollIntoView({ block: "nearest" }));
  } else if (e.key === "Enter") {
    e.preventDefault();
    choose(active.value);
  }
}
const typeLabel: Record<Hit["type"], string> = { page: "页面", memory: "记忆", chunk: "材料", symbol: "代码", requirement: "需求", item: "事项", profile: "画像" };
const hitLabel = (h: Hit) => h.display?.label ?? (h.type === "chunk" && h.sourceKind && sourceKindLabel[h.sourceKind] || typeLabel[h.type]);
const spaceName = (id: string) => state.spaces.find((s) => s.id === id)?.name ?? id;
</script>

<template>
  <div v-if="state.palette" class="overlay" @mousedown.self="state.palette = false" @keydown.esc.stop.prevent="cancel">
    <div class="palette" role="dialog" aria-label="搜索与命令">
      <div class="bar">
        <Icon name="search" />
        <input ref="input" v-model="q" placeholder="搜索材料、页面、记忆，或直接提问…" @keydown="onKey" />
        <span v-if="searching" class="spinner" aria-label="搜索中" />
        <UiCheckbox v-model="scopeAll" size="sm" class="scope small">全部空间</UiCheckbox>
      </div>
      <div v-if="q.trim() && !picking" class="by-kind small muted">
        只看<UiSelect v-model="kind" :options="kinds" aria-label="只看哪一类" size="sm" width="132px" />
      </div>
      <div ref="resultList" class="rows">
        <template v-for="(row, i) in rows" :key="i">
          <button v-if="'idHit' in row" class="row-item id-hit" :class="{ on: i === active }" @mouseenter="active = i" @click="choose(i)">
            <span class="badge accent">{{ idLabel[row.idHit.type] }}</span>
            <span class="main">
              <span class="ttl ellipsis">{{ row.idHit.title }}</span>
              <span class="snip ellipsis muted">{{ row.idHit.snippet }}</span>
            </span>
            <span class="muted small mono">{{ row.idHit.id.length > 24 ? row.idHit.id.slice(0, 24) + "…" : row.idHit.id }}</span>
          </button>
          <button v-else-if="'twins' in row" class="row-item twins muted small" :class="{ on: i === active }" :aria-expanded="unfolded.has(row.twins.id)" @mouseenter="active = i" @click="choose(i)">
            <Icon :name="unfolded.has(row.twins.id) ? 'down' : 'right'" :size="12" />另有 {{ row.twins.sameAs!.length }} 份相同内容
          </button>
          <button v-else-if="'hit' in row" class="row-item" :class="{ on: i === active, stale: searching, twin: row.twin }" @mouseenter="active = i" :role="picking ? 'checkbox' : undefined" :aria-checked="picking ? isPicked(row.hit) : undefined" @click="choose(i)">
            <span v-if="picking" class="tick" :class="{ on: isPicked(row.hit) }"><Icon v-if="isPicked(row.hit)" name="check" :size="12" /></span>
            <span class="badge">{{ hitLabel(row.hit) }}</span>
            <span class="main">
              <span class="ttl"><HitText :text="row.hit.display?.title ?? row.hit.title" :marks="row.hit.display?.titleMarks" /><span v-if="row.hit.lineStart" class="muted">:{{ row.hit.lineStart }}</span></span>
              <span v-if="row.hit.display?.place || row.hit.display?.link" class="where muted small ellipsis">{{ [row.hit.display.place, row.hit.display.link].filter(Boolean).join(" · ") }}</span>
              <span class="snip muted"><HitText :text="row.hit.display?.text ?? row.hit.snippet.replace(/\s+/g, ' ')" :marks="row.hit.display?.marks" /></span>
              <span v-if="row.hit.matchedAsk" class="where muted small ellipsis" :title="row.hit.matchedAsk">按问法命中：{{ row.hit.matchedAsk }}</span>
              <span v-if="row.hit.display?.label === '口径' && row.hit.notes?.length" class="where warn-text small ellipsis">{{ row.hit.notes.join(" ") }}</span>
              <span v-if="row.hit.elsewhere?.length" class="where muted small ellipsis">同一份另有 {{ row.hit.elsewhere.length }} 处：{{ row.hit.elsewhere.map((e) => spaceName(e.spaceId)).join("、") }}</span>
            </span>
            <span class="muted small space">{{ spaceName(row.hit.spaceId) }}</span>
          </button>
          <button v-else class="row-item" :class="{ on: i === active }" @mouseenter="active = i" @click="choose(i)">
            <Icon :name="row.icon" :size="16" />
            <span class="main"><span class="ttl ellipsis">{{ row.label }}</span></span>
          </button>
        </template>
        <div v-if="searching" class="muted small pad row searching"><span class="spinner" />搜索中…</div>
        <div v-else-if="failure" class="small pad row" role="alert">
          {{ failure }}<button type="button" class="btn sm" @click="retry++; input?.focus()">重试</button>
        </div>
        <div v-else-if="q.trim() && picking && !rows.length" class="muted small pad">没有可勾选的材料。</div>
        <div v-else-if="q.trim() && !hits.length && !idHits.length" class="muted small pad">没有直接命中。按回车让助理调查。</div>
        <div v-if="gaps && !searching" class="muted small pad">{{ gaps }}。</div>
      </div>
      <div class="foot muted small">
        <span class="keys"><kbd>↑</kbd><kbd>↓</kbd> 选择 · <kbd>Enter</kbd> {{ picking ? "勾选" : "打开" }} · <kbd>Esc</kbd> {{ picking ? "不勾了" : "关闭" }}</span>
        <span class="spacer" />
        <template v-if="picking">
          <span aria-live="polite">{{ picked.length ? `选了 ${picked.length} 处` : "勾要删的材料" }}</span>
          <button type="button" class="btn ghost sm" @click="stopPicking">不勾了</button>
          <button type="button" class="btn sm danger" :disabled="!picked.length" @click="erasePicked">看会影响什么</button>
        </template>
        <button v-else-if="hits.some((h) => material(h))" type="button" class="btn ghost sm" @click="picking = true">勾选要删的</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  background: rgba(10, 12, 16, 0.35);
  z-index: 60;
  display: flex;
  justify-content: center;
  padding-top: 12vh;
}
.palette {
  width: min(680px, calc(100vw - 24px));
  max-height: 70vh;
  background: var(--panel);
  border-radius: 14px;
  box-shadow: var(--shadow-lg);
  border: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.bar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 14px 16px;
  border-bottom: 1px solid var(--line);
  color: var(--muted);
}
.by-kind {
  padding: 7px 14px;
  display: flex;
  align-items: center;
  gap: 8px;
  border-bottom: 1px solid var(--line);
}
.bar input {
  min-width: 0;
  flex: 1;
  border: 0;
  outline: 0;
  background: none;
  font-size: 16px;
  color: var(--ink);
}
.scope {
  display: flex;
  gap: 4px;
  align-items: center;
  white-space: nowrap;
}
.rows {
  overflow: auto;
  padding: 6px;
}
.row-item.twins {
  gap: 4px;
  padding-left: 52px;
}
.row-item.twin {
  padding-left: 28px;
}
.row-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  border: 0;
  background: none;
  text-align: left;
  padding: 8px 10px;
  border-radius: 8px;
  cursor: pointer;
}
.row-item.on {
  background: var(--accent-soft);
}
.main {
  flex: 1;
  min-width: 0;
  display: grid;
}
.ttl {
  font-weight: 500;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.snip {
  font-size: 12px;
  line-height: 1.5;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}
.where {
  font-size: 11.5px;
}
.space {
  flex: none;
  max-width: 96px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.badge {
  flex: none;
}
.tick {
  flex: none;
  display: grid;
  place-items: center;
  width: 16px;
  height: 16px;
  border: 1.5px solid var(--line-strong);
  border-radius: 4px;
  color: var(--accent-ink);
}
.tick.on {
  border-color: var(--accent);
  background: var(--accent);
}
@media (max-width: 560px) {
  .keys {
    display: none;
  }
}
.row-item.stale {
  opacity: 0.55;
}
.searching {
  gap: 8px;
}
.pad {
  padding: 10px;
}
.foot {
  padding: 8px 14px;
  border-top: 1px solid var(--line);
  display: flex;
  gap: 6px;
  align-items: center;
  min-height: 42px;
}
</style>
