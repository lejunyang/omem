import { computed, ref, watch } from "vue";
import { get, post, type MemoryQuality } from "../../../api";
import { state, toast } from "../../../store";
import type { Ref } from "vue";

export function useMemoryReports(tab: Ref<"list" | "quality" | "recall" | "gaps">, scope: Ref<"space" | "all">) {
  // ---- quality --------------------------------------------------------------------
  const quality = ref<MemoryQuality | null>(null);
  const days = ref(30);
  async function loadQuality() {
    quality.value = await get<MemoryQuality>(`/api/memory-quality?view=memory&days=${days.value}`);
  }
  watch(tab, (t) => t === "quality" && loadQuality());
  watch(days, loadQuality);
  const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "—");

  // ---- recall effectiveness --------------------------------------------------------
  type RecallViaStats = { shown: number; used: number; memories: number; runs: number };
  type RecallStats = { standing: number; upkeepRecalls: number; byVia: Record<"passive" | "lesson" | "recall", RecallViaStats>; total: number; recalled: number; neverRecalled: number; totalRecalls: number; usedRecalls: number; distinctRecalls: number; distinctUsed: number; passiveRecalls: number; passiveUsed: number };
  type RecallRow = { id: string; spaceId: string; kind: string; subject: string; content: string; status: string; agent: string | null; updatedAt: string; recalls: number; used: number; lastRecalledAt: string | null };
  const recall = ref<{ stats: RecallStats; memories: RecallRow[] } | null>(null);
  const recallSort = ref<"recalls" | "never" | "unused" | "recent">("recalls");
  async function loadRecall() {
    const p = new URLSearchParams({ view: "memory", sort: recallSort.value });
    if (scope.value === "space") p.set("space", state.space);
    recall.value = await get(`/api/memory-recall-stats?${p}`);
  }
  watch(tab, (t) => t === "recall" && loadRecall());
  watch(recallSort, loadRecall);
  const effectiveness = (m: RecallRow) => (m.recalls ? Math.round((m.used / m.recalls) * 100) : null);
  // ---- shortcomings seen in daily use ----------------------------------------------------
  type Gaps = {
    failedRuns: { kind: string; n: number; lastError: string; lastRunId: string }[];
    notFound: { messageId: string; question: string; answer: string; at: string }[];
    corrections: { messageId: string; said: string; answer: string; at: string }[];
    rejectedWrites: { n: number; codes: Record<string, number> };
    retracted: { id: string; content: string; note: string }[];
    passive: { shown: number; used: number };
    reactions?: { negative: { messageId: string; runId: string | null; emoji: string; actorKind: string; at: string; answer: string }[]; positive: number };
  };
  const gaps = ref<Gaps | null>(null);
  const gapDays = ref(7);
  async function loadGaps() {
    gaps.value = await get<Gaps>(`/api/shortcomings?days=${gapDays.value}`);
    dream.value = await get<Dream>("/api/dream/status").catch(() => null);
  }
  // The nightly dream that works through these signals (src/kernel/agent/jobs.ts "dream").
  type Dream = { enabled: boolean; cron: string | null; next: string | null; lastDreamAt: string | null; lastRun: { id: string; status: string; at: string } | null; digestExperiences: number };
  const dream = ref<Dream | null>(null);
  const DREAM_HINT = "omem.memory.dreamHintSeen";
  const dreamHintSeen = ref((() => {
    try {
      return localStorage.getItem(DREAM_HINT) === "1";
    } catch {
      return false;
    }
  })());
  function hideDreamHint() {
    dreamHintSeen.value = true;
    try {
      localStorage.setItem(DREAM_HINT, "1");
    } catch {}
  }
  const dreaming = ref(false);
  async function dreamNow() {
    dreaming.value = true;
    try {
      await post("/api/schedules/dream/run");
      toast("已开始整理，完成后在“运行”里看报告", "ok");
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      dreaming.value = false;
    }
  }
  watch(tab, (t) => t === "gaps" && loadGaps());
  watch(gapDays, loadGaps);
  const gapsEmpty = computed(() => !!gaps.value && !gaps.value.notFound.length && !gaps.value.corrections.length && !gaps.value.failedRuns.length && !gaps.value.retracted.length && !gaps.value.rejectedWrites.n && !gaps.value.reactions?.negative.length);
  const actorLabel: Record<string, string> = { owner: "你", member: "其他用户", guest: "访客" };
  const verdictClass = (v: string | null) => (v === "keep" ? "ok" : v === "retract" ? "danger" : v === "rewrite" ? "warn" : "");

  return {
    quality, days, loadQuality, pct, recall, recallSort, effectiveness, gaps, gapDays, dream, dreamHintSeen,
    hideDreamHint, dreaming, dreamNow, gapsEmpty, actorLabel, verdictClass,
  };
}
