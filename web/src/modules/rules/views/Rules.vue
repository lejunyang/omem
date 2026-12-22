<script setup lang="ts">
import { computed, defineAsyncComponent } from "vue";
import { state } from "../../../store";
import { useRuleScope } from "../lib/rule-access";
import MemberRules from "./MemberRules.vue";

// Mount the administrative editor (including its lookups) only on the shared tab of a global editor.
const GlobalRules = defineAsyncComponent(() => import("./GlobalRules.vue"));
const { scope, access } = useRuleScope();
const context = computed(() => JSON.stringify([state.me?.id, state.space, scope.value, access.value]));
</script>

<template>
  <template v-if="access.wakes">
    <GlobalRules v-if="scope === 'shared' && access.globalEdit" :key="context" />
    <MemberRules v-else :key="context" :scope="scope" />
  </template>
</template>
