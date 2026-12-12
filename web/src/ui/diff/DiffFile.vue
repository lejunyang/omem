<script setup lang="ts">
import { computed, ref } from "vue";
import { authUrl, get } from "../../api";
import { diffMeta, isImagePath, modeLabel } from "../../lib/patch";
import { toast } from "../../store";
import { openImages } from "../../lib/image-preview";
import { diffLayout } from "../../lib/diffLayout";

/**
 * One file of a delegation's diff with old/new line numbers. The unchanged code between hunks
 * (and above the first, below the last) can be unfolded 20 lines at a time or all at once; it is
 * read from the worktree while it exists, from the repository after the change was applied.
 * Rows carry data-line so a selection can say which lines it covers. Change points (the business
 * review's mapping of the requirement to the code) mark their lines; the active one is highlighted.
 * Read in one column, or old and new side by side (lib/diffLayout), removed lines paired with the
 * lines that replaced them. A file without lines (binary, only moved, only its mode changed) says
 * what happened instead; an image is shown before and after, other binaries offered as downloads.
 */
export type DiffPoint = { id: string; mark: string; color: string; start: number; end: number };
// `active` is one change point, or a group's points (a page or module and what is under it).
// `revertable`: each hunk offers “回退这一段”, handing the parent that hunk as a patch of its own (CodeTasks).
const props = withDefaults(defineProps<{ runId: string; space: string; lines: string[]; points?: DiffPoint[]; active?: string | string[] | null; expandable?: boolean; revertable?: boolean }>(), { points: () => [], active: null, expandable: true, revertable: false });
const isActive = (id: string) => (Array.isArray(props.active) ? props.active.includes(id) : props.active === id);
const emit = defineEmits<{ point: [id: string]; "revert-hunk": [patch: string] }>();

type Row = { kind: "add" | "del" | "ctx" | "meta"; old: number | null; new: number | null; text: string };
type Hunk = { oldStart: number; newStart: number; header: string; rows: Row[]; oldEnd: number; newEnd: number };
type Gap = { from: number; to: number | null; delta: number; head: number; tail: number };

const meta = computed(() => diffMeta(props.lines));
const path = computed(() => (meta.value.name === "?" ? "" : meta.value.name));
const deleted = computed(() => meta.value.status === "deleted");
const q = (p: string) => `space=${encodeURIComponent(props.space)}&path=${encodeURIComponent(p)}`;
// Before: the blob the diff names (a deleted or changed binary); after: the file as the work has it now.
const oldSrc = computed(() => (meta.value.status !== "added" && meta.value.oldOid ? authUrl(`/api/runs/${props.runId}/blob?${q(meta.value.oldName ?? path.value)}&oid=${meta.value.oldOid}`) : null));
const newSrc = computed(() => (meta.value.status !== "deleted" && path.value ? authUrl(`/api/runs/${props.runId}/file/raw?${q(path.value)}`) : null));
const image = computed(() => isImagePath(path.value));
/** The i-th hunk with the file's header, as `git apply` takes it. */
function hunkPatch(i: number) {
  const starts = props.lines.flatMap((l, k) => (l.startsWith("@@ ") ? [k] : []));
  const head = props.lines.slice(0, starts[0] ?? props.lines.length);
  const body = props.lines.slice(starts[i], starts[i + 1] ?? props.lines.length);
  while (body.length && body.at(-1) === "") body.pop();
  return [`diff --git a/${meta.value.oldName ?? path.value} b/${path.value}`, ...head, ...body, ""].join("\n");
}
// An image the server cannot read (an older server without …/blob, a blob gone from the repository).
const broken = ref(new Set<string>());
const unreadable = (src: string) => { broken.value = new Set([...broken.value, src]); };
const modeNote = computed(() => (meta.value.oldMode && meta.value.newMode && meta.value.oldMode !== meta.value.newMode ? `文件权限 ${modeLabel(meta.value.oldMode)}（${meta.value.oldMode}）→ ${modeLabel(meta.value.newMode)}（${meta.value.newMode}）` : ""));
const moveNote = computed(() => (meta.value.oldName ? `${meta.value.status === "copied" ? "复制自" : "从"} ${meta.value.oldName}${meta.value.status === "copied" ? "" : " 移过来"}${meta.value.similarity !== null && meta.value.similarity < 100 ? `，相似度 ${meta.value.similarity}%` : ""}` : ""));

const hunks = computed<Hunk[]>(() => {
  const out: Hunk[] = [];
  let cur: Hunk | null = null;
  let o = 0;
  let n = 0;
  for (const l of props.lines) {
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(l);
    if (m) {
      o = Number(m[1]);
      n = Number(m[2]);
      cur = { oldStart: o, newStart: n, header: m[3].trim(), rows: [], oldEnd: o - 1, newEnd: n - 1 };
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    if (l.startsWith("+")) cur.rows.push({ kind: "add", old: null, new: n++, text: l.slice(1) });
    else if (l.startsWith("-")) cur.rows.push({ kind: "del", old: o++, new: null, text: l.slice(1) });
    else if (l.startsWith("\\")) cur.rows.push({ kind: "meta", old: null, new: null, text: l });
    else if (l !== "" || cur.rows.length) cur.rows.push({ kind: "ctx", old: o++, new: n++, text: l.slice(1) });
    cur.oldEnd = o - 1;
    cur.newEnd = n - 1;
  }
  // A trailing empty line of the patch is not part of the file.
  for (const h of out) while (h.rows.length && h.rows.at(-1)!.kind === "ctx" && h.rows.at(-1)!.text === "" && h.rows.at(-1)!.new! > h.newEnd) h.rows.pop();
  return out;
});

// Gaps before each hunk and after the last; `head` lines shown from the top of the gap, `tail` from its bottom.
const gaps = ref<Gap[]>([]);
function buildGaps() {
  const list: Gap[] = [];
  let prevNew = 0;
  let prevDelta = 0;
  for (const h of hunks.value) {
    list.push({ from: prevNew + 1, to: h.newStart - 1, delta: h.oldStart - h.newStart, head: 0, tail: 0 });
    prevNew = h.newEnd;
    prevDelta = h.oldEnd - h.newEnd;
  }
  list.push({ from: prevNew + 1, to: null, delta: prevDelta, head: 0, tail: 0 });
  gaps.value = list;
}
buildGaps();

const file = ref<string[] | null>(null);
const loading = ref(false);
async function ensureFile() {
  if (file.value || loading.value) return !!file.value;
  loading.value = true;
  try {
    const r = await get<{ lines?: string[] }>(`/api/runs/${props.runId}/file?space=${encodeURIComponent(props.space)}&path=${encodeURIComponent(path.value)}`);
    if (!r.lines) throw new Error("不是文本文件");
    file.value = r.lines.at(-1) === "" ? r.lines.slice(0, -1) : r.lines;
    for (const g of gaps.value) if (g.to === null) g.to = file.value.length;
    return true;
  } catch (e) {
    toast(`读不到完整文件：${(e as Error).message}`, "error");
    return false;
  } finally {
    loading.value = false;
  }
}
const size = (g: Gap) => (g.to === null ? Infinity : Math.max(0, g.to - g.from + 1));
const hidden = (g: Gap) => (g.to === null ? Infinity : Math.max(0, size(g) - g.head - g.tail));
async function expand(g: Gap, where: "down" | "up" | "all") {
  if (!(await ensureFile())) return;
  const left = hidden(g);
  if (where === "all") g.head += left;
  else if (where === "down") g.head += Math.min(20, left);
  else g.tail += Math.min(20, left);
}
function gapRows(g: Gap, part: "head" | "tail"): Row[] {
  if (!file.value) return [];
  const start = part === "head" ? g.from : g.from + size(g) - g.tail;
  const count = part === "head" ? g.head : g.tail;
  const rows: Row[] = [];
  for (let n = start; n < start + count && n <= file.value.length; n++) rows.push({ kind: "ctx", old: n + g.delta, new: n, text: file.value[n - 1] ?? "" });
  return rows;
}
const pointsAt = (n: number | null) => (n === null ? [] : props.points.filter((p) => n >= p.start && n <= p.end));
/** A point's mark goes on its first line in each hunk. */
const marksAt = (h: Hunk, j: number) => {
  const r = h.rows[j];
  // Deleted lines have no new line number: look past them.
  let k = j - 1;
  while (k >= 0 && h.rows[k].new === null) k--;
  const prev = k >= 0 ? h.rows[k].new : null;
  return pointsAt(r.new).filter((p) => prev === null || prev < p.start || prev > p.end);
};
const rowClass = (r: Row) => [r.kind, { cp: pointsAt(r.new).length > 0, "cp-on": pointsAt(r.new).some((p) => isActive(p.id)) }];

// ---- side by side: removed lines on the left next to the lines that replaced them on the right ----
type Pair = { l: Row | null; r: Row | null; marks: DiffPoint[] };
const split = computed(() => diffLayout.value === "split");
const pairs = computed(() => hunks.value.map((h) => {
  const out: Pair[] = [];
  let prevNew: number | null = null;
  const marks = (r: Row | null) => {
    if (!r || r.new === null) return [];
    const m = pointsAt(r.new).filter((p) => prevNew === null || prevNew < p.start || prevNew > p.end);
    prevNew = r.new;
    return m;
  };
  for (let i = 0; i < h.rows.length;) {
    const row = h.rows[i];
    if (row.kind !== "del" && row.kind !== "add") {
      out.push({ l: row.kind === "meta" ? null : row, r: row, marks: marks(row) });
      i++;
      continue;
    }
    const dels: Row[] = [];
    const adds: Row[] = [];
    while (h.rows[i]?.kind === "del") dels.push(h.rows[i++]);
    while (h.rows[i]?.kind === "add") adds.push(h.rows[i++]);
    for (let k = 0; k < Math.max(dels.length, adds.length); k++) out.push({ l: dels[k] ?? null, r: adds[k] ?? null, marks: marks(adds[k] ?? null) });
  }
  return out;
}));
const pairClass = (p: Pair) => ({ cp: !!p.r && pointsAt(p.r.new).length > 0, "cp-on": !!p.r && pointsAt(p.r.new).some((x) => isActive(x.id)) });
const cols = computed(() => (split.value ? 4 : 3));
// An index preview must not expand context from the working copy, which may have later edits.
const canExpand = (g: Gap) => props.expandable && !deleted.value && (g.to === null ? !file.value || hidden(g) > 0 : hidden(g) > 0);
const gapLabel = (g: Gap) => (g.to === null && !file.value ? "下方的代码" : `${hidden(g)} 行未改动`);
/** Before and after side by side in the preview, starting at the one clicked. */
function showImages(at: string) {
  const list = [oldSrc.value && { url: oldSrc.value, caption: `${path.value} 改动前` }, newSrc.value && { url: newSrc.value, caption: `${path.value} 改动后` }].filter((x): x is { url: string; caption: string } => !!x && !broken.value.has(x.url));
  openImages(list, list.findIndex((x) => x.url === at));
}
</script>

<template>
  <div class="dfile" :class="{ split }" :data-space="space" :data-path="path">
    <p v-if="(moveNote || modeNote) && hunks.length" class="note muted small">{{ [moveNote, modeNote].filter(Boolean).join("；") }}</p>
    <div v-if="!hunks.length" class="nohunk small">
      <div v-if="image && (oldSrc || newSrc)" class="imgs">
        <figure v-if="oldSrc"><figcaption class="muted">{{ newSrc ? "改动前" : "删除前" }}</figcaption><span v-if="broken.has(oldSrc)" class="muted">读不到这个版本</span><a v-else :href="oldSrc" @click.prevent="showImages(oldSrc)"><img :src="oldSrc" :alt="`${path} 改动前`" loading="lazy" @error="unreadable(oldSrc)" /></a></figure>
        <figure v-if="newSrc"><figcaption class="muted">{{ oldSrc ? "改动后" : meta.status === "added" ? "新增的图片" : "现在的样子" }}</figcaption><span v-if="broken.has(newSrc)" class="muted">读不到这个文件</span><a v-else :href="newSrc" @click.prevent="showImages(newSrc)"><img :src="newSrc" :alt="`${path} 改动后`" loading="lazy" @error="unreadable(newSrc)" /></a></figure>
      </div>
      <template v-if="meta.binary">
        <p v-if="!image" class="muted">二进制文件，不显示内容。</p>
        <p v-if="moveNote || (!image && (oldSrc || newSrc))" class="row wrap links">
          <span v-if="moveNote" class="muted">{{ moveNote }}</span>
          <a v-if="oldSrc && !image" class="lnk" :href="oldSrc" download>下载改动前</a>
          <a v-if="newSrc && !image" class="lnk" :href="newSrc" download>下载{{ oldSrc ? "改动后" : "" }}</a>
        </p>
      </template>
      <p v-else-if="moveNote" class="muted">内容没有变化，{{ moveNote }}。{{ modeNote }}</p>
      <p v-else-if="modeNote" class="muted">只改了{{ modeNote }}。</p>
      <p v-else-if="meta.status === 'added'" class="muted">新建的空文件。</p>
      <p v-else-if="meta.status === 'deleted'" class="muted">删除了这个文件（文件是空的）。</p>
      <p v-else class="muted">这个文件没有可以显示的行。</p>
    </div>
    <table v-if="hunks.length" class="dtable">
      <colgroup v-if="split"><col class="cno" /><col /><col class="cno" /><col /></colgroup>
      <tbody>
        <template v-for="(h, i) in hunks" :key="i">
          <template v-if="canExpand(gaps[i]) || gaps[i].head || gaps[i].tail">
            <tr v-for="r in gapRows(gaps[i], 'head')" :key="`h${i}-${r.new}`" class="ctx" :data-line="r.new"><template v-if="split"><td class="no">{{ r.old }}</td><td class="code">{{ r.text }}</td><td class="no">{{ r.new }}</td><td class="code">{{ r.text }}</td></template><template v-else><td class="no">{{ r.old }}</td><td class="no">{{ r.new }}</td><td class="code"><span class="sign"> </span>{{ r.text }}</td></template></tr>
            <tr v-if="canExpand(gaps[i])" class="gap">
              <td :colspan="cols">
                <span class="muted">{{ gapLabel(gaps[i]) }}</span>
                <button v-if="i > 0" class="lnk" type="button" :disabled="loading" @click="expand(gaps[i], 'down')">↓ 展开 20 行</button>
                <button class="lnk" type="button" :disabled="loading" @click="expand(gaps[i], 'up')">↑ 展开 20 行</button>
                <button v-if="hidden(gaps[i]) <= 200" class="lnk" type="button" :disabled="loading" @click="expand(gaps[i], 'all')">全部展开</button>
              </td>
            </tr>
            <tr v-for="r in gapRows(gaps[i], 'tail')" :key="`t${i}-${r.new}`" class="ctx" :data-line="r.new"><template v-if="split"><td class="no">{{ r.old }}</td><td class="code">{{ r.text }}</td><td class="no">{{ r.new }}</td><td class="code">{{ r.text }}</td></template><template v-else><td class="no">{{ r.old }}</td><td class="no">{{ r.new }}</td><td class="code"><span class="sign"> </span>{{ r.text }}</td></template></tr>
          </template>
          <tr class="hunk"><td :colspan="cols">@@ -{{ h.oldStart }} +{{ h.newStart }} @@ {{ h.header }}<button v-if="revertable" class="lnk hunk-revert" type="button" @click="emit('revert-hunk', hunkPatch(i))">回退这一段</button></td></tr>
          <template v-if="split">
            <tr v-for="(p, j) in pairs[i]" :key="`${i}-${j}`" :class="pairClass(p)" :data-line="p.r?.new ?? p.l?.old">
              <td class="no" :class="p.l?.kind === 'del' ? 'del' : p.l ? '' : 'none'">{{ p.l?.old ?? "" }}</td>
              <td class="code" :class="p.l?.kind === 'del' ? 'del' : p.l ? '' : 'none'">{{ p.l?.text ?? "" }}</td>
              <td class="no" :class="p.r?.kind === 'add' ? 'add' : p.r ? '' : 'none'"><button v-for="m in p.marks" :key="m.id" class="cpm" :style="{ background: m.color }" :title="`变更点 ${m.id}`" @click="emit('point', m.id)">{{ m.mark }}</button>{{ p.r?.kind === "meta" ? "" : p.r?.new ?? "" }}</td>
              <td class="code" :class="p.r?.kind === 'add' ? 'add' : p.r?.kind === 'meta' ? 'metaline' : p.r ? '' : 'none'">{{ p.r?.text ?? "" }}</td>
            </tr>
          </template>
          <template v-else>
            <tr v-for="(r, j) in h.rows" :key="`${i}-${j}`" :class="rowClass(r)" :data-line="r.new ?? r.old"><td class="no">{{ r.old ?? "" }}</td><td class="no"><button v-for="p in marksAt(h, j)" :key="p.id" class="cpm" :style="{ background: p.color }" :title="`变更点 ${p.id}`" @click="emit('point', p.id)">{{ p.mark }}</button>{{ r.new ?? "" }}</td><td class="code"><span class="sign">{{ r.kind === "add" ? "+" : r.kind === "del" ? "-" : " " }}</span>{{ r.text }}</td></tr>
          </template>
        </template>
        <template v-if="hunks.length">
          <tr v-for="r in gapRows(gaps[hunks.length], 'head')" :key="`end-${r.new}`" class="ctx" :data-line="r.new"><template v-if="split"><td class="no">{{ r.old }}</td><td class="code">{{ r.text }}</td><td class="no">{{ r.new }}</td><td class="code">{{ r.text }}</td></template><template v-else><td class="no">{{ r.old }}</td><td class="no">{{ r.new }}</td><td class="code"><span class="sign"> </span>{{ r.text }}</td></template></tr>
          <tr v-if="canExpand(gaps[hunks.length])" class="gap">
            <td :colspan="cols">
              <span class="muted">{{ gapLabel(gaps[hunks.length]) }}</span>
              <button class="lnk" type="button" :disabled="loading" @click="expand(gaps[hunks.length], 'down')">↓ 展开 20 行</button>
              <button v-if="file && hidden(gaps[hunks.length]) <= 200" class="lnk" type="button" :disabled="loading" @click="expand(gaps[hunks.length], 'all')">全部展开</button>
            </td>
          </tr>
        </template>
      </tbody>
    </table>
  </div>
</template>

<style scoped>
.dfile { overflow-x: auto; }
.note { margin: 0; padding: 4px 12px; background: var(--sunken); border-bottom: 1px solid var(--line); }
.nohunk { padding: 10px 12px; overflow-wrap: anywhere; }
.nohunk p { margin: 0 0 6px; }
.nohunk p:last-child { margin-bottom: 0; }
.imgs { display: flex; flex-wrap: wrap; gap: 16px; margin-bottom: 6px; }
.imgs figure { margin: 0; display: grid; gap: 4px; max-width: min(100%, 420px); }
.imgs img { display: block; max-width: 100%; max-height: 320px; object-fit: contain; border: 1px solid var(--line); border-radius: 6px; background: repeating-conic-gradient(var(--sunken) 0 25%, transparent 0 50%) 0 0 / 16px 16px; }
.links { gap: 12px; }
.dtable { border-collapse: collapse; width: 100%; font-family: var(--mono); font-size: 12px; line-height: 1.6; }
.dtable td { padding: 0; vertical-align: top; }
.no { width: 1%; min-width: 38px; padding: 0 8px !important; text-align: right; color: var(--muted); user-select: none; white-space: nowrap; }
.code { white-space: pre; padding-right: 16px !important; }
.sign { display: inline-block; width: 16px; text-align: center; user-select: none; color: var(--muted); }
.add { background: var(--ok-soft); }
.del { background: var(--danger-soft); }
.add .sign { color: var(--ok); }
.del .sign { color: var(--danger); }
.hunk td { color: var(--muted); background: var(--sunken); padding: 2px 12px !important; }
.meta td { color: var(--muted); }
.gap td { background: var(--accent-soft); padding: 3px 12px !important; font-family: var(--sans); font-size: 12px; }
.gap .muted { margin-right: 10px; }
.lnk { border: 0; background: none; color: var(--accent); cursor: pointer; font: inherit; padding: 0 6px; }
.lnk:hover { text-decoration: underline; }
.lnk:disabled { opacity: 0.5; cursor: default; }
.hunk-revert { float: right; font-family: var(--sans); }
.cp > td:first-child { box-shadow: inset 3px 0 0 var(--line-strong); }
.cp-on > td { background-image: linear-gradient(var(--accent-soft), var(--accent-soft)); }
.cp-on > td:first-child { box-shadow: inset 3px 0 0 var(--accent); }
/* The place 上一处 / 下一处 just went to. */
.cp-here > td { animation: cp-here 1.6s ease-out; }
@keyframes cp-here { from { background-color: var(--accent-soft); outline: 2px solid var(--accent); outline-offset: -2px; } to { outline-color: transparent; } }
/* Side by side: fixed columns, long lines wrap instead of scrolling the half sideways. */
.split .dtable { table-layout: fixed; }
.split .cno { width: 52px; }
.split .code { white-space: pre-wrap; overflow-wrap: anywhere; padding-left: 8px !important; padding-right: 8px !important; }
.split td.code:nth-child(2) { border-right: 1px solid var(--line); }
.split .none { background: var(--sunken); }
.split .metaline { color: var(--muted); }
.cpm { display: inline-flex; align-items: center; justify-content: center; min-width: 16px; height: 16px; margin-right: 4px; padding: 0 3px; border: 0; border-radius: 4px; color: #fff; font: 600 10.5px/1 var(--sans); cursor: pointer; vertical-align: 1px; }
</style>
