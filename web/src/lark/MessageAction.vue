<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { post } from "../api";
import Skeleton from "../components/Skeleton.vue";
import UiCheckbox from "../components/UiCheckbox.vue";
import UiSegmented from "../components/UiSegmented.vue";

/**
 * Feishu's message action (docs/v2/lark-message-action.md): opened from “更多 → omem” on picked
 * messages. Feishu puts a trigger code in the address (`bdp_launch_query`); with a signed
 * `h5sdk.config` the JSSDK turns it into the messages. The person adds a line of what to do and where
 * the result goes; the host hands it to the assistant in their private chat with the bot, a new group,
 * or (messages from a group) that group, the answer quoting the last of them.
 */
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
type Tt = { getBlockActionSourceDetail?: (o: { triggerCode: string; success: (r: { content?: { messages?: ActionMessage[] } }) => void; fail: (e: Record<string, unknown>) => void }) => void };
type Done = { chatId: string; chatName: string | null; link: string; attachments: number; problems: string[] };
type Source = { kind: "group" | "topic" | "p2p" | null; name: string | null; botIn: boolean; canHere: boolean; why: string | null; botOpenId: string | null; authorize?: string | null };
type Deliver = "dm" | "group" | "here";

const loading = ref(true);
const problem = ref("");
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
const senders = computed(() => [...new Set(messages.value.filter((m) => m.sender?.open_id && m.sender.open_id !== source.value?.botOpenId).map((m) => m.sender?.name || "某人"))]);
const options = computed(() => [
  { value: "dm" as Deliver, label: "机器人私聊" },
  ...(source.value?.canHere ? [{ value: "here" as Deliver, label: "当前群聊" }] : []),
  { value: "group" as Deliver, label: "新建跟踪群" },
]);
/** Who the answer in the group quotes: the newest picked message that still exists. */
// The main web app lives at the root; a link without a configured web address is only its hash route.
const authorizeHref = computed(() => {
  const a = source.value?.authorize;
  return !a ? null : a.startsWith("#/") ? `/${a}` : a;
});
const quoted = computed(() => [...messages.value].filter((m) => m.openMessageId && m.status !== false).sort((a, b) => (a.createTime ?? 0) - (b.createTime ?? 0)).pop());

function triggerCode(): string | null {
  const q = new URLSearchParams(location.search).get("bdp_launch_query");
  if (!q) return null;
  try {
    return (JSON.parse(q) as { __trigger_id__?: string }).__trigger_id__ ?? null;
  } catch {
    return null;
  }
}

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

async function fetchMessages(): Promise<ActionMessage[]> {
  const code = triggerCode();
  if (!code) throw new Error("地址里没有飞书给的触发码：在飞书消息上点“更多”，选 omem 打开这一页");
  const sdk = window.h5sdk as unknown as Sdk | undefined;
  const tt = window.tt as unknown as Tt | undefined;
  if (!sdk?.config || !tt?.getBlockActionSourceDetail) throw new Error("这一页要在飞书里打开：在消息上点“更多”，选 omem");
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
      jsApiList: ["getBlockActionSourceDetail"],
      onSuccess: () =>
        tt.getBlockActionSourceDetail!({
          triggerCode: code,
          success: (r) => {
            clearTimeout(timer);
            resolve(r?.content?.messages ?? []);
          },
          fail: fail("飞书没给消息"),
        }),
      onFail: fail("飞书没通过这一页的接口鉴权"),
    });
  });
}

async function load() {
  loading.value = true;
  problem.value = "";
  try {
    const got = await fetchMessages();
    if (!got.length) throw new Error("飞书没给任何消息");
    messages.value = got;
    void loadSource(got);
  } catch (e) {
    problem.value = (e as Error).message;
  } finally {
    loading.value = false;
  }
}

/** Whether the messages are in a group and the bot can answer there: only then is “当前群聊” offered. */
async function loadSource(got: ActionMessage[]) {
  const chats = [...new Set(got.map((m) => m.openChatId).filter(Boolean))];
  if (chats.length !== 1) return;
  try {
    source.value = await post<Source>("/api/lark/message-action/source", { chatId: chats[0] });
  } catch {
    source.value = null;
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
    <h1>交给 omem</h1>
    <Skeleton v-if="loading" :rows="5" />
    <template v-else-if="done">
      <section class="card pad stack">
        <p v-if="sentTo === 'here'"><strong>已交给助手。</strong>回答会引用那条消息回在{{ done.chatName ? `「${done.chatName}」` : "这个群" }}里，这一页可以关掉了。</p>
        <p v-else><strong>已交给助手。</strong>{{ done.chatName ? `新建了群「${done.chatName}」，` : "" }}结果会回在{{ done.chatName ? "那个群" : "你和机器人的私聊" }}里，这一页可以关掉了。</p>
        <p v-if="done.attachments" class="muted small">带上了 {{ done.attachments }} 个图片或文件。</p>
        <p v-for="p in done.problems" :key="p" class="small warn-text">{{ p }}</p>
        <div class="row"><a class="btn primary" :href="done.link">打开{{ sentTo === "dm" ? "私聊" : "群" }}</a></div>
      </section>
    </template>
    <template v-else-if="!messages.length">
      <p class="warn-text">{{ problem }}</p>
      <div class="row"><button class="btn" @click="load">重试</button></div>
    </template>
    <template v-else>
      <section class="picked" :aria-label="`选中的 ${messages.length} 条消息`">
        <p class="muted small">选中的 {{ messages.length }} 条消息</p>
        <ol class="msgs">
          <li v-for="(m, i) in messages" :key="m.openMessageId ?? i" class="msg">
            <div class="who">
              <strong>{{ m.sender?.name || "某人" }}</strong><span class="muted small">{{ time(m) }}</span>
            </div>
            <p class="text">{{ preview(m) }}</p>
          </li>
        </ol>
      </section>

      <section class="stack">
        <label class="field">
          <span>要做什么</span>
          <textarea v-model="instruction" class="textarea" rows="3" placeholder="比如：查清楚超时的原因，给个结论" @keydown.ctrl.enter="submit" @keydown.meta.enter="submit" />
        </label>
        <div class="presets row wrap">
          <button v-for="p in PRESETS" :key="p.label" class="btn sm" type="button" @click="instruction = presetText(p)">{{ p.label }}</button>
        </div>
      </section>

      <section class="stack">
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
        <button class="btn primary" :class="{ busy: sending }" :disabled="!instruction.trim() || sending" @click="submit">交给助手</button>
      </div>
    </template>
  </main>
</template>

<style scoped>
.action {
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
  gap: 1px;
  border: 1px solid var(--line);
  border-radius: 8px;
  overflow: hidden;
  background: var(--line);
  max-height: 46vh;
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
