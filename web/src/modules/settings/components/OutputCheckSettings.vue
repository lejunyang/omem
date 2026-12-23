<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { get } from "../../../api";
import { hasPerm } from "../../../lib/caps";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import { answerLists } from "../../agent/lib/answer-lists";
import { MODES, outputNow, outputWhat, withOutput, type Output } from "../../agent/lib/answer-check";
import { templatesFor, type CheckMode, type Template } from "../../agent/lib/answers";
import { useSettings } from "../lib/ctx";
import SetCard from "./SetCard.vue";

/**
 * 设置 → 助手 → 自检与复盘 → 发出前检查：每种写出去的途径按哪份模板查、没过怎么办（docs/v2/kernel/output-check.md 第 3 节）。
 * 途径（含插件登记的）和现在会怎样从 GET /api/answers/outputs 读，改的存进 `answers.outputs`：局部保存会整块替换 `answers`，每次都带全。
 */
const { config, saveConfig } = useSettings();
const outputs = ref<Output[] | null>(null);
/** 有没有能用的决策模型：没有就什么都查不了。 */
const judge = ref(true);
const templates = ref<Template[]>([]);
const error = ref("");
async function load() {
  error.value = "";
  try {
    const [o, lists] = await Promise.all([get<{ outputs: Output[]; judge: boolean }>("/api/answers/outputs"), answerLists()]);
    outputs.value = o.outputs;
    judge.value = o.judge;
    templates.value = lists.templates;
  } catch (e) {
    error.value = (e as Error).message;
  }
}
onMounted(load);

const saving = ref(false);
async function save(o: Output, change: { template?: string; mode?: CheckMode | "" }) {
  saving.value = true;
  if (await saveConfig({ answers: { ...config.value.answers, outputs: withOutput(config.value.answers.outputs, o.id, change) } }, `已保存“${o.label}”`)) await load();
  saving.value = false;
}
const templateOptions = computed(() => new Map(outputs.value?.map((o) => {
  const list = templatesFor(templates.value, o.kind, o.set.template).map((t) => ({ value: t.id, label: t.name, hint: t.description }));
  const gone = o.set.template && !o.template ? [{ value: o.set.template, label: `已经删掉了：${o.set.template}`, hint: "现在按没指定算" }] : [];
  return [o.id, [{ value: "", label: "不指定", hint: o.kind === "message" ? "按这一次用的消息模板" : "没有选文档模板的就不查" }, ...list, ...gone]];
})));
const MODE_OPTIONS = [{ value: "", label: "跟着模板", hint: "模板里写的是哪种就哪种" }, ...MODES];
</script>

<template>
  <SetCard v-if="hasPerm('agents.manage')" id="set-output-check" title="发出前检查" :keys="['answers.outputs']">
    <template #help>写给人看的文字发出去之前，先由决策模型照模板里的问题查一遍写法：第一句说没说结论、对方看不看得懂、有没有写成流水。问什么写在模板里，这里定哪些途径查。规则、关注和档案另选了模板的，按它们选的。数字对不对不归它管。</template>
    <template #aside><RouterLink class="small" to="/agents?tab=answers">改模板</RouterLink></template>
    <div class="set-pad outputs">
      <p v-if="error" class="err small" role="alert">没读出来：{{ error }} <button type="button" class="btn sm" @click="load">重试</button></p>
      <Skeleton v-else-if="!outputs" :rows="5" />
      <template v-else>
        <p v-if="!judge" class="err small" role="status">还没有能用的决策模型，下面设了要查的都不会查。<RouterLink to="/settings?tab=agents&section=decision">去设置</RouterLink></p>
        <div class="o head small" aria-hidden="true"><span>写到哪</span><span>没另选时按哪份</span><span>没过怎么办</span></div>
        <section v-for="o in outputs" :key="o.id" class="o" :aria-label="o.label">
          <div class="what">
            <span><strong>{{ o.label }}</strong> <span class="small muted">{{ outputWhat(o.id) }}</span></span>
            <span class="small now">{{ outputNow(o) }}</span>
          </div>
          <div class="pick"><span class="small">没另选时按哪份</span><UiSelect :model-value="o.set.template ?? ''" size="sm" width="100%" :disabled="saving" :aria-label="`${o.label}：没另选时按哪份`" :options="templateOptions.get(o.id)!" @change="(v) => save(o, { template: v as string })" /></div>
          <div class="pick"><span class="small">没过怎么办</span><UiSelect :model-value="o.set.mode ?? ''" size="sm" width="100%" :disabled="saving" :aria-label="`${o.label}：没过怎么办`" :options="MODE_OPTIONS" @change="(v) => save(o, { mode: v as CheckMode | '' })" /></div>
        </section>
      </template>
    </div>
  </SetCard>
</template>

<style scoped>
.outputs {
  gap: 0;
  padding-block: 4px;
}
.outputs > .err {
  margin: 8px 0;
  color: var(--danger);
}
.o {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 170px 140px;
  gap: 8px 14px;
  align-items: start;
  padding: 11px 0;
  min-width: 0;
}
.o + .o {
  border-top: 1px solid var(--line);
}
.head {
  padding: 6px 0;
  color: var(--muted);
}
.what {
  display: grid;
  gap: 2px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.what strong {
  margin-right: 6px;
  font-size: 14px;
  font-weight: 500;
}
.now {
  color: var(--ink-2);
}
.pick {
  min-width: 0;
}
.pick > span {
  display: none;
  color: var(--ink-2);
}
/* 窄屏一条一条：先是名字和现在会怎样，两项设置并排在下面，各带自己的名字。 */
@media (max-width: 760px) {
  .head {
    display: none;
  }
  .o {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 10px;
    padding: 14px 0;
  }
  .o:nth-child(2) {
    border-top: 0;
  }
  .what {
    grid-column: 1 / -1;
  }
  .pick {
    display: grid;
    gap: 3px;
  }
  .pick > span {
    display: block;
  }
}
</style>
