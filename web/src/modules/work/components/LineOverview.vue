<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { ApiError, get, onServerEvent, put } from "../../../api";
import Skeleton from "../../../ui/Skeleton.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import VirtualList from "../../../ui/VirtualList.vue";
import LineOverviewItem from "./LineOverviewItem.vue";
import { COUNT_COLUMNS, type LineOverview, type OverviewItem } from "../lib/line-overview";
import { relTime, toast } from "../../../store";

/**
 * 近况 of a shared line, in 人和群 on its page (GET /api/work/lines/:id/overview): each person's counts, who
 * waits on whom, the open items in the server's order and those no group is linked to. When asking for
 * progress is on (`settings` from GET /api/work/:id), the line's own switch and the last seven days of asking.
 * Only for a shared line: the page decides that from its `people` before mounting this.
 */
const props = defineProps<{ lineId: string; settings?: { ask: boolean } | null }>();
const emit = defineEmits<{ changed: [] }>();

const data = ref<LineOverview | null>(null);
const loading = ref(true), error = ref("");
/** The person picked in the table (their items only) and whether the whole list is open. */
const who = ref<string | null>(null);
const all = ref(false);
let seq = 0;
async function load() {
  const n = ++seq, want = props.lineId;
  try {
    const r = await get<LineOverview>(`/api/work/lines/${encodeURIComponent(want)}/overview`);
    if (n === seq) { data.value = r; error.value = ""; }
  } catch (e) {
    if (n === seq) error.value = (e as Error).message;
  } finally {
    if (n === seq) loading.value = false;
  }
}
watch(() => props.lineId, () => { data.value = null; loading.value = true; who.value = null; all.value = false; void load(); }, { immediate: true });
let timer: ReturnType<typeof setTimeout> | undefined;
const off = onServerEvent((e) => {
  if (e.type !== "changed" || e.entity !== "item") return;
  clearTimeout(timer);
  timer = setTimeout(() => void load(), 800);
});
onBeforeUnmount(() => { ++seq; off(); clearTimeout(timer); });

const names = computed(() => new Map((data.value?.people ?? []).map((p) => [p.userId, p.name])));
const nameOf = (id: string) => names.value.get(id) ?? "别人";

// ---- 按人筛选 -------------------------------------------------------------------------------------
function pickPerson(id: string) {
  who.value = who.value === id ? null : id;
  all.value = false;
}
const filtered = computed(() => (data.value?.items ?? []).filter((i) => !who.value || i.ownerId === who.value));

// ---- 未结的事 -------------------------------------------------------------------------------------
const CAP = 12, VIRTUAL_AT = 40;
const shown = computed(() => (all.value ? filtered.value : filtered.value.slice(0, CAP)));
/** Counted above and not listed: the reader may not open them. Of one person only while the list is whole. */
const hidden = computed(() => {
  const d = data.value;
  if (!d) return 0;
  if (!who.value) return d.hidden;
  return d.more ? 0 : (d.people.find((p) => p.userId === who.value)?.open ?? 0) - filtered.value.length;
});
const byId = computed(() => new Map((data.value?.items ?? []).map((i) => [i.id, i])));

// ---- 没有关联群的 ---------------------------------------------------------------------------------
const noChatOpen = ref(false);
const noChatItems = computed(() => (data.value?.noChat ?? []).map((id) => byId.value.get(id)).filter((i): i is OverviewItem => !!i));

// ---- 这条线每天问进度 -----------------------------------------------------------------------------
const saving = ref(false), refused = ref("");
async function setAsk(on: boolean) {
  if (saving.value) return;
  saving.value = true;
  try {
    await put(`/api/lines/${encodeURIComponent(props.lineId)}/settings`, { ask: on });
    toast(on ? "这条线每天会问进度" : "这条线不再问进度，别的线照常", "ok");
    emit("changed");
  } catch (e) {
    if (e instanceof ApiError && e.status === 403) refused.value = e.message;
    else toast((e as Error).message, "error");
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <section class="line-overview" aria-labelledby="lo-title">
    <h3 id="lo-title" class="sh">近况<span v-if="data" class="gen">{{ relTime(data.generatedAt) }}算的</span></h3>
    <Skeleton v-if="loading" variant="lines" :rows="5" />
    <p v-else-if="error && !data" class="small muted">近况没取到：{{ error }} <button type="button" class="lnk" @click="load">重试</button></p>
    <template v-else-if="data">
      <div class="table-wrap">
        <table class="counts">
          <thead>
            <tr><th scope="col" class="nm">人</th><th v-for="c in COUNT_COLUMNS" :key="c.key" scope="col">{{ c.label }}</th></tr>
          </thead>
          <tbody>
            <tr v-for="p in data.people" :key="p.userId" :class="{ on: who === p.userId }">
              <th scope="row" class="nm">
                <button type="button" class="pick" :aria-pressed="who === p.userId" :title="who === p.userId ? '看所有人的' : `只看${p.name}的事`" @click="pickPerson(p.userId)">{{ p.name }}</button>
              </th>
              <td v-for="c in COUNT_COLUMNS" :key="c.key" :class="{ zero: !p[c.key], loud: c.loud && p[c.key] > 0 }">{{ p[c.key] }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-if="data.waits.length" class="waits">
        <h4 class="sh2">谁在等谁</h4>
        <p v-for="w in data.waits" :key="w.from + w.to" class="wait">
          <span><strong>{{ nameOf(w.from) }}</strong> 在等 <strong>{{ nameOf(w.to) }}</strong> · {{ w.itemIds.length + (w.hidden ?? 0) }} 件</span>
          <span v-if="w.itemIds.length" class="wlinks">
            <template v-for="(id, k) in w.itemIds.slice(0, 3)" :key="id"><template v-if="k">、</template><router-link :to="`/work/${id}`">{{ byId.get(id)?.title ?? "那件事" }}</router-link></template>
            <template v-if="w.itemIds.length > 3 || w.hidden"> 等</template>
          </span>
        </p>
      </div>

      <div class="open">
        <h4 class="sh2">
          {{ who ? `${nameOf(who)}没结的` : "没结的" }}<span class="muted"> {{ filtered.length }}{{ data.more && !who ? "+" : "" }} 件</span>
          <button v-if="who" type="button" class="lnk small" @click="who = null">看所有人的</button>
        </h4>
        <p v-if="!filtered.length && !hidden" class="small muted">{{ who ? "这个人在这条线上没有没结的事。" : "这条线上的事都结了。" }}</p>
        <!-- A long list opened in full renders only the rows near the viewport. -->
        <VirtualList v-else-if="shown.length > VIRTUAL_AT" class="items" :items="shown" :item-key="(i: OverviewItem) => i.id" :estimate="52">
          <template #default="{ item: i }"><LineOverviewItem :item="i" :names="names" :show-owner="!who" :space="data.line.spaceId" :signals="data.signals?.[i.id]" /></template>
        </VirtualList>
        <div v-else-if="shown.length" class="items">
          <LineOverviewItem v-for="i in shown" :key="i.id" :item="i" :names="names" :show-owner="!who" :space="data.line.spaceId" :signals="data.signals?.[i.id]" />
        </div>
        <button v-if="filtered.length > CAP" type="button" class="lnk small" @click="all = !all">{{ all ? "收起" : `再看 ${filtered.length - CAP} 件` }}</button>
        <p v-if="hidden" class="small muted">{{ filtered.length ? "另有 " : "" }}{{ hidden }} 件你看不到内容，只算进上面的数：别人标了等待、稍后的，或你没有权限看的。</p>
        <p v-if="data.more" class="small muted">只列了前 200 件，过了截止和卡得久的在前面。</p>
      </div>

      <div v-if="data.noChat.length" class="nochat small">
        <button type="button" class="lnk" :aria-expanded="noChatOpen" @click="noChatOpen = !noChatOpen">{{ data.noChat.length }} 件没有关联群</button>
        <span class="muted">：问进度时没法在群里问。</span>
        <ul v-if="noChatOpen">
          <li v-for="i in noChatItems" :key="i.id"><router-link :to="`/work/${i.id}`">{{ i.title }}</router-link><span class="muted"> · {{ nameOf(i.ownerId) }}</span></li>
          <li v-if="noChatItems.length < data.noChat.length" class="muted">还有 {{ data.noChat.length - noChatItems.length }} 件不在上面的清单里</li>
        </ul>
      </div>

      <div v-if="settings" class="ask-row">
        <div class="ask-text">
          <span>这条线每天问进度</span>
          <span class="small muted">{{ refused || "工作日 10 点到 19 点，机器人在事项相关的群里问卡住、快到期的事；关掉只停这条线。" }}</span>
          <span v-if="data.asks" class="small muted">最近 7 天问了 {{ data.asks.asked }} 次，答了 {{ data.asks.answered }} 次，没回答 {{ data.asks.unanswered }} 次，没处问 {{ data.asks.noChat }} 件</span>
        </div>
        <UiCheckbox :model-value="settings.ask" switch size="sm" :disabled="saving || !!refused" aria-label="这条线每天问进度" @change="setAsk" />
      </div>
    </template>
  </section>
</template>

<style scoped>
.line-overview { display: grid; gap: 16px; min-width: 0; margin-bottom: 14px; grid-template-columns: minmax(0, 1fr); }
.sh { font-size: 12px; font-weight: 600; letter-spacing: 0.04em; color: var(--muted); margin: 0; display: flex; gap: 8px; align-items: baseline; }
.gen { font-weight: 400; letter-spacing: 0; }
.sh2 { font-size: 13px; font-weight: 600; margin: 0 0 4px; display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
.sh2 .muted { font-weight: 400; }
.table-wrap { overflow-x: auto; min-width: 0; }
.counts { border-collapse: collapse; width: 100%; max-width: 620px; font-size: 13.5px; font-variant-numeric: tabular-nums; }
.counts th, .counts td { padding: 6px 8px; text-align: right; border-bottom: 1px solid var(--line); white-space: nowrap; }
.counts thead th { font-size: 12px; font-weight: 500; color: var(--muted); }
.counts .nm { text-align: left; width: 100%; }
.counts td.zero { color: color-mix(in srgb, var(--muted) 55%, var(--bg)); }
.counts td.loud { color: var(--warn); font-weight: 650; }
.counts tr.on { background: var(--accent-soft); }
.pick { all: unset; cursor: pointer; font-weight: 600; color: var(--ink); }
.pick:hover { text-decoration: underline; text-underline-offset: 3px; text-decoration-color: var(--line-strong); }
.pick:focus-visible { outline: 2px solid var(--accent); border-radius: 4px; }
.waits, .open { display: grid; gap: 2px; min-width: 0; }
.wait { margin: 0; font-size: 13.5px; line-height: 1.6; display: flex; flex-wrap: wrap; gap: 0 8px; }
.wlinks { color: var(--muted); }
.items { min-width: 0; border-top: 1px solid var(--line); }
div.items { display: grid; }
.open > .lnk { justify-self: start; margin-top: 4px; }
.nochat ul { margin: 6px 0 0; padding-left: 18px; display: grid; gap: 2px; }
.ask-row { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; padding: 10px 12px; border-radius: var(--radius); background: var(--sunken); min-width: 0; }
.ask-text { flex: 1; min-width: 0; display: grid; gap: 2px; font-size: 14px; }
</style>
