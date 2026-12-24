<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { del, post, put, type Source } from "../../../api";
import Icon from "../../../ui/Icon.vue";
import Markdown from "../../../ui/Markdown.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import { confirmDialog } from "../../../lib/dialog";
import { refWords } from "../../../lib/refs";
import { fmtTime, toast } from "../../../store";

/**
 * How much a source matters, and notes on its parts (outdated / wrong / key). The level decides
 * search rank and whether the source is digested; notes travel with search hits and readings.
 */
export type SourceNote = {
  id: number; sourceId: string; lineStart: number | null; lineEnd: number | null; kind: "outdated" | "wrong" | "key" | "note" | "exclude"; note: string; ref: string | null; by: string; createdAt: string;
  quote?: string | null; status?: "pending" | "reviewed" | "confirmed" | "rejected"; staleAt?: string | null;
  reviewedAt?: string | null; reviewedBy?: string | null; reviewNote?: string | null;
};

const props = defineProps<{ source: Source; notes: SourceNote[] }>();
const emit = defineEmits<{ changed: []; goLine: [from: number, to: number] }>();

type Level = "focus" | "normal" | "reference" | "ignore";
const levelOptions: { value: Level; label: string; title: string }[] = [
  { value: "focus", label: "重点关注", title: "工作依据：检索排在前面，整理时先读" },
  { value: "normal", label: "一般", title: "默认" },
  { value: "reference", label: "仅检索", title: "历史资料、背景：能检索到，排序靠后，不整理" },
  { value: "ignore", label: "忽略", title: "没有信息量：不进检索，不整理" },
];
const BY: Record<string, string> = { owner: "你定的", agent: "Agent 定的", rule: "规则定的" };
const level = ref<Level>("normal");
watch(() => props.source, (s) => (level.value = (s.attention as Level | null | undefined) ?? "normal"), { immediate: true });
async function setLevel(v: Level) {
  try {
    await put(`/api/sources/${props.source.id}/attention`, { level: v === "normal" ? null : v });
    emit("changed");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}

const NOTE_LABEL: Record<SourceNote["kind"], string> = { outdated: "已过时", wrong: "有误", key: "关键", note: "备注", exclude: "不检索" };
/** An agent's note weighs at half strength until confirmed; a rejected one not at all; a stale one lost its passage. */
function statusOf(n: SourceNote) {
  if (n.staleAt) return { label: "原文已改动", title: "文档重新读取后找不到被标的那段，暂不参与排序", cls: "warn" };
  if (n.by === "owner") return null;
  if (n.status === "rejected") return { label: "已否定", title: "不影响排序，Agent 不会再加同一条", cls: "" };
  if (n.status === "reviewed") return { label: "复核保留", title: `另一个模型复核过，按八成分量起作用；${n.reviewedBy ?? ""}：${n.reviewNote ?? ""}`, cls: "ok" };
  if (n.status === "pending" && n.reviewedAt) return { label: "复核拿不准", title: n.reviewNote ?? "待本人确认", cls: "warn" };
  if (n.status === "confirmed") return { label: "已确认", title: "你确认过，完全生效", cls: "ok" };
  return { label: "待确认", title: "Agent 标的，先按一半强度影响排序；确认后完全生效（有误、不检索的段落确认后不再被检索）", cls: "" };
}
async function review(n: SourceNote, decision: "confirm" | "reject") {
  try {
    await post(`/api/source-notes/${n.id}/review`, { decision });
    emit("changed");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
const noteKinds = (Object.keys(NOTE_LABEL) as SourceNote["kind"][]).map((k) => ({ value: k, label: NOTE_LABEL[k] }));
const adding = ref(false);
const draft = ref({ kind: "outdated" as SourceNote["kind"], from: "", to: "", note: "", ref: "" });
const sorted = computed(() => [...props.notes].sort((a, b) => (a.lineStart ?? 0) - (b.lineStart ?? 0)));
async function addNote() {
  const d = draft.value;
  const from = d.from ? Number(d.from) : null;
  try {
    await post(`/api/sources/${props.source.id}/notes`, { kind: d.kind, lineStart: from, lineEnd: d.to ? Number(d.to) : from, note: d.note.trim(), ref: d.ref.trim() || null });
    draft.value = { kind: "outdated", from: "", to: "", note: "", ref: "" };
    adding.value = false;
    emit("changed");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
async function removeNote(n: SourceNote) {
  if (!(await confirmDialog("删除这条标注？", { okText: "删除", danger: true }))) return;
  try {
    await del(`/api/source-notes/${n.id}`);
    emit("changed");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
const lines = (n: SourceNote) => (n.lineStart === null ? "整份" : n.lineEnd && n.lineEnd !== n.lineStart ? `L${n.lineStart}–${n.lineEnd}` : `L${n.lineStart}`);
const refMarkdown = (r: string) => (/^(src|mem):|^\[\[/.test(r) ? (r.startsWith("[[") ? r : `[${refWords(r)}](${r})`) : r);
</script>

<template>
  <div class="attention small">
    <div class="row wrap gap">
      <span class="muted">关注程度</span>
      <UiSegmented v-model="level" size="sm" aria-label="关注程度" :options="levelOptions" @change="setLevel" />
      <span v-if="source.attention && source.attentionBy && source.attentionBy !== 'owner'" class="muted">{{ BY[source.attentionBy] }}</span>
      <span v-if="source.level?.inherited" class="muted" title="所在目录设了关注程度；这份自己定的档在同级或更高的人定时才优先">现在随所在目录：{{ levelOptions.find((o) => o.value === source.level!.level)?.label }}{{ source.level.by === "owner" ? "（你定的）" : source.level.by === "agent" ? "（Agent 定的）" : "" }}</span>
      <span class="spacer" />
      <button class="btn ghost sm" type="button" :aria-expanded="adding" @click="adding = !adding"><Icon name="plus" :size="13" />标注</button>
    </div>
    <div v-if="adding" class="add stack">
      <div class="row wrap gap">
        <UiSelect v-model="draft.kind" size="sm" width="96px" :options="noteKinds" aria-label="标注类型" />
        <input v-model="draft.from" class="input sm lines" inputmode="numeric" placeholder="起始行" aria-label="起始行" />
        <input v-model="draft.to" class="input sm lines" inputmode="numeric" placeholder="结束行" aria-label="结束行" />
        <span class="muted">不填行号表示整份</span>
      </div>
      <input v-model="draft.note" class="input sm" placeholder="哪里过时、现在是什么，或为什么关键" aria-label="标注内容" />
      <div class="row wrap gap">
        <input v-model="draft.ref" class="input sm grow" placeholder="以哪份为准（可选：src:…、mem:… 或 [[页面]]）" aria-label="以哪份为准" />
        <button class="btn sm primary" :disabled="!draft.note.trim()" @click="addNote">加上</button>
      </div>
    </div>
    <ul v-if="sorted.length" class="notes">
      <li v-for="n in sorted" :key="n.id" :class="[n.kind, { off: n.status === 'rejected' }]">
        <span class="badge" :class="{ danger: n.kind === 'wrong' || n.kind === 'exclude', warn: n.kind === 'outdated', accent: n.kind === 'key' }">{{ NOTE_LABEL[n.kind] }}</span>
        <a v-if="n.lineStart !== null" href="#" class="mono" @click.prevent="emit('goLine', n.lineStart!, n.lineEnd ?? n.lineStart!)">{{ lines(n) }}</a>
        <span v-else class="muted">整份</span>
        <span class="text">{{ n.note }}<template v-if="n.ref"> · 以 <Markdown class="inline" :source="refMarkdown(n.ref)" :space="source.spaceId" /> 为准</template></span>
        <span class="muted by" :title="fmtTime(n.createdAt)">{{ n.by === "owner" ? "你" : "Agent" }}</span>
        <span v-if="statusOf(n)" class="badge st" :class="statusOf(n)!.cls" :title="statusOf(n)!.title">{{ statusOf(n)!.label }}</span>
        <span v-if="n.reviewedBy" class="muted small">复核：{{ n.reviewedBy }}</span>
        <template v-if="n.by !== 'owner' && n.status === 'pending'">
          <button class="btn ghost sm" type="button" title="确认这条标注" @click="review(n, 'confirm')">确认</button>
          <button class="btn ghost sm" type="button" title="否定这条标注" @click="review(n, 'reject')">否定</button>
        </template>
        <button class="btn ghost sm icon" title="删除标注" @click="removeNote(n)"><Icon name="x" :size="12" /></button>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.attention {
  margin-top: 10px;
  display: grid;
  gap: 8px;
}
.gap {
  gap: 8px;
}
.add {
  gap: 6px;
  padding: 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
}
.lines {
  width: 72px;
}
.grow {
  flex: 1;
  min-width: 160px;
}
.notes {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 4px;
}
.notes li {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}
.notes .text {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
.notes .by,
.notes .st {
  flex: none;
}
.notes li {
  flex-wrap: wrap;
}
.notes li.off .text {
  text-decoration: line-through;
  color: var(--muted);
}
.inline,
.inline :deep(p) {
  display: inline;
  margin: 0;
}
</style>
