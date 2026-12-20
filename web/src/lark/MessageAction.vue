<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { post } from "../api";
import Skeleton from "../ui/Skeleton.vue";
import UiCheckbox from "../ui/UiCheckbox.vue";
import UiSegmented from "../ui/UiSegmented.vue";

import { confirmDialog } from "../lib/dialog";
import { triggerCode } from "./shortcut";

const props = defineProps<{ entry: "message" | "chat" | "create" }>();
const picked = props.entry === "message";
type ActionMessage = {
  messageType: string;
  sender?: { name?: string; open_id?: string };
  createTime?: number;
  support?: boolean;
  content?: string;
  status?: boolean;
  openChatId?: string;
  openMessageId?: string;
};
type Sdk = { config: (o: Record<string, unknown>) => void; error?: (fn: (e: unknown) => void) => void };
type SourceDetail = { content?: { messages?: ActionMessage[] }; openChatId?: string };
type ReadSource = (o: { triggerCode: string; success: (r: SourceDetail) => void; fail: (e: Record<string, unknown>) => void }) => void;
type Tt = { getBlockActionSourceDetail?: ReadSource; getTriggerContext?: ReadSource };
type Recall = { selected: string; messageId: string };
type Done = { chatId: string; chatName: string | null; link: string; attachments: number; problems: string[] };
type Source = { peer?: boolean; recalls?: Recall[]; kind: "group" | "topic" | "p2p" | null; name: string | null; botIn: boolean; canHere: boolean; why: string | null; botOpenId: string | null; authorize?: string | null };
type Deliver = "dm" | "group" | "here";

const loading = ref(true);
const problem = ref("");
const originChat = ref("");
const recalled = ref<string[]>([]);
const here = computed(() => !picked && !!source.value?.canHere);
const peer = computed(() => !picked && source.value?.peer);
const fallback = ref("");
const title = computed(() => picked ? "交给 omem" : here.value ? "在当前群聊处理" : "新建群聊");
const messages = ref<ActionMessage[]>([]);
const instruction = ref("");
const deliver = ref<Deliver>("dm");
const source = ref<Source | null>(null);
const groupName = ref("");
const inviteSenders = ref(false);
const sending = ref(false);
const done = ref<Done | null>(null);
/** Where the answer went, as the done note says it. */
const sentTo = ref<Deliver>("dm");

const PRESETS = [
  { label: "整理成事项", text: "整理成事项：谁要做什么、什么时候要，记进 omem" },
  { label: "查清原因", text: "查清楚这是怎么回事：看前后文和相关材料，给出原因和依据" },
  { label: "起草回复", text: "起草一条回复给我看，先不要发", here: "回复这条消息：先看前后文和相关材料，把对方要的说清楚" },
  { label: "记下来", text: "记下来，以后问到相关的事能找到" },
];
/** In the group itself the answer is the reply, so “起草回复” there means replying, not a draft for the person. */
const presetText = (p: (typeof PRESETS)[number]) => (deliver.value === "here" && p.here ? p.here : p.text);

/** Who can be brought into the group: senders Feishu gave an open_id for (the host invites by it), not omem's own bot. */
const senders = computed(() => [...new Set(messages.value.filter((m) => m.status !== false && m.sender?.open_id && m.sender.open_id !== source.value?.botOpenId).map((m) => m.sender?.name || "某人"))]);
const options = computed(() => [
  { value: "dm" as Deliver, label: "机器人私聊" },
  ...(source.value?.canHere && quoted.value ? [{ value: "here" as Deliver, label: "当前群聊" }] : []),
  { value: "group" as Deliver, label: "新建跟踪群" },
]);
// The main web app lives at the root; a link without a configured web address is only its hash route.
const authorizeHref = computed(() => {
  const a = source.value?.authorize;
  return !a ? null : a.startsWith("#/") ? `/${a}` : a;
});
const quoted = computed(() => [...messages.value].filter((m) => m.openMessageId && m.status !== false).sort((a, b) => (a.createTime ?? 0) - (b.createTime ?? 0)).pop());

/** What Feishu said when it refused, with its code: a bare “fail” tells nobody what to fix. */
function said(what: string, e: unknown) {
  const o = (e ?? {}) as Record<string, unknown>;
  const code = o.errCode ?? o.errorCode ?? o.errno;
  const msg = String(o.errMsg ?? o.errorMessage ?? o.errString ?? JSON.stringify(e));
  const hint: Record<string, string> = {
    "42302": "触发码失效了：回到消息上重新点一次",
    "42304": "飞书取不到这几条消息（服务台的匿名消息取不到）",
    "333441": "签名不对：检查设置里的网页地址和实际打开的地址是否一致",
    "333447": "开发者后台的 H5 可信域名还没加这个域名",
    "333448": "开发者后台的 H5 可信域名还没加这个域名",
  };
  return new Error(`${what}（${code !== undefined ? `${code} ` : ""}${msg}）${code !== undefined && hint[String(code)] ? `：${hint[String(code)]}` : ""}`);
}

async function readSource(): Promise<SourceDetail> {
  const code = triggerCode(new URLSearchParams(location.search));
  if (!code) throw new Error(picked ? "没有触发码，请从消息的“更多”重新打开" : "没有触发码，请从聊天框的 + 号重新打开");
  const sdk = window.h5sdk as unknown as Sdk | undefined;
  const tt = window.tt as unknown as Tt | undefined;
  const method = picked ? "getBlockActionSourceDetail" : "getTriggerContext";
  const read = tt?.[method];
  if (!sdk?.config || !read) throw new Error("当前客户端不支持这个入口，请升级飞书后再试");
  const s = await post<{ appId: string; timestamp: number; nonceStr: string; signature: string }>("/api/lark/jsapi-sign", { url: location.href.split("#")[0] });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("飞书没有回应，关掉侧边栏再点一次")), 15_000);
    const fail = (what: string) => (e: unknown) => {
      clearTimeout(timer);
      reject(said(what, e));
    };
    sdk.error?.(fail("飞书没通过这一页的接口鉴权"));
    sdk.config({
      appId: s.appId,
      timestamp: s.timestamp,
      nonceStr: s.nonceStr,
      signature: s.signature,
      jsApiList: [method],
      onSuccess: () =>
        read.call(tt, {
          triggerCode: code,
          success: (r) => {
            clearTimeout(timer);
            resolve(r);
          },
          fail: fail(picked ? "飞书没给消息" : "飞书没给会话信息"),
        }),
      onFail: fail("飞书没通过这一页的接口鉴权"),
    });
  });
}

async function load() {
  loading.value = true;
  problem.value = "";
  fallback.value = "";
  source.value = null;
  originChat.value = "";
  try {
    if (props.entry === "create") return;
    const detail = await readSource();
    if (picked) {
      const got = detail?.content?.messages ?? [];
      if (!got.length) throw new Error("飞书没给任何消息");
      messages.value = got;
      const chats = [...new Set(got.map(m => m.openChatId).filter(Boolean))];
      if (chats.length !== 1) return;
      originChat.value = chats[0]!;
      // Reading the messages as the bot may take a moment. Private handover still works without it.
      const messageIds = got.flatMap(m => m.status !== false && m.openMessageId?.startsWith("om_") ? [m.openMessageId] : []);
      void post<Source>("/api/lark/message-action/source", { chatId: originChat.value, messageIds })
        .then(s => source.value = s).catch(() => fallback.value = "没查到会话信息，仍可交给机器人私聊或新建群聊。");
    } else {
      if (!detail.openChatId) throw new Error("飞书没提供会话 ID");
      originChat.value = detail.openChatId;
      source.value = await post<Source>("/api/lark/message-action/source", { chatId: originChat.value, chatShortcut: true });
      if (!here.value && !peer.value) fallback.value = source.value.kind === "p2p" ? "没查到私聊对方，请在指令里写明要邀请的人。" : source.value.why || "无法识别当前会话，请写明要邀请的人。";
    }
  } catch (e) {
    if (picked) problem.value = (e as Error).message;
    else fallback.value = (e as Error).message;
  } finally {
    loading.value = false;
  }
}

async function recall(target: Recall) {
  if (sending.value) return;
  const direct = target.selected === target.messageId;
  if (!await confirmDialog(direct ? "撤回这条机器人消息？" : "撤回它引用的机器人消息？", {
    message: direct ? "会话里的所有人都将看不到这条消息。" : "选中的回复会保留。机器人发出的原消息将从会话中撤回。",
    okText: "撤回", danger: true,
  })) return;
  sending.value = true;
  problem.value = "";
  try {
    await post("/api/lark/message-action/recall", { chatId: originChat.value, ...target });
    recalled.value.push(target.messageId);
    for (const m of messages.value) if (m.openMessageId === target.messageId) m.status = false;
    if (!quoted.value && deliver.value === "here") deliver.value = "dm";
  } catch (e) {
    problem.value = (e as Error).message;
  } finally {
    sending.value = false;
  }
}

/** A line to show for each message (the host reads the full content again on its side). */
function preview(m: ActionMessage): string {
  if (m.status === false) return "（已撤回或失效）";
  if (m.support === false || m.messageType === "unsupport") return "（飞书不给这类消息的内容）";
  let c: Record<string, unknown> = {};
  try {
    c = JSON.parse(m.content || "{}");
  } catch {
    return m.content ?? "";
  }
  if (m.messageType === "text") return String(c.text ?? "");
  if (m.messageType === "image") return "[图片]";
  if (m.messageType === "file") return `[文件] ${String(c.file_name ?? "")}`.trim();
  if (m.messageType === "media") return "[视频]";
  if (m.messageType === "post") {
    const rows = Array.isArray(c.content) ? (c.content as { attrs?: { tag?: string; text?: string }[] }[]) : [];
    return [c.title, ...rows.map((r) => (r.attrs ?? []).map((a) => (a.tag === "img" ? "[图片]" : (a.text ?? ""))).join(""))].filter(Boolean).join("\n");
  }
  if (m.messageType === "interactive") return `[卡片] ${String(c.title ?? "")}`.trim();
  return `[${m.messageType}]`;
}

function time(m: ActionMessage) {
  if (!m.createTime) return "";
  return new Date(m.createTime * 1000).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
}

async function submit() {
  if (!instruction.value.trim() || sending.value) return;
  sending.value = true;
  problem.value = "";
  try {
    if (!picked) {
      sentTo.value = here.value ? "here" : "dm";
      done.value = await post<Done>("/api/lark/chat-action", {
        action: here.value ? "here" : "create",
        instruction: instruction.value.trim(),
        ...(here.value || peer.value ? { chatId: originChat.value } : {}),
      });
      return;
    }
    sentTo.value = deliver.value;
    done.value = await post<Done>("/api/lark/message-action", {
      messages: messages.value,
      instruction: instruction.value.trim(),
      deliver: deliver.value,
      ...(deliver.value === "group" ? { ...(groupName.value.trim() ? { groupName: groupName.value.trim() } : {}), inviteSenders: inviteSenders.value } : {}),
    });
  } catch (e) {
    problem.value = (e as Error).message;
  } finally {
    sending.value = false;
  }
}

onMounted(load);
</script>

<template>
  <main class="action">
    <h1>{{ loading && !picked ? "飞书快捷操作" : title }}</h1>
    <Skeleton v-if="loading" :rows="5" />
    <template v-else-if="done">
      <section class="card pad stack">
        <p v-if="!picked && sentTo === 'dm'">建群请求已交给助手。名单需要确认时，助手会在私聊里问你。</p>
        <p v-else-if="!picked">已交给助手，回答会发在{{ done.chatName ? `「${done.chatName}」` : "当前群聊" }}里。</p>
        <p v-else-if="sentTo === 'here'"><strong>已交给助手。</strong>回答会引用那条消息回在{{ done.chatName ? `「${done.chatName}」` : "这个群" }}里，这一页可以关掉了。</p>
        <p v-else><strong>已交给助手。</strong>{{ done.chatName ? `新建了群「${done.chatName}」，` : "" }}结果会回在{{ done.chatName ? "那个群" : "你和机器人的私聊" }}里，这一页可以关掉了。</p>
        <p v-if="done.attachments" class="muted small">带上了 {{ done.attachments }} 个图片或文件。</p>
        <p v-for="p in done.problems" :key="p" class="small warn-text">{{ p }}</p>
        <div class="row"><a class="btn primary" :href="done.link">打开{{ sentTo === "dm" ? "私聊" : "群" }}</a></div>
      </section>
    </template>
    <template v-else-if="picked && !messages.length">
      <p class="warn-text">{{ problem }}</p>
      <div class="row"><button class="btn" @click="load">重试</button></div>
    </template>
    <template v-else>
      <section v-if="picked" class="picked" :aria-label="`选中的 ${messages.length} 条消息`">
        <p class="muted small">选中的 {{ messages.length }} 条消息</p>
        <ol class="msgs">
          <li v-for="(m, i) in messages" :key="m.openMessageId ?? i" class="msg">
            <div class="who">
              <strong>{{ m.sender?.name || "某人" }}</strong><span class="muted small">{{ time(m) }}</span>
            </div>
            <p class="text">{{ preview(m) }}</p>
            <div v-for="target in source?.recalls?.filter(t => t.selected === m.openMessageId)" :key="target.messageId" class="row">
              <span v-if="recalled.includes(target.messageId)" class="small muted" role="status">已撤回机器人消息</span>
              <button v-else type="button" class="btn danger sm" :disabled="sending" @click="recall(target)">
                {{ target.selected === target.messageId ? "撤回机器人消息" : "撤回引用的机器人消息" }}
              </button>
            </div>
          </li>
        </ol>
      </section>

      <section v-else-if="here" class="stack">
        <strong>{{ source?.name || "当前群聊" }}</strong>
        <div v-if="!source?.botIn" class="small warn-text">提交时会用你的飞书账号邀请机器人进群。</div>
        <div class="muted small">回答发给全群。你写的要求不会原样发到群里。</div>
      </section>
      <section v-else class="stack">
        <strong>{{ peer ? `你、${source?.name} 和机器人` : "你和机器人" }}</strong>
        <div class="small muted">你当群主，助手按要求起群名。{{ peer ? "还想邀请谁，" : "想邀请谁，" }}写名字、拼音或邮箱都可以。人选拿不准时，助手会在私聊里问你。</div>
      </section>
      <div v-if="fallback" class="stack small warn-text">
        <span>{{ fallback }}<a v-if="authorizeHref" :href="authorizeHref" target="_blank" rel="noopener">去授权</a></span>
        <div v-if="!picked" class="row wrap">
          <span>当前只会新建群聊。</span><button class="btn sm" :disabled="sending" @click="load">重新识别</button>
        </div>
      </div>

      <section class="stack">
        <label class="field">
          <span>{{ picked || here ? "要做什么" : "建群要求" }}</span>
          <textarea v-model="instruction" class="textarea" rows="4" maxlength="4000" :placeholder="picked ? '比如，查清楚超时的原因，给个结论' : here ? '比如，整理今天讨论的结论和分工' : '比如，拉小王和 xiaolin 一起讨论退款接口超时，先在群里说明情况'" @keydown.ctrl.enter="submit" @keydown.meta.enter="submit" />
        </label>
        <div v-if="picked" class="presets row wrap">
          <button v-for="p in PRESETS" :key="p.label" class="btn sm" type="button" @click="instruction = presetText(p)">{{ p.label }}</button>
        </div>
      </section>

      <section v-if="picked" class="stack">
        <div class="field">
          <span>结果发到</span>
          <UiSegmented v-model="deliver" aria-label="结果发到" :options="options" />
        </div>
        <p v-if="deliver === 'here'" class="muted small">
          {{ source?.botIn ? "" : "机器人还不在这个群：交出时用你的身份把它拉进来。" }}回答会引用最后那条消息{{ quoted?.sender?.name ? `（${quoted.sender.name}发的）` : "" }}回在群里，群里的人都看得到；你写的这句要求他们看不到。
        </p>
        <p v-else-if="source && !source.canHere && source.why && source.kind !== 'p2p'" class="muted small">
          没有“当前群聊”：{{ source.why }}。<a v-if="authorizeHref" :href="authorizeHref" target="_blank" rel="noopener">去授权</a>
        </p>
        <template v-if="deliver === 'group'">
          <label class="field">
            <span>群名</span>
            <input v-model="groupName" class="input" maxlength="60" :placeholder="`跟进：${instruction.trim().slice(0, 20) || '…'}`" />
          </label>
          <UiCheckbox v-if="senders.length" v-model="inviteSenders">把发送人也拉进群（{{ senders.join("、") }}）</UiCheckbox>
          <p class="muted small">机器人建群，群主是你。之后这件事在群里接着说。</p>
        </template>
      </section>

      <p v-if="problem" class="warn-text small">{{ problem }}</p>
      <div class="row">
        <button class="btn primary" :class="{ busy: sending }" :disabled="!instruction.trim() || sending" @click="submit">
          {{ picked ? "交给助手" : here ? source?.botIn ? "在群里处理" : "邀请机器人进群并处理" : "交给助手建群" }}
        </button>
      </div>
    </template>
  </main>
</template>

<style scoped>
.action {
  overflow-wrap: anywhere;
  grid-template-columns: minmax(0, 1fr);
  max-width: 640px;
  margin: 0 auto;
  padding: 20px 16px 40px;
  display: grid;
  gap: 18px;
  min-width: 0;
}
h1 {
  margin: 0;
  font: 600 20px/1.3 var(--serif);
}
.picked {
  display: grid;
  gap: 6px;
  min-width: 0;
}
.picked > p {
  margin: 0;
}
.msgs {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 1px;
  border: 1px solid var(--line);
  border-radius: 8px;
  overflow: hidden;
  background: var(--line);
  max-height: 46vh;
  grid-auto-rows: max-content;
  overflow-y: auto;
}
.msg {
  background: var(--bg);
  padding: 8px 12px;
  display: grid;
  gap: 2px;
  min-width: 0;
}
.who {
  display: flex;
  gap: 8px;
  align-items: baseline;
}
.text {
  margin: 0;
  white-space: pre-wrap;
  display: -webkit-box;
  -webkit-line-clamp: 4;
  line-clamp: 4;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.stack {
  display: grid;
  gap: 8px;
  min-width: 0;
}
.presets {
  gap: 6px;
}
</style>
