<script setup lang="ts">
import { computed } from "vue";
import { relTime } from "../../../store";
import { freshLoads, loadHint, loadText, softSpent, type QuotaView } from "../lib/quota-load";
import { modelLabel } from "../lib/model-names";

/**
 * Under an account's quota windows: a soft quota used up but still usable, and each model's load with
 * when it was read (docs/v2/kernel/ai-models.md “软额度与模型负载”). A stale reading shows no numbers.
 */
const props = defineProps<{ quota: QuotaView; modelName?: (model: string) => string }>();
const loads = computed(() => freshLoads(props.quota));
const stale = computed(() => !!props.quota.loadStale && !!props.quota.loads?.length);
const spent = computed(() => softSpent(props.quota));
const name = (m: string) => props.modelName?.(m) ?? modelLabel(m);
</script>

<template>
  <div v-if="spent || loads.length || stale" class="ql small">
    <span v-if="spent" class="badge warn" title="这个额度用完后还能请求，只是排队靠后；负载低时照常用">额度用完·仍可用</span>
    <template v-if="loads.length">
      <span class="muted">模型负载</span>
      <span v-for="l in loads" :key="l.model" class="ql-item" :class="{ high: (l.loadPercent ?? 0) >= 80 }" :title="loadHint(l)"><span class="mono ql-model">{{ name(l.model) }}</span> {{ loadText(l) }}</span>
      <span v-if="quota.loadReadAt" class="muted">{{ relTime(quota.loadReadAt) }}读的</span>
    </template>
    <span v-else-if="stale" class="muted">负载读数过期了，按未知算</span>
  </div>
</template>

<style scoped>
.ql {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  min-width: 0;
}
.ql-item {
  display: inline-flex;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
}
.ql-model {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.ql-item.high {
  color: var(--warn);
}
</style>
