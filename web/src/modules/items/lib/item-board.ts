import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { get, onServerEvent, onServerResync, post, type Item, type ItemEvent } from "../../../api";
import type { Material } from "../components/ItemMaterials.vue";
import type { Place, ItemRun } from "../components/ItemPlaces.vue";
import type { ItemExternal as External } from "./item-sync";
import type { DesignSummary } from "../../designs/lib/designs";
import { fmtTime, itemKindLabel, relTime, state, toast } from "../../../store";
import { pageParam } from "../../../lib/route";
import { capIn } from "../../../lib/caps";

export type Commitments = {
  answers: { change: string; name: string; text: string; saidAt: string; receivedAt: string }[];
  current: { id: string; name: string; text: string; promised: string; checkAt: string | null;
    status: string; reviewedAt?: string; proposal: string; stage?: string }[];
};

export function useItemBoard() {
  const route = useRoute();
  const router = useRouter();
  const items = ref<Item[]>([]);
  const showDone = ref(false);
  const scope = ref<"all" | "space">("all");
  type WorkFile = { id: string; uri: string; title: string; updatedAt: string; expiresAt: string | null; lines: number };
  const detail = ref<{ commitments?: Commitments; can?: { edit: boolean; operate: boolean }; item: Item; external?: External | null; auto?: { why: string; by: string; follow?: string }; events: ItemEvent[]; excerpts?: Record<string, { title: string; text: string }>; files?: WorkFile[]; expiry?: { at: string; text: string } | null; materials?: Material[]; places?: Place[]; runs?: ItemRun[]; situation?: { id: string; contextId: string; name: string | null; status: "active" | "ended" } } | null>(null);
  const quick = ref("");
  const viaAssistant = ref(true);
  const adding = ref(false);
  const query = ref("");
  const searching = ref(false);
  const note = ref("");
  const spaceName = (id: string) => state.spaces.find((s) => s.id === id)?.name ?? id;

  const loading = ref(true);
  // A search looks through closed items too: what you are looking for may already be done.
  const searchAll = computed(() => showDone.value || !!query.value.trim());
  let loadSeq = 0;
  async function load() {
    const my = ++loadSeq;
    const t = query.value.trim();
    try {
      const r = await get<Item[]>(`/api/items?status=${searchAll.value ? "all" : "active"}${scope.value === "space" ? `&space=${state.space}` : ""}${t ? `&q=${encodeURIComponent(t)}` : ""}`);
      if (my === loadSeq) items.value = r;
    } finally {
      if (my === loadSeq) loading.value = searching.value = false;
    }
  }
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  watch(query, () => {
    clearTimeout(searchTimer);
    searching.value = true;
    searchTimer = setTimeout(load, 200);
  });
  const itemId = pageParam("items");
  let detailSeq = 0;
  async function loadDetail() {
    const seq = ++detailSeq;
    const id = itemId.value;
    if (detail.value?.item.id !== id) detail.value = null;
    const result = id ? await get<NonNullable<typeof detail.value>>(`/api/items/${id}`).catch(() => null) : null;
    if (seq === detailSeq && id === itemId.value) detail.value = result;
    // The item's designs (own, someone else's, change descriptions): docs/v2/loops/coding/coding-plan.md §5.
    const list = id ? await get<{ designs: DesignSummary[] }>(`/api/designs?item=${encodeURIComponent(id)}`).catch(() => null) : null;
    if (seq === detailSeq && id === itemId.value) designs.value = list?.designs ?? [];
  }
  const designs = ref<DesignSummary[]>([]);
  /** How many 整理结果 the opened item has (its section shows only when there are some). */
  const findingCount = ref(0);
  watch(itemId, () => (findingCount.value = 0));
  const startingDesign = ref(false);
  /**
   * What the opened item lets this person do (`can` from GET /api/items/:id): edit its content and
   * times, or only move it along (status, a note). An older server sends no `can`: the item's own person.
   */
  const mine = computed(() => !!detail.value && (!state.me || detail.value.item.userId === state.me.id));
  const canEdit = computed(() => detail.value?.can ? detail.value.can.edit : mine.value);
  const canOperate = computed(() => detail.value?.can ? detail.value.can.operate : mine.value);
  /** A timeline entry's citations are held by `item-event:<syncKey>`: the drawer then says whether the cited lines moved or changed (docs/v2/context/cite-anchors.md §15). */
  const eventHolder = (e: ItemEvent) => (e.syncKey ? `item-event:${e.syncKey}` : undefined);
  /** An entry's own references to originals that its text does not already cite (the item's references are listed above). */
  const eventRefs = (e: ItemEvent) => [...new Set(e.sourceRefs)].filter((r) => r.startsWith("src:") && !e.text.includes(r));
  /** Entries with many references show the first few until opened. */
  const EV_REFS_SHOWN = 3;
  const openRefs = ref(new Set<number>());
  /** What a reference shows: the original's title if the item's excerpts have it, and the lines. */
  function refLabel(r: string) {
    const lines = /#L(\d+)(?:-L?(\d+))?/.exec(r);
    const at = lines ? ` · 第 ${lines[1]}${lines[2] && lines[2] !== lines[1] ? `–${lines[2]}` : ""} 行` : "";
    const title = detail.value?.excerpts?.[r]?.title ?? detail.value?.excerpts?.[r.replace(/#.*$/, "")]?.title ?? "材料";
    return title + at;
  }
  /** In the list: ticking an item done is moving one's own item along in a space that allows it. */
  const mayTick = (i: Item) => (!state.me || i.userId === state.me.id) && capIn("items.operate", i.spaceId);
  const mayAdd = computed(() => capIn("items.edit", state.space));
  const statusText: Record<string, string> = { open: "进行中", waiting: "等待中", snoozed: "先放着", done: "完成", cancelled: "取消", expired: "过期", candidate: "助手先跟着" };
  const priorityText: Record<number, string> = { 1: "高", 2: "中", 3: "低" };
  onMounted(() => {
    void load();
    void loadDetail();
    void loadExpiry();
    void loadCandidates();
  });
  watch([showDone, scope], () => {
    void load();
    void loadCandidates();
  });
  watch(itemId, loadDetail);
  const off = onServerEvent((e) => {
    if (e.type === "changed" && e.entity === "item") {
      void load();
      void loadExpiry();
      void loadCandidates();
      if (detail.value && e.id === detail.value.item.id) void loadDetail();
    }
  });
  const offResync = onServerResync(() => {
    void load();
    void loadExpiry();
    void loadCandidates();
    if (detail.value) void loadDetail();
  });

  // ---- candidates: items the assistant made on its own, kept or not (src/context/items/work/auto.ts) ----
  const candidates = ref<Item[]>([]);
  const deciding = ref<string | null>(null);
  let candidateSeq = 0;
  async function loadCandidates() {
    const my = ++candidateSeq;
    const r = await get<Item[]>(`/api/items?status=candidate${scope.value === "space" ? `&space=${state.space}` : ""}`).catch(() => null);
    if (my === candidateSeq && r) candidates.value = r;
  }
  async function decide(i: Item, keep: boolean) {
    deciding.value = i.id;
    try {
      await post(`/api/items/${i.id}/candidate`, { keep });
      toast(keep ? `已留下「${i.title}」` : `不要了「${i.title}」`, "ok");
      candidates.value = candidates.value.filter((c) => c.id !== i.id);
      void load();
      if (detail.value?.item.id === i.id) void loadDetail();
    } finally {
      deciding.value = null;
    }
  }
  /** While searching, only the candidates that match too. */
  const shownCandidates = computed(() => {
    const t = query.value.trim().toLowerCase();
    return t ? candidates.value.filter((c) => `${c.title}\n${c.detail}`.toLowerCase().includes(t)) : candidates.value;
  });
  const candidateWhen = (i: Item) => [itemKindLabel[i.kind] ?? i.kind, i.dueAt ? `截止 ${fmtTime(i.dueAt)}` : "", i.remindAt ? `提醒 ${fmtTime(i.remindAt)}` : "", i.auto?.by ? `${i.auto.by}建的` : "", relTime(i.createdAt)].filter(Boolean).join(" · ");
  onBeforeUnmount(() => {
    off();
    offResync();
  });

  /** Items with others under them (open ones), by id. */
  const parents = computed(() => new Set(items.value.filter((i) => i.parentId && !closedStatuses.includes(i.status)).map((i) => i.parentId!)));
  const titleOf = (id: string) => items.value.find((i) => i.id === id)?.title ?? "";
  /** A line, an item with items under it, or one in a flow opens its own page under 工作 (views/WorkDetail.vue). */
  const pageOf = (i: Item) => (i.kind === "line" || i.flow || parents.value.has(i.id) ? `/work/${i.id}` : `/items/${i.id}`);
  const columns = computed(() => {
    const open = items.value.filter((i) => !closedStatuses.includes(i.status) && i.status !== "candidate");
    return [
      { key: "line", title: "工作线", icon: "target", items: open.filter((i) => i.kind === "line") },
      { key: "decision", title: "需要你决定", icon: "alert", items: open.filter((i) => i.kind === "decision") },
      { key: "todo", title: "待办与提醒", icon: "checkbox", items: open.filter((i) => i.kind === "todo" || i.kind === "reminder") },
      { key: "waiting", title: "等待回复", icon: "user", items: open.filter((i) => i.kind === "waiting") },
      { key: "watch", title: "持续关注", icon: "eye", items: open.filter((i) => i.kind === "watch") },
    ].filter((c) => c.items.length || (c.key !== "decision" && c.key !== "line"));
  });
  const closedStatuses = ["done", "cancelled", "expired"];
  const closed = computed(() => items.value.filter((i) => closedStatuses.includes(i.status)));
  const closedLabel: Record<string, string> = { done: "完成", cancelled: "取消", expired: "过期" };

  // ---- closing by themselves --------------------------------------------------------
  type ExpiryRow = { id: string; title: string; kind: string; spaceId: string; lastActivity: string; expiresAt: string; expiryText: string };
  const expiry = ref<{ backlogApplied: boolean; backlog: ExpiryRow[]; soon: ExpiryRow[] } | null>(null);
  const backlogOpen = ref(false);
  const keepIds = ref<string[]>([]);
  async function loadExpiry() {
    expiry.value = await get<{ backlogApplied: boolean; backlog: ExpiryRow[]; soon: ExpiryRow[] }>("/api/items-expiry").catch(() => null);
  }
  /** "3 天后自动过期" for open items that close within three days. */
  function closesSoon(i: Item) {
    if (!i.expiresAt) return "";
    const days = (Date.parse(i.expiresAt) - Date.now()) / 86_400_000;
    if (days > 3) return "";
    return days <= 0 ? "已到期" : days <= 1 ? "一天内自动过期" : `${Math.ceil(days)} 天后自动过期`;
  }
  async function keep(i: Item) {
    await post(`/api/items/${i.id}/keep`, {});
    toast(closedStatuses.includes(i.status) ? "已恢复" : "已保留，期限从现在重新计算", "ok");
    void load();
    void loadExpiry();
    if (detail.value?.item.id === i.id) void loadDetail();
  }
  function toggleKeep(id: string, on: boolean) {
    keepIds.value = on ? [...keepIds.value, id] : keepIds.value.filter((x) => x !== id);
  }
  async function applyBacklog() {
    const r = await post<{ expired: string[] }>("/api/items-expiry/backlog", { keep: keepIds.value });
    backlogOpen.value = false;
    keepIds.value = [];
    toast(`已收尾 ${r.expired.length} 件${r.expired.length ? "，之后有新进展会重新打开" : ""}`, "ok");
    void load();
    void loadExpiry();
  }

  return {
    router, items, showDone, scope, detail, quick, viaAssistant, adding, query, searching, note, spaceName, loading,
    searchAll, load, loadDetail, designs, findingCount, startingDesign, canEdit, canOperate, eventHolder, eventRefs,
    EV_REFS_SHOWN, openRefs, refLabel, mayTick, mayAdd, statusText, priorityText, deciding, decide, shownCandidates,
    candidateWhen, titleOf, pageOf, columns, closedStatuses, closed, closedLabel, expiry, backlogOpen, keepIds,
    closesSoon, keep, toggleKeep, applyBacklog,
  };
}
