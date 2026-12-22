<script setup lang="ts">
import { hasCap, hasPerm, moduleOn } from "../../../lib/caps";
import { useRoute } from "vue-router";

/**
 * The kinds of rules share one page header: what to do on events, where materials go, and the probes rules
 * and 关注 run before a first look (预查库: the owner writes them, the host runs them). Flows have their own page, FlowTabs.
 */
const route = useRoute();
</script>

<template>
  <nav class="rule-tabs" aria-label="规则类型">
    <router-link v-if="moduleOn('rules')" to="/rules" class="tab" :class="{ on: route.path === '/rules' }">任务规则</router-link>
    <router-link v-if="hasCap('rules.view') && hasPerm('agents.manage')" to="/rules/archive" class="tab" :class="{ on: route.path === '/rules/archive' }">归档规则</router-link>
    <router-link v-if="moduleOn('rules') && hasCap('rules.view')" to="/rules/probes" class="tab" :class="{ on: route.path === '/rules/probes' }">预查</router-link>
  </nav>
</template>

<style scoped>
.rule-tabs {
  display: flex;
  gap: 2px;
}
.tab {
  padding: 4px 8px;
  border-radius: 6px;
  color: var(--ink-2);
  font-size: 13px;
  text-decoration: none;
}
.tab:hover {
  color: var(--ink);
}
.tab.on {
  background: var(--hover);
  color: var(--ink);
  font-weight: 600;
}
</style>
