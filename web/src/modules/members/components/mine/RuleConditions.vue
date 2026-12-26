<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { post } from "../../../../api";
import { toast } from "../../../../store";
import Icon from "../../../../ui/Icon.vue";
import UiCheckbox from "../../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../../ui/UiSegmented.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import { FIELDS, howLabel, howsOf, inputOf, kindLabel, KINDS, lookAt, newRow, type Draft, type Field, type Row } from "../../lib/my-material";
import { useMyMaterial } from "../../lib/use-my-material";

/** 什么情况算这一条：一行一条。套了几层的只读着显示，存的时候原样留下。会话从最近的里面选，文档贴链接，不让人填编号。 */
const draft = defineModel<Draft>({ required: true });
const emit = defineEmits<{ named: [names: Record<string, string>] }>();
const props = defineProps<{ names: Record<string, string> }>();
const { chats, listing, listChats, info } = useMyMaterial();
const rows = computed({ get: () => draft.value.rows, set: (v) => { draft.value = { ...draft.value, rows: v }; } });
const change = (i: number, patch: Partial<Row>) => { rows.value = rows.value!.map((r, at) => (at === i ? { ...r, ...patch } : r)); };
function look(i: number, field: Field) {
  const was = rows.value![i], same = inputOf(was.field) === inputOf(field) && inputOf(field) === "words";
  draft.value = lookAt(draft.value, i, same ? { ...was, field } : newRow(field));
}
const fields = computed(() => (draft.value.everyone ? FIELDS.map((f) => (f.value === "about" ? { ...f, hint: "模型看文档、日程和妙记的内容判断，比如“讲薪酬和绩效的”" } : f)) : FIELDS));
const hint = (f: Field) => (f === "name" ? "比如 聚餐、面试" : f === "peer" || f === "sender" ? "名字，几个人用顿号隔开" : "几个词用顿号隔开");

const chatOptions = computed(() => (chats.value ?? []).map((c) => ({ value: c.chatId, label: c.name, hint: kindLabel(c.kind) })));
const pickable = (r: Row) => chatOptions.value.filter((o) => !r.ids.includes(o.value));
const link = ref<Record<number, string>>({});
const looking = ref(-1);
async function addLink(i: number) {
  const text = link.value[i]?.trim();
  if (!text) return;
  looking.value = i;
  try {
    const { target, name } = await post<{ target: string; name: string }>("/api/lark/my-capture/target", { link: text });
    emit("named", { [target]: name });
    if (!rows.value![i].ids.includes(target)) change(i, { ids: [...rows.value![i].ids, target] });
    link.value[i] = "";
  } catch (e) {
    toast((e as Error).message, "error");
  }
  looking.value = -1;
}
onMounted(() => { if (!chats.value && !listing.value && info.value?.reads.connected) void listChats(); });
</script>

<template>
  <div class="conds">
    <div v-if="!rows" class="fixed">
      <p>{{ draft.says }}</p>
      <span class="hint">这组条件套了几层，页面上只能看；改别的再保存，它照原样留着。要改它，跟助手说，或者去掉重新写。</span>
      <div><button type="button" class="btn ghost sm" @click="rows = [newRow()]"><Icon name="x" :size="13" />去掉，重新写</button></div>
    </div>
    <template v-else>
      <UiSegmented v-if="rows.length > 1" :model-value="draft.mode" size="sm" class="mode" aria-label="几条之间怎么算" :options="[{ value: 'all', label: '都满足才算' }, { value: 'any', label: '满足一条就算' }]" @change="(mode) => (draft = { ...draft, mode })" />
      <div v-for="(r, i) in rows" :key="i" class="cond" :class="inputOf(r.field)">
        <div class="look"><UiSelect :model-value="r.field" size="sm" width="100%" aria-label="看哪一项" :options="fields" @change="(v) => look(i, v)" /></div>
        <div class="how"><UiSelect :model-value="r.how" size="sm" width="100%" aria-label="怎么比" :options="howsOf(r.field).map((h) => ({ value: h, label: howLabel(r.field, h) }))" @change="(how) => change(i, { how })" /></div>
        <input v-if="inputOf(r.field) === 'words'" class="input sm val" maxlength="500" :value="r.text" :placeholder="hint(r.field)" aria-label="比什么" @input="(e) => change(i, { text: (e.target as HTMLInputElement).value })" />
        <div v-else-if="inputOf(r.field) === 'kinds'" class="val"><UiSelect :model-value="r.ids" multiple size="sm" width="100%" placeholder="选几类" aria-label="哪几类" :options="KINDS" @change="(ids) => change(i, { ids })" /></div>
        <button type="button" class="btn ghost sm icon drop" aria-label="去掉这一条" title="去掉这一条" @click="rows = rows.filter((_, at) => at !== i)"><Icon name="x" :size="13" /></button>
        <div v-if="r.field === 'about'" class="sentence">
          <textarea class="input" rows="2" maxlength="400" :value="r.text" :placeholder="`用一句话说是什么样的内容，比如：${draft.everyone ? '讲薪酬、绩效或面试的' : '聊到招聘和薪资的'}`" aria-label="一句话说明" @input="(e) => change(i, { text: (e.target as HTMLTextAreaElement).value })" />
          <UiCheckbox size="sm" class="small" :model-value="r.hold ?? false" @change="(hold) => change(i, { hold })">判断不了就先不采集，恢复后自动补上</UiCheckbox>
          <span class="hint">{{ draft.everyone ? "每份文档、日程或妙记由模型判断一次，用采集它的那个人选的模型。聊天不看：要给聊天写，由每个人在自己的规则里写。" : "每条消息、每篇文档由模型判断一次。" }}别的条件先看，不满足的不发给它。</span>
        </div>
        <div v-if="inputOf(r.field) === 'targets'" class="picks">
          <span v-for="id in r.ids" :key="id" class="chip"><span class="ellipsis" :title="props.names[id]">{{ props.names[id] ?? "一个会话或文档" }}</span><button type="button" :aria-label="`去掉 ${props.names[id] ?? '这一个'}`" @click="change(i, { ids: r.ids.filter((x) => x !== id) })"><Icon name="x" :size="11" /></button></span>
          <div class="whole"><UiSelect :model-value="null" size="sm" width="100%" :placeholder="listing && !chats ? '正在问飞书有哪些会话…' : '从最近的会话里选…'" aria-label="从最近的会话里选" :search-at="8" :disabled="!chatOptions.length" :options="pickable(r) as { value: string | null; label: string; hint?: string }[]" @change="(v) => v && change(i, { ids: [...r.ids, v] })" /></div>
          <form class="paste whole" @submit.prevent="addLink(i)">
            <input v-model="link[i]" class="input sm" type="url" placeholder="或贴文档、知识库、文件夹的链接" aria-label="文档、知识库或文件夹的链接" />
            <button class="btn sm" type="submit" :disabled="looking === i || !link[i]?.trim()">{{ looking === i ? "在认…" : "加上" }}</button>
          </form>
        </div>
      </div>
      <div><button type="button" class="btn ghost sm" @click="rows = [...rows, newRow()]"><Icon name="plus" :size="13" />再加一条条件</button></div>
    </template>
  </div>
</template>

<style scoped>
.conds { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; min-width: 0; }
.mode { justify-self: start; }
.cond { display: grid; grid-template-columns: 150px 120px minmax(0, 1fr) 28px; align-items: center; gap: 6px; }
.cond.flag > .how { grid-column: 2 / 4; }
.cond.targets > .how { grid-column: 2 / 4; }
.cond.sentence > .how { grid-column: 2 / 4; }
.cond > .sentence { grid-column: 1 / -1; display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; padding: 8px; border-radius: 8px; background: var(--sunken); }
.cond > .sentence textarea { width: 100%; min-width: 0; resize: vertical; }
.picks { grid-column: 1 / -1; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; padding: 8px; border-radius: 8px; background: var(--sunken); }
.chip { display: inline-flex; align-items: center; gap: 4px; min-width: 0; padding: 3px 4px 3px 9px; border: 1px solid var(--line); border-radius: 999px; background: var(--panel); font-size: 12.5px; }
.chip > span { flex: 1; min-width: 0; }
.chip button { display: grid; place-items: center; width: 18px; height: 18px; padding: 0; border: 0; border-radius: 50%; background: none; color: var(--muted); cursor: pointer; }
.chip button:hover { background: var(--hover); color: var(--ink); }
.paste { display: flex; gap: 6px; min-width: 0; }
.paste .input { flex: 1; min-width: 0; }
.picks > .whole { grid-column: 1 / -1; }
.fixed { display: grid; gap: 4px; font-size: 13px; }
.fixed p { margin: 0; }
.hint { font-size: 12px; color: var(--muted); }
@media (max-width: 640px) {
  .cond { grid-template-columns: 116px minmax(0, 1fr) 28px; }
  .cond + .cond { padding-top: 10px; border-top: 1px dashed var(--line); }
  .cond > .look { grid-column: 1; }
  .cond > .how, .cond.flag > .how, .cond.targets > .how, .cond.sentence > .how { grid-column: 2; }
  .cond > .drop { grid-column: 3; grid-row: 1; }
  .cond > .val { grid-column: 1 / -1; }
  .picks { grid-template-columns: minmax(0, 1fr); }
}
</style>
