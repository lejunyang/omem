<script setup lang="ts">
import { computed, ref } from "vue";
import { fmtTime, relTime } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import RichText from "../../../ui/RichText.vue";
import { BY_LABEL, type PlanVersion } from "../lib/plan";

/** 检索方式改过的各版，新的在前：谁、从哪、为什么改的，比前一版改了哪几处。正用着的那版能退回它换掉的那一版。 */
const props = defineProps<{ history: PlanVersion[]; people: Record<string, string>; busy: boolean }>();
const emit = defineEmits<{ revert: [] }>();

const SHOWN = 3;
const all = ref(false);
const shown = computed(() => (all.value ? props.history : props.history.slice(0, SHOWN)));
const STATE: Record<PlanVersion["state"], string> = { active: "正用着", replaced: "换掉了", reverted: "退回了" };
const who = (v: PlanVersion) => `${props.people[v.by_user] ?? "已经不在的人"}从${BY_LABEL[v.by]}改的`;
const ended = (v: PlanVersion) => (v.state === "reverted" && v.reverted_at ? `${relTime(v.reverted_at)}由${props.people[v.reverted_by ?? ""] ?? "已经不在的人"}退回` : "");
</script>

<template>
  <section class="versions" aria-label="改过的各版">
    <h4>改过的各版</h4>
    <ol>
      <li v-for="v in shown" :key="v.id" :class="v.state">
        <div class="head">
          <span class="muted" :title="fmtTime(v.created_at)">{{ relTime(v.created_at) }} · {{ who(v) }}</span>
          <span class="badge" :class="{ accent: v.state === 'active' }">{{ STATE[v.state] }}</span>
          <span v-if="ended(v)" class="muted">{{ ended(v) }}</span>
          <span class="spacer" />
          <button v-if="v.state === 'active'" type="button" class="btn ghost sm" :disabled="busy" @click="emit('revert')"><Icon name="history" :size="13" />退回上一版</button>
        </div>
        <ul v-if="v.changes.length" class="what">
          <li v-for="c in v.changes" :key="c.key">{{ c.label }}：{{ c.before ?? "没单独说" }} → {{ c.after ?? "不再单独说" }}</li>
        </ul>
        <RichText v-if="v.reason" class="muted" :text="v.reason" :lines="2" />
      </li>
    </ol>
    <button v-if="history.length > SHOWN" type="button" class="btn ghost sm more" :aria-expanded="all" @click="all = !all">{{ all ? "收起" : `更早的 ${history.length - SHOWN} 版` }}</button>
  </section>
</template>

<style scoped>
.versions { display: grid; gap: 4px; font-size: 13px; line-height: 1.6; }
h4 { margin: 0; font-size: 13px; font-weight: 600; color: var(--ink-2); }
ol, ul { margin: 0; padding: 0; list-style: none; min-width: 0; }
ol > li { display: grid; gap: 2px; padding: 6px 0; min-width: 0; }
ol > li + li { border-top: 1px dashed var(--line); }
.head { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; min-width: 0; }
.what li { overflow-wrap: anywhere; }
.replaced .what, .reverted .what { color: var(--muted); }
.more { justify-self: start; }
</style>
