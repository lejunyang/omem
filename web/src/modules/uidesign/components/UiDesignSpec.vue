<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { get, onServerEvent } from "../../../api";
import { hasCap } from "../../../lib/caps";
import {
  colorValues, LEVEL_LABEL, modeLabel, originOf, originRef, originText, paintable, ruleText, specUseText, valueText,
  type ComponentEntry, type Pattern, type RawSpec, type SpecDetail, type SpecProposal, type SpecUse, type UdSettings,
} from "../lib/uidesign";
import { state } from "../../../store";
import Icon from "../../../components/Icon.vue";
import Markdown from "../../../components/Markdown.vue";
import SideSheet from "../../../components/SideSheet.vue";
import Skeleton from "../../../components/Skeleton.vue";
import UiDesignProposals from "./UiDesignProposals.vue";
import UiDesignSpecFiles from "./UiDesignSpecFiles.vue";
import UiSegmented from "../../../components/UiSegmented.vue";

/**
 * One design spec (docs/v2/ui-design.md §4) as merged with what it extends: its tokens, components and
 * custom blocks, page patterns and rules, each marked with the spec it comes from; the proposals waiting
 * on it; and its own files, which whoever has `uidesign.spec.edit` edits here. A spec that does not read
 * says which file and field, and opens on its files.
 */
const props = defineProps<{ name: string }>();
const route = useRoute();
const router = useRouter();
const detail = ref<SpecDetail | null>(null);
const owns = ref<Record<string, RawSpec | null>>({});
const failed = ref("");
const pending = ref(0);
const editor = computed(() => hasCap("uidesign.spec.edit"));
let seq = 0;

async function load() {
  const my = ++seq;
  try {
    const d = await get<SpecDetail>(`/api/uidesign/specs/${encodeURIComponent(props.name)}`);
    if (my !== seq) return;
    detail.value = d;
    failed.value = "";
    // What each spec up the chain writes itself, to say where an item comes from.
    const up = await Promise.all(d.chain.slice(1).map((n) => get<SpecDetail>(`/api/uidesign/specs/${encodeURIComponent(n)}`).then((x) => [n, x.own] as const).catch(() => [n, null] as const)));
    if (my !== seq) return;
    owns.value = { [d.name]: d.own, ...Object.fromEntries(up) };
  } catch (e) {
    if (my === seq) failed.value = (e as Error).message;
  }
}
/** Pending proposals on this spec and on what it extends (a proposal may change the team's spec). */
async function loadPending(chain = detail.value?.chain ?? [props.name]) {
  const lists = await Promise.all(chain.map((n) => get<{ proposals: SpecProposal[] }>(`/api/uidesign/specs/${encodeURIComponent(n)}/proposals`).then((r) => r.proposals).catch(() => [])));
  pending.value = lists.flat().length;
}
void load().then(() => loadPending());
let timer: ReturnType<typeof setTimeout> | undefined;
const off = onServerEvent((e) => {
  const ev = e as { type: string; entity?: string };
  if (ev.type === "changed" && (ev.entity === "uidesign-spec" || ev.entity === "uidesign-spec-proposal")) {
    clearTimeout(timer);
    timer = setTimeout(() => { void load(); void loadPending(); }, 400);
  }
});
onBeforeUnmount(() => { ++seq; off(); clearTimeout(timer); });

type Part = "tokens" | "components" | "patterns" | "rules" | "proposals" | "files";
const part = computed<Part>({
  get: () => {
    const q = route.query.part as Part | undefined;
    if (q && ["tokens", "components", "patterns", "rules", "proposals", "files"].includes(q)) return q;
    return detail.value && !detail.value.merged ? "files" : "tokens";
  },
  set: (v) => void router.replace({ query: { ...route.query, part: v } }),
});
const parts = computed(() => [
  { value: "tokens" as const, label: "Token" },
  { value: "components" as const, label: "组件" },
  { value: "patterns" as const, label: "页面模式" },
  { value: "rules" as const, label: "规则" },
  { value: "proposals" as const, label: pending.value ? `提议 ${pending.value}` : "提议" },
  { value: "files" as const, label: "原文件" },
]);

const spec = computed(() => detail.value?.merged ?? null);
const chain = computed(() => detail.value?.chain ?? [props.name]);
const from = (ref: Parameters<typeof originOf>[0]) => originText(originOf(ref, chain.value, owns.value), props.name);
// The spaces whose own settings use it: by default (`uidesign.spec`) or for some folders or pages (`uidesign.specs`).
const spaces = computed<SpecUse[]>(() => state.spaces.flatMap((s) => {
  const ud = (s.settings?.uidesign ?? {}) as UdSettings;
  return [
    ...(ud.specs ?? []).filter((e) => e.spec === props.name).map((e) => ({ id: s.id, name: s.name, default: false, ...(e.label ? { label: e.label } : {}), ...(e.paths ? { paths: e.paths } : {}), ...(e.pages ? { pages: e.pages } : {}), ...(e.maxWidth ? { maxWidth: e.maxWidth } : {}) })),
    ...(ud.spec === props.name ? [{ id: s.id, name: s.name, default: true }] : []),
  ];
}));

const colors = computed(() => Object.entries(spec.value?.tokens.color ?? {}).map(([name, v]) => ({ name, values: colorValues(v, spec.value?.tokens.modes), origin: from(originRef.color(name)) })));
const scales = computed(() => {
  const t = spec.value?.tokens;
  if (!t) return [];
  return [
    { label: "间距", values: t.space, origin: from(originRef.scale("space")) },
    { label: "圆角", values: t.radius, origin: from(originRef.scale("radius")) },
    { label: "字号", values: t.font.size, origin: from(originRef.scale("font.size")) },
    { label: "字重", values: t.font.weight, origin: from(originRef.scale("font.weight")) },
  ];
});
const lineHeights = computed(() => Object.entries(spec.value?.tokens.font.lineHeight ?? {}).map(([name, v]) => ({ name, v, origin: from(originRef.lineHeight(name)) })));
const shadows = computed(() => Object.entries(spec.value?.tokens.shadow ?? {}).map(([name, v]) => ({ name, v, origin: from(originRef.shadow(name)) })));

const openComp = ref<string | null>(null);
const variantCount = (c: ComponentEntry) => Object.values(c.variants ?? {}).reduce((n, vs) => n + Object.keys(vs).length, 0);
const comps = computed(() => (spec.value?.components ?? []).map((c) => ({ c, origin: from(originRef.component(c.name)) })));

const openPattern = ref<Pattern | null>(null);
const patterns = computed(() => (spec.value?.patterns ?? []).map((p) => ({ p, origin: from(originRef.pattern(p.id)) })));

const rules = computed(() => (spec.value?.rules ?? []).map((r) => ({ r, origin: from(originRef.rule(r.id)) })));
const exceptions = computed(() => (spec.value?.exceptions ?? []).map((e) => ({ e, origin: from(originRef.exception(e)) })));
const params = (r: { allow?: number[]; min?: number }) => [r.allow?.length ? `允许 ${r.allow.join("、")}` : "", r.min !== undefined ? `至少 ${r.min}` : ""].filter(Boolean).join("；");
const tolerance = computed(() => {
  const t = spec.value?.tolerance;
  return t ? `长度 ±${t.length}px · 字号 ±${t.fontSize} · 行高 ±${t.lineHeight} · 圆角 ±${t.radius} · 颜色每通道 ±${t.color}` : "";
});
const libraryClasses = computed(() => (spec.value?.libraryClasses ?? []).join("、"));
const showReadme = ref(false);
watch(() => props.name, () => { openComp.value = null; openPattern.value = null; });
</script>

<template>
  <div class="ud-spec">
    <Skeleton v-if="!detail && !failed" variant="text" :rows="8" />
    <div v-else-if="failed" class="card pad err" role="alert">读不到规范 {{ name }}：{{ failed }}</div>
    <template v-else-if="detail">
      <header class="ud-dhead">
        <h2>{{ detail.name }}</h2>
        <p class="muted small">
          <template v-if="chain.length > 1">继承 {{ chain.slice(1).join(" → ") }}</template><template v-else>不继承别的规范</template>
          <template v-if="spaces.length"> · 用在 {{ spaces.map(specUseText).join("；") }}</template>
          <template v-else> · 没有空间直接用它</template>
        </p>
      </header>

      <div v-if="detail.error" class="ud-fault" role="alert">
        <Icon name="alert" :size="16" />
        <div>
          <strong>规范读不了</strong>
          <p class="small">{{ detail.error.spec && detail.error.spec !== detail.name ? `规范 ${detail.error.spec} 的 ` : "" }}<code>{{ detail.error.file }}</code>{{ detail.error.field ? ` · ${detail.error.field}` : "" }}：{{ detail.error.message }}</p>
          <p class="small muted">读不了的时候，检查会报告“规范读不了”而不是当作没有规范。{{ editor ? "在“原文件”里改好这个文件。" : "请有“改设计规范”权限的人修好。" }}</p>
        </div>
      </div>

      <UiSegmented v-model="part" size="sm" :options="parts" aria-label="规范的哪一块" class="ud-parts" />

      <!-- Token -->
      <section v-if="part === 'tokens'" class="ud-part">
        <p v-if="!spec" class="muted">规范读不了，没有合并后的 token。</p>
        <template v-else>
          <h3 class="ud-h">颜色<span class="muted small"> · {{ colors.length }} 个{{ spec.tokens.modes?.length ? `，主题 ${spec.tokens.modes.map(modeLabel).join("、")}` : "" }}</span></h3>
          <p v-if="!colors.length" class="muted small">没有颜色 token。</p>
          <ul v-else class="ud-colors">
            <li v-for="c in colors" :key="c.name">
              <code class="ud-tname" :title="c.name">{{ c.name }}</code>
              <span class="ud-swatches">
                <span v-for="v in c.values" :key="v.mode" class="ud-swatch" :title="`${v.mode ? modeLabel(v.mode) + '：' : ''}${v.value}`">
                  <i v-if="paintable(v.value)" :style="{ background: v.value }" />
                  <span class="small ud-sw-text"><span v-if="v.mode" class="muted">{{ modeLabel(v.mode) }}</span><code>{{ v.value }}</code></span>
                </span>
              </span>
              <span class="ud-origin small muted">{{ c.origin }}</span>
            </li>
          </ul>

          <h3 class="ud-h">档位</h3>
          <dl class="ud-scales">
            <template v-for="s in scales" :key="s.label">
              <dt>{{ s.label }}</dt>
              <dd><span class="ud-steps"><span v-for="v in s.values" :key="v" class="ud-step">{{ v }}</span><span v-if="!s.values.length" class="muted small">没有</span></span><span class="ud-origin small muted">{{ s.origin }}</span></dd>
            </template>
            <template v-if="lineHeights.length">
              <dt>行高</dt>
              <dd><span class="ud-steps"><span v-for="l in lineHeights" :key="l.name" class="ud-step" :title="l.origin">{{ l.name }} {{ l.v }}</span></span></dd>
            </template>
          </dl>

          <template v-if="shadows.length">
            <h3 class="ud-h">阴影</h3>
            <ul class="ud-shadows">
              <li v-for="s in shadows" :key="s.name">
                <span class="ud-shadow" :style="{ boxShadow: s.v }" aria-hidden="true" />
                <span class="ud-shadow-text"><code>{{ s.name }}</code><code class="small muted ud-wrap">{{ s.v }}</code></span>
                <span class="ud-origin small muted">{{ s.origin }}</span>
              </li>
            </ul>
          </template>
          <p v-if="spec.tokens.source?.figma" class="small muted">从 Figma 文件 <code>{{ spec.tokens.source.figma.file }}</code> 导入{{ spec.tokens.source.syncedAt ? `（${spec.tokens.source.syncedAt.slice(0, 10)}）` : "" }}。</p>
        </template>
      </section>

      <!-- Components -->
      <section v-else-if="part === 'components'" class="ud-part">
        <p v-if="!spec" class="muted">规范读不了，没有合并后的组件。</p>
        <p v-else-if="!comps.length" class="muted">没有组件对照。组件库的组件、项目自己画的块写在 <code>components.yaml</code> 里。</p>
        <div v-else class="ud-table-wrap">
          <table class="ud-table">
            <thead><tr><th>名字</th><th>种类</th><th>Figma</th><th>代码</th><th class="n">变体</th><th class="n">覆盖</th><th>该用它代替</th><th>来自</th></tr></thead>
            <tbody>
              <template v-for="{ c, origin } in comps" :key="c.name">
                <tr class="ud-click" :class="{ open: openComp === c.name }" tabindex="0" :aria-expanded="openComp === c.name" @click="openComp = openComp === c.name ? null : c.name" @keydown.enter.prevent="openComp = openComp === c.name ? null : c.name">
                  <td><strong>{{ c.name }}</strong></td>
                  <td><span class="badge" :class="{ accent: c.kind === 'custom' }">{{ c.kind === "custom" ? "自有块" : "组件库" }}</span></td>
                  <td class="small">{{ c.figma?.names?.join("、") || "—" }}</td>
                  <td class="small"><code v-if="c.code?.component || c.code?.path">{{ c.code?.component ?? c.code?.path }}</code><span v-else>—</span></td>
                  <td class="n">{{ variantCount(c) || "—" }}</td>
                  <td class="n">{{ c.overrides?.length || "—" }}</td>
                  <td class="small">{{ c.insteadOf?.join("、") || "—" }}</td>
                  <td class="small muted">{{ origin }}</td>
                </tr>
                <tr v-if="openComp === c.name" class="ud-more"><td colspan="8">
                  <p v-if="c.use" class="small">{{ c.use }}</p>
                  <pre class="ud-yaml">{{ valueText(c) }}</pre>
                </td></tr>
              </template>
            </tbody>
          </table>
        </div>
      </section>

      <!-- Page patterns -->
      <section v-else-if="part === 'patterns'" class="ud-part">
        <p v-if="!spec" class="muted">规范读不了，没有合并后的页面模式。</p>
        <p v-else-if="!patterns.length" class="muted">没有页面模式。一种页面一篇 <code>patterns/&lt;id&gt;.md</code>：什么时候用、由哪些组件组成、有哪些状态。</p>
        <ul v-else class="ud-patterns">
          <li v-for="{ p, origin } in patterns" :key="p.id">
            <button type="button" class="ud-pattern" @click="openPattern = p">
              <span class="t">{{ p.title }}</span>
              <span v-if="p.when" class="small ud-when">{{ p.when }}</span>
              <span class="row wrap ud-chips">
                <span v-for="s in p.states ?? []" :key="s" class="badge">{{ s }}</span>
                <span class="small muted">{{ origin }}</span>
              </span>
            </button>
          </li>
        </ul>
      </section>

      <!-- Rules -->
      <section v-else-if="part === 'rules'" class="ud-part">
        <p v-if="!spec" class="muted">规范读不了，没有合并后的规则。</p>
        <template v-else>
          <h3 class="ud-h">硬规则<span class="muted small"> · 没列的规则不查</span></h3>
          <ul class="ud-rules">
            <li v-for="{ r, origin } in rules" :key="r.id">
              <span class="ud-rule-name">{{ ruleText(r.id) }} <code class="small muted">{{ r.id }}</code></span>
              <span class="badge" :class="{ danger: r.level === 'error', warn: r.level === 'warn' }">{{ LEVEL_LABEL[r.level] }}</span>
              <span class="small">{{ params(r) }}</span>
              <span class="ud-origin small muted">{{ origin }}</span>
            </li>
          </ul>
          <p class="small muted">对照时的容差：{{ tolerance }}</p>
          <p v-if="libraryClasses" class="small muted">组件库的类名前缀：<code>{{ libraryClasses }}</code>。带这些类的元素是组件库自己的，页面检查不查它们的颜色、间距和字号。</p>

          <h3 class="ud-h">例外<span class="muted small"> · {{ exceptions.length }} 条</span></h3>
          <p v-if="!exceptions.length" class="muted small">没有例外。检查页里忽略一个问题时勾“记成例外”，会提议一条到这里。</p>
          <ul v-else class="ud-exceptions">
            <li v-for="({ e, origin }, i) in exceptions" :key="i">
              <div class="row wrap"><strong>{{ ruleText(e.rule) }}</strong><code v-if="e.page" class="small">{{ e.page }}</code><code v-if="e.selector" class="small">{{ e.selector }}</code><code v-if="e.file" class="small">{{ e.file }}</code></div>
              <p class="small">{{ e.reason }}</p>
              <p class="small muted">{{ [e.by, e.at, origin].filter(Boolean).join(" · ") }}</p>
            </li>
          </ul>

          <template v-if="spec.readme.trim()">
            <h3 class="ud-h"><button type="button" class="lnk" :aria-expanded="showReadme" @click="showReadme = !showReadme">说明与软规则（README）{{ showReadme ? "· 收起" : "· 展开" }}</button></h3>
            <Markdown v-if="showReadme" :source="spec.readme" compact />
          </template>
        </template>
      </section>

      <UiDesignProposals v-else-if="part === 'proposals'" :spec="detail.name" :chain="chain" :merged="spec" :editor="editor" @changed="load().then(() => loadPending())" />
      <UiDesignSpecFiles v-else :spec="detail.name" :files="detail.files" :fault="detail.error" :editor="editor" @saved="load" />
    </template>

    <SideSheet v-if="openPattern" :label="`页面模式：${openPattern.title}`" tag="页面模式" :width="640" @close="openPattern = null">
      <template #head><strong class="ellipsis">{{ openPattern.title }}</strong></template>
      <p v-if="openPattern.when" class="small"><span class="muted">什么时候用：</span>{{ openPattern.when }}</p>
      <p v-if="openPattern.components?.length" class="small"><span class="muted">组成：</span>{{ openPattern.components.join("、") }}</p>
      <div v-if="openPattern.states?.length" class="row wrap"><span class="small muted">状态</span><span v-for="s in openPattern.states" :key="s" class="badge">{{ s }}</span></div>
      <p v-if="openPattern.key" class="small"><span class="muted">关键尺寸：</span><code class="ud-wrap">{{ valueText(openPattern.key) }}</code></p>
      <Markdown :source="openPattern.body" compact />
    </SideSheet>
  </div>
</template>

<style scoped>
.ud-spec {
  max-width: 980px;
  display: grid;
  gap: 14px;
}
.ud-dhead h2 {
  font-family: var(--serif);
  font-size: 22px;
  font-weight: 650;
  overflow-wrap: anywhere;
}
.ud-dhead p {
  margin: 4px 0 0;
}
.err {
  color: var(--danger);
}
.ud-fault {
  display: flex;
  gap: 10px;
  padding: 12px 14px;
  border-radius: var(--radius);
  background: var(--danger-soft);
  color: var(--ink);
}
.ud-fault > :first-child {
  color: var(--danger);
  margin-top: 2px;
}
.ud-fault p {
  margin: 4px 0 0;
}
.ud-parts {
  justify-self: start;
}
.ud-part {
  display: grid;
  gap: 10px;
  min-width: 0;
}
.ud-h {
  font-size: 14px;
  font-weight: 650;
  margin-top: 6px;
}
.ud-colors,
.ud-shadows,
.ud-rules,
.ud-exceptions,
.ud-patterns {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
}
.ud-colors li,
.ud-shadows li,
.ud-rules li {
  display: grid;
  grid-template-columns: minmax(110px, 180px) minmax(0, 1fr) auto;
  gap: 4px 12px;
  align-items: center;
  padding: 7px 0;
  border-bottom: 1px solid var(--line);
  min-width: 0;
}
.ud-tname {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ud-swatches {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 14px;
  min-width: 0;
}
.ud-swatch {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.ud-sw-text {
  display: inline-flex;
  gap: 4px;
}
.ud-swatch i {
  width: 18px;
  height: 18px;
  border-radius: 5px;
  border: 1px solid var(--line-strong);
  flex: none;
}
.ud-origin {
  justify-self: end;
  text-align: right;
}
.ud-scales {
  display: grid;
  grid-template-columns: 4em minmax(0, 1fr);
  gap: 8px 12px;
  margin: 0;
}
.ud-scales dt {
  color: var(--muted);
  font-size: 13px;
  padding-top: 2px;
}
.ud-scales dd {
  margin: 0;
  display: flex;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}
.ud-steps {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.ud-step {
  font-family: var(--mono);
  font-size: 12px;
  padding: 1px 7px;
  border-radius: 5px;
  background: var(--sunken);
  border: 1px solid var(--line);
}
.ud-shadow {
  width: 44px;
  height: 26px;
  border-radius: 6px;
  background: var(--panel);
}
.ud-shadow-text {
  display: grid;
  min-width: 0;
}
.ud-wrap {
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.ud-table-wrap {
  overflow-x: auto;
  border: 1px solid var(--line);
  border-radius: var(--radius);
}
.ud-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
.ud-table th {
  text-align: left;
  font-weight: 600;
  color: var(--muted);
  font-size: 12px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--line);
  white-space: nowrap;
}
.ud-table td {
  padding: 8px 10px;
  border-bottom: 1px solid var(--line);
  vertical-align: top;
}
.ud-table .n {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.ud-click {
  cursor: pointer;
}
.ud-click:hover,
.ud-click.open {
  background: var(--hover);
}
.ud-more td {
  background: var(--sunken);
}
.ud-yaml {
  margin: 6px 0 0;
  font-family: var(--mono);
  font-size: 12px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.ud-patterns {
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  gap: 10px;
}
.ud-pattern {
  width: 100%;
  height: 100%;
  text-align: left;
  display: grid;
  gap: 6px;
  align-content: start;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--panel);
  color: inherit;
  cursor: pointer;
  font: inherit;
}
.ud-pattern:hover {
  border-color: var(--line-strong);
}
.ud-pattern .t {
  font-weight: 600;
}
.ud-when {
  color: var(--ink-2);
}
.ud-chips {
  gap: 4px;
}
.ud-rule-name {
  min-width: 0;
}
.ud-rules li {
  grid-template-columns: minmax(0, 1fr) auto minmax(0, auto) auto;
}
.ud-exceptions li {
  padding: 8px 0;
  border-bottom: 1px solid var(--line);
  display: grid;
  gap: 2px;
}
.ud-exceptions p {
  margin: 0;
}
@media (max-width: 760px) {
  .ud-colors li,
  .ud-shadows li,
  .ud-rules li {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .ud-colors li > .ud-swatches,
  .ud-shadows li > .ud-shadow-text {
    grid-column: 1 / -1;
    grid-row: 2;
  }
  .ud-rules li > .small:not(.ud-origin) {
    grid-column: 1 / -1;
  }
}
</style>
