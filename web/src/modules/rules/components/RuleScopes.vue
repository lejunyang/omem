<script setup lang="ts">
import { useRouter } from "vue-router";
import UiSegmented from "../../../ui/UiSegmented.vue";
import { useRuleScope, type Scope } from "../lib/rule-access";

const { choices, scope } = useRuleScope();
const router = useRouter();
function select(next: Scope) {
  if (next !== scope.value) void router.replace({ query: next === "shared" ? {} : { scope: next } });
}
</script>

<template>
  <div v-if="choices.length > 1" class="scopes">
    <UiSegmented :model-value="scope" size="sm" :options="choices" aria-label="规则范围" @change="select" />
  </div>
</template>

<style scoped>
.scopes { display: flex; padding: 12px 12px 0; }
</style>
