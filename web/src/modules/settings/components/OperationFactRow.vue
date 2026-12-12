<script setup lang="ts">
import { STATUS_LABEL, decidedText, factActions, factStatus, usageText, type OperationEffect, type OperationFact } from "../lib/operation-facts";
import { fmt } from "../../../lib/time";
import MonoLine from "../../../ui/MonoLine.vue";

/**
 * One line of 设置 → 安全 → 操作认定 (components/OperationFacts): the plugin's label (else the key), the key in
 * monospace on one line (the whole on hover, copyable), what the plugin said about it, who decided and how,
 * how often it was met; the state as a dot and word, and the two other states as buttons.
 */
const props = defineProps<{ fact: OperationFact; plugin: string; busy: boolean; disabled: boolean; error?: string }>();
const emit = defineEmits<{ decide: [effect: OperationEffect | null] }>();
const when = (t: string | null) => (t ? fmt(t, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) : "");
const status = () => factStatus(props.fact);
</script>

<template>
  <div class="of-row" role="listitem">
    <div class="of-main">
      <span class="of-name" :class="{ mono: !fact.label }" :title="fact.label || fact.op">{{ fact.label || fact.op }}</span>
      <MonoLine v-if="fact.label" class="of-op" :text="fact.op" copy />
      <p v-if="fact.why" class="of-why">插件说：{{ fact.why }}</p>
      <p class="of-meta">
        {{ plugin }} · {{ decidedText(fact) }}<template v-if="fact.source === 'card' && fact.run_id && fact.effect"> · <RouterLink :to="`/runs/${fact.run_id}`">那次运行</RouterLink></template>
        · {{ usageText(fact) }}<template v-if="fact.last_seen_at"> · 最近 {{ when(fact.last_seen_at) }}</template>
      </p>
    </div>
    <span class="of-state" :class="`st-${status()}`">{{ STATUS_LABEL[status()] }}</span>
    <span class="of-acts">
      <button v-for="a in factActions(fact)" :key="String(a.effect)" type="button" class="btn ghost sm" :disabled="disabled" @click="emit('decide', a.effect)">{{ a.label }}</button>
      <span v-if="busy" class="small muted of-saving" role="status">保存中…</span>
    </span>
    <p v-if="error" class="sbx-err of-err" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.of-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  align-items: start;
  column-gap: 12px;
  row-gap: 4px;
  padding: 10px 0;
  border-top: 1px solid var(--line);
  min-width: 0;
}
.of-main {
  display: grid;
  gap: 2px;
  min-width: 0;
}
.of-name {
  font-size: 14px;
  line-height: 1.5;
  color: var(--ink);
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.of-name.mono {
  font-size: 13px;
}
.of-op {
  min-width: 0;
  max-width: 100%;
}
.of-why,
.of-meta {
  margin: 0;
  font-size: 12px;
  color: var(--muted);
  line-height: 1.5;
}
.of-meta a {
  color: var(--accent);
}
.of-state {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  white-space: nowrap;
  color: var(--muted);
  line-height: 28px;
}
.of-state::before {
  content: "";
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}
.of-state.st-pending {
  color: var(--warn);
}
.of-state.st-read {
  color: var(--ok);
}
.of-acts {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  justify-content: flex-end;
}
.of-err {
  grid-column: 1 / -1;
}
@media (max-width: 760px) {
  .of-row {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .of-acts {
    grid-column: 1 / -1;
    justify-content: flex-start;
  }
}
</style>
