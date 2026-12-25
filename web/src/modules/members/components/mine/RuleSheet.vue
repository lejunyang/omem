<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { post } from "../../../../api";
import { confirmDialog } from "../../../../lib/dialog";
import { toast } from "../../../../store";
import SideSheet from "../../../../ui/SideSheet.vue";
import Skeleton from "../../../../ui/Skeleton.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import { COLLECT, conditionProblem, EVERYONE_COLLECT, draftCondition, draftName, draftProblem, draftSentence, onlyFiles, SCOPE, type Draft } from "../../lib/my-material";
import { useMyMaterial } from "../../lib/use-my-material";
import RuleConditions from "./RuleConditions.vue";
import TrySentence from "./TrySentence.vue";

/** 写或改一条规则：什么情况、怎么处理、谁能看到，存之前拿最近的会话试一次（POST /api/lark/my-capture/try）。全局规则没有“谁能看到”，拿写的人自己的会话试。 */
const { editing, names: known, saveRule, info } = useMyMaterial();
/** 刚贴的链接认出来的名字，跟着规则一起存。 */
const looked = ref<Record<string, string>>({});
const names = computed(() => ({ ...known.value, ...looked.value }));
const draft = computed({ get: () => editing.value!, set: (d: Draft) => { editing.value = d; } });
const refused = ref(""), saving = ref(false);
let opened = "";

type Tried = { looked: number; matches: { chatId: string; name: string }[]; maybe: { chatId: string; name: string }[] };
const tried = ref<Tried | null>(null), trying = ref(false);
const SHOWN = 12;
const parts = computed(() => (tried.value ? [
  { key: "yes", title: `会算上的 ${tried.value.matches.length} 个`, list: tried.value.matches, note: "" },
  { key: "maybe", title: `要看到内容才知道的 ${tried.value.maybe.length} 个`, list: tried.value.maybe, note: "一条条消息读到时再看，对得上的那几条才算。" },
].filter((p) => p.key === "yes" || p.list.length) : []));
watch(() => !!editing.value, (open) => {
  [refused.value, tried.value, looked.value] = ["", null, {}];
  if (open) opened = JSON.stringify(editing.value);
});
// 条件变了，刚才试的就不算数了。
watch(() => JSON.stringify(editing.value && [editing.value.mode, editing.value.rows]), () => { tried.value = null; refused.value = ""; });

async function tryIt() {
  trying.value = true;
  try {
    tried.value = await post<Tried>("/api/lark/my-capture/try", { conditions: draftCondition(draft.value, names.value) });
  } catch (e) {
    refused.value = (e as Error).message;
  }
  trying.value = false;
}
async function save() {
  const d = draft.value;
  saving.value = true;
  try {
    await saveRule({ name: draftName(d, names.value), conditions: draftCondition(d, names.value), collect: d.collect, scope: d.scope }, d.id, d.everyone);
    editing.value = null;
    toast(`${d.id ? "规则改好了" : "加在规则的最后"}，从下一批新内容起${d.everyone ? "对所有人" : ""}生效`, "ok");
  } catch (e) {
    refused.value = (e as Error).message;
  }
  saving.value = false;
}
async function close() {
  if (JSON.stringify(editing.value) !== opened && !(await confirmDialog("不保存这条规则？", { okText: "不保存", danger: true }))) return;
  editing.value = null;
}
const kind = computed(() => (draft.value.everyone ? "全局规则" : "规则"));
const sentence = computed(() => draftSentence(draft.value));
const KEEP = { value: "" as const, label: "不管", hint: "看后面的规则和默认" };
</script>

<template>
  <SideSheet v-if="editing" :label="`${draft.id ? '改' : '加一条'}${kind}`" :tag="kind" :width="640" @close="close">
    <template #head><strong>{{ draft.id ? draftName(draft, names) : `加一条${kind}` }}</strong></template>
    <section class="part">
      <h3>什么情况</h3>
      <RuleConditions v-model="draft" :names="names" @named="(n) => (looked = { ...looked, ...n })" />
    </section>
    <section class="part">
      <h3>就这样办</h3>
      <div class="does">
        <div class="field"><span>怎么处理</span><UiSelect :model-value="draft.collect ?? ''" size="sm" aria-label="怎么处理" :options="draft.everyone ? EVERYONE_COLLECT : [KEEP, ...COLLECT]" @change="(v) => (draft = { ...draft, collect: v || null })" /></div>
        <div v-if="!draft.everyone" class="field"><span>谁能看到</span><UiSelect :model-value="draft.scope ?? ''" size="sm" aria-label="谁能看到" :options="[KEEP, ...SCOPE]" @change="(v) => (draft = { ...draft, scope: v || null })" /></div>
      </div>
      <p v-if="draft.everyone" class="small muted note">对你和成员各自采集的那一份都生效；以前采集的不变。谁能看到由每个人自己定。{{ draft.collect === "skip" ? "@ 本人的消息、本人在关注的群也不例外，想读的人可以单独设那个会话。" : "" }}</p>
      <p v-else-if="draft.scope" class="small muted note">聊天按整个会话算：下次有新消息时，以前采集的也跟着变。</p>
      <p v-else-if="draft.collect === 'skip'" class="small muted note">以前采集的还在。会话的名字、类型就能判断的，omem 不会去要它的消息；要看内容才知道的，读到后直接丢掉。</p>
    </section>
    <label class="field"><span>名字</span><input class="input sm" maxlength="60" :value="draft.name" :placeholder="conditionProblem(draft) ? '不填就用条件当名字' : draftName({ ...draft, name: '' }, names)" @input="(e) => (draft = { ...draft, name: (e.target as HTMLInputElement).value })" /></label>
    <section class="part">
      <div class="row wrap"><h3>先试试</h3><button type="button" class="btn sm" :disabled="trying || !!conditionProblem(draft) || !info?.reads.connected" @click="tryIt">{{ trying ? "正在问飞书…" : "看最近的会话里会算上哪些" }}</button></div>
      <p v-if="draft.everyone && !onlyFiles(draft)" class="small muted note">只拿你自己最近的会话试，成员的会话在这里看不到。</p>
      <p v-if="onlyFiles(draft)" class="small muted note">这条只管文档、日程或妙记，最近的会话里试不出来。</p>
      <Skeleton v-if="trying" variant="lines" :rows="3" />
      <div v-else-if="tried" class="tried" role="status">
        <p class="small muted note">看了最近的 {{ tried.looked }} 个会话。</p>
        <div v-for="p in parts" :key="p.key">
          <strong class="small">{{ p.title }}</strong><span v-if="p.note" class="small muted"> · {{ p.note }}</span>
          <ul v-if="p.list.length"><li v-for="c in p.list.slice(0, SHOWN)" :key="c.chatId" class="ellipsis" :title="c.name">{{ c.name }}</li><li v-if="p.list.length > SHOWN" class="muted">还有 {{ p.list.length - SHOWN }} 个</li></ul>
        </div>
      </div>
      <TrySentence v-if="sentence && !onlyFiles(draft)" :conditions="draftCondition(draft, names)" :ready="!conditionProblem(draft) && !!info?.reads.connected" />
    </section>
    <template #foot>
      <span class="grow small" :class="{ problem: refused }" role="status">{{ refused || draftProblem(draft) }}</span>
      <button type="button" class="btn ghost sm" @click="close">取消</button>
      <button type="button" class="btn primary sm" :disabled="saving || !!draftProblem(draft)" @click="save">保存</button>
    </template>
  </SideSheet>
</template>

<style scoped>
.part { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; min-width: 0; }
.part h3 { margin: 0; font-size: 14px; font-weight: 650; }
.does { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 200px), 1fr)); gap: 10px 16px; }
.note { margin: 0; }
.tried { display: grid; gap: 8px; padding: 10px 12px; border-radius: 8px; background: var(--sunken); }
.tried ul { display: flex; flex-wrap: wrap; gap: 4px 6px; margin: 4px 0 0; padding: 0; list-style: none; }
.tried li { max-width: 220px; padding: 2px 8px; border-radius: 999px; background: var(--panel); font-size: 12.5px; }
.grow { flex: 1 1 200px; min-width: 0; color: var(--muted); overflow-wrap: anywhere; }
.problem { color: var(--danger); }
strong { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
