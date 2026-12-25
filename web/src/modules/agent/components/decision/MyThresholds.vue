<script setup lang="ts">
import { DECISION_SCENES, type MyThreshold, type PersonalScene } from "../../../../../../src/kernel/asks/decision-scenes";

/**
 * 账号页 → 判断方案里成员自己的门槛（`/api/ai/decision/thresholds/mine`，src/kernel/asks/plans/thresholds.ts）：一处判断一行，
 * 说清有多大把握才照做、默认是多少，自己设的能一键改回。建议只按这个人自己的记录算。
 */
defineProps<{ rows: MyThreshold[]; busy?: boolean }>();
const emit = defineEmits<{ set: [scene: PersonalScene, value: number | null] }>();
function change(t: MyThreshold, e: Event) {
  const input = e.target as HTMLInputElement, n = Number(input.value);
  // 清空或填得不像数的放回原值；超出范围的取最近的一头。
  const value = input.value.trim() && Number.isFinite(n) ? Math.round(Math.min(0.99, Math.max(0.5, n)) * 100) / 100 : t.value;
  input.value = String(value);
  if (value !== t.value) emit("set", t.scene, value);
}
</script>

<template>
  <div class="rows">
    <div v-for="t in rows" :key="t.scene" class="set-row">
      <div class="set-row-text">
        <div class="set-row-label">{{ DECISION_SCENES[t.scene].label }}</div>
        <div class="set-row-hint">{{ DECISION_SCENES[t.scene].help }}</div>
        <div class="set-row-hint">
          <template v-if="t.own">你自己设的，默认是 {{ t.default }}。<button type="button" class="btn ghost sm" :disabled="busy" :aria-label="`${DECISION_SCENES[t.scene].label}：恢复默认`" @click="emit('set', t.scene, null)">恢复默认</button></template>
          <template v-else>跟着默认，现在是 {{ t.default }}。</template>
        </div>
        <div class="set-row-hint">{{ t.note }}<button v-if="t.suggested !== null && t.suggested !== t.value" type="button" class="btn ghost sm" :disabled="busy" @click="emit('set', t.scene, t.suggested)">改成 {{ t.suggested }}</button></div>
      </div>
      <label class="set-row-ctl small"><span class="muted">把握</span> <input class="input set-num" type="number" inputmode="decimal" min="0.5" max="0.99" step="0.05" :disabled="busy" :value="t.value" :aria-label="`${DECISION_SCENES[t.scene].label}：有多大把握才照做，0.5 到 0.99`" @change="change(t, $event)" /></label>
    </div>
  </div>
</template>

<style scoped>
.rows > .set-row {
  padding-inline: 0;
}
.rows > .set-row:first-child {
  padding-top: 0;
  border-top: 0;
}
.rows > .set-row:last-child {
  padding-bottom: 0;
}
</style>
