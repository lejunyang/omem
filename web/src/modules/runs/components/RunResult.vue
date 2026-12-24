<script setup lang="ts">
import { fmtTime } from "../../../store";
import Markdown from "../../../ui/Markdown.vue";
import RichText from "../../../ui/RichText.vue";
import UiView from "../../asks/components/UiView.vue";
import type { RunAsk, RunReply } from "../lib/run-list";

/** `facts`: what a guest answer's lookup helper found, sent before the answer. */
defineProps<{ text: string; facts?: string; reply?: RunReply; space?: string }>();

const title = (a: RunAsk) => a.kind === "approval" ? "审批" : a.kind === "suggestion" ? "下一步" : a.fields ? "表单" : "提问";
function status(a: RunAsk) {
  if (a.status === "cancelled") return a.lapsedAs || "已失效";
  if (a.status === "pending") return a.kind === "approval" ? "待审批" : a.kind === "suggestion" ? "待选择" : "待回答";
  if (a.approved != null) return a.approved ? "已批准" : "已拒绝";
  return a.status === "answered" ? "已回答" : "";
}
function options(a: RunAsk) {
  if (a.kind !== "approval") return a.options;
  const choices = a.handler === "command-gate" && a.options.length ? a.options : [{ label: "批准" }];
  return [...choices, { label: "拒绝" }];
}
</script>

<template>
  <section v-if="text || facts || reply?.views.length || reply?.asks.length || reply?.interim.length" class="result stack" :class="{ cards: reply?.views.length || reply?.asks.length }" data-quotable data-ask-label="运行结果">
    <div class="section-title">结果</div>
    <details v-if="reply?.interim.length" class="interim">
      <summary>中途进展 · {{ reply.interim.length }} 条</summary>
      <div v-for="m in reply.interim" :key="m.at" class="update">
        <time class="muted small" :datetime="m.at">{{ fmtTime(m.at) }}</time>
        <Markdown :source="m.text" :space="space" compact />
      </div>
    </details>
    <details v-if="facts" class="interim" :open="!text">
      <summary>小助手查到的数据</summary>
      <div class="update"><Markdown :source="facts" :space="space" compact /></div>
    </details>
    <div v-if="text" class="card pad"><Markdown :source="text" :space="space" /></div>
    <UiView v-for="v in reply?.views" :key="v.id" :title="v.title" :components="v.components" :space="space" />
    <section v-for="(a, index) in reply?.asks" :key="a.id ?? index" class="card pad stack record" :data-ask-label="title(a)">
      <div class="row wrap">
        <strong>{{ title(a) }}</strong>
        <span class="small muted">{{ status(a) }}</span>
        <span class="spacer" />
        <router-link v-if="a.id && a.status === 'pending'" class="small" :to="`/ui/${a.id}`">打开卡片 →</router-link>
      </div>
      <Markdown v-if="a.question" :source="a.question" :space="space" compact />
      <UiView v-if="a.view?.length" :components="a.view" :space="space" />
      <Markdown v-if="a.fields" :source="a.fields" :space="space" compact />
      <ol v-if="!a.fields && (a.options.length || a.kind === 'approval')">
        <li v-for="(o, i) in options(a)" :key="i">
          <RichText :text="o.label" :space="space" />
          <span v-if="a.choice === i" class="badge ok">已选</span>
          <RichText v-if="o.message && o.message !== o.label" class="muted small message" :text="o.message" :space="space" breaks />
        </li>
      </ol>
      <div v-if="a.answer && a.answer !== a.options[a.choice ?? -1]?.label" class="response">
        <span class="muted small">回答</span>
        <Markdown :source="a.answer" :space="space" compact />
      </div>
      <RichText v-if="a.lapsed" class="muted small" :text="a.lapsed" :space="space" />
    </section>
  </section>
</template>

<style scoped>
.result { margin-bottom: 20px; overflow-wrap: anywhere; }
.result.cards { max-width: 760px; }
.interim summary { cursor: pointer; font-size: 13px; color: var(--muted); }
.update { margin-top: 10px; padding-left: 12px; border-left: 2px solid var(--line); }
.record { gap: 10px; font-size: 14px; }
.record ol { margin: 0; padding-left: 1.5em; }
.record li::marker { color: var(--muted); font-variant-numeric: tabular-nums; }
.record li + li { margin-top: 10px; }
.message { display: block; margin-top: 2px; }
.badge { margin-left: 6px; }
.response { border-top: 1px solid var(--line); padding-top: 8px; }
</style>
