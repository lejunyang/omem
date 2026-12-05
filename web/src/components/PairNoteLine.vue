<script setup lang="ts">
import { computed } from "vue";
import Icon from "./Icon.vue";
import { pairLine, DELIVER_LABEL, type PairMeta } from "../lib/pairing";

/**
 * The one quiet line under an answer the 帮查 partner ran beside (docs/v2/pairing.md): how many notes
 * it sent and how many reached the answer in time, linked to the partner's own run. Nothing at all when
 * it sent none. Which notes they were is on that run's page.
 */
const props = defineProps<{ pairing: PairMeta }>();
const text = computed(() => pairLine(props.pairing));
const title = computed(() => `${DELIVER_LABEL[props.pairing.deliver] ?? ""}：Pair 在旁边查干活的没看到的材料，提醒送到时干活的自己决定用不用。点开看 Pair 这一轮查了什么。`);
</script>

<template>
  <router-link v-if="pairing.notes > 0" class="pair-line small" :to="`/runs/${pairing.scoutRunId}`" :title="title">
    <Icon name="search" :size="13" /><span>{{ text }}</span><Icon name="right" :size="12" class="go" />
  </router-link>
</template>

<style scoped>
.pair-line {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  width: fit-content;
  max-width: 100%;
  min-width: 0;
  margin-top: 2px;
  color: var(--muted);
  text-decoration: none;
}
.pair-line span {
  min-width: 0;
  overflow-wrap: anywhere;
}
.pair-line:hover,
.pair-line:focus-visible {
  color: var(--ink-2);
}
.pair-line:hover span {
  text-decoration: underline;
  text-underline-offset: 3px;
}
.go {
  opacity: 0.6;
}
</style>
