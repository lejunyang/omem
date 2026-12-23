<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { get, post, type Run } from "../../../../api";
import { capIn } from "../../../../lib/caps";
import { toast } from "../../../../store";
import Markdown from "../../../../ui/Markdown.vue";
import RichText from "../../../../ui/RichText.vue";
import type { DraftPage, HeldGate } from "../../lib/gate";

/**
 * 一次写作写出来、但判了不单独成页的那一页：为什么、草稿、要并进的是哪一页，觉得该有就“还是发布”。
 * `nested`：理由已经写在外面那一行里了。
 */
const props = defineProps<{ run: Run; nested?: boolean }>();
const emit = defineEmits<{ changed: [] }>();
const gate = computed(() => props.run.output.gate as HeldGate);
const draft = computed(() => props.run.output.draft as DraftPage);
const space = computed(() => props.run.spaceId!);

const into = ref("");
watch(() => gate.value.page, async (slug) => {
  into.value = "";
  if (!slug) return;
  const page = await get<{ meta: { title: string } }>(`/api/wiki/${encodeURIComponent(space.value)}/page/${slug}`).catch(() => null);
  if (slug === gate.value.page) into.value = page?.meta.title ?? slug;
}, { immediate: true });

const busy = ref(false);
const problem = ref("");
async function publish() {
  busy.value = true;
  problem.value = "";
  try {
    await post(`/api/wiki/${encodeURIComponent(space.value)}/drafts/${encodeURIComponent(props.run.id)}/publish`);
    toast("安排发布了，核对完就能在 Wiki 里看到", "ok");
  } catch (e) {
    problem.value = (e as Error).message;
  } finally {
    busy.value = false;
    // 没成也重新取：可能别人已经安排过了。
    emit("changed");
  }
}
</script>

<template>
  <div class="held">
    <template v-if="!nested">
      <strong>「{{ draft.title }}」没有单独成页</strong>
      <RichText tag="p" :text="gate.reason" :space="space" />
    </template>
    <RichText tag="p" class="small muted" :text="`依据的原话：“${gate.quote}”`" :space="space" />
    <p v-if="gate.page" class="small">
      内容安排并进 <router-link :to="`/wiki/${space}/${gate.page}`">{{ into || gate.page }}</router-link><template v-if="gate.mergeRun">，<router-link :to="`/runs/${gate.mergeRun}`">看那次修改</router-link></template>
    </p>
    <details :open="!nested">
      <summary class="small">草稿</summary>
      <div class="draft"><RichText v-if="draft.summary" tag="p" class="muted small" :text="draft.summary" :space="space" /><Markdown :source="draft.body" :space="space" compact /></div>
    </details>
    <p v-if="problem && !gate.publishRun" class="small problem" role="alert">{{ problem }}</p>
    <div class="row wrap">
      <span v-if="gate.publishRun" class="small">已经安排发布，<router-link :to="`/runs/${gate.publishRun}`">看进展</router-link></span>
      <template v-else-if="capIn('wiki.write', space)">
        <button type="button" class="btn sm" :disabled="busy" @click="publish">{{ busy ? "正在安排…" : "还是发布" }}</button>
        <span class="small muted">核对一遍再发布，和别的页一样。</span>
      </template>
    </div>
  </div>
</template>

<style scoped>
.held {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  overflow-wrap: anywhere;
}
.held p {
  margin: 0;
}
summary {
  cursor: pointer;
  color: var(--muted);
}
.draft {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  margin-top: 8px;
  padding: 12px 14px;
  border-radius: 8px;
  background: var(--sunken);
}
.problem {
  color: var(--danger);
}
</style>
