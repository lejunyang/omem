<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { get, onServerEvent } from "../../../api";
import { relTime, fmtTime, state } from "../../../store";
import { deadline, DECIDES, HISTORY_KIND, kindLabel, loadKinds, loadOpenDetails, originText, refKey, routeText, STATE,
  type Proposal, type ProposalKindInfo, type ProposalPage, type ProposalRef } from "../lib/proposals";
import Icon from "../../../ui/Icon.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import VirtualList from "../../../ui/VirtualList.vue";

/**
 * 提议 on the 进化 page (docs/v2/restructure/proposals.md §2.7): the unified records this person may see,
 * in three lists — 待决定 (open ones; those the server offers them a decision on come first, the rest
 * read-only), 我提出的 (theirs, any state, drafts included) and 已处理. A row opens the unified detail
 * (`?proposal=`, Evolution.vue). The 进化 history kind is the 变化记录 tab's and never listed here, so a
 * record does not show twice. The list and the kind filter live in the address.
 */
type View = "decide" | "mine" | "done";
type Row = { p: Proposal; decides: boolean };
const emit = defineEmits<{ open: [ref: ProposalRef] }>();
const route = useRoute();
const router = useRouter();

const VIEWS = [{ value: "decide" as View, label: "待决定" }, { value: "mine" as View, label: "我提出的" }, { value: "done" as View, label: "已处理" }];
const q = (k: string) => (typeof route.query[k] === "string" ? (route.query[k] as string) : "");
const view = ref<View>(VIEWS.find((v) => v.value === q("view"))?.value ?? "decide");
const kind = ref(q("kind"));
watch(() => [route.query.view, route.query.kind], () => {
  if (route.path !== "/evolution") return;
  view.value = VIEWS.find((v) => v.value === q("view"))?.value ?? "decide";
  kind.value = q("kind");
});
watch([view, kind], () => {
  if (route.path !== "/evolution") return;
  const { view: _v, kind: _k, ...rest } = route.query;
  void router.replace({ query: { ...rest, ...(view.value !== "decide" ? { view: view.value } : {}), ...(kind.value ? { kind: kind.value } : {}) } });
});

const kinds = ref<ProposalKindInfo[]>([]);
const listed = computed(() => kinds.value.filter((k) => k.id !== HISTORY_KIND));
const kindOptions = computed(() => [{ value: "", label: "所有种类" }, ...listed.value.map((k) => ({ value: k.id, label: k.label }))]);
const me = computed(() => state.me?.id);
const spaceName = (id: string) => state.spaces.find((s) => s.id === id)?.name ?? id;

const loading = ref(true);
const error = ref("");
const rows = ref<Row[]>([]);
/** 我提出的 / 已处理 read each kind on its own (the 进化 history would fill a merged page); where each stopped. */
const nexts = ref(new Map<string, string>());
const more = ref(false);
let seq = 0;
const order = (a: Proposal, b: Proposal) => b.createdAt.localeCompare(a.createdAt) || a.ref.kind.localeCompare(b.ref.kind) || a.ref.id.localeCompare(b.ref.id);
const SETTLED = new Set(["applied", "rejected", "expired", "withdrawn"]);
const keep = (v: View, p: Proposal) => (v === "mine" ? p.origin.userId === me.value : SETTLED.has(p.state));

async function byKind(ids: string[], cursors: Map<string, string>) {
  const pages = await Promise.all(ids.map((k) => {
    const c = cursors.get(k);
    return get<ProposalPage>(`/api/proposals?kind=${encodeURIComponent(k)}&limit=30${c ? `&cursor=${encodeURIComponent(c)}` : ""}`).then((r) => [k, r] as const);
  }));
  return pages;
}
async function load(next = false) {
  const mine = ++seq;
  if (!next) loading.value = true;
  error.value = "";
  try {
    if (!kinds.value.length) kinds.value = await loadKinds(get);
    const v = view.value;
    if (v === "decide") {
      const open = await loadOpenDetails(get, 50);
      if (mine !== seq) return;
      const list = open.flatMap(({ proposal: p, detail }) => {
        const decides = detail.actions.some((a) => DECIDES.includes(a));
        // Theirs and waiting on someone else: under 我提出的.
        return decides || p.origin.userId !== me.value ? [{ p: detail.proposal, decides }] : [];
      });
      rows.value = list.sort((a, b) => Number(b.decides) - Number(a.decides) || order(a.p, b.p));
      nexts.value = new Map();
    } else {
      const ids = next ? [...nexts.value.keys()] : (kind.value ? [kind.value] : listed.value.map((k) => k.id));
      const pages = await byKind(ids, next ? nexts.value : new Map());
      if (mine !== seq) return;
      const found = new Map((next ? rows.value : []).map((r) => [refKey(r.p.ref), r]));
      for (const [, page] of pages) for (const p of page.entries) if (keep(v, p)) found.set(refKey(p.ref), { p, decides: false });
      rows.value = [...found.values()].sort((a, b) => order(a.p, b.p));
      nexts.value = new Map(pages.flatMap(([k, page]) => (page.next ? [[k, page.next] as const] : [])));
    }
  } catch (e) {
    if (mine === seq) error.value = (e as Error).message;
  } finally {
    if (mine === seq) { loading.value = false; more.value = false; }
  }
}
watch(view, () => { rows.value = []; void load(); }, { immediate: true });
watch(kind, () => { if (view.value !== "decide") { rows.value = []; void load(); } });
async function loadMore() {
  more.value = true;
  await load(true);
}
defineExpose({ reload: () => load() });

// A decision taken on a card (Feishu, the work page) shows here too.
let timer: ReturnType<typeof setTimeout> | undefined;
const off = onServerEvent((e) => {
  if (e.type !== "ask") return;
  clearTimeout(timer);
  timer = setTimeout(() => void load(), 500);
});
onBeforeUnmount(() => { ++seq; off(); clearTimeout(timer); });

const shown = computed(() => (kind.value ? rows.value.filter((r) => r.p.ref.kind === kind.value) : rows.value));
const EMPTY: Record<View, string> = {
  decide: "没有等你决定的提议。别人把个人的记忆、Wiki 页、技能或材料提给你管理的空间时，会出现在这里。",
  mine: "你还没有提出过提议。可以在问答里让助手把个人的记忆、Wiki 页或材料提给团队空间，或在技能页把自己的技能提给团队。",
  done: "还没有处理过的提议。",
};
function badge(r: Row) {
  if (view.value === "decide") return r.decides ? { text: "等你定", tone: "warn" } : { text: "只能查看", tone: "" };
  return STATE[r.p.state];
}
</script>

<template>
  <div class="plist">
    <div class="filters">
      <UiSegmented v-model="view" size="sm" aria-label="看哪些提议" :options="VIEWS" />
      <span class="spacer" />
      <UiSelect v-model="kind" size="sm" width="160px" :options="kindOptions" aria-label="提议种类" />
    </div>
    <Skeleton v-if="loading && !rows.length" variant="lines" :rows="6" />
    <p v-else-if="error" class="muted small">{{ error }}</p>
    <p v-else-if="!shown.length" class="muted small">{{ rows.length ? "这个种类下没有提议。" : EMPTY[view] }}</p>
    <VirtualList v-else :items="shown" :item-key="(r) => refKey(r.p.ref)" :estimate="66">
      <template #default="{ item: r }">
        <button type="button" class="item" :aria-haspopup="'dialog'" @click="emit('open', r.p.ref)">
          <span class="grow">
            <span class="meta small">
              <span class="badge" :class="badge(r).tone">{{ badge(r).text }}</span>
              <span class="kind">{{ kindLabel(kinds, r.p.ref.kind) }}</span>
              <span class="muted">{{ routeText(r.p, spaceName) }}</span>
              <span class="muted nowrap" :title="fmtTime(r.p.createdAt)">{{ originText(r.p, me) }} · {{ relTime(r.p.createdAt) }}</span>
              <span v-if="deadline(r.p)" class="nowrap" :class="deadline(r.p)!.tone === 'warn' ? 'warn-text' : 'muted'">{{ deadline(r.p)!.text }}</span>
            </span>
            <span class="title clamp2" :title="r.p.title">{{ r.p.title }}</span>
          </span>
          <Icon name="right" :size="14" class="go" />
        </button>
      </template>
    </VirtualList>
    <button v-if="nexts.size && view !== 'decide'" type="button" class="btn ghost sm more" :disabled="more" @click="loadMore">{{ more ? "正在读…" : "再看更早的" }}</button>
  </div>
</template>

<style scoped>
.plist { display: grid; gap: 10px; min-width: 0; }
.filters { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; min-width: 0; }
.item { all: unset; box-sizing: border-box; display: flex; gap: 8px; align-items: center; width: 100%; padding: 10px 0; border-bottom: 1px solid var(--line); cursor: pointer; min-width: 0; }
.item:hover { background: var(--hover); box-shadow: -8px 0 0 var(--hover), 8px 0 0 var(--hover); }
.item:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.grow { flex: 1; min-width: 0; display: grid; gap: 3px; }
.meta { display: flex; flex-wrap: wrap; gap: 2px 10px; align-items: center; min-width: 0; }
.meta > span { min-width: 0; overflow-wrap: anywhere; }
.kind { font-weight: 600; color: var(--ink-2); }
.title { font-size: 14px; line-height: 1.5; color: var(--ink); overflow-wrap: anywhere; }
.nowrap { white-space: nowrap; }
.warn-text { color: var(--warn); }
.go { flex: none; color: var(--line-strong); }
.item:hover .go { color: var(--muted); }
.more { justify-self: start; }
@media (max-width: 600px) {
  .filters .spacer { display: none; }
}
</style>
