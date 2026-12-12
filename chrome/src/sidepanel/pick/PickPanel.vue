<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { clipForDemo } from "../../shared/demo";
import { buildClip } from "../../shared/pick/pick-clip";
import { buildProtoComment, previewIdOf } from "../../shared/pick/pick-proto";
import type { PickStartMode } from "../../shared/pick/pick-messages";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiButtonGroup from "../../shared/ui/controls/UiButtonGroup.vue";
import { confirmDialog } from "../../shared/ui/dialog";
import UiEmpty from "../../shared/ui/feedback/UiEmpty.vue";
import UiNotice from "../../shared/ui/feedback/UiNotice.vue";
import UiSegmented from "../../shared/ui/controls/UiSegmented.vue";
import UiSkeleton from "../../shared/ui/feedback/UiSkeleton.vue";
import { imageForUpload } from "./image-data";
import type { PageStatus } from "../pages";
import PickComposer from "./PickComposer.vue";
import PickRecordDetail from "./PickRecordDetail.vue";
import SendResult from "../SendResult.vue";
import { type SendMode, useClipSend } from "./use-clip-send";
import type { DemoContext } from "../use-demo";
import type { OmemContext, ProtoTarget } from "../use-omem";
import { usePick } from "./use-pick";
import { useWebTab } from "../use-web-tab";
import WalkPanel from "../walk/WalkPanel.vue";

// 侧边栏的「选择」页（设计稿 side-pick）：开始选（元素 / 区域 / 可视区 / 整页）、记下的内容列表，
// 底部固定的输入框和发送。连接和空间由壳（SidepanelApp.vue）管，这里只读；演示中（shared/demo.ts）发送改成记进演示。

const props = defineProps<{ omem: OmemContext; demo: DemoContext }>();
const emit = defineEmits<{ status: [status: PageStatus] }>();
const { status: omemStatus, active: omemActive, space: omemSpace } = props.omem;
const demoCurrent = props.demo.current;

// 顶上的分段：「选择」和「走查」（WalkPanel.vue）。走查也是对着这一页、在页面上框元素，所以放在这一页里，
// 不另占导航的一格（导航已经七格，八格以上要换做法，见 pages.ts）。走查第一次点开才创建，之后切走保留结果。
const segment = ref<"pick" | "walk">("pick");
const walkOpened = ref(false);
watch(segment, (value) => {
  if (value === "walk") walkOpened.value = true;
});
const segments = [
  { value: "pick" as const, label: "选择", title: "在页面上选元素、框区域或截图，发给 omem" },
  { value: "walk" as const, label: "走查", title: "按设计规范查这一页，点一条问题在页面上框出元素" }
];

const pick = usePick();
const { items, loading, draft, draftLoaded, notice, needsPermission } = pick;

// 导航上的数量角标（灰色：只是个数，不是要处理的事）
watch(
  () => items.value.length,
  (count) => emit("status", { count, tone: "muted" }),
  { immediate: true }
);

/** 发送和发出去以后的显示（问答要等助手回答）：和「诊断」页共用 use-clip-send.ts。 */
const sender = useClipSend(props.omem, props.demo);
const sendState = sender.state;
const expandedId = ref<string | null>(null);
const flashId = ref<string | null>(null);
const copyState = ref("");
const composer = ref<InstanceType<typeof PickComposer>>();

const records = computed(() => items.value.map((item) => item.record));
const citedCount = computed(() => new Set(draft.value.filter((segment) => segment.type === "ref").map((segment) => (segment as { id: string }).id)).size);
const hasDraft = computed(() => draft.value.some((segment) => segment.type === "ref" || segment.text.trim()));

const modes: Array<{ value: PickStartMode; label: string; title: string; icon: "select" | "region" | "viewport" | "fullpage"; testid: string }> = [
  { value: "element", label: "元素", title: "选中元素看样式、量间距（Alt+Shift+X）", icon: "select", testid: "pick-start-element" },
  { value: "region", label: "区域", title: "框选一块区域截图", icon: "region", testid: "pick-start-region" },
  { value: "viewport", label: "可视区", title: "截当前看到的部分", icon: "viewport", testid: "pick-start-viewport" },
  { value: "page", label: "整页", title: "截整个页面", icon: "fullpage", testid: "pick-start-page" }
];

function toggle(id: string): void {
  expandedId.value = expandedId.value === id ? null : id;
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
  // 删除前用扩展自己的确认框（shared/ui/dialog.ts）问一次：删掉的截图和备注找不回来。
  const record = records.value.find((item) => item.id === id);
  const ok = await confirmDialog(record ? `删除 #${record.seq}？` : "删除这一条？", { message: "截图和备注会一起删掉，不能恢复。", okText: "删除", danger: true });
  if (!ok) return;
  expandedId.value = null;
  await pick.remove([id]);
}

async function clearAll(): Promise<void> {
  const ok = await confirmDialog(`清空记下的 ${items.value.length} 条？`, { message: "截图、备注和输入框里的引用会一起清掉，不能恢复。", okText: "清空", danger: true });
  if (!ok) return;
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
/** 底部按钮左边那一句：有要提醒的先提醒，否则演示中写记进哪次演示、平时写引用了几条 */
const footHint = computed(() => sendHint.value || (demoCurrent.value ? `指给助手看：记进演示「${demoCurrent.value.goal}」` : citedCount.value ? `引用 ${citedCount.value} 条` : ""));

/** 问 omem：作为一条消息发到问答（新对话）；存为材料：存成一篇笔记；演示中记进演示。截图都会变成图片材料。 */
function send(mode: SendMode): void {
  const clip = buildClip(draft.value, records.value);
  if (!clip) return;
  void sender.send(mode, async ({ mode: apiMode, space, demo }) => {
    const byId = new Map(records.value.map((record) => [record.id, record]));
    const images = await Promise.all(
      clip.images.map(async (image) => ({ key: image.key, title: image.title, data: await imageForUpload(byId.get(image.recordId)!.image) }))
    );
    return clipForDemo({ mode: apiMode, space, title: clip.title, text: clip.text, pageUrl: clip.pageUrl, images }, demo);
  });
}

// 「提给原型」：当前标签页是本人能看的原型预览时多一个去向，把输入框和引用的元素记成原型的一条批注（shared/pick/pick-proto.ts）。
// 标签页地址或连接变了才问 omem；不是预览地址（/pv/<id>/）的页面不问。
const webTab = useWebTab();
const protoTarget = ref<ProtoTarget | null>(null);
type ProtoSendState = { phase: "sending" } | { phase: "done"; text: string } | { phase: "error"; text: string };
const protoState = ref<ProtoSendState | null>(null);
let targetSeq = 0;
watch(
  () => [webTab.tab.value?.url ?? "", omemStatus.value.state] as const,
  async ([url, state]) => {
    const seq = ++targetSeq;
    if (!url || state !== "ok" || !previewIdOf(url)) {
      protoTarget.value = null;
      return;
    }
    const target = await props.omem.protoTarget(url).catch(() => null);
    if (seq === targetSeq) protoTarget.value = target;
  },
  { immediate: true }
);
const protoLabel = computed(() => {
  const target = protoTarget.value;
  if (!target) return "";
  return `原型「${target.proto.title}」第 ${target.proto.version} 版${target.scene ? ` · ${target.scene}` : ""}`;
});

/** 发给原型：截图用引用的那条元素记录的截图；样式和间距进附注。发完清空输入框。 */
async function sendProto(): Promise<void> {
  const target = protoTarget.value;
  const url = webTab.tab.value?.url;
  const comment = target && url ? buildProtoComment(draft.value, records.value, url) : null;
  if (!target || !comment) return;
  protoState.value = { phase: "sending" };
  try {
    const record = comment.imageRecordId ? records.value.find((item) => item.id === comment.imageRecordId) : undefined;
    const image = record ? { data: await imageForUpload(record.image), name: `批注截图-${record.seq}.png` } : undefined;
    const { imageRecordId: _image, ...body } = comment;
    const result = await props.omem.protoComment(target.proto.id, { ...body, ...(image ? { image } : {}) });
    protoState.value = { phase: "done", text: `已记成原型「${target.proto.title}」的第 ${result.seq} 条批注` };
    composer.value?.clear();
  } catch (error) {
    protoState.value = { phase: "error", text: (error as Error).message };
  }
}

function clearAfterSend(): void {
  composer.value?.clear();
  sender.clear();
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
  <div class="side-body">
    <div class="pick-seg">
      <UiSegmented v-model="segment" :options="segments" aria-label="选择还是走查" size="xs" block data-testid="pick-segment" />
    </div>
    <WalkPanel v-if="walkOpened" v-show="segment === 'walk'" :omem="omem" :active="segment === 'walk'" />
    <div v-show="segment === 'pick'" class="pick-pane">
      <div class="side-scroll">
        <UiButtonGroup :items="modes" aria-label="在页面上选" block @select="(mode) => pick.start(mode as PickStartMode)" />

        <UiNotice v-if="notice" tone="warn" class="side-notice">
          {{ notice }}
          <template v-if="needsPermission" #actions>
            <UiButton size="xs" @click="pick.grantAllSites()">授权所有网站</UiButton>
          </template>
        </UiNotice>

        <section class="pick-list" aria-label="记下的内容">
          <div v-if="items.length" class="side-ph">
            <h2>记下的</h2>
            <span class="ui-grow">{{ items.length }} 条</span>
            <UiButton size="xs" variant="ghost" data-testid="pick-clear" @click="clearAll">清空</UiButton>
          </div>
          <UiSkeleton v-if="loading" kind="row" :count="3" label="正在读记下的内容" />
          <UiEmpty v-else-if="!items.length" icon="select" title="还没有选中的内容">
            在页面上选元素、框区域或截整页，「记下」后会出现在这里，可以引用到下面的输入框发给 omem。
            <template #actions>
              <UiButton size="sm" variant="primary" @click="pick.start('element')">开始选择</UiButton>
            </template>
            <template #hint>快捷键 <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd> 开始选元素</template>
          </UiEmpty>
          <article
            v-for="item in items"
            v-else
            :key="item.record.id"
            class="record-card"
            :data-record="item.record.id"
            :class="{ 'is-open': expandedId === item.record.id, 'is-flash': flashId === item.record.id }"
          >
            <div class="record-row" role="button" tabindex="0" :aria-expanded="expandedId === item.record.id" @click="toggle(item.record.id)" @keydown.enter.space.self.prevent="toggle(item.record.id)">
              <img class="record-thumb" :src="item.thumbUrl" alt="" />
              <div class="record-meta">
                <div class="record-name"><b>#{{ item.record.seq }}</b><span :title="item.record.title">{{ item.record.title }}</span></div>
                <div class="record-sub">{{ host(item.record.pageUrl) }} · {{ time(item.record.createdAt) }}</div>
                <div v-if="item.record.note" class="record-note-preview">{{ item.record.note }}</div>
              </div>
              <UiButton class="record-cite" size="xs" variant="ghost" title="引用到输入框" @click.stop="cite(item.record.id)">引用</UiButton>
            </div>
            <PickRecordDetail
              v-if="expandedId === item.record.id"
              :record="item.record"
              @save-note="(note) => pick.saveNote(item.record.id, note)"
              @cite="cite(item.record.id)"
              @remove="remove(item.record.id)"
            />
          </article>
        </section>
      </div>

      <footer class="composer side-foot">
        <PickComposer ref="composer" :segments="draft" :ready="draftLoaded" :records="records" @change="pick.setDraft" @focus-record="focusRecord" />
        <div v-if="protoTarget && !demoCurrent" class="composer-actions" data-testid="pick-proto-row">
          <span class="send-hint" :title="protoLabel">{{ protoLabel }}</span>
          <UiButton
            size="sm"
            :disabled="!hasDraft || protoState?.phase === 'sending'"
            data-testid="pick-proto"
            title="把输入框的话和引用的元素（选择器、样式、间距、截图）记成这个原型的一条批注"
            @click="sendProto"
          >{{ protoState?.phase === "sending" ? "正在提…" : "提给原型" }}</UiButton>
        </div>
        <UiNotice v-if="protoState && protoState.phase !== 'sending'" :tone="protoState.phase === 'error' ? 'warn' : 'ok'" data-testid="pick-proto-result">
          {{ protoState.text }}
          <template #actions>
            <UiButton size="xs" variant="ghost" @click="protoState = null">知道了</UiButton>
          </template>
        </UiNotice>
        <SendResult v-if="sendState" :state="sendState" @clear="clearAfterSend" />
        <div class="composer-actions">
          <span class="send-hint" :title="footHint">{{ footHint }}</span>
          <UiButton v-if="copyState" size="sm" variant="ghost" icon="check" data-testid="pick-copy-markdown" role="status">{{ copyState }}</UiButton>
          <UiButton v-else size="sm" variant="ghost" icon="copy" label="复制成 Markdown" :disabled="!hasDraft" data-testid="pick-copy-markdown" @click="copyMarkdown" />
          <UiButton v-if="demoCurrent" size="sm" variant="primary" :disabled="!canSend" data-testid="pick-demo" title="记进这次演示（截图和元素上下文一起），演示结束时交给助手整理" @click="send('demo')">记进演示</UiButton>
          <template v-else>
            <UiButton size="sm" :disabled="!canSend" data-testid="pick-save-source" title="存成 omem 的一篇笔记材料，截图一起存" @click="send('source')">存为材料</UiButton>
            <UiButton size="sm" variant="primary" :disabled="!canSend" data-testid="pick-ask" title="作为问题发到 omem 的问答" @click="send('ask')">问 omem</UiButton>
          </template>
        </div>
      </footer>
    </div>
  </div>
</template>
