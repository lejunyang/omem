<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { get } from "../../../api";
import { fmtTime, relTime } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import { ruleAccess, WAKE_KIND, type Wake } from "../lib/rule-access";
import type { Firing } from "../lib/rule-model";

const props = defineProps<{ selectedWake: Wake }>();
const emit = defineEmits<{ cancel: [wake: Wake] }>();
const openFirings = ref(new Set<number>());
const longSummary = (t: string) => t.length > 180 || t.split("\n").length > 3;
function toggleFiring(id: number) {
  if (!openFirings.value.delete(id)) openFirings.value.add(id);
}
const HOW = { timed: "到时间", event: "等到符合条件的消息", script: "脚本的输出满足条件" };
type Check = NonNullable<Wake["script"]>["recent"][number];
const OLD = { repeat: "重复", late: "迟到" };
const checkOf = (c: Check) => !c.ok ? "没查成" : c.old ? OLD[c.old] : c.thin ? "量不够" : c.met ? "满足" : "没满足";
/** The checks that did not count, and the breaks, each only when there was one. */
const aside = computed(() => {
  const s = props.selectedWake.script;
  if (!s) return "";
  const not = [s.thin ? `${s.thin} 次量不够` : "", s.repeats ? `${s.repeats} 次重复（数据没更新）` : "", s.lates ? `${s.lates} 次迟到（比见过的数据还早）` : ""].filter(Boolean);
  return [not.length ? `${not.join("、")}，都没算` : "", s.gaps ? `中间断过 ${s.gaps} 次，连续几次从头数` : ""].filter(Boolean).join("；");
});
const FEW = 12, allChecks = ref(false);
const checks = computed(() => props.selectedWake.script?.recent.slice(0, allChecks.value ? undefined : FEW) ?? []);
// The temporary rule's history is available only to global rule editors.
type History = { canEdit?: boolean; conditionText?: string; firings?: Firing[] };
const wakeRule = ref<History>();
watch(() => props.selectedWake.id, () => { allChecks.value = false; });
watch(() => props.selectedWake, async (w, _, cleanup) => {
  wakeRule.value = undefined;
  if (!ruleAccess().globalEdit || w.kind !== "event") return;
  let current = true;
  cleanup(() => { current = false; });
  const rule = await get<History>(`/api/rules/${encodeURIComponent(w.id)}`).catch(() => null);
  if (current && rule && rule.canEdit !== false) wakeRule.value = rule;
}, { immediate: true });
</script>

<template>
  <div class="page">
    <header class="dh row">
      <span class="badge accent">{{ WAKE_KIND[selectedWake.kind] }}唤醒</span>
      <strong class="grow">临时唤醒</strong>
      <button class="btn sm danger" @click="emit('cancel', selectedWake)"><Icon name="x" :size="14" />取消唤醒</button>
    </header>
    <p class="muted small">Agent 为自己后续的工作设的：{{ HOW[selectedWake.kind] }}就在原来的会话里接着做，{{ selectedWake.script?.keep ? "之后接着盯，到时间自动停" : "触发一次或到期后自动删除" }}。这里只能查看和取消。</p>
    <section class="block">
      <div class="block-head"><h3>要做什么</h3></div>
      <div class="note">{{ selectedWake.note }}</div>
    </section>
    <section class="block">
      <div class="block-head"><h3>什么时候</h3></div>
      <div v-if="selectedWake.kind === 'timed'" class="small">{{ fmtTime(selectedWake.at!) }}（{{ relTime(selectedWake.at!) }}）</div>
      <template v-else-if="selectedWake.script">
        <div class="small">脚本「{{ selectedWake.script.name }}」{{ selectedWake.script.every }}查一次，等到 {{ selectedWake.script.condition }}，就唤醒<template v-if="selectedWake.script.enough">；{{ selectedWake.script.enough }}</template><template v-if="selectedWake.script.dataAt">；按输出里的 {{ selectedWake.script.dataAt }} 认数据是几点的，同一份不算两次</template></div>
        <div v-if="Object.keys(selectedWake.script.args).length" class="small args">参数：<span v-for="(v, k) in selectedWake.script.args" :key="k"><code>{{ k }}</code> {{ v }}</span></div>
        <template v-if="selectedWake.script.keep">
          <div class="small">唤醒以后接着盯：{{ selectedWake.script.keep }}</div>
          <div class="small">已唤醒 {{ selectedWake.script.wakes }} 次<template v-if="selectedWake.script.badSince">，{{ fmtTime(selectedWake.script.badSince) }} 开始的异常还没恢复</template></div>
          <div class="muted small">盯到 {{ fmtTime(selectedWake.expiresAt!) }}（{{ relTime(selectedWake.expiresAt!) }}），停的时候说一声现在怎么样；连续 3 次没查成会唤醒一次。查的时候不用 AI。</div>
        </template>
        <div v-else class="muted small">一直没满足，最晚 {{ fmtTime(selectedWake.expiresAt!) }} 也会唤醒（{{ relTime(selectedWake.expiresAt!) }}）；连续 3 次没查成同样会。查的时候不用 AI。</div>
      </template>
      <template v-else>
        <div class="small">{{ wakeRule?.conditionText || selectedWake.detail }}</div>
        <div class="muted small">{{ fmtTime(selectedWake.expiresAt!) }} 前没等到就失效（{{ relTime(selectedWake.expiresAt!) }}）</div>
      </template>
    </section>
    <section v-if="selectedWake.script" class="block">
      <div class="block-head"><h3>最近几次检查</h3><span class="muted small">{{ selectedWake.script.waiting ? "等你在卡片上保存脚本，保存后开始查" : `共 ${selectedWake.script.checks} 次${selectedWake.at ? `，下次 ${fmtTime(selectedWake.at)}` : ""}` }}</span></div>
      <p v-if="aside" class="muted small aside">{{ aside }}。</p>
      <div v-for="c in checks" :key="c.at" class="check small">
        <span class="muted">{{ fmtTime(c.at) }}</span>
        <span class="badge" :class="{ warn: !c.ok, accent: c.met }">{{ checkOf(c) }}</span>
        <code class="out">{{ c.text }}</code>
      </div>
      <button v-if="selectedWake.script.recent.length > FEW" type="button" class="lnk small" :aria-expanded="allChecks" @click="allChecks = !allChecks">{{ allChecks ? "收起" : `看最近 ${selectedWake.script.recent.length} 次` }}</button>
    </section>
    <section class="block">
      <div class="block-head"><h3>谁设的、唤醒谁</h3></div>
      <div class="small">{{ selectedWake.setBy.agent }} 设的<template v-if="selectedWake.setBy.runId"> · <router-link :to="`/runs/${selectedWake.setBy.runId}`">设它的运行</router-link></template></div>
      <div class="small">
        <template v-if="selectedWake.target.spec">唤醒 Agent 档案 {{ selectedWake.target.spec }}，结果发回原会话</template>
        <template v-else>在原会话里接着做</template>
        <template v-if="selectedWake.target.conversationId"> · <router-link :to="`/ask/${selectedWake.target.conversationId}`">打开会话</router-link></template>
      </div>
    </section>
    <section v-if="wakeRule?.firings?.length" class="block">
      <div class="block-head"><h3>触发记录</h3></div>
      <div v-for="f in wakeRule.firings" :key="f.id" class="firing small">
        <div class="muted">{{ fmtTime(f.at) }}</div>
        <div class="f-sum" :class="{ open: openFirings.has(f.id) }">{{ f.summary }}</div>
        <button v-if="longSummary(f.summary)" type="button" class="lnk small" :aria-expanded="openFirings.has(f.id)" @click="toggleFiring(f.id)">{{ openFirings.has(f.id) ? "收起" : "展开全部" }}</button>
      </div>
    </section>
  </div>
</template>

<style scoped src="../styles/rules.css"></style>
<style scoped>
.aside { margin: 0 0 4px; }
.args { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 4px; }
.check { display: grid; grid-template-columns: auto auto minmax(0, 1fr); gap: 8px; align-items: baseline; padding: 6px 0; border-top: 1px solid var(--line); }
.check .badge { justify-self: start; }
.check .out { white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ink); }
@media (max-width: 640px) { .check { grid-template-columns: auto 1fr; } .check .out { grid-column: 1 / -1; } }
</style>
