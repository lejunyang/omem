<script setup lang="ts">
import { computed } from "vue";
import { useRoute, useRouter } from "vue-router";
import EvalSets from "../components/EvalSets.vue";
import EvolutionFeed from "../components/EvolutionFeed.vue";
import UiSegmented from "../components/UiSegmented.vue";

/**
 * 进化: how the assistant's ways of working change — 改动 (what it changed by itself and what the
 * reviews proposed, components/EvolutionFeed.vue) and 评测集 (components/EvalSets.vue). The tab is in
 * the query (`?tab=evals`); `?profile=` / `?skill=` narrow 改动 to one profile or skill, as its own
 * page links here.
 */
const route = useRoute();
const router = useRouter();
const tab = computed<"changes" | "evals">(() => (route.query.tab === "evals" ? "evals" : "changes"));
const tabs = [{ value: "changes" as const, label: "改动" }, { value: "evals" as const, label: "评测集" }];
const one = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const profile = computed(() => one(route.query.profile));
const skill = computed(() => one(route.query.skill));
const setTab = (t: "changes" | "evals") => void router.push({ query: t === "evals" ? { tab: "evals" } : {} });
</script>

<template>
  <div class="page evolution">
    <div class="page-head">
      <div class="grow">
        <h1>进化</h1>
        <p v-if="tab === 'changes'">助手改了自己哪些做法、各处的复盘提了什么改进：可以撤回、采纳，也可以接着和助手说怎么改。</p>
        <p v-else>拿来比较模型、技能和提示词效果的样本。</p>
      </div>
    </div>
    <div class="bar">
      <UiSegmented :model-value="tab" :options="tabs" aria-label="看哪一类" @update:model-value="setTab" />
      <template v-if="tab === 'changes' && (profile || skill)">
        <span class="small scope">只看{{ profile ? ` ${profile} ` : `技能 ${skill} ` }}的</span>
        <button class="btn ghost sm" @click="router.push({ query: {} })">看全部</button>
      </template>
    </div>
    <EvolutionFeed v-if="tab === 'changes'" :profile="profile" :skill="skill" />
    <EvalSets v-else />
  </div>
</template>

<style scoped>
.evolution { max-width: 920px; }
.grow { flex: 1; min-width: 0; }
.bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin: -4px 0 18px; min-width: 0; }
.scope { color: var(--ink-2); overflow-wrap: anywhere; min-width: 0; }
</style>
