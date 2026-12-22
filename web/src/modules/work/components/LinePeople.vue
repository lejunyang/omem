<script setup lang="ts">
import { computed, ref } from "vue";
import { del, patch, post, put } from "../../../api";
import Icon from "../../../ui/Icon.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import { confirmDialog } from "../../../lib/dialog";
import { focusText, focusTypeLabel, type Focus, type LineJoin, type LinePeople, type LinePerson } from "../lib/work";
import { relTime, state, toast } from "../../../store";

/**
 * The people on a shared line (src/context/items/members/people.ts), in 人和群 on its page: who follows it, their role and
 * what changes they care about; 加人 for its 主人, its 代理负责人 and the owner; each person edits their own, mutes it
 * or leaves; whoever leads it and the space's managers name the 代理负责人; the owner hands the line to someone else. Below them, what was put on the line by the host or a
 * 整理 (src/context/items/members/shared-lines.ts): an item only noted as someone's too, and 不是同一件事 for their person.
 */
const props = defineProps<{ lineId: string; people: LinePeople }>();
const emit = defineEmits<{ changed: [] }>();

const me = computed(() => state.me?.id ?? "owner");
const busy = ref(false);
async function act(fn: () => Promise<unknown>, done: string) {
  if (busy.value) return;
  busy.value = true;
  try {
    await fn();
    toast(done, "ok");
    emit("changed");
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = false;
  }
}

// ---- 加人 / 自己跟进 ---------------------------------------------------------------------------------
const pick = ref<string | null>(null);
const eligible = computed(() => props.people.eligible.map((p) => ({ value: p.id as string | null, label: p.name })));
function add(userId: string | null) {
  if (!userId) return;
  const name = props.people.eligible.find((p) => p.id === userId)?.name ?? userId;
  void act(() => post(`/api/work/${props.lineId}/people`, { user: userId }), `${name}开始跟进这条线：和他有关的变化会按他的推送设置告诉他`).then(() => (pick.value = null));
}
const join = () => act(() => post(`/api/work/${props.lineId}/people`, {}), "你开始跟进这条线：和你有关的变化会按你的推送设置告诉你");

// ---- 改角色和关注点 ----------------------------------------------------------------------------------
const editing = ref<string | null>(null);
const draft = ref<{ role: string; types: string[]; words: string; note: string }>({ role: "", types: [], words: "", note: "" });
const typeOptions = Object.entries(focusTypeLabel).map(([value, label]) => ({ value, label }));
function edit(p: LinePerson) {
  editing.value = p.userId;
  draft.value = { role: p.role, types: [...p.focus.types], words: p.focus.words.join("、"), note: p.focus.note };
}
function save(p: LinePerson) {
  const focus: Focus = { types: draft.value.types, words: draft.value.words.split(/[、,，;；\s]+/).map((w) => w.trim()).filter(Boolean).slice(0, 12), note: draft.value.note.trim() };
  void act(() => patch(`/api/work/${props.lineId}/people/${encodeURIComponent(p.userId)}`, { role: draft.value.role.trim(), focus }), "改好了").then(() => (editing.value = null));
}
const mayEdit = (p: LinePerson) => p.userId === me.value || props.people.can.manage;
function mute(p: LinePerson, on: boolean) {
  void act(() => patch(`/api/work/${props.lineId}/people/${encodeURIComponent(p.userId)}`, { muted: on }), on ? "这条线的变化不再告诉你，线上的“和你有关的”照常更新" : "这条线和你有关的变化又会告诉你了");
}
async function remove(p: LinePerson) {
  const self = p.userId === me.value;
  const ok = await confirmDialog(self ? "不再跟进这条线？" : `把${p.name}从这条线上移走？`, {
    message: self ? "不再收到这条线的变化。你挂在线下的事项还是你的，留在原处。" : `${p.name}不再收到这条线的变化。他挂在线下的事项还是他的，留在原处。`,
    okText: self ? "不再跟进" : "移走",
  });
  if (ok) void act(() => del(`/api/work/${props.lineId}/people/${encodeURIComponent(p.userId)}`), self ? "你不再跟进这条线" : `${p.name}不再跟进这条线`);
}
async function setSteward(p: LinePerson) {
  const last = props.people.list.find((x) => x.steward && x.userId !== p.userId);
  const ok = p.steward || (await confirmDialog(`让${p.name}当代理负责人？`, {
    message: `他能做主人能做的事：改这条线、定下一步和收尾、加人、收到问进度没人回答的通知。主人停用或离开这个空间时，由他自动接手。${last ? `现在的代理是${last.name}，会换成他。` : ""}`,
    okText: "让他代理",
  }));
  if (ok) void act(() => put(`/api/work/${props.lineId}/steward`, { user: p.userId, on: !p.steward }), p.steward ? `${p.name}不再是代理负责人` : `${p.name}是这条线的代理负责人了`);
}
async function makeOwner(p: LinePerson) {
  const ok = await confirmDialog(`把主人换成${p.name}？`, { message: `这条线的关注和每天看线都改用${p.name}的账号跑，变化全部告诉他。大家的事项还是各自的。`, okText: "换成他" });
  if (ok) void act(() => put(`/api/work/${props.lineId}/owner`, { user: p.userId }), `这条线的主人换成了${p.name}`);
}

// ---- 挂上来的事项 ----------------------------------------------------------------------------------
const joins = computed(() => props.people.joins);
const linked = computed(() => joins.value.filter((j) => j.mode === "linked"));
const modeWord: Record<LineJoin["mode"], string> = { hung: "挂到了线下", moved: "挂到了线下，搬进了线的空间", linked: "只在线上登记（材料在线的空间里读不到）" };
async function undo(j: LineJoin) {
  const ok = await confirmDialog("不是同一件事？", { message: `「${j.title ?? "这件事项"}」回到原来的地方，以后不再自动挂到这条线上。`, okText: "不是同一件事" });
  if (ok) void act(() => post(`/api/line-joins/${encodeURIComponent(j.id)}/undo`), "放回去了，以后不再自动挂到这条线上");
}
const hue = (name: string) => `var(--chart-${([...name].reduce((h, ch) => h + ch.charCodeAt(0), 0) % 8) + 1})`;
</script>

<template>
  <section class="sub line-people" aria-labelledby="lp-title">
    <h3 id="lp-title" class="sh">跟进的人</h3>
    <p v-if="!people.list.length" class="muted small">还没有人跟这条线。加上第一个人后它就是共同的线：每个人的事项挂在下面、仍是各自的，变化按各人的关注点分发。</p>
    <div v-for="p in people.list" :key="p.userId" class="person" :class="{ editing: editing === p.userId }">
      <div class="prow">
        <span class="avatar" :style="{ background: hue(p.name) }" aria-hidden="true">{{ p.name.trim().slice(0, 1) }}</span>
        <span class="pmain">
          <span class="pname">{{ p.name }}<span v-if="p.owner" class="badge">主人</span><span v-if="p.steward" class="badge">代理负责人</span><span v-if="p.userId === me" class="badge quiet">你</span><span v-if="p.muted" class="badge quiet">不收变化</span></span>
          <span class="small muted pfocus">{{ p.role || "没写角色" }} · 关注{{ p.owner ? "全部变化（主人）" : focusText(p.focus) }}</span>
          <span v-if="p.part" class="small ppart">和{{ p.userId === me ? "你" : "他" }}有关的：{{ p.part }}<span v-if="p.partAt" class="muted"> · {{ relTime(p.partAt) }}</span></span>
        </span>
        <span class="row pacts">
          <button v-if="mayEdit(p) && editing !== p.userId" type="button" class="btn ghost sm" :disabled="busy" @click="edit(p)">改</button>
          <button v-if="p.userId === me && !p.owner" type="button" class="btn ghost sm" :disabled="busy" @click="mute(p, !p.muted)">{{ p.muted ? "收变化" : "不收变化" }}</button>
          <button v-if="people.can.steward && !p.owner" type="button" class="btn ghost sm" :disabled="busy" @click="setSteward(p)">{{ p.steward ? "不再代理" : "设为代理" }}</button>
          <button v-if="people.can.owner && !p.owner" type="button" class="btn ghost sm" :disabled="busy" :title="`把这条线交给${p.name}`" @click="makeOwner(p)">设为主人</button>
          <button v-if="!p.owner && (p.userId === me || people.can.manage)" type="button" class="btn ghost sm" :disabled="busy" @click="remove(p)">{{ p.userId === me ? "退出" : "移走" }}</button>
        </span>
      </div>
      <form v-if="editing === p.userId" class="pedit" @submit.prevent="save(p)">
        <label class="field"><span>角色</span><input v-model="draft.role" class="input" maxlength="40" placeholder="产品、研发、测试……" /></label>
        <div class="field"><span>关心哪些变化</span><UiSelect v-model="draft.types" multiple :options="typeOptions" placeholder="都不选：全部变化" aria-label="关心哪些变化" width="min(360px, 100%)" /></div>
        <label class="field"><span>提到就算的词</span><input v-model="draft.words" class="input" maxlength="120" placeholder="提测、缺陷、发布（用顿号隔开）" /></label>
        <label class="field"><span>一句话说明</span><input v-model="draft.note" class="input" maxlength="120" placeholder="比如：只管测试的进度和缺陷" /></label>
        <p class="small muted">种类和词满足一个就告诉{{ p.userId === me ? "你" : "他" }}；都不填就是全部变化。{{ p.userId === me ? "你" : "他" }}自己事项上的变化不在这里发。</p>
        <div class="row">
          <button type="submit" class="btn sm primary" :disabled="busy">保存</button>
          <button type="button" class="btn sm ghost" :disabled="busy" @click="editing = null">取消</button>
        </div>
      </form>
    </div>
    <div v-if="people.can.manage && eligible.length" class="row wrap add">
      <UiSelect v-model="pick" :options="eligible" :search-at="0" placeholder="加一个人…" aria-label="加一个跟进的人" width="min(320px, 100%)" :disabled="busy" @change="add" />
      <span class="small muted">只能加在这个空间里能看工作线的人。</span>
    </div>
    <div v-else-if="people.can.join" class="row wrap add">
      <button type="button" class="btn sm" :disabled="busy" @click="join"><Icon name="plus" :size="14" />我也跟进</button>
      <span class="small muted">你的事项挂到这条线下也会自动成为跟进人。</span>
    </div>
  </section>
  <section v-if="joins.length" class="sub" aria-labelledby="lp-joins">
    <h3 id="lp-joins" class="sh">挂上来的事项</h3>
    <div v-for="j in joins" :key="j.id" class="join">
      <span class="jmain">
        <span class="jt">
          <router-link v-if="j.itemId && j.mode !== 'linked'" :to="`/work/${j.itemId}`">{{ j.title ?? j.itemId }}</router-link>
          <template v-else-if="j.title">{{ j.title }}</template>
          <template v-else>{{ j.name }}也在跟</template>
        </span>
        <span class="small muted">{{ j.name }}的 · {{ j.auto ? "宿主" : "整理" }}{{ modeWord[j.mode] }}<template v-if="j.basis"> · {{ j.basis }}</template> · {{ relTime(j.at) }}</span>
      </span>
      <button v-if="j.mine" type="button" class="btn ghost sm" :disabled="busy" @click="undo(j)">不是同一件事</button>
    </div>
    <p v-if="linked.length" class="small muted cap">“只在线上登记”的事项还在各人自己的空间里，不算进这条线的现状。</p>
  </section>
</template>

<style scoped>
.sub { display: grid; gap: 4px; min-width: 0; margin-bottom: 14px; }
.sh { font-size: 12px; font-weight: 600; letter-spacing: 0.04em; color: var(--muted); margin: 0 0 4px; }
.person { display: grid; gap: 8px; padding: 8px 0; border-bottom: 1px solid var(--line); min-width: 0; }
.prow { display: flex; align-items: flex-start; gap: 10px; min-width: 0; flex-wrap: wrap; }
.avatar { width: 30px; height: 30px; border-radius: 50%; display: grid; place-items: center; color: #fff; font-size: 13px; font-weight: 600; flex: none; }
.pmain { flex: 1; min-width: min(220px, 100%); display: grid; gap: 2px; }
.pname { font-weight: 600; font-size: 14px; display: flex; flex-wrap: wrap; gap: 6px; align-items: center; overflow-wrap: anywhere; }
.pfocus, .ppart { overflow-wrap: anywhere; line-height: 1.55; }
.ppart { color: var(--ink-2); }
.pacts { gap: 4px; flex-wrap: wrap; justify-content: flex-end; }
.badge { font-size: 11.5px; font-weight: 500; padding: 1px 8px; border-radius: 999px; background: var(--accent-soft); color: var(--accent); }
.badge.quiet { background: var(--sunken); color: var(--muted); }
.pedit { display: grid; gap: 8px; padding: 10px 12px; margin-left: 40px; border-radius: var(--radius); background: var(--sunken); min-width: 0; }
.field { display: grid; gap: 4px; font-size: 13px; min-width: 0; }
.field > span { color: var(--muted); font-size: 12px; }
.input { width: min(360px, 100%); }
.pedit p { margin: 0; }
.add { gap: 8px; align-items: center; margin-top: 6px; }
.join { display: flex; align-items: center; gap: 10px; padding: 8px 0; border-bottom: 1px solid var(--line); min-width: 0; }
.jmain { flex: 1; min-width: 0; display: grid; gap: 2px; }
.jt { font-size: 14px; overflow-wrap: anywhere; }
.join .btn { flex: none; }
.cap { margin: 2px 0 0; }
@media (max-width: 760px) {
  .pedit { margin-left: 0; }
}
</style>
