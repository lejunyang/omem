<script setup lang="ts">
import { computed } from "vue";
import { featureOn, hasCap, hasPerm, kindOn, moduleOn } from "../../../../lib/caps";

/** Agent 页顶上的几个标签，每个标签下的页面共用；看不了的不出现。列表栏里要放在一行，标签别再加长。 */
const props = defineProps<{ tab: string; owner: boolean }>();
const emit = defineEmits<{ go: [query: { tab: string }] }>();
const tabs = computed(() => [
  { id: "agents", label: "Agent 档案", on: hasPerm("agents.manage") && kindOn("agents") },
  { id: "skills", label: "技能", on: featureOn("skills") },
  { id: "answers", label: "回答方式", on: hasPerm("agents.manage") && kindOn("answers") },
  { id: "mcp", label: "MCP", title: "MCP 服务", on: props.owner },
  { id: "review", label: "评审", on: moduleOn("coding") && hasCap("settings.assistant.view") },
].filter((t) => t.on));
</script>

<template>
  <div class="head row wrap">
    <button v-for="t in tabs" :key="t.id" type="button" class="tab" :class="{ on: t.id === tab }" :title="t.title" @click="emit('go', { tab: t.id })">{{ t.label }}</button>
  </div>
</template>

<style scoped>
.head {
  gap: 2px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--line);
}
.tab {
  border: 0;
  background: none;
  padding: 4px 6px;
  border-radius: 6px;
  cursor: pointer;
  color: var(--ink-2);
  font-size: 13px;
}
.tab.on {
  background: var(--hover);
  color: var(--ink);
  font-weight: 600;
}
</style>
