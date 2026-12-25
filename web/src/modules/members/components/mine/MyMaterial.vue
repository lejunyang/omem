<script setup lang="ts">
import { onMounted } from "vue";
import { moduleOn } from "../../../../lib/caps";
import Skeleton from "../../../../ui/Skeleton.vue";
import LogTab from "../../../erasure/components/LogTab.vue";
import { provideMyMaterial, type Tab } from "../../lib/use-my-material";
import CollectTab from "./CollectTab.vue";
import KeptTab from "./KeptTab.vue";
import RuleSheet from "./RuleSheet.vue";

/**
 * 账号页的“采集设置”（docs/v2/context/capture-privacy.md 第 8 节）：每个人自己定采集飞书里的哪些内容、谁能看到，看已经采集了什么、
 * 为什么没采集，删过什么。实例主人和成员同一套。没开飞书时只有“记录”。`ownerSees`：omem 的主人能不能看这个人的个人空间。
 */
defineProps<{ ownerSees: boolean }>();
const { info, failed, load, tab, goto } = provideMyMaterial();
const lark = moduleOn("lark");
const TABS: { key: Tab; label: string }[] = [...(lark ? [{ key: "collect" as const, label: "采集哪些内容" }, { key: "kept" as const, label: "已采集的内容" }] : []), { key: "log", label: "记录" }];
function onTabKey(e: KeyboardEvent) {
  const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
  if (!step) return;
  e.preventDefault();
  const next = TABS[(TABS.findIndex((t) => t.key === tab.value) + step + TABS.length) % TABS.length];
  void goto(next.key).then(() => document.getElementById(`mtab-${next.key}`)?.focus());
}
onMounted(() => { if (lark) void load(); });
</script>

<template>
  <div class="mine">
    <div class="tabs" role="tablist" aria-label="采集设置的几部分" @keydown="onTabKey">
      <button v-for="t in TABS" :id="`mtab-${t.key}`" :key="t.key" type="button" role="tab" :aria-selected="tab === t.key" :tabindex="tab === t.key ? 0 : -1" :class="{ on: tab === t.key }" @click="goto(t.key)">{{ t.label }}</button>
    </div>
    <div role="tabpanel" :aria-labelledby="`mtab-${tab}`">
      <LogTab v-if="tab === 'log'" />
      <div v-else-if="failed && !info" class="card pad row wrap"><span class="warn-text small">没读到你的设置：{{ failed }}</span><button type="button" class="btn sm" @click="load">再试一次</button></div>
      <Skeleton v-else-if="!info" variant="cards" :rows="4" />
      <CollectTab v-else-if="tab === 'collect'" />
      <KeptTab v-else :owner-sees="ownerSees" />
    </div>
    <RuleSheet />
  </div>
</template>

<style scoped>
.mine { min-width: 0; }
</style>
