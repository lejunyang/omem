<script setup lang="ts">
import { onMounted, ref } from "vue";
import { get, post, put } from "../../../api";
import Icon from "../../../ui/Icon.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import Markdown from "../../../ui/Markdown.vue";
import HelpText from "../../../ui/HelpText.vue";
import { fmtTime, state, toast } from "../../../store";

/** `unread`: reached the person nowhere else (pushed to Feishu, kept quiet or in-app only are not); `pushed`: went out to Feishu. */
type N = { behaviorChange?: { askId: string; undo: number }; id: string; at: string; title: string; body: string; link: string | null; readAt: string | null; unread?: boolean; held?: boolean; bundleItems?: { id: string; title: string; link: string | null }[]; pushed?: { channel: string; at: string } | null; larkMessageId?: string; quiet?: string; ignoreRule?: { id: string; rule: string } | null };
const inFeishu = (n: N) => !!(n.pushed || n.larkMessageId);
const list = ref<N[]>([]);
const loading = ref(true);
const rules = ref<{ id: string; rule: string }[]>([]);
/** 数据页上标过“这条该提醒我”的消息：判断像不像忽略规则时的反例。 */
const reminds = ref<{ id: string; text: string }[]>([]);
const rulesLoading = ref(true);
const rulesError = ref("");
const deleting = ref<string[]>([]);
async function loadRules() {
  rulesError.value = "";
  rulesLoading.value = true;
  try { ({ rules: rules.value, reminds: reminds.value } = await get<{ rules: typeof rules.value; reminds: typeof reminds.value }>("/api/notify-ignore-rules")); }
  catch (e) { rulesError.value = (e as Error).message; }
  finally { rulesLoading.value = false; }
}
async function deleteRule(id: string) {
  deleting.value.push(id);
  try {
    await post("/api/notify-ignore-rules/delete", { id });
    rules.value = rules.value.filter((r) => r.id !== id);
    toast("已删除忽略规则", "ok");
  } catch (e) { toast((e as Error).message, "error"); }
  finally { deleting.value = deleting.value.filter((r) => r !== id); }
}
async function unmark(id: string) {
  deleting.value.push(id);
  try {
    await put(`/api/listen/quiet/${encodeURIComponent(id)}`, { remind: false });
    reminds.value = reminds.value.filter((r) => r.id !== id);
  } catch (e) { toast((e as Error).message, "error"); }
  finally { deleting.value = deleting.value.filter((r) => r !== id); }
}
async function load() {
  try {
    list.value = (await get<{ notifications: N[] }>("/api/notifications")).notifications;
  } finally {
    loading.value = false;
  }
}
/**
 * The states a notification replaced (the same card edited in place, e.g. a long task's): folded under the one
 * that stands, opened on demand. `earlierCount` is how many there were; the latest of them are listed.
 */
type Earlier = { id: string; at: string; title: string; body: string };
const earlierOf = (n: N) => n as N & { earlier?: Earlier[]; earlierCount?: number };
const history = ref<Record<string, boolean>>({});
const acting = ref<string[]>([]);
async function settleChange(id: string, choice: number) {
  acting.value.push(id);
  try {
    const answer = await post<{ result?: string }>(`/api/asks/${id}/answer`, { choice });
    toast(answer.result || "已处理", "ok");
    await load();
  } catch (e) { toast((e as Error).message, "error"); }
  finally { acting.value = acting.value.filter((key) => key !== id); }
}
async function readAll() {
  await post("/api/notifications/read", {});
  state.unread = 0;
  void load();
}
/** A long body shows its first few lines; the rest on demand. */
const opened = ref<Record<string, boolean>>({});
const long = (n: N) => n.body.length > (n.behaviorChange ? 650 : 220) || n.body.split("\n").length > (n.behaviorChange ? 16 : 4);
/** A page of this site written out as text (`#/wiki/…`) becomes a link named by its last part. */
function bodyOf(n: N) {
  return n.body.replace(/(^|[\s：])(#\/[^\s)）]+)/g, (_, pre: string, href: string) => {
    let name = href.split(/[/?]/).filter(Boolean).pop() ?? href;
    try { name = decodeURIComponent(name); } catch { /* keep it encoded */ }
    return `${pre}[${name}](${href})`;
  });
}
onMounted(async () => {
  await Promise.all([load(), loadRules()]);
});
</script>

<template>
  <div class="page notifications">
    <div class="page-head">
      <div>
        <h1>通知</h1>
        <p>提醒、要你决定的事和后台任务的结果；发到飞书的以飞书为准。</p>
      </div>
      <span class="spacer" />
      <button class="btn sm" @click="readAll">全部标为已读</button>
    </div>
    <details v-if="state.me?.role === 'owner' || rules.length" id="ignore-rules" class="rules">
      <summary class="small">忽略规则<span class="muted"> · {{ rulesLoading ? "…" : rules.length ? `${rules.length} 条` : "还没有" }}</span></summary>
      <HelpText>助手从你的“忽略”和负面表情记下的规则。不合适的删掉，以后这类提醒就可以再发。</HelpText>
      <p v-if="rulesError" role="alert">{{ rulesError }} <button class="btn sm" @click="loadRules">重试</button></p>
      <Skeleton v-else-if="rulesLoading" :rows="2" />
      <template v-else>
        <div v-for="rule in rules" :key="rule.id" class="row rule">
          <span>{{ rule.rule }}</span><button class="btn sm" :disabled="deleting.includes(rule.id)" :aria-label="`删除忽略规则：${rule.rule}`" @click="deleteRule(rule.id)">删除</button>
        </div>
        <p v-if="!rules.length" class="muted small">还没有忽略规则。</p>
        <template v-if="reminds.length">
          <p class="small muted">你标过“该提醒我”的消息，像它们的不会被上面的规则拦下：</p>
          <div v-for="r in reminds" :key="r.id" class="row rule">
            <span>{{ r.text }}</span><button class="btn sm" :disabled="deleting.includes(r.id)" :aria-label="`取消标记：${r.text}`" @click="unmark(r.id)">取消</button>
          </div>
        </template>
      </template>
    </details>
    <Skeleton v-if="loading" variant="cards" :rows="4" />
    <div v-else-if="!list.length" class="empty"><Icon name="bell" :size="32" /><h3>没有通知</h3></div>
    <div v-for="n in list" :key="n.id" class="n" :class="{ unread: n.unread }">
      <div class="row head">
        <a v-if="n.link" :href="n.link" class="ttl">{{ n.title }}</a>
        <strong v-else class="ttl">{{ n.title }}</strong>
        <span class="spacer" />
        <span v-if="n.held" class="tag small">稍后一起发</span>
        <span v-else-if="n.pushed?.channel === 'bundle'" class="tag small">已并入汇总</span>
        <span v-else-if="inFeishu(n)" class="tag small" title="这条通知已经推到飞书">已发到飞书</span>
        <span v-else-if="n.quiet" class="tag small" :title="n.quiet">没有推送</span>
        <span class="muted small">{{ fmtTime(n.at) }}</span>
      </div>
      <ul v-if="n.bundleItems?.length"><li v-for="item in n.bundleItems" :key="item.id"><a v-if="item.link" :href="item.link">{{ item.title }}</a><span v-else>{{ item.title }}</span></li></ul>
      <template v-else-if="n.body">
        <!-- A change the assistant made (src/loops/improve/behavior-changes.ts): what will differ and why, with the full comparison a link away. -->
        <div class="body" :class="{ clip: long(n) && !opened[n.id] }"><Markdown :source="bodyOf(n)" compact /></div>
        <button v-if="long(n)" type="button" class="lnk small" :aria-expanded="!!opened[n.id]" @click="opened[n.id] = !opened[n.id]">{{ opened[n.id] ? "收起" : "展开全文" }}</button>
      </template>
      <!-- It already stands: the one thing to do about it is to take it back. -->
      <div v-if="n.behaviorChange" class="row">
        <button class="btn sm" :disabled="acting.includes(n.behaviorChange.askId)" @click="settleChange(n.behaviorChange.askId, n.behaviorChange.undo)">撤回</button>
      </div>
      <p v-if="n.ignoreRule" class="hint lesson">从这条提醒记下的忽略规则：{{ n.ignoreRule.rule }}</p>
      <template v-if="earlierOf(n).earlier?.length">
        <button type="button" class="lnk small" :aria-expanded="!!history[n.id]" @click="history[n.id] = !history[n.id]">{{ history[n.id] ? "收起之前的状态" : `这条之前更新过 ${earlierOf(n).earlierCount} 次` }}</button>
        <ol v-if="history[n.id]" class="earlier">
          <li v-for="e in earlierOf(n).earlier" :key="e.id">
            <div class="row was">
              <span class="muted small">{{ fmtTime(e.at) }}</span>
              <button v-if="e.body" type="button" class="lnk was-ttl" :aria-expanded="!!opened[e.id]" @click="opened[e.id] = !opened[e.id]">{{ e.title }}</button>
              <span v-else class="was-ttl">{{ e.title }}</span>
            </div>
            <div v-if="opened[e.id]" class="body"><Markdown :source="e.body" compact /></div>
          </li>
          <li v-if="(earlierOf(n).earlierCount ?? 0) > earlierOf(n).earlier!.length" class="muted small">更早的 {{ earlierOf(n).earlierCount! - earlierOf(n).earlier!.length }} 次没有列出。</li>
        </ol>
      </template>
    </div>
  </div>
</template>

<style scoped>
.rules { margin-bottom: 16px; display: grid; gap: 8px; }
.rules summary { cursor: pointer; width: fit-content; color: var(--ink-2); }
.rules[open] { padding-bottom: 12px; border-bottom: 1px solid var(--line); }
.notifications { max-width: 760px; }
.rule { align-items: flex-start; }
.rule span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.rule button { flex: none; }
.lesson { overflow-wrap: anywhere; }
.n {
  border-top: 1px solid var(--line);
  padding: 14px 0;
  display: grid;
  gap: 6px;
}
.n.unread .ttl::before {
  content: "";
  display: inline-block;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
  margin-right: 8px;
  vertical-align: middle;
}
.n li { overflow-wrap: anywhere; }
.body { min-width: 0; overflow-wrap: anywhere; }
.body.clip {
  max-height: 7.2em;
  overflow: hidden;
  -webkit-mask-image: linear-gradient(#000 60%, transparent);
  mask-image: linear-gradient(#000 60%, transparent);
}
.earlier { list-style: none; margin: 0; padding: 0 0 0 12px; border-left: 2px solid var(--line); display: grid; gap: 6px; min-width: 0; }
.earlier li { min-width: 0; display: grid; gap: 4px; }
.was { gap: 8px; align-items: baseline; flex-wrap: wrap; }
.was-ttl { flex: 1; min-width: 0; text-align: left; overflow-wrap: anywhere; color: var(--ink-2); }
.lnk { justify-self: start; border: 0; background: none; padding: 0; font: inherit; color: var(--accent); cursor: pointer; }
.lnk:hover { text-decoration: underline; }
.ttl { font-weight: 600; color: var(--ink); }
.head {
  gap: 8px;
  flex-wrap: wrap;
}
.head .ttl {
  min-width: 0;
  overflow-wrap: anywhere;
}
.tag {
  border: 1px solid var(--line);
  border-radius: 999px;
  padding: 0 8px;
  color: var(--muted);
  white-space: nowrap;
}
</style>
