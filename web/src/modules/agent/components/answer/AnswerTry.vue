<script setup lang="ts">
import { computed, ref, toRaw } from "vue";
import { post } from "../../../../api";
import Icon from "../../../../ui/Icon.vue";
import Skeleton from "../../../../ui/Skeleton.vue";
import { formProblem, toInput, type AnswerForm, type AnswerKind } from "../../lib/answers";
import { judged, NO_MODEL, tryHeadline, type TryResult, type Verdict } from "../../lib/answer-check";

/**
 * 试一试：贴一段文字，按编辑页上还没存的内容查一遍（POST /api/answers/check），不留记录。改一句问法再点一次，
 * 同一段文字上一次的答案写在旁边，看得出这一改有没有用。
 */
const props = defineProps<{ kind: AnswerKind; form: AnswerForm }>();
const text = ref("");
const busy = ref(false);
const error = ref("");
type Check = AnswerForm["checks"][number];
/** 查的那一刻：用的内容、哪段文字，和每个问题（按表单里的那一项认，改了问法还是它）答了什么、选的那边写的是什么。 */
type Row = Verdict & { check: Check; side: string; before?: Verdict };
type Shown = { input: string; text: string; result: TryResult; rows: Row[] };
const shown = ref<Shown | null>(null);

const input = computed(() => toInput(props.kind, props.form));
const stale = computed(() => !!shown.value && (shown.value.input !== JSON.stringify(input.value) || shown.value.text !== text.value));
const found = computed(() => shown.value?.result.problems.filter((p) => p.rule !== "question") ?? []);
const SIDE = { 做到: "yes", 没做到: "no", 不适用: "na" } as const;

async function run() {
  const problem = formProblem(props.kind, props.form, null);
  error.value = !text.value.trim() ? "先贴一段文字" : problem;
  if (error.value || busy.value) return;
  const checks = judged(props.form.checks).map((c) => toRaw(c)), asked = { input: JSON.stringify(input.value), text: text.value };
  const sides = checks.map((c) => ({ ...c })), last = shown.value?.text === text.value ? shown.value.rows : [];
  busy.value = true;
  try {
    const result = await post<TryResult>("/api/answers/check", { text: text.value, [props.kind === "audiences" ? "audience" : "template"]: input.value });
    shown.value = { ...asked, result, rows: result.answers.map((a, i) => ({ ...a, check: checks[i], side: sides[i][SIDE[a.said]], before: last.find((r) => toRaw(r.check) === checks[i]) })) };
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    busy.value = false;
  }
}
const sure = (v: Verdict) => (v.sure === null ? "" : `${Math.round(v.sure * 100)}%`);
</script>

<template>
  <section class="try" aria-labelledby="answer-try">
    <h4 id="answer-try">试一试</h4>
    <p class="hint">贴一段写好的文字，按上面现在的内容查，不用先保存。问题要拿写得好的和不好的各试几段，分得开再打开。<template v-if="kind === 'templates'">这里只查这一份；真发的时候，“给谁看”里写的也一起查。</template></p>
    <textarea v-model="text" class="textarea" rows="5" maxlength="20000" aria-label="要试的文字" placeholder="贴一段消息、回答或文档里的一节" @keydown.ctrl.enter.prevent="run" @keydown.meta.enter.prevent="run" />
    <div class="go">
      <button type="button" class="btn sm" :disabled="busy" @click="run">{{ busy ? "在查…" : shown ? "再试一次" : "试一下" }}</button>
      <span v-if="error" class="error small" role="alert">{{ error }}</span>
      <span v-else-if="stale && !busy" class="muted small">改过了，下面是上一次的结果</span>
    </div>

    <Skeleton v-if="busy && !shown" variant="lines" :rows="3" />
    <div v-else-if="shown" class="result" :class="{ stale: stale || busy }" aria-live="polite">
      <p class="sum"><strong :class="{ bad: shown.result.problems.length }">{{ tryHeadline(shown.result) }}</strong><span v-if="shown.result.checked" class="muted small">用了{{ shown.result.ms < 100 ? "不到 0.1" : ` ${(shown.result.ms / 1000).toFixed(1)}` }} 秒</span></p>
      <template v-if="shown.result.checked">
        <div class="part">
          <h5>字数和用词</h5>
          <ul>
            <li v-for="(p, i) in found" :key="i" class="hit"><Icon name="x" :size="14" class="no" /><span>{{ p.text }}</span></li>
            <li v-if="!found.length" class="hit"><Icon name="check" :size="14" class="yes" /><span>没有碰到要改的</span></li>
          </ul>
        </div>
        <div class="part">
          <h5>交给模型判的问题</h5>
          <p v-if="shown.result.missing === NO_MODEL" class="muted small">还没有配决策模型，只有上面程序筛的结果。<router-link to="/settings?tab=agents&section=decision">去设置</router-link></p>
          <p v-else-if="shown.result.missing" class="small warn">决策模型这次没答上来，只有上面程序筛的结果：{{ shown.result.missing }}</p>
          <p v-else-if="!shown.rows.length" class="muted small">还没有写清两种样子的问题。</p>
          <ul v-else>
            <li v-for="(r, i) in shown.rows" :key="i" class="q">
              <span class="said" :class="r.failed ? 'no' : r.said === '做到' ? 'yes' : ''">{{ r.said }}<small v-if="sure(r)">把握 {{ sure(r) }}</small></span>
              <span class="what">
                <span>{{ r.ask }}</span>
                <span class="muted small">选的是“{{ r.side }}”<template v-if="r.said === '没做到' && !r.failed">，把握不够，不算没过</template></span>
                <span v-if="r.before" class="muted small">上一次：{{ r.before.said }}{{ sure(r.before) && ` ${sure(r.before)}` }}</span>
              </span>
            </li>
          </ul>
        </div>
      </template>
    </div>
  </section>
</template>

<style scoped>
.try {
  display: grid;
  gap: 8px;
  padding: 14px 16px 16px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--panel);
  min-width: 0;
}
h4,
h5 {
  margin: 0;
}
h4 {
  font-size: 14px;
  font-weight: 650;
}
h5 {
  font-size: 12px;
  font-weight: 500;
  color: var(--muted);
}
.hint {
  margin: 0;
  font-size: 12px;
  color: var(--muted);
}
.go {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
}
.error,
.bad,
.no {
  color: var(--danger);
}
.yes {
  color: var(--ok);
}
.warn {
  color: var(--warn);
}
.result {
  display: grid;
  gap: 12px;
  margin-top: 4px;
  padding-top: 12px;
  border-top: 1px solid var(--line);
  min-width: 0;
}
.stale .part {
  opacity: 0.55;
}
.sum {
  display: flex;
  align-items: baseline;
  gap: 10px;
  margin: 0;
}
.part {
  display: grid;
  gap: 6px;
  min-width: 0;
}
.part p {
  margin: 0;
}
ul {
  display: grid;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}
li {
  font-size: 13px;
  line-height: 1.55;
  min-width: 0;
}
.hit {
  display: flex;
  gap: 8px;
  overflow-wrap: anywhere;
}
.hit .icon {
  flex: none;
  margin-top: 3px;
}
.q {
  display: grid;
  grid-template-columns: 6.5em minmax(0, 1fr);
  gap: 10px;
}
.said {
  display: grid;
  align-content: start;
  font-weight: 600;
}
.said small {
  font-size: 12px;
  font-weight: 400;
  color: var(--muted);
}
.what {
  display: grid;
  gap: 2px;
  min-width: 0;
  overflow-wrap: anywhere;
}
</style>
