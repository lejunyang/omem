<script setup lang="ts">
/**
 * What a run sent its agents and how much context they carried, per agent (the coder, each review
 * check, the lead…): from the `prompt` events (how the standing instructions went, their parts) and
 * the backend's `usage` reports (context held at each model call).
 */
import { computed, ref } from "vue";
import type { RunEvent } from "../../../api";
import PromptViewer, { type PromptTurn } from "./PromptViewer.vue";
import Icon from "../../../ui/Icon.vue";

/** `runId` with `canRead`: each agent's row opens what its turns were sent (the instructions and the message). */
const props = defineProps<{ events: RunEvent[]; runId?: string; canRead?: boolean }>();

type Parts = { common: number; role: number; environment: number; lessons: number; lessonCount: number; skills: number };
type Row = { key: string; sent: PromptTurn[]; turns: number; via: string[]; instructions: number; parts?: Parts; message: number; calls: number; start: number; peak: number; total: number; size: number };

const LABEL: Record<string, string> = { coder: "编码", lead: "评审负责人", reviewer: "独立评审", "review-business": "业务评审", "review-arch": "架构评审", "review-history": "历史评审", "review-simplify": "精简评审", "review-style": "规范评审", split: "需求拆分", lookup: "查数的小助手", "business-analyst": "编码前检查", agent: "Agent" };
/** A session that looked at several checks carries all their names (`a+b`). */
const who = (key: string) => key.split("+").map((k) => LABEL[k] ?? k).join("、");
const VIA: Record<string, string> = { system: "作为系统提示", message: "放在第一条消息", resumed: "接上会话，没再发", none: "没有说明" };

const rows = computed(() => {
  const map = new Map<string, Row & { last: number }>();
  const at = (d: { check?: string; phase?: string }) => {
    const key = d.check ?? d.phase ?? "agent";
    let r = map.get(key);
    if (!r) map.set(key, (r = { key, sent: [], turns: 0, via: [], instructions: 0, message: 0, calls: 0, start: 0, peak: 0, total: 0, size: 0, last: -1 }));
    return r;
  };
  for (const e of props.events) {
    if (e.type === "prompt") {
      const r = at(e.data);
      r.turns++;
      r.sent.push({ seq: e.seq, at: e.at, via: e.data.via, kept: !!e.data.kept });
      r.message += e.data.message ?? 0;
      if (!r.via.includes(e.data.via)) r.via.push(e.data.via);
      if (e.data.via !== "resumed" && e.data.instructions) { r.instructions = e.data.instructions; r.parts = e.data.parts ?? r.parts; }
    } else if (e.type === "usage" && Number.isFinite(e.data.used)) {
      const r = at(e.data);
      // Some backends repeat the same report; one model call is one new figure.
      if (e.data.used === r.last) continue;
      r.last = e.data.used;
      if (!r.calls) r.start = e.data.used;
      r.calls++;
      r.peak = Math.max(r.peak, e.data.used);
      r.total += e.data.used;
      r.size = e.data.size ?? r.size;
    }
  }
  return [...map.values()];
});

const viewing = ref<string | null>(null);
/** Shown on the closed card too: a run with one agent opens its prompts in one click, without unfolding. */
const only = computed(() => (rows.value.length === 1 && rows.value[0].sent.length ? rows.value[0] : null));
const viewed = computed(() => rows.value.find((r) => r.key === viewing.value));

const total = computed(() => rows.value.reduce((a, r) => ({ calls: a.calls + r.calls, tokens: a.tokens + r.total }), { calls: 0, tokens: 0 }));

const tok = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));
const chars = (n: number) => (n >= 10000 ? `${(n / 1000).toFixed(1)}K 字` : `${n} 字`);
const partsText = (p: Parts) =>
  [`共同约定 ${chars(p.common)}`, `角色 ${chars(p.role)}`, `环境 ${chars(p.environment)}`, p.lessonCount ? `偏好与经验 ${p.lessonCount} 条 ${chars(p.lessons)}` : "", p.skills ? `技能目录 ${chars(p.skills)}` : ""].filter(Boolean).join(" · ");
</script>

<template>
  <details v-if="rows.length" class="card pad block usage">
    <summary class="section-title">
      <Icon name="right" :size="12" class="chev" />上下文<span class="muted small">{{ total.calls ? ` · 模型调用 ${total.calls} 次，累计读入约 ${tok(total.tokens)} token` : "" }}</span>
      <button v-if="runId && canRead && only" class="btn ghost sm end" :title="only.sent.some((t) => t.kept) ? '看发给它的说明和消息原文' : '这次运行没有保留原文'" @click.prevent.stop="viewing = only.key">看提示词</button>
      <span v-else-if="runId && canRead && rows.some((r) => r.sent.length)" class="muted small end">展开看每个 Agent 的提示词</span>
    </summary>
    <p class="muted small">每次模型调用都要读一遍当时的整个上下文，累计读入约等于各次调用的上下文之和（大部分命中缓存）。</p>
    <div v-for="r in rows" :key="r.key" class="row-block">
      <div class="head">
        <b>{{ who(r.key) }}</b>
        <span v-if="r.calls" class="muted small">调用 {{ r.calls }} 次 · 上下文 {{ tok(r.start) }} → 峰值 {{ tok(r.peak) }}{{ r.size ? ` / ${tok(r.size)}` : "" }} · 累计 {{ tok(r.total) }}</span>
        <span class="spacer" />
        <button v-if="runId && canRead && r.sent.length" class="btn ghost sm" :title="r.sent.some((t) => t.kept) ? '看发给它的说明和消息原文' : '这次运行没有保留原文'" @click="viewing = r.key">看提示词</button>
      </div>
      <div v-if="r.turns" class="muted small">
        说明：{{ r.via.map((v) => VIA[v] ?? v).join("、") }}<template v-if="r.instructions">，{{ chars(r.instructions) }}</template>；发出的消息 {{ r.turns }} 条共 {{ chars(r.message) }}
      </div>
      <div v-if="r.parts" class="muted small parts">{{ partsText(r.parts) }}</div>
    </div>
    <PromptViewer v-if="viewed && runId" :run-id="runId" :who="who(viewed.key)" :turns="viewed.sent" @close="viewing = null" />
  </details>
</template>

<style scoped>
/* Closed, the card is the summary alone: no title margin under it, the same space above and below. */
.usage summary {
  cursor: pointer;
  list-style: none;
  display: flex;
  gap: 6px;
  align-items: center;
  flex-wrap: wrap;
  margin: 0;
  min-height: 28px;
}
.usage summary:hover {
  color: var(--ink);
}
.chev {
  flex: none;
  transition: transform 0.15s;
}
/* Pushed to the right, also when it wraps under the title on a narrow screen. */
.end {
  margin-left: auto;
}
.usage[open] .chev {
  transform: rotate(90deg);
}
.usage summary::-webkit-details-marker {
  display: none;
}
.usage[open] summary {
  margin-bottom: 8px;
}
.row-block {
  display: grid;
  gap: 2px;
  padding: 8px 0;
  border-top: 1px solid var(--line);
  min-width: 0;
}
.head {
  display: flex;
  gap: 8px;
  align-items: baseline;
  flex-wrap: wrap;
}
.parts {
  overflow-wrap: anywhere;
}
</style>
