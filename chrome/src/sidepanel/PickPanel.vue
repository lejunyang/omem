<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { clipForDemo } from "../shared/demo";
import { buildClip } from "../shared/pick-clip";
import type { PickStartMode } from "../shared/pick-messages";
import { imageForUpload } from "./image-data";
import type { PageStatus } from "./pages";
import PickComposer from "./PickComposer.vue";
import PickRecordDetail from "./PickRecordDetail.vue";
import type { DemoContext } from "./use-demo";
import type { OmemContext } from "./use-omem";
import { usePick } from "./use-pick";

// 侧边栏的「选择」页：开始选（元素 / 区域 / 可视区 / 整页）、记下的内容列表、输入框和发送。
// 连接和空间由壳（SidepanelApp.vue）管，这里只读；演示中（shared/demo.ts）发送改成记进演示。

const props = defineProps<{ omem: OmemContext; demo: DemoContext }>();
const emit = defineEmits<{ status: [status: PageStatus] }>();
const { status: omemStatus, active: omemActive, space: omemSpace } = props.omem;
const demoCurrent = props.demo.current;

const pick = usePick();
const { items, loading, draft, draftLoaded, notice, needsPermission } = pick;

// 导航上的数量角标
watch(
  () => items.value.length,
  (count) => emit("status", { count }),
  { immediate: true }
);

/** 发送的状态：发出去以后问答要等助手回答，这里轮询对话把回答显示出来。 */
type SendState =
  | { phase: "sending"; mode: "ask" | "source" | "demo" }
  | { phase: "error"; mode: "ask" | "source" | "demo"; message: string }
  | { phase: "done"; mode: "demo"; goal: string; link: string | null }
  | { phase: "done"; mode: "ask"; conversationId: string; link: string | null; reply: string | null; waiting: boolean }
  | { phase: "done"; mode: "source"; sourceId: string; link: string | null };
const sendState = ref<SendState | null>(null);
let pollTimer = 0;
onBeforeUnmount(() => clearTimeout(pollTimer));
const expandedId = ref<string | null>(null);
const flashId = ref<string | null>(null);
const confirmClear = ref(false);
const confirmRemove = ref<string | null>(null);
const copyState = ref("");
const composer = ref<InstanceType<typeof PickComposer>>();

const records = computed(() => items.value.map((item) => item.record));
const citedCount = computed(() => new Set(draft.value.filter((segment) => segment.type === "ref").map((segment) => (segment as { id: string }).id)).size);
const hasDraft = computed(() => draft.value.some((segment) => segment.type === "ref" || segment.text.trim()));

const modes: Array<{ mode: PickStartMode; label: string; title: string }> = [
  { mode: "element", label: "元素", title: "选中元素看样式、量间距（Alt+Shift+X）" },
  { mode: "region", label: "区域", title: "框选一块区域截图" },
  { mode: "viewport", label: "可视区", title: "截当前看到的部分" },
  { mode: "page", label: "整页", title: "截整个页面" }
];

function toggle(id: string): void {
  expandedId.value = expandedId.value === id ? null : id;
  confirmRemove.value = null;
}

function cite(id: string): void {
  composer.value?.insertRef(id);
}

async function focusRecord(id: string): Promise<void> {
  expandedId.value = id;
  flashId.value = id;
  await nextTick();
  document.querySelector(`[data-record="${id}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  setTimeout(() => (flashId.value = null), 1200);
}

async function remove(id: string): Promise<void> {
  // 删除前在按钮上再确认一次，不弹系统对话框。
  if (confirmRemove.value !== id) {
    confirmRemove.value = id;
    return;
  }
  confirmRemove.value = null;
  expandedId.value = null;
  await pick.remove([id]);
}

async function clearAll(): Promise<void> {
  if (!confirmClear.value) {
    confirmClear.value = true;
    setTimeout(() => (confirmClear.value = false), 3000);
    return;
  }
  confirmClear.value = false;
  composer.value?.clear();
  await pick.clearAll();
}

async function copyMarkdown(): Promise<void> {
  const clip = buildClip(draft.value, records.value);
  if (!clip) return;
  const titles = new Map(clip.images.map((image) => [image.key, image.title]));
  await navigator.clipboard.writeText(clip.text.replace(/\{\{image:([\w-]+)\}\}/g, (_, key: string) => `［截图：${titles.get(key) ?? key}］`));
  copyState.value = "已复制";
  setTimeout(() => (copyState.value = ""), 1800);
}

const canSend = computed(() => hasDraft.value && omemStatus.value.state === "ok" && (!!omemSpace.value || !!demoCurrent.value) && sendState.value?.phase !== "sending");
const sendHint = computed(() => {
  if (!omemActive.value) return "先连接 omem";
  if (omemStatus.value.state === "error") return omemStatus.value.message;
  if (omemStatus.value.state !== "ok") return "正在连接 omem";
  if (!omemSpace.value && !demoCurrent.value) return "这个账号没有可以写入的空间";
  return hasDraft.value ? "" : "先写点什么，或引用一条记下的内容";
});

/** 问 omem：作为一条消息发到问答（新对话）；存为原件：存成一篇笔记。截图都会变成图片原件。 */
async function send(mode: "ask" | "source" | "demo"): Promise<void> {
  const clip = buildClip(draft.value, records.value);
  if (!clip) return;
  clearTimeout(pollTimer);
  // 演示中：发到演示的对话里，只记下、不起一轮；发出去的那一刻演示若已在别处结束，就按普通的问答发。
  const inDemo = mode === "demo" ? demoCurrent.value : null;
  sendState.value = { phase: "sending", mode };
  try {
    const byId = new Map(records.value.map((record) => [record.id, record]));
    const images = await Promise.all(
      clip.images.map(async (image) => ({ key: image.key, title: image.title, data: await imageForUpload(byId.get(image.recordId)!.image) }))
    );
    const base = { mode: mode === "source" ? ("source" as const) : ("ask" as const), space: omemSpace.value, title: clip.title, text: clip.text, pageUrl: clip.pageUrl, images };
    const result = await props.omem.send(clipForDemo(base, inDemo));
    if (result.mode === "note") {
      sendState.value = { phase: "done", mode: "demo", goal: inDemo?.goal ?? "", link: props.omem.webUrl(`/ask/${result.conversationId}`) };
      void props.demo.refresh();
      return;
    }
    if (result.mode === "source") {
      sendState.value = { phase: "done", mode: "source", sourceId: result.sourceId, link: props.omem.webUrl(`/sources/${result.sourceId}`) };
      return;
    }
    sendState.value = { phase: "done", mode: "ask", conversationId: result.conversationId, link: props.omem.webUrl(`/ask/${result.conversationId}`), reply: null, waiting: true };
    pollReply(result.conversationId, Date.now() + 5 * 60_000);
  } catch (error) {
    sendState.value = { phase: "error", mode, message: (error as Error).message };
  }
}

/** 每 3 秒看一次对话里有没有助手的回答，最多等 5 分钟；之后去 omem 里看。 */
function pollReply(conversationId: string, deadline: number): void {
  pollTimer = window.setTimeout(async () => {
    const state = sendState.value;
    if (state?.phase !== "done" || state.mode !== "ask" || state.conversationId !== conversationId) return;
    const messages = await props.omem.conversation(conversationId).catch(() => []);
    const reply = [...messages].reverse().find((message) => message.role === "assistant");
    if (reply) {
      sendState.value = { ...state, reply: reply.text, waiting: false };
      return;
    }
    if (Date.now() > deadline) {
      sendState.value = { ...state, waiting: false };
      return;
    }
    pollReply(conversationId, deadline);
  }, 3000);
}

function clearAfterSend(): void {
  composer.value?.clear();
  sendState.value = null;
}

function host(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

function time(value: number): string {
  const date = new Date(value);
  const today = new Date();
  const hm = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return date.toDateString() === today.toDateString() ? hm : `${date.getMonth() + 1}/${date.getDate()} ${hm}`;
}
</script>

<template>
  <div class="pick-page">
    <div class="pick-start" role="group" aria-label="开始选择">
      <span class="pick-start-label muted">在页面上选</span>
      <button v-for="item in modes" :key="item.mode" class="button" type="button" :title="item.title" :data-testid="`pick-start-${item.mode}`" @click="pick.start(item.mode)">
        {{ item.label }}
      </button>
    </div>

    <p v-if="notice" class="side-notice">
      <span>{{ notice }}</span>
      <button v-if="needsPermission" class="button" type="button" @click="pick.grantAllSites()">授权所有网站</button>
    </p>

    <section class="pick-list" aria-label="记下的内容">
      <div v-if="loading" class="pick-skeleton" aria-hidden="true"><i /><i /><i /></div>
      <div v-else-if="!items.length" class="pick-empty">
        <strong>还没有选中的内容</strong>
        <p>在页面上选元素、框区域或截整页，「记下」后会出现在这里。快捷键 Alt+Shift+X 开始选元素。</p>
        <button class="button button-primary" type="button" @click="pick.start('element')">开始选择</button>
      </div>
      <article
        v-for="item in items"
        v-else
        :key="item.record.id"
        class="record-card"
        :data-record="item.record.id"
        :class="{ 'is-open': expandedId === item.record.id, 'is-flash': flashId === item.record.id }"
      >
        <div class="record-row" role="button" tabindex="0" :aria-expanded="expandedId === item.record.id" @click="toggle(item.record.id)" @keydown.enter.space.prevent="toggle(item.record.id)">
          <img class="record-thumb" :src="item.thumbUrl" alt="" />
          <div class="record-meta">
            <div class="record-name"><b>#{{ item.record.seq }}</b><span :title="item.record.title">{{ item.record.title }}</span></div>
            <div class="record-sub muted">{{ host(item.record.pageUrl) }} · {{ time(item.record.createdAt) }}</div>
            <div v-if="item.record.note" class="record-note-preview">{{ item.record.note }}</div>
          </div>
          <button class="button button-ghost record-cite" type="button" title="引用到输入框" @click.stop="cite(item.record.id)">引用</button>
        </div>
        <PickRecordDetail
          v-if="expandedId === item.record.id"
          :record="item.record"
          @save-note="(note) => pick.saveNote(item.record.id, note)"
          @cite="cite(item.record.id)"
          @remove="remove(item.record.id)"
        />
        <p v-if="confirmRemove === item.record.id" class="record-confirm">再点一次「删除」确认，删除后不能恢复。</p>
      </article>
    </section>

    <footer class="composer">
      <PickComposer ref="composer" :segments="draft" :ready="draftLoaded" :records="records" @change="pick.setDraft" @focus-record="focusRecord" />
      <div v-if="sendState" class="send-result" :class="`is-${sendState.phase}`" role="status" data-testid="send-result">
        <template v-if="sendState.phase === 'sending'">{{ sendState.mode === "demo" ? "正在记进演示…" : sendState.mode === "ask" ? "正在发给 omem…" : "正在保存为原件…" }}</template>
        <template v-else-if="sendState.phase === 'error'">发送失败：{{ sendState.message }}</template>
        <template v-else-if="sendState.mode === 'demo'">
          <span>已记进演示「{{ sendState.goal }}」，结束时一起整理。</span>
          <a v-if="sendState.link" :href="sendState.link" target="_blank" rel="noreferrer">看演示的对话</a>
          <button class="button button-ghost" type="button" @click="clearAfterSend">清空输入框</button>
        </template>
        <template v-else-if="sendState.mode === 'source'">
          <span>已保存为原件，omem 会接着整理。</span>
          <a v-if="sendState.link" :href="sendState.link" target="_blank" rel="noreferrer">在 omem 中查看</a>
          <button class="button button-ghost" type="button" @click="clearAfterSend">清空输入框</button>
        </template>
        <template v-else>
          <span>{{ sendState.waiting ? "已发送，等助手回答…" : sendState.reply ? "助手的回答：" : "已发送，回答会出现在 omem 的对话里。" }}</span>
          <p v-if="sendState.reply" class="send-reply">{{ sendState.reply.length > 600 ? `${sendState.reply.slice(0, 600)}…` : sendState.reply }}</p>
          <a v-if="sendState.link" :href="sendState.link" target="_blank" rel="noreferrer">在 omem 中继续</a>
          <button class="button button-ghost" type="button" @click="clearAfterSend">清空输入框</button>
        </template>
      </div>
      <div class="composer-actions">
        <span class="muted">{{ citedCount ? `引用 ${citedCount} 条` : "" }}</span>
        <span class="grow" />
        <button v-if="items.length" class="button button-ghost" type="button" :class="{ 'button-danger': confirmClear }" @click="clearAll">
          {{ confirmClear ? "确认清空全部" : "清空" }}
        </button>
        <button class="button button-ghost" type="button" :disabled="!hasDraft" data-testid="pick-copy-markdown" @click="copyMarkdown">{{ copyState || "复制 Markdown" }}</button>
      </div>
      <div v-if="demoCurrent" class="composer-actions">
        <span class="muted send-hint">{{ sendHint || `指给助手看：记进演示「${demoCurrent.goal}」` }}</span>
        <span class="grow" />
        <button class="button button-primary" type="button" :disabled="!canSend" data-testid="pick-demo" title="记进这次演示（截图和元素上下文一起），演示结束时交给助手整理" @click="send('demo')">记进演示</button>
      </div>
      <div v-else class="composer-actions">
        <span class="muted send-hint">{{ sendHint }}</span>
        <span class="grow" />
        <button class="button" type="button" :disabled="!canSend" data-testid="pick-save-source" title="存成 omem 的一篇笔记原件，截图一起存" @click="send('source')">存为原件</button>
        <button class="button button-primary" type="button" :disabled="!canSend" data-testid="pick-ask" title="作为问题发到 omem 的问答" @click="send('ask')">问 omem</button>
      </div>
    </footer>
  </div>
</template>
