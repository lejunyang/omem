<script lang="ts">
export type ChangeBlock = { kind: "same" | "del" | "add"; text: string; rewrite?: boolean };
export type ChangeFile = { path: string; name: string; status: "added" | "removed" | "changed"; format?: "md" | "text"; counts: { removed: number; added: number; rewrite: number }; blocks: ChangeBlock[] };
</script>

<script setup lang="ts">
import { computed, ref } from "vue";
import { diffLayout, splitFits } from "../../lib/diffLayout";
import Markdown from "../Markdown.vue";

/**
 * The before and after of texts that say how omem works (a skill, a profile, a rule's settings, a
 * proposed prompt), paragraph by paragraph: what went is red, what came is green, unchanged runs fold
 * into “N 段没变”. Read in one column, or old and new side by side with a rewritten paragraph beside the
 * one it replaces (lib/diffLayout, the same choice as code diffs; one column on a narrow screen and for
 * a file that is all new or all gone). Long lines wrap in both.
 */
const props = withDefaults(defineProps<{ files: ChangeFile[]; /** What the two sides are, when they are not a change that happened. */ sides?: [string, string]; /** Two whole versions to choose between, not a change to read: side by side wherever it fits, whatever the choice for diffs. */ beside?: boolean }>(), { sides: () => ["改动前", "改动后"] });

const split = computed(() => (props.beside || diffLayout.value === "split") && splitFits.value);
const splitFile = (f: ChangeFile) => split.value && f.status === "changed";

function scale(f: ChangeFile) {
  const changed = f.blocks.filter((b) => b.kind !== "same").length;
  if (f.status === "added") return `新建，共 ${changed} 段`;
  if (f.status === "removed") return `删除了这个文件（原有 ${changed} 段）`;
  const c = f.counts;
  return [c.removed && `删了 ${c.removed} 段`, c.added && `加了 ${c.added} 段`, c.rewrite && `改写 ${c.rewrite} 段`].filter(Boolean).join("、") || "只有格式或不显示的内容有变化";
}

/** Runs of unchanged paragraphs (two or more fold); a long file shows its first changes, the rest on demand. */
type Group = { key: string; kind: "same"; blocks: ChangeBlock[]; shown?: boolean } | { key: string; kind: "change"; block: ChangeBlock };
const LIMIT = 60;
function groups(fi: number): Group[] {
  const out: Group[] = [];
  let changes = 0;
  props.files[fi].blocks.forEach((b, i) => {
    if (b.kind === "same") {
      const last = out[out.length - 1];
      if (last?.kind === "same") last.blocks.push(b);
      else out.push({ key: `s${i}`, kind: "same", blocks: [b] });
    } else {
      changes++;
      if (changes <= LIMIT || more.value[fi]) {
        // The heading the change sits under stays in sight: fold what is above it.
        const last = out[out.length - 1];
        const h = last?.kind === "same" && props.files[fi].format !== "text" ? lastHeading(last.blocks) : -1;
        if (last?.kind === "same" && h > 0 && last.blocks.length - h <= 2) out.splice(out.length - 1, 1, { ...last, blocks: last.blocks.slice(0, h) }, { key: `${last.key}h`, kind: "same", blocks: last.blocks.slice(h), shown: true });
        out.push({ key: `c${i}`, kind: "change", block: b });
      }
    }
  });
  return out;
}
/** Side by side: a rewritten paragraph sits beside the one it replaces; what was only deleted or only added faces an empty cell. */
type Row = Extract<Group, { kind: "same" }> | { key: string; kind: "pair"; left: ChangeBlock | null; right: ChangeBlock | null };
function rows(fi: number): Row[] {
  const out: Row[] = [];
  const list = groups(fi);
  for (let i = 0; i < list.length; i++) {
    const g = list[i], next = list[i + 1];
    if (g.kind === "same") out.push(g);
    else if (g.block.kind === "del" && g.block.rewrite && next?.kind === "change" && next.block.kind === "add" && next.block.rewrite) { out.push({ key: g.key, kind: "pair", left: g.block, right: next.block }); i++; }
    else out.push({ key: g.key, kind: "pair", left: g.block.kind === "del" ? g.block : null, right: g.block.kind === "add" ? g.block : null });
  }
  return out;
}
const HEADING = /^#{1,6}\s/;
/** Settings and YAML, and a file's front matter, read as they are written. */
const raw = (f: ChangeFile, b: ChangeBlock) => f.format === "text" || /^---\r?\n/.test(b.text);
function lastHeading(blocks: ChangeBlock[]) {
  for (let i = blocks.length - 1; i >= 0; i--) if (HEADING.test(blocks[i].text)) return i;
  return -1;
}
const hidden = (fi: number) => (more.value[fi] ? 0 : Math.max(props.files[fi].blocks.filter((b) => b.kind !== "same").length - LIMIT, 0));
const open = ref<Record<string, boolean>>({});
const more = ref<Record<number, boolean>>({});
const said = (b: ChangeBlock) => (b.kind === "del" ? (b.rewrite ? "改写前：" : "删去：") : b.rewrite ? "改写后：" : "加上：");
</script>

<template>
  <section v-for="(f, fi) in files" :key="f.path" class="file" :aria-label="`${f.name} 的改动`">
    <h2 class="fname"><span class="name" :title="f.path">{{ f.name }}</span><span class="muted small">{{ scale(f) }}</span></h2>
    <div v-if="splitFile(f)" class="diff split">
      <div class="pair sides small" aria-hidden="true"><div class="cell">{{ sides[0] }}</div><div class="cell">{{ sides[1] }}</div></div>
      <template v-for="g in rows(fi)" :key="g.key">
        <template v-if="g.kind === 'same'">
          <button v-if="!g.shown && g.blocks.length > 1 && !open[`${fi}:${g.key}`]" type="button" class="fold small" :aria-expanded="false" @click="open[`${fi}:${g.key}`] = true">
            {{ g.blocks.length }} 段没变 · 展开
          </button>
          <template v-else>
            <button v-if="!g.shown && g.blocks.length > 1" type="button" class="fold small" :aria-expanded="true" @click="open[`${fi}:${g.key}`] = false">收起这 {{ g.blocks.length }} 段</button>
            <div v-for="(b, k) in g.blocks" :key="k" class="pair same">
              <div v-for="side in 2" :key="side" class="cell" :aria-hidden="side === 2 ? 'true' : undefined">
                <pre v-if="raw(f, b)" class="txt">{{ b.text }}</pre>
                <Markdown v-else :source="b.text" :linkify="false" compact />
              </div>
            </div>
          </template>
        </template>
        <div v-else class="pair">
          <div v-for="(b, side) in [g.left, g.right]" :key="side" class="cell" :class="b ? b.kind : 'none'">
            <template v-if="b">
              <span class="sr" data-overflow-ok>{{ said(b) }}</span>
              <pre v-if="raw(f, b)" class="txt">{{ b.text }}</pre>
              <Markdown v-else :source="b.text" :linkify="false" compact />
            </template>
          </div>
        </div>
      </template>
      <button v-if="hidden(fi)" type="button" class="fold small" @click="more[fi] = true">还有 {{ hidden(fi) }} 段改动 · 全部显示</button>
    </div>
    <div v-else class="diff">
      <template v-for="g in groups(fi)" :key="g.key">
        <template v-if="g.kind === 'same'">
          <button v-if="!g.shown && g.blocks.length > 1 && !open[`${fi}:${g.key}`]" type="button" class="fold small" :aria-expanded="false" @click="open[`${fi}:${g.key}`] = true">
            {{ g.blocks.length }} 段没变 · 展开
          </button>
          <template v-else>
            <button v-if="!g.shown && g.blocks.length > 1" type="button" class="fold small" :aria-expanded="true" @click="open[`${fi}:${g.key}`] = false">收起这 {{ g.blocks.length }} 段</button>
            <div v-for="(b, k) in g.blocks" :key="k" class="blk same">
              <span class="sign" aria-hidden="true" />
              <pre v-if="raw(f, b)" class="txt">{{ b.text }}</pre>
              <Markdown v-else :source="b.text" :linkify="false" compact />
            </div>
          </template>
        </template>
        <div v-else class="blk" :class="g.block.kind">
          <span class="sign" aria-hidden="true">{{ g.block.kind === "del" ? "−" : "+" }}</span>
          <span class="sr" data-overflow-ok>{{ said(g.block) }}</span>
          <pre v-if="raw(f, g.block)" class="txt">{{ g.block.text }}</pre>
          <Markdown v-else :source="g.block.text" :linkify="false" compact />
        </div>
      </template>
      <button v-if="hidden(fi)" type="button" class="fold small" @click="more[fi] = true">还有 {{ hidden(fi) }} 段改动 · 全部显示</button>
    </div>
  </section>
</template>

<style scoped>
.file {
  display: grid;
  gap: 8px;
  min-width: 0;
}
.fname {
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 10px;
  font-size: 15px;
  font-weight: 650;
}
.fname .name {
  min-width: 0;
  overflow-wrap: anywhere;
}
.diff {
  display: grid;
  border: 1px solid var(--line);
  border-radius: 8px;
  overflow: hidden;
  min-width: 0;
}
.diff > * + * {
  border-top: 1px solid var(--line);
}
.blk {
  display: grid;
  grid-template-columns: 22px minmax(0, 1fr);
  padding: 6px 12px 6px 4px;
  min-width: 0;
}
.blk.del,
.cell.del {
  background: var(--danger-soft);
}
.blk.add,
.cell.add {
  background: var(--ok-soft);
}
.blk.same,
.pair.same {
  color: var(--ink-2);
}
.sign {
  text-align: center;
  font-family: var(--mono);
  color: var(--muted);
  line-height: 1.7;
}
.blk.del .sign {
  color: var(--danger);
}
.blk.add .sign {
  color: var(--ok);
}
/* Side by side: one row per paragraph, both halves the same width whatever is in them. */
.pair {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  min-width: 0;
}
.cell {
  padding: 6px 12px;
  min-width: 0;
}
.cell + .cell {
  border-left: 1px solid var(--line);
}
.cell.none {
  background: var(--sunken);
}
.sides .cell {
  padding: 4px 12px;
  color: var(--muted);
  background: var(--sunken);
}
:is(.blk, .cell) :deep(.prose) {
  min-width: 0;
  overflow-wrap: anywhere;
}
:is(.blk, .cell) :deep(:is(h1, h2, h3, h4, h5, h6)) {
  margin: 0;
  font-size: 15px;
  border: 0;
  padding: 0;
}
:is(.blk, .cell) :deep(pre) {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.txt {
  margin: 0;
  font-family: var(--mono);
  font-size: 12.5px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  min-width: 0;
  background: none;
  padding: 0;
}
.fold {
  display: block;
  width: 100%;
  text-align: left;
  border: 0;
  background: var(--sunken);
  color: var(--muted);
  padding: 5px 12px 5px 26px;
  font-family: inherit;
  font-size: 13px;
  cursor: pointer;
}
.split .fold {
  padding-left: 12px;
}
.fold:hover,
.fold:focus-visible {
  color: var(--accent);
}
.sr {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
}
</style>
