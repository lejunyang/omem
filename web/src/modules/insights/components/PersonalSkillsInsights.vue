<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import type { MetricItem } from "@omem-ai/plugin-sdk/charts";
import { get } from "../../../api";
import { hintText, statsSummary, type PersonalStats } from "../../skills/lib/personal-skills";
import HelpText from "../../../ui/HelpText.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import MetricRow from "../../../ui/charts/MetricRow.vue";

/**
 * 数据 → 编码与流程 → 个人技能 (`GET /api/skills/personal-stats`, the owner's): who has skills of their own,
 * how much they were used in 30 days, what was offered to the team and how it went, and the hints that
 * hold now (src/context/skills/skill-promote.ts). Nothing shows while nobody has one and nothing was offered.
 */
const data = ref<PersonalStats | null>(null);
const error = ref("");
const loaded = ref(false);
async function load() {
  error.value = "";
  try {
    data.value = await get<PersonalStats>("/api/skills/personal-stats");
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    loaded.value = true;
  }
}
onMounted(load);
const sum = computed(() => (data.value ? statsSummary(data.value) : null));
const names = computed(() => new Map((data.value?.people ?? []).map((p) => [p.userId, p.name])));
const HINTS = 5;
const hints = computed(() => (data.value?.hints ?? []).slice(0, HINTS).map((h) => hintText(h, names.value)));
// Cached: MetricRow redraws only when what it shows changes.
const figures = computed<MetricItem[]>(() => {
  const s = sum.value;
  if (!s) return [];
  return [
    { label: "有个人技能的人", value: s.people, unit: "人", note: `共 ${s.skills} 个技能` },
    { label: "最近 30 天用到", value: s.runs30, unit: "次", hint: "个人技能在为它的主人跑的运行里被读到的次数" },
    { label: "提给团队", value: s.offered, unit: "条", note: [s.shares.applied && `采纳 ${s.shares.applied}`, s.shares.rejected && `没采纳 ${s.shares.rejected}`, s.shares.expired && `过期 ${s.shares.expired}`].filter(Boolean).join(" · ") || undefined, ...(s.shares.pending ? { tag: `等你定 ${s.shares.pending}`, link: "#/evolution?state=pending" } : {}) },
    { label: "现在成立的提示", value: s.hints, unit: "条", hint: "用得多、几个人写了相近的、和团队技能很像" },
  ];
});
</script>

<template>
  <div v-if="!loaded" class="ps-ins"><Skeleton :rows="2" /></div>
  <div v-else-if="error" class="ps-ins"><p role="alert" class="err">个人技能这一块没算出来：{{ error }} <button type="button" class="btn sm" @click="load">重试</button></p></div>
  <div v-else-if="sum" class="ps-ins">
    <div class="head">
      <h3>个人技能</h3>
      <HelpText>成员自己存的、只进他自己运行的技能：有多少、用了多少，提给团队的走到了哪一步，以及现在该提给团队的提示。</HelpText>
    </div>
    <MetricRow :items="figures" even />
    <div v-if="hints.length" class="hints">
      <h4>提示</h4>
      <ul>
        <li v-for="(h, i) in hints" :key="i">{{ h }}</li>
      </ul>
      <p v-if="(data?.hints.length ?? 0) > HINTS" class="muted small">还有 {{ data!.hints.length - HINTS }} 条。</p>
    </div>
  </div>
</template>

<style scoped>
.ps-ins { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
.head { display: grid; gap: 4px; max-width: 56em; min-width: 0; }
.head h3 { margin: 0; font-size: 15px; font-weight: 650; }
.err { margin: 0; color: var(--danger); font-size: 13px; }
.hints { display: grid; gap: 6px; min-width: 0; }
.hints h4 { margin: 0; font-size: 14px; font-weight: 600; color: var(--ink-2); }
.hints ul { margin: 0; padding-left: 1.3em; display: grid; gap: 4px; }
.hints li { overflow-wrap: anywhere; font-size: 13px; line-height: 1.6; max-width: 56em; }
.hints p { margin: 0; }
</style>
