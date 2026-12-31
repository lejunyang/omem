<script setup lang="ts">
import { computed } from "vue";
import Icon from "../../../../ui/Icon.vue";
import Skeleton from "../../../../ui/Skeleton.vue";
import type { OutlineSummary } from "../../lib/outline";
import OutlineStart from "./OutlineStart.vue";
import OutlineStep from "./OutlineStep.vue";

/** 一个还没有页面的空间打开 Wiki 时看到的：先定目录提纲，走到哪一步，下一步点哪里。`running`：正在规划、写作的有几个。 */
const props = defineProps<{ space: string; name: string; outline: OutlineSummary | null; error: string; editable: boolean; manage: boolean; running: number }>();
const emit = defineEmits<{ changed: []; plan: []; open: [adding: boolean]; review: [id: string] }>();
const names = computed(() => {
  const o = props.outline;
  if (!o?.count) return "";
  return o.names.join("、") + (o.count > o.names.length ? ` 等 ${o.count} 个栏目` : "");
});
const step = computed(() => props.outline?.progress);
const choosing = computed(() => props.editable && !names.value && step.value?.step !== "drafting" && step.value?.step !== "proposed");
</script>

<template>
  <div class="outline-home">
    <div class="head">
      <Icon name="book" :size="36" />
      <h3>「{{ name }}」还没有 Wiki</h3>
      <p v-if="names">目录提纲定好了：{{ names }}。</p>
      <p v-else>先定一份目录提纲：这个空间收哪几类内容，每一类写成什么样。助理照着它写，每一页都有出处。</p>
    </div>
    <p v-if="error" class="small">{{ error }} <button type="button" class="btn ghost sm" @click="emit('changed')">重试</button></p>
    <Skeleton v-else-if="!outline" :rows="4" variant="lines" />
    <template v-else>
      <OutlineStep v-if="step" :space="space" :progress="step" :manage="manage" :editable="editable" @changed="emit('changed')" @plan="emit('plan')" @review="emit('review', $event)" />
      <OutlineStart v-if="choosing && !outline.problemCount" :key="space" :current="[]" :space="space" :pages="0" :manage="manage" @changed="emit('changed')" @add="emit('open', true)" />
      <button v-else-if="editable && outline.problemCount" type="button" class="btn sm" @click="emit('open', false)">查看无法读取的栏目</button>
      <div v-else-if="names" class="next">
        <span v-if="running && !step" class="small busy">助理在规划，每个栏目先写一页样张（{{ running }} 个任务在跑）。</span>
        <button v-else-if="editable && (!step || step.step === 'failed')" type="button" class="btn primary" @click="emit('plan')"><Icon name="sparkles" :size="16" />按提纲开始写</button>
        <button type="button" class="btn" @click="emit('open', false)">{{ editable ? "看看或改提纲" : "看提纲" }}</button>
      </div>
      <p v-else-if="!editable" class="small">能写这个空间 Wiki 的人定好提纲后，助理才开始写。</p>
    </template>
  </div>
</template>

<style scoped>
.outline-home {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
  max-width: 640px;
  margin: 0 auto;
  padding: 24px 0;
  color: var(--muted);
}
.outline-home > p {
  margin: 0;
  text-align: center;
}
.head {
  text-align: center;
}
.head h3 {
  margin: 8px 0 6px;
  font-size: 18px;
  color: var(--ink);
}
.head p {
  margin: 0 auto;
  max-width: 460px;
  line-height: 1.7;
}
.busy {
  flex-basis: 100%;
  text-align: center;
}
.next {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
}
</style>
