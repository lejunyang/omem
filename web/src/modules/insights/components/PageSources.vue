<script setup lang="ts">
import { computed, ref } from "vue";
import { put } from "../../../api";
import { fmt } from "../../../lib/time";
import { runKindLabel, toast } from "../../../store";
import HelpText from "../../../ui/HelpText.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import type { Section } from "../../../../../src/loops/insights/types";

/**
 * 留下了什么那一节里的来源表：每类来源写的页面，写成后 30 天内有没有被搜到、被打开，它的新页面现在是照常写还是收紧了
 * （src/context/wiki/distill/page-sources.ts 每天凌晨算一次）。本人能给某一类选“不要收紧”，随时改回。
 */
const props = defineProps<{ section: Section; owner: boolean }>();
type Sources = NonNullable<Section["pageSources"]>;
type Source = Sources["sources"][number];
const ORIGIN = { asked: "有人问过", guess: "推测会用到" };

// 选了以后接口直接交回整份结果，不用把这一节重新数一遍。
const saved = ref<Sources | null>(null);
const state = computed(() => saved.value ?? props.section.pageSources ?? null);
const busy = ref("");
const keyOf = (s: Source) => `${s.kind}/${s.origin}`;
const nameOf = (s: Source) => `${runKindLabel[s.kind] ?? s.kind} · ${ORIGIN[s.origin]}`;
const day = (at: string) => fmt(at, { month: "numeric", day: "numeric" });
const share = (n: number, s: Source) => (s.pages ? `${Math.round((1000 * n) / s.pages) / 10}%` : "—");

function pace(s: Source): { text: string; detail?: string } {
  if (s.tight) return { text: `收紧，从 ${day(s.tight.since)} 起`, detail: `${s.tight.why}${s.turning ? `。从 ${day(s.turning)} 起回到了一半以上，连着 7 天就放开` : ""}` };
  if (s.origin === "asked") return { text: "照常", detail: "有人问过的不收紧" };
  if (s.keep) return { text: "照常", detail: "你选了不要收紧" };
  if (s.need) return { text: "照常", detail: `还在攒数据，差 ${"pages" in s.need ? `${s.need.pages} 页` : `${s.need.days} 天`}` };
  return { text: "照常", detail: s.turning ? `从 ${day(s.turning)} 起不到平均的一半，连着 7 天就收紧` : undefined };
}

async function setKeep(s: Source, keep: boolean) {
  busy.value = keyOf(s);
  try {
    saved.value = await put<Sources>("/api/wiki/page-sources", { source: keyOf(s), keep });
    toast(keep ? `“${nameOf(s)}”不再收紧` : `“${nameOf(s)}”改回按数据定`, "ok");
  } catch (e) { toast((e as Error).message, "error"); }
  finally { busy.value = ""; }
}
</script>

<template>
  <div class="sources" data-block="page-sources">
    <div class="head">
      <h4>各类来源写的页面，后来有没有人用</h4>
      <HelpText>按“谁建的页、因为什么建”分。数的是写成满 30 天的最近 100 页，在写成后 30 天内有没有被回答搜到、被打开。推测会用到的某一类，两样都不到全部来源平均的一半，连着 7 天就收紧：它提名的新页面排在后面，一天最多占一半的写作批数，夜里补写也减半。回到一半以上连着 7 天就放开。每次变化都记在“进化”页的变化记录里。</HelpText>
    </div>
    <p v-if="!state" class="muted small">每天凌晨算一次，还没有算过。</p>
    <p v-else-if="!state.sources.length" class="muted small">还没有分得出来由的页面。</p>
    <template v-else>
      <div class="table-scroll" tabindex="0" aria-label="各类来源写的页面和名额">
        <table>
          <thead><tr>
            <th scope="col">来源</th><th scope="col" class="num">满 30 天的页</th><th scope="col" class="num">被搜到</th><th scope="col" class="num">被打开</th>
            <th scope="col">新页面的名额</th><th v-if="owner" scope="col">不要收紧</th>
          </tr></thead>
          <tbody>
            <tr v-for="s in state.sources" :key="keyOf(s)" :class="{ tight: s.tight }">
              <th scope="row">{{ nameOf(s) }}</th>
              <td class="num">{{ s.pages }}</td>
              <td class="num">{{ share(s.found, s) }}</td>
              <td class="num">{{ share(s.opened, s) }}</td>
              <td class="pace"><span class="now">{{ pace(s).text }}</span><span v-if="pace(s).detail" class="muted">{{ pace(s).detail }}</span></td>
              <td v-if="owner"><UiCheckbox v-if="s.origin === 'guess'" switch size="sm" :model-value="s.keep" :disabled="busy === keyOf(s)" :aria-label="`${nameOf(s)}不要收紧`" @change="setKeep(s, $event)" /></td>
            </tr>
          </tbody>
        </table>
      </div>
      <p class="small muted">{{ fmt(state.at, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) }} 算的，不随上面选的日期变。<template v-if="state.average">页数够的来源平均：被搜到 {{ state.average.found }}%，被打开 {{ state.average.opened }}%。</template></p>
    </template>
  </div>
</template>

<style scoped>
.sources { display: grid; gap: 8px; min-width: 0; }
.head { display: grid; gap: 4px; max-width: 56em; }
h4 { margin: 0; font-size: 13px; font-weight: 600; }
.sources > p { margin: 0; }
.table-scroll { overflow-x: auto; min-width: 0; max-width: 100%; }
table { border-collapse: collapse; width: 100%; font-size: 12px; font-variant-numeric: tabular-nums; }
th, td { border-bottom: 1px solid var(--line); padding: 8px 10px 8px 0; text-align: left; vertical-align: top; }
thead th { font-weight: 500; color: var(--muted); white-space: nowrap; }
tbody th { font-weight: normal; white-space: nowrap; }
.num { text-align: right; white-space: nowrap; padding-right: 16px; }
.pace { min-width: 16em; }
.pace .now { display: block; }
.tight .now { font-weight: 600; }
.pace .muted { display: block; margin-top: 2px; line-height: 1.5; overflow-wrap: anywhere; }
</style>
