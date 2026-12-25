<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch } from "vue";
import { useRoute } from "vue-router";
import { get, put } from "../../../../api";
import { ownerCalled } from "../../../../lib/owner-name";
import { state, toast } from "../../../../store";
import { DECISION_SCENES, type MyThreshold, type PersonalScene } from "../../../../../../src/kernel/asks/decision-scenes";
import { isPlanTask } from "../../lib/decision-plan";
import MyThresholds from "./MyThresholds.vue";

/**
 * 账号页 → 判断方案：成员进不了 AI 设置，从这里改自己的那一层（`DecisionPlan` 的 `member`，scope 固定 mine，每个任务一层；
 * 只有本人全局一层的后台通知那一份不在这里）。每一处有多大把握才照做也能定成自己的（`MyThresholds`），服务端只给现在真的在替他判的；
 * 没有判断方案的（自己的关注）单独一块。
 * 带 `?card=decision-plan` 时直接打开，`task=` 指定任务（判断记录页的“判断方案”给成员链到这里）。
 */
const DecisionPlan = defineAsyncComponent(() => import("./DecisionPlan.vue"));
const route = useRoute();
const open = ref(route.query.card === "decision-plan");

const thresholds = ref<MyThreshold[]>([]);
const failed = ref(""), busy = ref(false);
const planOf = (t: MyThreshold): string => DECISION_SCENES[t.scene].personal;
const beside = (task: string) => thresholds.value.filter((t) => planOf(t) === task);
const alone = computed(() => thresholds.value.filter((t) => !isPlanTask(planOf(t))));
async function load() {
  failed.value = "";
  try {
    thresholds.value = (await get<{ scenes: MyThreshold[] }>("/api/ai/decision/thresholds/mine")).scenes;
  } catch (e) {
    failed.value = (e as Error).message;
  }
}
watch(open, (on) => { if (on) void load(); }, { immediate: true });
async function set(scene: PersonalScene, value: number | null) {
  busy.value = true;
  try {
    thresholds.value = (await put<{ scenes: MyThreshold[] }>("/api/ai/decision/thresholds/mine", { [scene]: value })).scenes;
    toast(value === null ? "改回默认了" : "已保存，之后替你判断时按这个数", "ok");
  } catch (e) {
    toast((e as Error).message, "error");
    await load();
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <h2 class="section-title">判断方案</h2>
  <p class="muted small sec-note">助手要不要来问你、要不要替你建事项、群里的新消息要不要细读，都先答几道题再定。哪类不想要、哪类一定要，给对应的那一处加一道题；有多大把握才照做，也能定成你自己的。没改过的跟着{{ ownerCalled(state.me) }}定的全局走。</p>
  <template v-if="open">
    <DecisionPlan member>
      <template #threshold="{ task }">
        <template v-if="beside(task).length">
          <MyThresholds :rows="beside(task)" :busy="busy" @set="set" />
          <p class="small muted">你加的题答“是”，把握也要到「{{ DECISION_SCENES[beside(task)[0].scene].label }}」的那个数才算数。</p>
        </template>
      </template>
    </DecisionPlan>
    <div v-if="alone.length" class="card pad">
      <MyThresholds :rows="alone" :busy="busy" @set="set" />
    </div>
    <p v-if="failed" class="small warn-text" role="alert">你自己的门槛没读到：{{ failed }} <button type="button" class="btn ghost sm" @click="load">重试</button></p>
  </template>
  <div v-else class="card pad row wrap entry">
    <span class="small">看现在按哪些题判断，改你自己的题和门槛。</span>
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
