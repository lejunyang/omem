<script setup lang="ts">
import { defineAsyncComponent, ref } from "vue";
import { useRoute } from "vue-router";
import { ownerCalled } from "../../../../lib/owner-name";
import { state } from "../../../../store";

/**
 * 账号页 → 判断方案：成员进不了 AI 设置，从这里改自己的那一层（`DecisionPlan` 的 `member`，scope 固定 mine，每个任务一层；
 * 只有本人全局一层的后台通知那一份不在这里）。
 * 带 `?card=decision-plan` 时直接打开，`task=` 指定任务（判断记录页的“判断方案”给成员链到这里）。
 */
const DecisionPlan = defineAsyncComponent(() => import("./DecisionPlan.vue"));
const route = useRoute();
const open = ref(route.query.card === "decision-plan");
</script>

<template>
  <h2 class="section-title">判断方案</h2>
  <p class="muted small sec-note">助手要不要来问你、要不要替你建事项、群里的新消息要不要细读，都先答几道题再定。哪类不想要、哪类一定要，给对应的那一处加一道题；全局的题和门槛由{{ ownerCalled(state.me) }}定。</p>
  <DecisionPlan v-if="open" member />
  <div v-else class="card pad row wrap entry">
    <span class="small">看现在按哪些题判断、你改过什么。</span>
    <span class="spacer" />
    <button class="btn sm" type="button" @click="open = true">打开</button>
  </div>
</template>

<style scoped>
.sec-note {
  margin: -4px 0 0;
  max-width: 62ch;
}
.entry {
  gap: 8px;
  align-items: center;
}
</style>
