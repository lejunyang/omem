<script setup lang="ts">
import { ref } from "vue";
import { get, type Run } from "../../../../api";
import Icon from "../../../../ui/Icon.vue";
import RichText from "../../../../ui/RichText.vue";
import Skeleton from "../../../../ui/Skeleton.vue";
import type { HeldEntry } from "../../lib/gate";
import HeldPage from "./HeldPage.vue";

/** 一批写作里没有单独成页的那几页：每页一行理由，展开看草稿，觉得该有就在这里发布。 */
defineProps<{ held: HeldEntry[]; space: string }>();
/** 展开了的，取回来的那次写作运行；还在取是 null，取不到是一句原因。 */
const opened = ref<Record<string, Run | string | null>>({});
async function load(id: string) {
  try {
    opened.value[id] = (await get<{ run: Run }>(`/api/runs/${encodeURIComponent(id)}`)).run;
  } catch (e) {
    opened.value[id] = (e as Error).message;
  }
}
function toggle(id: string) {
  if (id in opened.value) return void delete opened.value[id];
  opened.value[id] = null;
  void load(id);
}
</script>

<template>
  <section>
    <div class="section-title">没有单独成页的 {{ held.length }} 页</div>
    <ul class="list">
      <li v-for="h in held" :key="h.runId">
        <button type="button" class="line" :aria-expanded="h.runId in opened" @click="toggle(h.runId)">
          <Icon name="right" :size="13" class="chev" :class="{ open: h.runId in opened }" />
          <strong>{{ h.title }}</strong>
        </button>
        <RichText tag="p" class="small why" :text="`${h.into ? `并进「${h.into.title}」：` : ''}${h.reason}`" :space="space" />
        <div v-if="h.runId in opened" class="more">
          <Skeleton v-if="opened[h.runId] === null" variant="lines" :rows="3" />
          <p v-else-if="typeof opened[h.runId] === 'string'" class="small muted">草稿取不出来：{{ opened[h.runId] }}</p>
          <HeldPage v-else :run="(opened[h.runId] as Run)" nested @changed="load(h.runId)" />
        </div>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.list {
  margin: 0;
  padding: 0;
  list-style: none;
  border: 1px solid var(--line);
  border-radius: 10px;
  overflow-wrap: anywhere;
  background: var(--panel);
}
li + li {
  border-top: 1px solid var(--line);
}
.line {
  display: flex;
  gap: 8px;
  align-items: baseline;
  width: 100%;
  padding: 10px 12px 2px;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.line:hover strong {
  text-decoration: underline;
}
.why {
  margin: 0;
  padding: 0 12px 10px 33px;
  color: var(--muted);
}
.chev {
  flex: none;
  transition: transform 0.15s;
}
.chev.open {
  transform: rotate(90deg);
}
.more {
  padding: 0 12px 12px 33px;
}
.more p {
  margin: 0;
}
</style>
