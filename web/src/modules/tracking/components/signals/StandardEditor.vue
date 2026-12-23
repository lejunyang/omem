<script setup lang="ts">
import { computed, ref } from "vue";
import Icon from "../../../../ui/Icon.vue";
import UiSegmented from "../../../../ui/UiSegmented.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import { newRow, OPS, rowDone, TONES, toPart, toRow, WHO, type RuleRow, type SignalOptions, type Standard, type Trial } from "../../lib/signals";

/** 写一条团队标准：叫什么、什么颜色、找谁，凭固定条件还是一句话。存之前能试一下现在会命中哪几件。 */
const props = defineProps<{ standard: Standard; options: SignalOptions; busy: boolean; trial: (s: Standard) => Promise<Trial> }>();
const emit = defineEmits<{ save: [standard: Standard]; close: [] }>();
const s = props.standard, first = s.when ? ("all" in s.when ? s.when.all : s.when.any) : [];
const name = ref(s.name), tone = ref(s.tone), who = ref(s.who), role = ref(s.role ?? ""), ask = ref(s.ask ?? "");
const by = ref<"rule" | "ask">(s.ask ? "ask" : "rule"), join = ref<"all" | "any">(s.when && "any" in s.when ? "any" : "all");
const rows = ref<RuleRow[]>(first.length ? first.map(toRow) : [newRow("number", "stayedDays")]);

const kindOf = (field: string) => props.options.fields.find(f => f.id === field)!.kind;
const pick = (i: number, field: string) => { rows.value[i] = newRow(kindOf(field), field); };
const roles = computed(() => [...new Set([...props.options.roles, ...(role.value ? [role.value] : [])])].map(r => ({ value: r, label: r })));
const next = computed((): Standard => ({
  id: s.id, name: name.value.trim(), tone: tone.value, who: who.value, ...(who.value === "role" ? { role: role.value } : {}),
  when: by.value === "ask" ? null : join.value === "all" ? { all: rows.value.map(toPart) } : { any: rows.value.map(toPart) }, ask: by.value === "ask" ? ask.value.trim() : null,
}));
const wrong = computed(() => (!name.value.trim() ? "起个名字" : who.value === "role" && !role.value ? "选找哪个角色" : by.value === "ask" ? (ask.value.trim() ? "" : "写一句怎么算") : rows.value.every(rowDone) ? "" : "有一行条件还没填"));

const trying = ref(false), tried = ref<{ of: string; result: Trial } | null>(null), failed = ref("");
/** 只看怎么判，名字、颜色、找谁不影响命中哪几件。 */
const judged = computed(() => JSON.stringify([next.value.when, next.value.ask]));
async function test() {
  const of = judged.value;
  trying.value = true; failed.value = "";
  try { tried.value = { of, result: await props.trial({ ...next.value, name: next.value.name || "试一下", who: "stage", role: undefined }) }; }
  catch (e) { failed.value = (e as Error).message; }
  finally { trying.value = false; }
}
const fresh = computed(() => (tried.value?.of === judged.value ? tried.value.result : null));
</script>

<template>
  <div class="editor">
    <label class="line"><span class="k">叫什么</span><input v-model="name" class="input sm" maxlength="20" placeholder="例如：停太久" /></label>
    <div class="line"><span class="k">颜色</span><UiSegmented v-model="tone" size="sm" aria-label="颜色" :options="TONES" /></div>
    <div class="line"><span class="k">怎么算</span><UiSegmented v-model="by" size="sm" aria-label="怎么算" :options="[{ value: 'rule', label: '固定条件' }, { value: 'ask', label: '写一句话' }]" /></div>
    <template v-if="by === 'rule'">
      <div v-for="(r, i) in rows" :key="i" class="rule">
        <UiSelect :model-value="r.field" size="sm" width="100%" :search-at="20" aria-label="看哪一样" :options="options.fields.map(f => ({ value: f.id, label: f.label }))" @change="v => pick(i, v)" />
        <UiSelect v-model="r.op" size="sm" width="92px" aria-label="怎么比" :options="OPS[kindOf(r.field)]" />
        <UiSelect v-if="kindOf(r.field) === 'choice'" v-model="r.list" multiple size="sm" width="100%" placeholder="选一个或几个" :aria-label="options.fields.find(f => f.id === r.field)!.label" :options="options.choices[r.field].map(c => ({ value: c.id, label: c.label }))" />
        <span v-else-if="kindOf(r.field) === 'number'" class="days"><input v-model="r.days" class="input sm" type="number" min="-9999" max="9999" step="1" aria-label="几天" />天</span>
        <span v-else />
        <button type="button" class="btn ghost sm icon" :disabled="rows.length === 1" aria-label="去掉这一行" title="去掉这一行" @click="rows.splice(i, 1)"><Icon name="x" :size="14" /></button>
      </div>
      <div class="line">
        <button type="button" class="btn ghost sm" :disabled="rows.length >= 8" @click="rows.push(newRow('number', 'dueIn'))"><Icon name="plus" :size="13" />加一行</button>
        <UiSegmented v-if="rows.length > 1" v-model="join" size="sm" aria-label="几行之间" :options="[{ value: 'all', label: '全都满足' }, { value: 'any', label: '满足一行就算' }]" />
      </div>
      <p class="hint">“停了几个工作日”和“没有新进展”不算周末和节假日；离日期还有几天写负数就是已经过了几天。</p>
    </template>
    <template v-else>
      <textarea v-model="ask" class="input" rows="3" maxlength="600" aria-label="怎么算" placeholder="写成能答“是”或“不是”的问题，例如：是不是大家都以为别人在做，其实没人推进？" />
      <p class="hint">决策模型看这件需求的阶段、日期、卡点、关联的单子和编码到哪一步来答，有七成把握是才提醒。事实没变就不重问。</p>
      <p v-if="!options.canAsk" class="hint warn">还没有配置决策模型，这种标准现在不会判。</p>
    </template>
    <div class="line"><span class="k">找谁</span>
      <UiSelect v-model="who" size="sm" width="200px" aria-label="找谁" :options="WHO" />
      <UiSelect v-if="who === 'role'" v-model="role" size="sm" width="140px" placeholder="哪个角色" aria-label="哪个角色" :options="roles" />
    </div>
    <div v-if="fresh" class="tried" role="status">
      <p>{{ fresh.hits.length + fresh.hidden ? `看了 ${fresh.checked} 件没结束的需求，现在会提醒 ${fresh.hits.length + fresh.hidden} 件：` : `看了 ${fresh.checked} 件没结束的需求，现在一件都不会提醒。` }}<template v-if="fresh.failed">有 {{ fresh.failed }} 件没问成。</template></p>
      <ul v-if="fresh.hits.length"><li v-for="h in fresh.hits" :key="h.id">{{ h.title }}</li></ul>
      <p v-if="fresh.hidden">另有 {{ fresh.hidden }} 件你看不到。</p>
    </div>
    <p v-if="failed" class="hint warn" role="alert">没试成：{{ failed }}</p>
    <div class="line foot">
      <span class="hint grow">{{ wrong }}</span>
      <button type="button" class="btn ghost sm" @click="emit('close')">取消</button>
      <button type="button" class="btn sm" :disabled="trying || (by === 'rule' ? !rows.every(rowDone) : !ask.trim() || !options.canAsk)" :aria-busy="trying" @click="test">{{ trying ? "在试…" : "试一下" }}</button>
      <button type="button" class="btn primary sm" :disabled="busy || !!wrong" @click="emit('save', next)">保存</button>
    </div>
  </div>
</template>

<style scoped>
.editor { display: grid; gap: 10px; min-width: 0; padding: 12px; border: 1px solid var(--line-strong); border-radius: var(--radius); font-size: 13px; }
.line { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; min-width: 0; }
.k { width: 52px; color: var(--muted); }
.line > .input { flex: 0 1 220px; min-width: 0; }
.rule { display: grid; grid-template-columns: minmax(0, 1.2fr) 92px minmax(0, 1fr) auto; align-items: center; gap: 6px; }
.days { display: inline-flex; align-items: center; gap: 6px; }
.days .input { width: 72px; }
textarea { width: 100%; resize: vertical; }
.hint { margin: 0; font-size: 12.5px; color: var(--muted); }
.warn { color: var(--warn); }
.tried { display: grid; gap: 4px; padding: 8px 10px; border-radius: 8px; background: var(--sunken); overflow-wrap: anywhere; }
.tried p, .tried ul { margin: 0; }
.tried ul { padding-left: 18px; }
.grow { flex: 1; min-width: 0; }
@media (max-width: 640px) {
  .rule { grid-template-columns: 92px minmax(0, 1fr) auto; }
  .rule > :nth-child(1) { grid-column: 1 / 3; }
  .rule > :nth-child(2) { grid-column: 1; grid-row: 2; }
  .rule > :nth-child(3) { grid-column: 2 / -1; grid-row: 2; }
  .rule > :nth-child(4) { grid-column: 3; grid-row: 1; }
}
</style>
