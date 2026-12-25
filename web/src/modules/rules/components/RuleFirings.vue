<script setup lang="ts">
import { ref } from "vue";
import { fmtTime } from "../../../store";
import RichText from "../../../ui/RichText.vue";
import { ACTION_LABEL, type Action, type Firing } from "../lib/rule-model";

/** 一条规则的触发记录：什么时候、因为什么、每个动作做得怎样。`follow`：持续跟进的规则，交给关注就是它自己。 */
defineProps<{ firings: Firing[]; hits: number; follow?: boolean }>();
/**
 * A firing's summary can be a whole card's JSON or a long link: three lines, then 展开全部. Wrapped
 * anywhere, so nothing reaches past the block.
 */
const open = ref(new Set<number>());
const long = (t: string) => t.length > 180 || t.split("\n").length > 3;
function toggle(id: number) {
  const next = new Set(open.value);
  if (!next.delete(id)) next.add(id);
  open.value = next;
}
</script>

<template>
  <section class="block">
    <div class="block-head"><h3>触发记录</h3><span class="muted small">命中 {{ hits }} 次</span></div>
    <div v-for="f in firings" :key="f.id" class="firing small">
      <div class="row"><span class="muted">{{ fmtTime(f.at) }}</span><span class="badge">{{ f.judgedBy === "code" ? "条件" : f.judgedBy === "limit" ? "超额" : "模型" }}</span></div>
      <div class="f-sum" :class="{ open: open.has(f.id) }">{{ f.summary }}</div>
      <button v-if="long(f.summary)" type="button" class="lnk small" :aria-expanded="open.has(f.id)" @click="toggle(f.id)">{{ open.has(f.id) ? "收起" : "展开全部" }}</button>
      <div v-if="f.reason" class="muted">判断：<RichText :text="f.reason" /></div>
      <div v-for="(x, i) in f.results" :key="i" :class="x.ok ? 'ok' : 'err'">
        {{ x.ok ? "✓" : "✗" }} {{ x.action === "skip" ? "跳过" : follow && x.action === "context" ? "持续跟进" : ACTION_LABEL[x.action as Action["type"]] ?? x.action }}：{{ x.detail }}
        <router-link v-if="x.runId" :to="`/runs/${x.runId}`">运行</router-link>
      </div>
    </div>
    <p v-if="!firings.length" class="muted small">还没有触发过。</p>
  </section>
</template>

<style scoped src="../styles/rules.css"></style>
