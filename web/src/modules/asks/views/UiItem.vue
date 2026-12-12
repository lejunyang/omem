<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { get, onServerEvent, type Ask, type UiViewItem } from "../../../api";
import AskCard from "../components/AskCard.vue";
import BehaviorChange, { type BehaviorChangeView } from "../../improve/components/BehaviorChange.vue";
import Markdown from "../../../ui/Markdown.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiView from "../components/UiView.vue";
import { fmt } from "../../../lib/time";

/**
 * One question or view on its own page (`#/ui/<id>`, docs/v2/kernel/interactive-ui.md): where a Feishu
 * card or a text chat sends the person to fill in a form or see a table drawn. A change the assistant
 * made to how it works is read on the 进化 page, over its list (so closing it leaves the person there);
 * the Feishu web app has no such page and shows it here, with a link to the full site.
 */
type Item = { type: "ask"; ask: Ask; change?: BehaviorChangeView } | { type: "view"; view: UiViewItem };
const route = useRoute();
const router = useRouter();
/** The full site has the 进化 page; the Feishu web app (web/src/lark) only this one. */
const evolution = router.resolve("/evolution").matched.some((m) => m.path === "/evolution");
const item = ref<Item | null>(null);
const error = ref("");
const loading = ref(true);

async function load() {
  const id = String(route.params.id ?? "");
  error.value = "";
  try {
    const got = await get<Item>(`/api/ui/${encodeURIComponent(id)}`);
    if (got.type === "ask" && got.change && evolution) return void router.replace({ path: "/evolution", query: { change: `change:${got.ask.id}` } });
    item.value = got;
  } catch (e) {
    item.value = null;
    error.value = (e as Error).message;
  } finally {
    loading.value = false;
  }
}
void load();
watch(() => route.params.id, () => ((loading.value = true), void load()));
const off = onServerEvent((e) => {
  if (e.type === "ask" && item.value?.type === "ask" && e.id === item.value.ask.id) void load();
});
onBeforeUnmount(off);
</script>

<template>
  <main class="ui-item">
    <Skeleton v-if="loading" :rows="4" />
    <p v-else-if="error" class="muted">{{ error }}</p>
    <template v-else-if="item?.type === 'view'">
      <UiView :components="item.view.components" :title="item.view.title || '展示'" />
      <p class="muted small">{{ fmt(item.view.createdAt, { hour12: false }) }}</p>
    </template>
    <template v-else-if="item?.type === 'ask' && item.change">
      <BehaviorChange :ask="item.ask" :change="item.change" @answered="load" />
      <p class="small"><a href="/#/evolution" target="_blank" rel="noopener">在 omem 的「进化」页看全部改动</a></p>
    </template>
    <template v-else-if="item?.type === 'ask'">
      <AskCard v-if="item.ask.status === 'pending'" :ask="item.ask" @answered="load" />
      <section v-else class="done card pad">
        <Markdown :source="item.ask.question" />
        <p class="muted small">{{ item.ask.status === "cancelled" ? "这个提问已经失效了" : "已回答" }}</p>
        <p v-if="item.ask.answer" class="answer">{{ item.ask.answer }}</p>
        <p v-if="item.ask.handler && item.ask.result" class="answer small muted">{{ item.ask.result }}</p>
      </section>
    </template>
  </main>
</template>

<style scoped>
.ui-item {
  max-width: 820px;
  margin: 0 auto;
  padding: 24px 16px 48px;
  display: grid;
  gap: 12px;
  min-width: 0;
}
.done {
  display: grid;
  gap: 8px;
}
.answer {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
