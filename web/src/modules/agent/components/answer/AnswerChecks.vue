<script setup lang="ts">
import { nextTick, ref, toRaw, watch } from "vue";
import Icon from "../../../../ui/Icon.vue";
import HelpTip from "../../../../ui/HelpTip.vue";
import UiCheckbox from "../../../../ui/UiCheckbox.vue";
import { questionProblem, type AnswerForm } from "../../lib/answers";

/**
 * 发出前要答的几个问题，“给谁看”和模板共用。只写一句话的，写的人自己对一遍；写清做到和没做到各是什么样的，
 * 写出去之前还交给模型判（docs/v2/kernel/output-check.md 第 4 节）。第二种才展开，已经写了的一开始就展开。
 */
type Check = AnswerForm["checks"][number];
const checks = defineModel<Check[]>({ required: true });
const MAX = 8;
const SIDES = [
  { key: "yes", label: "做到了是什么样", placeholder: "如 说了：要谁处理、不用处理，或者已经恢复" },
  { key: "no", label: "没做到是什么样", placeholder: "如 没说：只有现象、失败率或数据" },
  { key: "na", label: "什么时候用不上", placeholder: "可以不写。如 这段在写业务指标，不是在讲问题" },
] as const;

const filled = (c: Check) => !!(c.yes || c.no || c.na);
/** 每个问题一个号，去掉中间一个时别的不重画；展开着没有也记在这里，清空了正在写的那格不会自己收起来。 */
const known = new WeakMap<Check, number>(), open = ref<Record<number, boolean>>({});
let next = 0;
const keyOf = (c: Check) => known.get(toRaw(c))!;
watch(() => checks.value.map((c) => toRaw(c)), (list) => {
  for (const c of list) if (!known.has(c)) (known.set(c, next), open.value[next++] = filled(c));
}, { immediate: true });

const box = ref<HTMLElement>();
function add() {
  checks.value.push({ ask: "", yes: "", no: "", na: "", request: false });
  void nextTick(() => [...(box.value?.querySelectorAll<HTMLElement>(".ask") ?? [])].at(-1)?.focus());
}
function expand(c: Check, i: number) {
  open.value[keyOf(c)] = true;
  void nextTick(() => box.value?.querySelectorAll(".q")[i]?.querySelector<HTMLElement>(".side")?.focus());
}
</script>

<template>
  <div ref="box" class="checks">
    <div v-for="(c, i) in checks" :key="keyOf(c)" class="q">
      <div class="line">
        <textarea v-model="c.ask" class="textarea ask grows" rows="1" maxlength="120" :aria-label="`第 ${i + 1} 个问题`" placeholder="如 第一句说了要不要处理吗" @keydown.enter.prevent="checks.length < MAX && add()" />
        <button type="button" class="btn ghost sm icon" :aria-label="`去掉第 ${i + 1} 个问题`" @click="checks.splice(i, 1)"><Icon name="x" :size="14" /></button>
      </div>
      <div v-if="open[keyOf(c)]" class="sides">
        <label v-for="s in SIDES" :key="s.key"><span>{{ s.label }}</span><textarea v-model="c[s.key]" class="textarea side grows" rows="1" maxlength="120" :placeholder="s.placeholder" @keydown.enter.prevent /></label>
        <HelpTip skip-tab text="把对方说的话一起给模型看，规则发的给规则写的要求。长短合不合适、有没有答全这类问题才开，别的开了反而判不准。"><UiCheckbox v-model="c.request" size="sm">要对照对方要的</UiCheckbox></HelpTip>
      </div>
      <p class="who small">
        <span v-if="questionProblem(c)" class="lacks" role="status">{{ questionProblem(c) }}</span>
        <span v-else>{{ filled(c) ? "写出去之前还会交给模型判" : open[keyOf(c)] ? "两种样子都写上，写出去之前还会交给模型判" : "写的人自己对一遍" }}</span>
        <button v-if="!open[keyOf(c)]" type="button" class="linkish" :aria-expanded="false" @click="expand(c, i)">{{ filled(c) ? "展开" : "写清两种样子，再交给模型判" }}</button>
        <button v-else type="button" class="linkish" :aria-expanded="true" @click="open[keyOf(c)] = false">收起</button>
      </p>
    </div>
    <button v-if="checks.length < MAX" type="button" class="btn ghost sm add" @click="add"><Icon name="plus" :size="14" />加一个问题</button>
    <p v-else class="who small">最多 {{ MAX }} 个问题。</p>
  </div>
</template>

<style scoped>
.checks {
  display: grid;
  gap: 14px;
  min-width: 0;
}
.q {
  display: grid;
  gap: 6px;
  min-width: 0;
}
.line {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  min-width: 0;
}
.line .btn {
  margin-top: 2px;
}
/* 平时一行，写长了自己长高：手机上一句问法会占两三行。 */
.grows {
  field-sizing: content;
  min-height: 0;
  resize: none;
  padding: 5px 10px;
  font-size: 13px;
  line-height: 1.55;
}
.sides {
  display: grid;
  gap: 6px;
  margin-right: 34px;
  padding-left: 12px;
  border-left: 2px solid var(--line);
  min-width: 0;
}
.sides > label {
  display: grid;
  grid-template-columns: 8em minmax(0, 1fr);
  align-items: baseline;
  gap: 8px;
  font-size: 12px;
  color: var(--ink-2);
}
.who {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 10px;
  margin: 0;
  font-size: 12px;
  color: var(--muted);
}
.lacks {
  color: var(--warn);
}
.linkish {
  border: 0;
  background: none;
  padding: 0;
  color: var(--accent);
  font: inherit;
  cursor: pointer;
}
.add {
  justify-self: start;
}
@media (max-width: 760px) {
  .sides {
    margin-right: 0;
  }
  .sides > label {
    grid-template-columns: minmax(0, 1fr);
    gap: 3px;
  }
}
</style>
