<script setup lang="ts">
import { moduleOn } from "../../../lib/caps";
import { computed, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { state } from "../../../store";
import { parseProposalParam } from "../lib/proposals";
import EvalSets from "../components/EvalSets.vue";
import EvolutionFeed from "../components/EvolutionFeed.vue";
import ProposalDetail from "../components/ProposalDetail.vue";
import ProposalList from "../components/ProposalList.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";

/**
 * 进化: how the ways of working change. 提议 (components/ProposalList.vue) is everyone's: the unified
 * proposals this person may decide, made or saw settled (`/api/proposals`). 变化记录 (components/EvolutionFeed.vue,
 * what the assistant changed by itself and what the reviews proposed, with 撤回) and 评测集 read the
 * owner's own history (`/api/evolution`, an owner-only route) and are shown to the owner only.
 *
 * The tab is in the query (`?tab=changes|evals`); the change feed's own addresses (`?change=`, `?entry=`,
 * `?profile=`, `?skill=`, its filters) still land on 变化记录. `?proposal=<kind:id>` (with `&ask=&version=`
 * from a notice or an old card) opens the unified detail over whichever tab is shown.
 */
type Tab = "proposals" | "changes" | "evals";
const route = useRoute();
const router = useRouter();
/** /api/evolution answers the owner only (src/kernel/identity/routes.ts); until /api/me is in, nothing is read. */
const known = computed(() => !!state.me);
const owner = computed(() => state.me?.role === "owner");
const FEED_KEYS = ["change", "entry", "profile", "skill", "state", "by", "type", "days"];
const tab = computed<Tab>(() => {
  if (!owner.value) return "proposals";
  if (moduleOn("improve") && route.query.tab === "evals") return "evals";
  if (route.query.tab === "changes" || FEED_KEYS.some((k) => typeof route.query[k] === "string")) return "changes";
  return "proposals";
});
// The feed drops its one-off keys once used (`?entry=` after landing): the tab is written down first, so it stays.
watch([() => route.query, owner], ([q]) => {
  if (owner.value && route.path === "/evolution" && q.tab === undefined && FEED_KEYS.some((k) => typeof q[k] === "string")) void router.replace({ query: { ...q, tab: "changes" } });
}, { immediate: true });
const tabs = [{ value: "proposals" as const, label: "提议" }, { value: "changes" as const, label: "变化记录" }, { value: "evals" as const, label: "评测集" }].filter(entry => entry.value !== "evals" || moduleOn("improve"));
const one = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const profile = computed(() => one(route.query.profile));
const skill = computed(() => one(route.query.skill));
const setTab = (t: Tab) => void router.push({ query: t === "proposals" ? {} : { tab: t } });

// ---- the unified detail --------------------------------------------------------------------------
const target = computed(() => parseProposalParam(route.query.proposal));
const ask = computed(() => one(route.query.ask));
const version = computed(() => one(route.query.version));
const list = ref<InstanceType<typeof ProposalList>>();
const open = (r: { kind: string; id: string }) => void router.push({ query: { ...route.query, proposal: `${r.kind}:${r.id}` } });
function close() {
  // Opened from this site (the list, the work page): back to it as it was. Opened by its address alone: the page stays.
  if (window.history.state?.back) return router.back();
  const { proposal: _p, ask: _a, version: _v, ...rest } = route.query;
  void router.replace({ query: rest });
}
/** After acting on it, the link's question and version are spent: the detail reads the record as it is. */
function settled() {
  const { ask: _a, version: _v, ...rest } = route.query;
  if (ask.value || version.value) void router.replace({ query: rest });
}
/** From a lapsed link to the list, where the record is as it is now. */
const toList = () => void router.replace({ query: {} });
</script>

<template>
  <div class="page evolution">
    <div class="page-head">
      <div class="grow">
        <h1>进化</h1>
        <p v-if="tab === 'proposals'">提给团队的改进：别人提给你决定的、你提出的，和已经处理过的。打开一条看改了什么、从哪来，再决定。</p>
        <p v-else-if="tab === 'changes'">助手改了自己哪些做法、各处的复盘提了什么改进：可以撤回、采纳，也可以接着和助手说怎么改。</p>
        <p v-else>拿来比较模型、技能和提示词效果的样本。</p>
      </div>
    </div>
    <div v-if="owner" class="bar">
      <UiSegmented :model-value="tab" :options="tabs" aria-label="看哪一类" @update:model-value="setTab" />
      <template v-if="tab === 'changes' && (profile || skill)">
        <span class="small scope">只看{{ profile ? ` ${profile} ` : `技能 ${skill} ` }}的</span>
        <button class="btn ghost sm" @click="router.push({ query: { tab: 'changes' } })">看全部</button>
      </template>
    </div>
    <Skeleton v-if="!known" variant="lines" :rows="6" />
    <ProposalList v-else-if="tab === 'proposals'" ref="list" @open="open" />
    <EvolutionFeed v-else-if="tab === 'changes'" :profile="profile" :skill="skill" />
    <EvalSets v-else />
    <ProposalDetail v-if="target && known" :target="target" :ask="ask" :version="version" @close="close" @changed="list?.reload()" @settled="settled" @list="toList" />
  </div>
</template>

<style scoped>
.evolution { max-width: 920px; }
.grow { flex: 1; min-width: 0; }
.bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin: -4px 0 18px; min-width: 0; }
.scope { color: var(--ink-2); overflow-wrap: anywhere; min-width: 0; }
</style>
