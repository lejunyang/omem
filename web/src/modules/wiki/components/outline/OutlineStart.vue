<script setup lang="ts">
import { computed, onBeforeUnmount, ref, useId } from "vue";
import { post } from "../../../../api";
import Icon from "../../../../ui/Icon.vue";
import type { Section } from "../../lib/outline";
import OutlineTemplates from "./OutlineTemplates.vue";

const props = defineProps<{ space: string; pages: number; manage: boolean; current: Section[] }>();
const emit = defineEmits<{ changed: []; add: [] }>();
const requestId = useId();
const focus = ref("");
const busy = ref(false);
const error = ref("");
const templates = ref(false);
const editing = computed(() => props.current.length > 0);
const placeholder = computed(() => editing.value
  ? "例如，把“故障”改名为“问题排查”，增加数据分析，去掉临时通知栏。"
  : props.pages ? "例如，沿用现有目录，把报警和常见故障放在同一个栏目。"
  : "例如，给新同事看，重点介绍业务规则、系统实现和排查案例。");
let disposed = false;
onBeforeUnmount(() => { disposed = true; });
async function draft() {
  const text = focus.value.trim();
  if (busy.value || (editing.value && !text)) return;
  busy.value = true;
  error.value = "";
  try {
    await post(`/api/wiki/${encodeURIComponent(props.space)}/sections/derive`, { focus: text || undefined });
    if (disposed) return;
    focus.value = "";
    templates.value = false;
    emit("changed");
  } catch (e) {
    if (!disposed) error.value = (e as Error).message;
  } finally {
    if (!disposed) busy.value = false;
  }
}
</script>

<template>
  <div class="start">
    <form class="assistant" @submit.prevent="draft">
      <label class="title" :for="requestId">
        <Icon name="sparkles" :size="16" />{{ editing ? "让助理调整栏目" : pages ? "按现有页面整理提纲" : "让助理起草提纲" }}
      </label>
      <textarea :id="requestId" v-model="focus" class="textarea" rows="2" maxlength="2000" :disabled="busy" :placeholder="placeholder" />
      <div class="actions">
        <p class="small">
          {{ editing ? "说说要增、改或删除哪些栏目。" : pages ? `助理会参考已有的 ${pages} 页和目录。要求可以留空。` : "助理会参考本空间的材料。要求可以留空。" }}
          在这里看提议，{{ manage ? "你" : "空间管理者" }}采纳后生效。{{ editing || pages ? "保存提纲时保留原页，开启自动整理后另行检查位置。" : "采纳后先写样张。" }}
        </p>
        <button type="submit" class="btn sm primary" :disabled="busy || (editing && !focus.trim())">{{ busy ? "正在提交…" : editing ? "起草改动" : "起草提纲" }}</button>
      </div>
      <p v-if="error" role="alert" class="small error">{{ error }}</p>
    </form>
    <div class="choices">
      <button type="button" class="btn sm" :disabled="busy" :aria-expanded="templates" @click="templates = !templates"><Icon name="layers" :size="14" />{{ templates ? "收起模板" : "从模板添加栏目" }}</button>
      <button v-if="!editing" type="button" class="btn ghost sm" :disabled="busy" @click="emit('add')"><Icon name="plus" :size="14" />自己添加</button>
      <span v-if="!templates" class="small muted">内置和插件模板可以混选</span>
    </div>
    <OutlineTemplates v-if="templates" :space="space" :current="current" :disabled="busy" @changed="templates = false; emit('changed')" />
  </div>
</template>

<style scoped>
.start, .assistant {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  text-align: left;
}
.assistant {
  gap: 10px;
  padding: 14px;
  background: var(--sunken);
  border-radius: var(--radius);
}
.title, .actions, .choices {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.title {
  color: var(--ink);
  font-weight: 600;
  font-size: 14px;
}
.start p {
  flex: 1 1 300px;
  max-width: none;
  margin: 0;
  color: var(--ink-2);
  line-height: 1.6;
}
.start .error {
  color: var(--danger);
}
.assistant .textarea {
  min-height: 64px;
  background: var(--panel);
  line-height: 1.55;
}
</style>
