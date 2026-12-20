<script setup lang="ts">
import { computed, ref } from "vue";
import { fmtTime, relTime } from "../../../../store";
import Icon from "../../../../ui/Icon.vue";
import RichText from "../../../../ui/RichText.vue";
import { BY_LABEL, UNDO_MS, previousVersion, versionChange, type PlanVersion } from "../../lib/decision-plan";

/**
 * 判断方案改过的版本（`history`，src/kernel/asks/plans/layers.ts `decisionPlanHistory`）：最近 20 版，新的在前。
 * 每版写哪一层、从哪改的、谁改的、为什么、比前一版改了什么、现在的状态；这一层生效中的那版 7 天内能撤回。
 */
const props = defineProps<{
  /** 哪个任务的方案：背景各块的名字和“合起来算”的说法按它。 */
  task: string;
  history: PlanVersion[];
  /** 这一层生效中的那一版，只有它能撤回。 */
  current?: string;
  busy: boolean;
  where: (v: PlanVersion) => string;
  who: (id: string) => string;
}>();
const emit = defineEmits<{ revert: [] }>();

const SHOWN = 5;
const all = ref(false);
const rows = computed(() => props.history.map((v, i) => ({ v, change: versionChange(props.task, v.patch, previousVersion(props.history, i)?.patch) })));
const shown = computed(() => (all.value ? rows.value : rows.value.slice(0, SHOWN)));
const young = (v: PlanVersion) => Date.now() - Date.parse(v.created_at) < UNDO_MS;
const STATE: Record<PlanVersion["state"], string> = { active: "生效中", replaced: "被替换", reverted: "已撤回" };
function stateTime(v: PlanVersion) {
  const at = v.state === "replaced" ? v.replaced_at : v.state === "reverted" ? v.reverted_at : null;
  if (!at) return "";
  if (v.state === "replaced") return `${relTime(at)}被新的一版替换`;
  return `${relTime(at)}${v.reverted_by ? `由${props.who(v.reverted_by)}` : ""}撤回`;
}
</script>

<template>
  <ol class="versions" aria-label="改过的版本">
    <li v-for="{ v, change } in shown" :key="v.id" class="version" :class="v.state">
      <div class="v-head">
        <strong class="small">{{ where(v) }}</strong>
        <span class="small muted" :title="fmtTime(v.created_at)">{{ relTime(v.created_at) }} · {{ v.by_user ? who(v.by_user) : "" }}从{{ BY_LABEL[v.by] }}改的</span>
        <span class="badge" :class="{ accent: v.state === 'active' }">{{ STATE[v.state] }}</span>
        <span v-if="stateTime(v)" class="small muted">{{ stateTime(v) }}</span>
        <span class="spacer" />
        <button v-if="v.state === 'active' && v.id === current && young(v)" class="btn ghost sm" type="button" :disabled="busy" @click="emit('revert')"><Icon name="history" :size="13" />撤回</button>
      </div>
      <p class="small v-what">{{ change }}</p>
      <RichText v-if="v.reason" class="small muted v-why" :text="v.reason" :lines="2" />
    </li>
  </ol>
  <button v-if="rows.length > SHOWN" class="btn ghost sm more" type="button" :aria-expanded="all" @click="all = !all">{{ all ? "收起" : `看更早的（还有 ${rows.length - SHOWN} 版）` }}</button>
</template>

<style scoped>
.versions {
  display: grid;
  margin: 0;
  padding: 0;
  list-style: none;
  min-width: 0;
}
.version {
  display: grid;
  gap: 2px;
  padding: 6px 0;
  min-width: 0;
}
.version + .version {
  border-top: 1px dashed var(--line);
}
.version.reverted .v-what,
.version.replaced .v-what {
  color: var(--muted);
}
.v-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  min-width: 0;
}
.v-what {
  margin: 0;
  overflow-wrap: anywhere;
}
.more {
  justify-self: start;
}
</style>
