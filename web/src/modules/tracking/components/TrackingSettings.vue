<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { get, post, put } from "../../../api";
import { ownerWord } from "../../../lib/owner-name";
import { state, toast } from "../../../store";
import Skeleton from "../../../ui/Skeleton.vue";
import ChangeHistory from "./ChangeHistory.vue";
import ColumnSettings from "./ColumnSettings.vue";
import RequestSettings from "./requests/RequestSettings.vue";
import FlowRoles from "./FlowRoles.vue";
import JoinSettings from "./JoinSettings.vue";
import PeopleSettings from "./PeopleSettings.vue";
import ReportChat from "./ReportChat.vue";
import PushSettings from "./push/PushSettings.vue";
import SourceSettings from "./SourceSettings.vue";
import StandardSettings from "./signals/StandardSettings.vue";
import TierSettings from "./TierSettings.vue";
import { changeText, undoRequest, type Change, type Names, type ReportChats, type Settings, type Source } from "../lib/settings";

/** 团队跟踪的设置（docs/v2/loops/team-tracking.md 第 7 节）：每次保存说清改了什么，最近几次能撤回。 */
const props = defineProps<{ space: string }>();
const base = `/api/tracking/${encodeURIComponent(props.space)}`;
const settings = ref<Settings | null>(null), chats = ref<ReportChats>(null), error = ref(""), chatError = ref(""), busy = ref(false);
async function load() {
  try { settings.value = await get<Settings>(base); error.value = ""; }
  catch (e) { error.value = (e as Error).message; }
}
/** 要去问飞书，慢一些，单独取。 */
async function loadChats() {
  try { chats.value = await get<ReportChats>(`${base}/chats`); chatError.value = ""; }
  catch (e) { chatError.value = (e as Error).message; }
}
onMounted(() => { void load(); void loadChats(); });

const names = computed<Names>(() => {
  const s = settings.value!, people = new Map([...s.members, ...s.assigned.map(a => a.user), ...s.sources.map(x => x.readBy)].map(m => [m.id, m.name]));
  const labels = new Map([...s.providers, ...s.sources.map(x => ({ id: x.provider, label: x.label }))].map(p => [p.id, p.label]));
  return {
    stage: id => s.stages.find(x => x.id === id)?.label ?? id,
    member: id => people.get(id) ?? "已经离开的人",
    chat: id => { const c = chats.value?.choices.find(x => x.id === id); return c ? `“${c.name}”` : "一个看不到名字的群"; },
    source: id => labels.get(id) ?? id,
    signal: key => s.signals.given.find(g => g.key === key)?.label ?? s.standards.own.find(x => `team:${x.id}` === key)?.name ?? "一种现在没有的提醒",
    tierList: key => { const l = s.levels.lists.find(x => x.key === key); return l ? `“${l.label}”` : "一份现在没有的清单"; },
  };
});

/** `failed`：没存成时除了弹一句，还要在自己那里写明的。 */
async function send(path: string, body: unknown, failed?: (e: Error) => void) {
  busy.value = true;
  const last = settings.value!.changes[0]?.id;
  try {
    await put(base + path, body);
    await load();
    if (body && typeof body === "object" && "report" in body) await loadChats();
    const made = settings.value!.changes[0];
    toast(made && made.id !== last ? changeText(made, names.value) : "和现在一样，没有改动", "ok");
    return true;
  } catch (e) {
    failed?.(e as Error);
    toast((e as Error).message, "error");
    return false;
  } finally { busy.value = false; }
}
/** 不是改设置的两件：改由这台设备发，某一种改回先确认。 */
async function act(path: string, done: string, body?: unknown) {
  busy.value = true;
  try { await post(base + path, body); await load(); toast(done, "ok"); }
  catch (e) { toast((e as Error).message, "error"); }
  finally { busy.value = false; }
}
const undo = (c: Change) => { const { path, body } = undoRequest(c); void send(path, body); };
async function pull(s: Source) {
  busy.value = true;
  try {
    await post(`${base}/sources/${encodeURIComponent(s.id)}/pull`);
    toast("同步好了。新来的单子几分钟内会读到阶段", "ok");
  } catch (e) { toast(`没同步成：${(e as Error).message}`, "error"); }
  finally { await load(); busy.value = false; }
}
</script>

<template>
  <div class="cards">
    <p v-if="error" class="err" role="alert">{{ error }} <button class="btn ghost sm" @click="load">重试</button></p>
    <Skeleton v-if="!settings && !error" variant="cards" :rows="4" />
    <template v-if="settings">
      <SourceSettings :settings="settings" :busy="busy" :save="body => send('/sources', body)" :pull="pull" />
      <ColumnSettings :settings="settings" :busy="busy" :save="columns => send('', { columns })" />
      <TierSettings :levels="settings.levels" :space="space" :busy="busy" :save="(patch, failed) => send('', patch, failed)" />
      <StandardSettings :settings="settings" :busy="busy" :save="standards => send('', { standards })" :trial="s => post(`${base}/standards/try`, s)" />
      <PeopleSettings :settings="settings" :busy="busy" :save="people => send('', { people })" />
      <RequestSettings :space="space" :settings="settings" :busy="busy" :save="pmo => send('', { pmo })" />
      <FlowRoles :settings="settings" :busy="busy" :save="patch => send('', patch)" />
      <p v-if="chatError" class="err" role="alert">没取到机器人在哪些群：{{ chatError }} <button class="btn ghost sm" @click="loadChats">重试</button></p>
      <template v-else-if="chats">
        <ReportChat :chats="chats" :owner="state.me?.role === 'owner'" :busy="busy" :save="chatId => send('', { report: { chatId } })" />
        <PushSettings :settings="settings" :chosen="!!settings.report.chatId" :owner="ownerWord(state.me)" :mine="state.me?.role === 'owner'" :busy="busy" :save="push => send('', { push })"
          :here="() => act('/posts/here', '以后由这台设备发')" :ask="d => act('/posts/confirm', '以后这种先给人看', { kind: d.kind, chatId: d.chatId })" />
        <JoinSettings :settings="settings" :owner="ownerWord(state.me)" :mine="state.me?.role === 'owner'" :busy="busy" :save="join => send('', { join })" />
      </template>
      <ChangeHistory :changes="settings.changes" :names="names" :busy="busy" @undo="undo" />
    </template>
  </div>
</template>

<style scoped>
.cards { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; max-width: 860px; }
.err { margin: 0; color: var(--danger); }
</style>
