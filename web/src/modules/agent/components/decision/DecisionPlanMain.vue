<script setup lang="ts">
import { computed, ref } from "vue";
import Icon from "../../../../ui/Icon.vue";
import { MAIN_MAX, choiceLabel, type DraftQuestion } from "../../lib/decision-plan";

/**
 * 定结论的那道主问题：问法长的默认收起；几种结论的名字和先后固定，只能改说明。
 * 主问题不能停用，可以锁住（锁住后成员不能改）。改动直接写进草稿里的这道题（`q`）。
 */
const props = defineProps<{
  q: DraftQuestion;
  task: string;
  /** 几种结论的 id，从不管到要管（服务端的 `combine.order`）。 */
  order: string[];
  origin: string;
  edited: boolean;
  canEdit: boolean;
  /** 本人在全局或某个群这一层：显示锁住 / 解锁。 */
  canLock: boolean;
  locked: boolean;
  /** 下面一层锁的：这里只显示，不能解锁。 */
  inheritedLock: boolean;
}>();
const emit = defineEmits<{ lock: [] }>();

const expanded = ref(false);
const editing = ref(false);
const long = computed(() => props.q.instructions.length > 240 || props.q.instructions.split("\n").length > 4);
const count = computed(() => props.q.instructions.trim().length);
function toggleEdit() {
  editing.value = !editing.value;
  if (editing.value) expanded.value = true;
}
</script>

<template>
  <section class="main-q" aria-label="主问题">
    <div class="q-head">
      <strong class="small">主问题</strong>
      <span class="badge">{{ origin }}</span>
      <span v-if="edited" class="small muted">改过</span>
      <span v-if="locked || inheritedLock" class="lock small" :title="inheritedLock ? '全局锁住的，成员不能改' : '锁住了，成员不能改'"><Icon name="lock" :size="12" />锁住</span>
      <span class="spacer" />
      <button v-if="canEdit" class="btn ghost sm" type="button" :aria-expanded="editing" @click="toggleEdit">{{ editing ? "收起" : "改" }}</button>
      <button v-if="canLock && !inheritedLock" class="btn ghost sm" type="button" @click="emit('lock')">{{ locked ? "解锁" : "锁住" }}</button>
    </div>
    <template v-if="!editing">
      <p class="main-text" :class="{ clamp: long && !expanded }">{{ q.instructions }}</p>
      <button v-if="long" class="btn ghost sm more" type="button" :aria-expanded="expanded" @click="expanded = !expanded">{{ expanded ? "收起" : "展开全部" }}</button>
    </template>
    <div v-else class="main-edit">
      <textarea v-model="q.instructions" class="textarea" rows="10" :maxlength="MAIN_MAX" aria-label="主问题的问法" />
      <span class="small" :class="count > MAIN_MAX ? 'warn' : 'muted'">{{ count }} / {{ MAIN_MAX }}</span>
    </div>
    <ol class="opts" aria-label="几种结论">
      <li v-for="id in order" :key="id" class="opt">
        <span class="opt-name small">{{ choiceLabel(task, id) }} <code v-if="q.instructions.includes(id)" class="muted" title="问法里用的代号">{{ id }}</code></span>
        <textarea v-if="editing && q.options" v-model="q.options[id]" class="textarea" rows="2" :aria-label="`「${choiceLabel(task, id)}」的说明`" />
        <span v-else class="small opt-text">{{ q.options?.[id] }}</span>
      </li>
    </ol>
    <p v-if="editing" class="small muted fixed">几种结论的名字和先后是固定的，只能改说明。</p>
  </section>
</template>

<style scoped>
.main-q {
  display: grid;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--sunken);
  min-width: 0;
}
.q-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  min-width: 0;
}
.lock {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: var(--ink-2);
}
.warn {
  color: var(--warn);
}
.main-text {
  margin: 0;
  font-size: 13.5px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.fixed {
  margin: 0;
}
/* 收起时换行并成空格，三行都是字。 */
.main-text.clamp {
  white-space: normal;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.more {
  justify-self: start;
}
.main-edit {
  display: grid;
  gap: 4px;
  min-width: 0;
}
.opts {
  display: grid;
  gap: 6px;
  margin: 4px 0 0;
  padding: 0;
  list-style: none;
  min-width: 0;
}
.opt {
  display: grid;
  grid-template-columns: 10em minmax(0, 1fr);
  gap: 8px;
  align-items: baseline;
  min-width: 0;
}
.opt-name {
  font-weight: 600;
}
.opt-text {
  overflow-wrap: anywhere;
}
@media (max-width: 640px) {
  .opt {
    grid-template-columns: minmax(0, 1fr);
    gap: 2px;
  }
}
</style>
