<script setup lang="ts">
import { computed, reactive, ref } from "vue";
import Icon from "../../../ui/Icon.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import SetCard from "../../settings/components/SetCard.vue";
import { WEEK, type Role, type Settings } from "../lib/settings";

/** 流程里写的角色现在是谁，和定级以后要不要自己开始流程（docs/v2/loops/team-tracking.md 6.2、6.4）。选了就存。 */
const props = defineProps<{ settings: Settings; busy: boolean; save: (patch: { roles?: Role[]; autoFlow?: boolean }) => Promise<boolean> }>();
const WEEKLY = "-week";
const roles = computed(() => props.settings.roles ?? []);
const members = computed(() => props.settings.members.map(m => ({ value: m.id, label: m.name })));
/** 填过的人后来进不来这个空间了，选择框里还写着他。 */
const known = (id: string) => (members.value.some(m => m.value === id) ? members.value : [...members.value, { value: id, label: `${id}（进不来这个空间）` }]);
const put = (id: string, who: Role["who"]) => props.save({ roles: roles.value.map(r => (r.id === id ? { ...r, who } : r)) });
function pick(r: Role, v: string) {
  // 改成按星期轮时，先把现在这个人排满工作日，再逐天改。
  if (v !== WEEKLY) return void put(r.id, v);
  if (typeof r.who === "string") void put(r.id, Object.fromEntries(WEEK.slice(0, 5).map(d => [d.id, r.who as string])));
}
function day(r: Role, id: string, v: string) {
  const { [id]: _, ...rest } = r.who as Record<string, string>;
  void put(r.id, v ? { ...rest, [id]: v } : rest);
}
const adding = ref(false), next = reactive({ label: "", id: "", who: "" });
const twice = computed(() => roles.value.some(r => r.id === next.id.trim()));
async function add() {
  if (await props.save({ roles: [...roles.value, { id: next.id.trim(), label: next.label.trim(), who: next.who }] })) { adding.value = false; Object.assign(next, { label: "", id: "", who: "" }); }
}
</script>

<template>
  <SetCard title="流程">
    <template #help>每一级走哪份流程在级别里选。流程里可以写角色代替人名，这里填角色现在是谁，换人只改这一处：没开始的阶段跟着换，已经轮到的不动。</template>
    <div class="set-row">
      <div class="set-row-text"><div class="set-row-label">定级以后自己开始流程</div><div class="set-row-hint">还没有流程的事，按这一级选的流程开始。流程不是事项主人写的，第一次用到他的事上时先问他。关着时在事项页上点“按这一级开始流程”。</div></div>
      <div class="set-row-ctl"><UiCheckbox :model-value="!!settings.autoFlow" switch :disabled="busy" aria-label="定级以后自己开始流程" @change="v => save({ autoFlow: v })" /></div>
    </div>
    <template v-for="r in roles" :key="r.id">
      <div class="set-row">
        <div class="set-row-text"><div class="set-row-label">{{ r.label }}</div><div class="set-row-hint">流程里写 <code>role: {{ r.id }}</code></div></div>
        <div class="set-row-ctl">
          <UiSelect :model-value="typeof r.who === 'string' ? r.who : WEEKLY" size="sm" width="180px" :disabled="busy" :aria-label="`${r.label}是谁`" :options="[...(typeof r.who === 'string' ? known(r.who) : members), { value: WEEKLY, label: '按星期轮' }]" @change="v => pick(r, v)" />
          <button type="button" class="btn ghost sm icon" :disabled="busy" :aria-label="`去掉${r.label}`" title="去掉" @click="save({ roles: roles.filter(x => x.id !== r.id) })"><Icon name="x" :size="14" /></button>
        </div>
      </div>
      <div v-if="typeof r.who !== 'string'" class="week">
        <label v-for="d in WEEK" :key="d.id"><span>{{ d.label }}</span><UiSelect :model-value="r.who[d.id] ?? ''" size="sm" width="100%" :disabled="busy" :aria-label="`${r.label}${d.label}是谁`" :options="[{ value: '', label: '没排人' }, ...(r.who[d.id] ? known(r.who[d.id]!) : members)]" @change="v => day(r, d.id, v)" /></label>
        <p class="set-row-hint">没排人的那天，这个角色的阶段算事项主人的。</p>
      </div>
    </template>
    <form v-if="adding" class="add" @submit.prevent="add">
      <label><span>叫什么</span><input v-model="next.label" class="input" maxlength="40" placeholder="测试" /></label>
      <label><span>流程里写的编号</span><input v-model="next.id" class="input" maxlength="40" pattern="[a-z][a-z0-9\-]*" title="小写字母、数字和连字符，以字母开头" placeholder="qa" /></label>
      <label><span>是谁</span><UiSelect v-model="next.who" size="sm" width="100%" placeholder="选成员" aria-label="是谁" :options="members" /></label>
      <p v-if="twice" class="set-row-hint gone">已经有这个编号的角色了。</p>
      <div class="acts"><button type="submit" class="btn primary sm" :disabled="busy || twice || !next.label.trim() || !next.id.trim() || !next.who">加上</button><button type="button" class="btn ghost sm" @click="adding = false">取消</button></div>
    </form>
    <div v-else class="set-pad"><button type="button" class="btn sm" :disabled="busy" @click="adding = true"><Icon name="plus" :size="14" />加一个角色</button></div>
  </SetCard>
</template>

<style scoped>
.week, .add { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 8px 10px; padding: 4px 16px 12px; }
.week label, .add label { display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; font-size: 12px; color: var(--muted); }
.week p, .add p, .acts { grid-column: 1 / -1; margin: 0; }
.acts { display: flex; gap: 6px; }
.gone { color: var(--warn); }
</style>
