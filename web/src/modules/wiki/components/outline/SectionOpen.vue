<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { get, onServerEvent } from "../../../../api";
import { citeClick, lineRoute } from "../../../../lib/cite-click";
import { dayKey, fromWallDate } from "../../../../lib/time";
import { pageRoute } from "../../../../lib/wiki-references";
import { relTime, state } from "../../../../store";
import Icon from "../../../../ui/Icon.vue";
import RichText from "../../../../ui/RichText.vue";
import Skeleton from "../../../../ui/Skeleton.vue";
import UiDateTime from "../../../../ui/UiDateTime.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import VirtualList from "../../../../ui/VirtualList.vue";
import { fieldGaps, fieldText, type Section } from "../../lib/outline";

/**
 * 打开一栏（docs/v2/context/wiki-outline.md“打开一栏”）：页面和各自写的字段，旁边是现查的内容。
 * 一次按一个字段筛，条件留在地址里，刷新和转给别人都还在。
 */
type FieldValue = { name: string; state: "filled" | keyof typeof fieldGaps; value?: string | number };
type Row = { ref: string; title: string; note?: string; status?: string; updatedAt?: string; href?: string };
type Opened = {
  section: Section; total: number; unsaid: number; /** 在这个目录下、还没归到栏目里的。 */ unfiled: number;
  pages: { slug: string; title: string; summary: string; updatedAt: string; stale: number; visibility?: string; fields?: FieldValue[] }[];
  contents: { kind: string; label: string; where: string; rows: Row[]; more: boolean; problem?: string }[];
};
/** `slugs`：这个空间有哪些页，目录下有说明页就给个入口。 */
const props = defineProps<{ space: string; id: string; editable: boolean; slugs: string[] }>();
const emit = defineEmits<{ edit: []; file: [] }>();
const route = useRoute(), router = useRouter();
const spaceName = computed(() => state.spaces.find(s => s.id === props.space)?.name ?? props.space);

// ---------------------------------------------------------------- 按一个字段筛
const text = (key: string) => (typeof route.query[key] === "string" ? route.query[key] : "");
const by = computed(() => text("by"));
const rule = computed(() => opened.value?.section.fields?.find(f => f.name === by.value));
const missing = computed(() => text("missing") === "1");
const filter = computed(() => {
  const f = { from: text("from"), to: text("to"), is: text("is") }, said = Object.entries(f).filter(([, v]) => v);
  return by.value && (said.length || missing.value) ? JSON.stringify([{ name: by.value, ...Object.fromEntries(said), ...(missing.value && { missing: true }) }]) : "";
});
function narrow(patch: Record<string, string>) {
  const next = Object.entries({ ...route.query, ...patch }).filter(([, v]) => v !== "");
  void router.replace({ query: Object.fromEntries(next) });
}
const pick = (name: string) => narrow({ by: name, from: "", to: "", is: "", missing: "" });
const isoOf = (day: string) => { const [y, m, d] = day.split("-").map(Number); return y ? fromWallDate(new Date(y, (m || 1) - 1, d || 1, 12)).toISOString() : null; };

// ---------------------------------------------------------------- 读
const opened = ref<Opened>(), error = ref(""), busy = ref(false);
let turn = 0;
async function load() {
  const mine = ++turn;
  busy.value = true;
  try {
    const r = await get<Opened>(`/api/wiki/${encodeURIComponent(props.space)}/sections/${encodeURIComponent(props.id)}/open${filter.value ? `?fields=${encodeURIComponent(filter.value)}` : ""}`);
    if (mine === turn) (opened.value = r), (error.value = "");
  } catch (e) {
    if (mine === turn) (opened.value = undefined), (error.value = (e as Error).message);
  } finally {
    if (mine === turn) busy.value = false;
  }
}
watch(() => [props.space, props.id], () => { opened.value = undefined; whole.value = new Set(); });
watch(() => [props.space, props.id, filter.value], load, { immediate: true });
let timer: ReturnType<typeof setTimeout> | undefined;
const off = onServerEvent((e) => {
  if (e.type === "changed" && (!e.spaceId || e.spaceId === props.space)) timer ??= setTimeout(() => { timer = undefined; void load(); }, 3000);
});
onBeforeUnmount(() => { ++turn; off(); clearTimeout(timer); });

// ---------------------------------------------------------------- 列
const intro = computed(() => { const slug = `${opened.value?.section.folder}/index`; return props.slugs.includes(slug) ? slug : ""; });
const short = (v: string | number) => { const s = String(v).replace(/\s+/g, " "); return s.length > 60 ? `${s.slice(0, 60)}…` : s; };
/** 先列这么多条，其余的点开。 */
const FEW = 8;
const whole = ref(new Set<number>());
const more = (i: number) => { whole.value = new Set([...whole.value, i]); };
const link = (r: Row) => (r.href?.startsWith("omem:") ? { "data-omem": r.href } : r.ref.startsWith("src:") ? { "data-cite": "source", "data-ref": r.ref.slice(4) } : undefined);
const to = (r: Row) => (r.ref.startsWith("item:") ? lineRoute(props.space, r.ref.slice(5)) : r.ref.startsWith("req:") ? `/code/reqs/${encodeURIComponent(r.ref.slice(4))}` : undefined);
const follow = (e: MouseEvent) => void citeClick(e, { space: props.space, go: (path) => void router.push(path) });
const live = ref<HTMLElement>();
</script>

<template>
  <div class="section-open" :class="{ alone: !opened?.contents.length }">
    <article>
      <div class="crumbs muted small"><router-link :to="`/wiki/${encodeURIComponent(space)}`">{{ spaceName }}</router-link></div>
      <Skeleton v-if="!opened && busy" variant="text" :rows="12" />
      <div v-else-if="error" class="empty">
        <h3>这一栏打不开</h3>
        <p>{{ error }}</p>
        <button v-if="filter" type="button" class="btn" @click="pick('')">去掉筛选再看</button>
        <router-link v-else :to="`/wiki/${encodeURIComponent(space)}`" class="btn">返回目录</router-link>
      </div>
      <template v-else-if="opened">
        <h1>{{ opened.section.name }}</h1>
        <p class="lead">{{ opened.section.answers }}</p>
        <div class="meta row wrap small">
          <router-link v-if="intro" :to="pageRoute(space, intro)">目录说明</router-link>
          <button v-if="opened.contents.length" type="button" class="link jump" @click="live?.scrollIntoView({ behavior: 'smooth', block: 'start' })">另外列出 {{ opened.contents.map(c => `${c.label} ${c.rows.length}${c.more ? "+" : ""}`).join("、") }}</button>
          <span class="spacer" />
          <button v-if="editable" type="button" class="btn ghost sm" @click="emit('edit')"><Icon name="edit" :size="14" />改这一栏</button>
        </div>
        <div v-if="opened.total && opened.section.fields?.length" class="filters">
          <UiSelect :model-value="by" width="160px" aria-label="按哪一项筛" :options="[{ value: '', label: '全部页面' }, ...opened.section.fields.map(f => ({ value: f.name, label: `按${f.name}筛`, hint: fieldText(f) }))]" @update:model-value="pick" />
          <template v-if="rule">
            <template v-if="rule.type === 'date'">
              <div class="day"><UiDateTime date-only :model-value="isoOf(text('from'))" placeholder="从哪天起" :aria-label="`${rule.name}从哪天起`" @update:model-value="v => narrow({ from: v ? dayKey(v) : '' })" /></div>
              <div class="day"><UiDateTime date-only :model-value="isoOf(text('to'))" placeholder="到哪天为止" :aria-label="`${rule.name}到哪天为止`" @update:model-value="v => narrow({ to: v ? dayKey(v) : '' })" /></div>
            </template>
            <template v-else-if="rule.type === 'number'">
              <input class="input num" type="number" :value="text('from')" placeholder="不小于" :aria-label="`${rule.name}不小于`" @change="narrow({ from: ($event.target as HTMLInputElement).value })" />
              <input class="input num" type="number" :value="text('to')" placeholder="不大于" :aria-label="`${rule.name}不大于`" @change="narrow({ to: ($event.target as HTMLInputElement).value })" />
            </template>
            <UiSelect v-else-if="rule.type === 'choice'" :model-value="text('is')" width="160px" :aria-label="`${rule.name}是哪个`" :options="[{ value: '', label: '哪个都行' }, ...(rule.options ?? []).map(o => ({ value: o, label: o }))]" @update:model-value="v => narrow({ is: v })" />
            <input v-else class="input words" type="search" :value="text('is')" placeholder="含哪些字" :aria-label="`${rule.name}含哪些字`" @change="narrow({ is: ($event.target as HTMLInputElement).value.trim() })" />
            <button type="button" class="btn" :aria-pressed="missing" @click="narrow({ missing: missing ? '' : '1' })">只看没写好的</button>
          </template>
        </div>
        <p v-if="opened.total" class="small muted note" role="status">{{ filter ? `${opened.pages.length} / ` : "" }}{{ opened.total }} 页<template v-if="opened.unsaid && !missing">，另有 {{ opened.unsaid }} 页还没写好{{ by }}，没法按它筛。<button type="button" class="link" @click="narrow({ from: '', to: '', is: '', missing: '1' })">看是哪几页</button></template></p>
        <p v-if="opened.unfiled" class="small muted note">目录 {{ opened.section.folder }}/ 下还有 {{ opened.unfiled }} 页没归到栏目里，没列在这儿。<button v-if="editable" type="button" class="link" @click="emit('file')">去归栏</button></p>
        <p v-if="!opened.pages.length" class="muted none">{{ opened.total ? "没有符合条件的页面。" : "这一栏还没有页面。" }}</p>
        <VirtualList v-else :items="opened.pages" :item-key="p => p.slug" :estimate="96">
          <template #default="{ item: p }">
            <section class="entry">
              <h2><router-link :to="pageRoute(space, p.slug)">{{ p.title }}</router-link></h2>
              <RichText v-if="p.summary" class="summary" :text="p.summary" :space="space" :lines="2" />
              <div class="details small muted">
                <template v-for="f in p.fields" :key="f.name">
                  <span v-if="f.value !== undefined" class="value">{{ f.name }} <b>{{ short(f.value) }}</b></span>
                  <span v-if="f.state !== 'filled'" class="warn-text">{{ fieldGaps[f.state](f.name) }}</span>
                </template>
                <span v-if="p.stale" class="warn-text">引用的材料已变化</span>
                <span v-if="p.visibility === 'private'">仅私下</span>
                <span>{{ relTime(p.updatedAt) }}更新</span>
              </div>
            </section>
          </template>
        </VirtualList>
      </template>
    </article>

    <aside v-if="opened?.contents.length" ref="live" class="live" aria-label="现查的内容" @click="follow">
      <section v-for="(c, i) in opened.contents" :key="i">
        <h2>{{ c.label }}</h2>
        <p v-if="c.where" class="small muted">{{ c.where }}</p>
        <p v-if="c.problem" class="small warn-text">列不出来：{{ c.problem }}</p>
        <p v-else-if="!c.rows.length" class="small muted">现在没有。</p>
        <ul v-else>
          <li v-for="r in whole.has(i) ? c.rows : c.rows.slice(0, FEW)" :key="r.ref">
            <a v-if="link(r)" href="#" v-bind="link(r)">{{ r.title }}</a>
            <router-link v-else-if="to(r)" :to="to(r)!">{{ r.title }}</router-link>
            <span v-else>{{ r.title }}</span>
            <span class="small muted">{{ [r.status, r.note, r.updatedAt && `${relTime(r.updatedAt)}更新`].filter(Boolean).join("，") }}</span>
          </li>
        </ul>
        <button v-if="c.rows.length > FEW && !whole.has(i)" type="button" class="link small" @click="more(i)">再列 {{ c.rows.length - FEW }} 条</button>
        <p v-else-if="c.more" class="small muted">只列前 {{ c.rows.length }} 条。</p>
      </section>
    </aside>
  </div>
</template>

<style scoped>
.section-open { display: grid; grid-template-columns: minmax(0, 760px) minmax(0, 260px); justify-content: center; align-items: start; gap: 40px; overflow-wrap: anywhere; }
.section-open.alone { grid-template-columns: minmax(0, 760px); }
article { min-width: 0; }
.crumbs { margin-bottom: 10px; }
h1 { font: 700 32px/1.35 var(--serif); letter-spacing: -.01em; margin: 0 0 10px; }
.lead { font-size: 16.5px; line-height: 1.7; color: var(--ink-2); margin: 0 0 14px; }
.meta { gap: 6px 14px; align-items: center; padding-bottom: 12px; border-bottom: 1px solid var(--line); }
.link { padding: 0; border: 0; background: none; color: var(--accent); font: inherit; text-align: left; cursor: pointer; }
.link:hover { text-decoration: underline; }
/* 旁边摆得下时不用跳。 */
.jump { display: none; }
.filters { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 14px 0 0; }
.day { width: 150px; }
.num { width: 110px; }
.words { flex: 1 1 160px; max-width: 240px; min-width: 0; }
.filters button[aria-pressed="true"] { color: var(--accent); border-color: var(--accent); }
.note { margin: 10px 0 0; font-variant-numeric: tabular-nums; }
.note + .note { margin-top: 2px; }
.none { padding: 24px 0; }
.entry { position: relative; display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; padding: 16px 0; border-bottom: 1px solid var(--line); }
.entry h2 { margin: 0; font-size: 17px; font-weight: 600; }
.entry h2 a { color: var(--ink); }
.entry h2 a::after { content: ""; position: absolute; inset: 0; }
.entry:hover h2 a { color: var(--accent); }
.summary { color: var(--ink-2); font-size: 14px; line-height: 1.65; }
.summary :deep(a) { position: relative; }
.details { display: flex; flex-wrap: wrap; gap: 4px 12px; }
.value b { font-weight: 500; color: var(--ink-2); font-variant-numeric: tabular-nums; }
.warn-text { color: var(--warn); }
.live { display: grid; grid-template-columns: minmax(0, 1fr); gap: 24px; padding-top: 34px; scroll-margin-top: 12px; }
.live h2 { margin: 0; font-size: 14px; font-weight: 650; }
.live p { margin: 2px 0 0; }
.live ul { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; margin: 10px 0 0; padding: 0; list-style: none; font-size: 14px; line-height: 1.5; }
.live li { display: grid; gap: 1px; }
.live section > .link { margin-top: 10px; }
@media (max-width: 1180px) {
  .section-open { grid-template-columns: minmax(0, 760px); gap: 28px; }
  .live { padding-top: 20px; border-top: 1px solid var(--line); }
  .jump { display: inline; }
}
@media (max-width: 760px) { h1 { font-size: 26px; } }
</style>
