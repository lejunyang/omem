import type { EraseRight } from "../../erasure/lib/erasure";
import { computed, nextTick, ref, watch } from "vue";
import { get, post, type Source } from "../../../api";
import { readsAsDocument } from "./sources";
import { citedDocumentParts } from "../../../lib/cited-document";
import { promptDialog } from "../../../lib/dialog";
import type { SourceNote } from "../components/SourceAttention.vue";
import type { LastIngest, ReadingTierView } from "../components/SourceReadingTier.vue";
import { chatIdOf } from "../../profiles/lib/findings";
import { sourceDisplay, type Lines } from "./source-display";
import { fmtTime, toast } from "../../../store";
import type { Ref, ComputedRef } from "vue";
import type { Router, RouteLocationNormalizedLoaded } from "vue-router";

type FileRef = { source?: string; state: "current" | "unavailable" | "expired" | "changed" | "review" | "summary" };
export type WorkProduct = {
  expired: boolean; firstRun?: string; firstAt: string | null; lastRun?: string; lastAt: string;
  result?: {
    question: string; scope: string; as_of: string; previous?: FileRef; definitions: FileRef[];
    planned: number; done: number; currentFiles: number; complete: boolean; definitionsChanged: boolean;
    batches: { id: string; state: "done" | "missing" | "failed" | "pending"; rows?: number; file?: FileRef }[];
  };
};

export type Detail = {
  href?: string;
  product?: WorkProduct;
  source: Source & { lines: number; hash: string };
  lineStart: number;
  lineEnd: number;
  text: string;
  outline: { symbols: { name: string; qname: string; kind: string; line_start: number; line_end: number; exported: number }[]; sections: { title: string; path: string; line_start: number; line_end: number; kind: string }[] };
  citedBy: { page_id: string; title: string }[];
  /** A group chat (or a document linked there) of theirs filed in a space they cannot open: earlier lines blanked. */
  asReader?: boolean;
  notes: SourceNote[];
  /** Whose it is to delete (src/context/erasure/access.ts); absent when read as one of their chats. */
  erase?: EraseRight;
  /** Chats only: the reading tier right now (src/context/sources/intake/reading.ts `readingDetails`). */
  readingTier?: ReadingTierView;
  lastIngest?: LastIngest;
};

export function useSourceView(detail: Ref<Detail | null>, raw: Ref<boolean>, hl: ComputedRef<{ from: number; to: number } | null>, route: RouteLocationNormalizedLoaded, router: Router) {
  const isChat = computed(() => detail.value?.source.kind === "chat");
  /** The Feishu chat a chat source is (a month of its history too), for its profile and 整理结果. */
  const digestChat = computed(() => (detail.value && !detail.value.source.deletedAt ? chatIdOf(detail.value.source) : null));
  const digestGroup = computed(() => (detail.value?.source.meta?.chatMode ?? detail.value?.source.meta?.chatKind) !== "p2p");
  const larkChatId = computed(() => (detail.value && /^lark:oc_[\w-]+$/.test(detail.value.source.uri) ? detail.value.source.uri.slice(5) : null));
  async function backfill() {
    if (!larkChatId.value) return;
    const days = await promptDialog("回溯这个会话更早的消息", { message: "往前多少天？0 表示全部历史。后台每次采集读几页，按月存成“历史”材料，只保存可检索，不交给整理。", value: "90", okText: "开始回溯" });
    if (days === null) return;
    const n = Math.max(0, Math.floor(Number(days) || 0));
    try {
      const r = await post<{ reachedAt: string | null }>(`/api/lark/chats/${larkChatId.value}/backfill`, { days: n });
      toast(`已安排回溯${n ? `最近 ${n} 天` : "全部历史"}；目前覆盖到 ${r.reachedAt ? fmtTime(r.reachedAt, false) : "首次采集时"}，随飞书采集逐步补齐`, "ok");
    } catch (e) {
      toast((e as Error).message, "error");
    }
  }
  const isMarkdown = computed(() => !!detail.value && readsAsDocument(detail.value.source));
  /** A plugin's parser read it as a table or records (lib/source-display.ts): shown that way first. */
  const display = computed(() => (detail.value && !detail.value.source.deletedAt ? sourceDisplay(detail.value.source.meta) : null));
  const structured = ref<"struct" | "text">("struct");
  const showStructured = computed(() => !!display.value && structured.value === "struct");
  const viewOptions = computed(() => [{ value: "struct", label: display.value?.kind === "table" ? "表格" : "条目" }, { value: "text", label: "原文" }]);
  /** The parsers this space can use (`GET /api/sources/parsers`), to name the one that read a source. */
  const parsers = ref<{ id: string; label: string; plugin: string }[] | null>(null);
  let parsersFor = "";
  async function loadParsers(space: string) {
    if (parsersFor === space) return;
    parsersFor = space;
    try {
      parsers.value = await get<{ id: string; label: string; plugin: string }[]>(`/api/sources/parsers?space=${encodeURIComponent(space)}`);
    } catch {
      parsers.value = null;
      parsersFor = "";
    }
  }
  const parserId = computed<string | null>(() => {
    const p = detail.value?.source.meta?.parser;
    return p && typeof p.id === "string" ? p.id : null;
  });
  watch(parserId, (p) => { if (p && detail.value) void loadParsers(detail.value.source.spaceId); }, { immediate: true });
  /** “由 ×× 读成这样”, or that the plugin that read it is no longer running. */
  const parserLine = computed(() => {
    if (!parserId.value || !parsers.value) return "";
    const p = parsers.value.find((x) => x.id === parserId.value);
    return p ? `由${p.label}读成这样` : "读它的插件停用了";
  });
  function pickLines([from, to]: Lines) {
    void router.replace({ query: { ...route.query, from: String(from), to: String(to) } });
  }
  function rawAt(lines: Lines) {
    structured.value = "text";
    raw.value = true;
    pickLines(lines);
  }
  /** A cited document: the text before, the cited blocks (highlighted, scrolled to) and after. */
  const docParts = computed(() => (detail.value && hl.value ? citedDocumentParts(detail.value.text, detail.value.lineStart, hl.value.from, hl.value.to) : null));
  const citedEl = ref<HTMLElement>();
  /** The lines an outline jump went to: a laid-out document scrolls to that section without marking it as cited. */
  const outlineJump = ref<string | null>(null);
  const jumpedByOutline = computed(() => !!hl.value && outlineJump.value === `${hl.value.from}-${hl.value.to}`);
  // The cited block stays the same element from one jump to the next: follow the range too.
  watch([citedEl, hl], async () => {
    await nextTick();
    citedEl.value?.scrollIntoView({ block: jumpedByOutline.value ? "start" : "center" });
  });
  const outline = computed(() => {
    if (!detail.value) return [];
    const o = detail.value.outline;
    if (o.symbols.length) return o.symbols.filter((s) => !s.qname.includes(".") || s.line_end - s.line_start > 3).map((s) => ({ label: s.qname, qname: s.qname, kind: s.kind, line: s.line_start, end: s.line_end }));
    const seen = new Set<string>();
    return o.sections.filter((s) => s.path && !seen.has(s.path) && seen.add(s.path)).map((s) => ({ label: s.path.split(" / ").pop()!, kind: "", line: s.line_start, end: s.line_end, depth: s.path.split(" / ").length }));
  });

  async function makeCards() {
    if (!detail.value) return;
    await post("/api/learn/generate", { space: detail.value.source.spaceId, sourceIds: [detail.value.source.id] });
    toast("正在生成复习卡片", "ok", "#/learn");
  }

  return {
    isChat, digestChat, digestGroup, larkChatId, backfill, makeCards, isMarkdown, display, structured, showStructured,
    viewOptions, parserId, parserLine, pickLines, rawAt, docParts, citedEl, outlineJump, jumpedByOutline, outline,
  };
}
