<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { ApiError, get, onServerEvent, type Ask, type UiViewItem } from "../../../api";
import AskCard from "../components/AskCard.vue";
import BehaviorChange, { type BehaviorChangeView } from "../../improve/components/BehaviorChange.vue";
import { findProposalByAsk, proposalHref, proposalQuery, type ProposalRef } from "../../improve/lib/proposals";
import Markdown from "../../../ui/Markdown.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiView from "../components/UiView.vue";
import { fmt } from "../../../lib/time";

/**
 * One question or view on its own page (`#/ui/<id>`, docs/v2/kernel/interactive-ui.md): where a Feishu
 * card or a text chat sends the person to fill in a form or see a table drawn. A change the assistant
 * made to how it works is read on the 进化 page, over its list (so closing it leaves the person there);
 * the Feishu web app has no such page and shows it here, with a link to the full site.
 *
 * A proposal's card opens the unified proposal detail (`#/evolution?proposal=&ask=&version=`) with the
 * card's own question and version: a skill share through its mapping (`GET /api/skills/share-asks/:askId/proposal`),
 * a kernel proposal's card by the open record that names it. A card that was asked again, ran out or
 * changed shows as lapsed (the mapping's 409), never as the newer version; without the 进化 page (the
 * Feishu web app) it links to the same detail on the full site instead of offering a card to answer.
 */
type Item = { type: "ask"; ask: Ask; change?: BehaviorChangeView } | { type: "view"; view: UiViewItem };
const route = useRoute();
const router = useRouter();
/** The full site has the 进化 page; the Feishu web app (web/src/lark) only this one. */
const evolution = router.resolve("/evolution").matched.some((m) => m.path === "/evolution");
const item = ref<Item | null>(null);
const error = ref("");
const loading = ref(true);
/** The card's proposal no longer stands at the card's version (409 from the mapping). */
const lapsed = ref("");
/** The unified detail on the full site, for the Feishu web app. */
const fullSite = ref("");

async function load() {
  const id = String(route.params.id ?? "");
  error.value = lapsed.value = fullSite.value = "";
  try {
    const got = await get<Item>(`/api/ui/${encodeURIComponent(id)}`);
    if (got.type === "ask" && got.change && evolution) return void router.replace({ path: "/evolution", query: { change: `change:${got.ask.id}` } });
    if (got.type === "ask" && got.ask.status === "pending" && (await bridge(got.ask))) return void (item.value = null);
    item.value = got;
  } catch (e) {
    item.value = null;
    error.value = (e as Error).message;
  } finally {
    loading.value = false;
  }
}
/** A proposal's open card goes to the unified detail with its own credentials. False: not one (or not found), the card stays. */
async function bridge(a: Ask): Promise<boolean> {
  let found: { ref: ProposalRef; askId: string; version: string } | null = null;
  if (a.handler === "skill-share") {
    try {
      found = await get<{ ref: ProposalRef; askId: string; version: string }>(`/api/skills/share-asks/${encodeURIComponent(a.id)}/proposal`);
    } catch (e) {
      // The card is no answer either way: lapsed (409), or not theirs to decide any more (403/404).
      if (e instanceof ApiError && e.status === 409) lapsed.value = e.message;
      else error.value = (e as Error).message;
      return true;
    }
  } else if (a.handler === "proposal-decide") {
    // No mapping of its own: the open record whose detail names this card. Not found: the card itself (its answer checks the version).
    const hit = await findProposalByAsk(get, a.id).catch(() => null);
    if (!hit) return false;
    found = { ref: hit.ref, askId: a.id, version: hit.version };
  } else return false;
  const credentials = { ask: found.askId, version: found.version };
  if (evolution) {
    await router.replace({ path: "/evolution", query: proposalQuery(found.ref, credentials) });
    return true;
  }
  fullSite.value = `/${proposalHref(found.ref, credentials)}`;
  return true;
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
    <section v-else-if="lapsed" class="done bridge card pad" role="status">
      <strong>这张提议卡片已经失效</strong>
      <p class="muted">{{ lapsed }}</p>
      <p class="muted small">卡片带着当时的提议版本：提议人重提过、提议过期了，或者内容变了。这里不按旧版本采纳；最新的提议在「进化」页的提议列表里。</p>
      <router-link v-if="evolution" to="/evolution" class="btn sm">看提议列表</router-link>
      <a v-else href="/#/evolution" class="btn sm" target="_blank" rel="noopener">在 omem 里看提议列表</a>
    </section>
    <p v-else-if="error" class="muted">{{ error }}</p>
    <section v-else-if="fullSite" class="done bridge card pad">
      <strong>这是一条提议，要在 omem 里看改动再决定</strong>
      <p class="muted small">提议的对照、来源和采纳都在「进化」页的提议详情里，打开的还是这张卡片对应的版本。</p>
      <a :href="fullSite" class="btn sm primary" target="_blank" rel="noopener">在 omem 里打开这条提议</a>
    </section>
    <template v-else-if="item?.type === 'view'">
      <UiView :components="item.view.components" :title="item.view.title || '展示'" />
      <p class="muted small">{{ fmt(item.view.createdAt, { hour12: false }) }}</p>
    </template>
    <template v-else-if="item?.type === 'ask' && item.change">
      <BehaviorChange :ask="item.ask" :change="item.change" @answered="load" />
      <p class="small"><a href="/#/evolution?tab=changes" target="_blank" rel="noopener">在 omem 的「进化」页看全部改动</a></p>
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
.bridge {
  justify-items: start;
}
.bridge p {
  margin: 0;
  overflow-wrap: anywhere;
}
.answer {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
