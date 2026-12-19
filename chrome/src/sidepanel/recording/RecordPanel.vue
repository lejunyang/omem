<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { importFieldsForDemo } from "../../shared/demo";
import type { RecordingTarget } from "../../shared/omem-client";
import { formatElapsed } from "../../shared/recording/record-overlay";
import { stepTitle } from "../../shared/recording/recording";
import UiBadge from "../../shared/ui/feedback/UiBadge.vue";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import { confirmDialog } from "../../shared/ui/dialog";
import UiDot from "../../shared/ui/feedback/UiDot.vue";
import UiNotice from "../../shared/ui/feedback/UiNotice.vue";
import UiSelect from "../../shared/ui/controls/UiSelect.vue";
import UiTextarea from "../../shared/ui/controls/UiTextarea.vue";
import type { PageStatus } from "../pages";
import type { DemoContext } from "../use-demo";
import type { OmemContext } from "../use-omem";
import { type TabChoice, useRecording } from "./use-recording";
import { useConversation } from "../conversation/use-conversation";

// 侧边栏的「录制」页（设计稿 side-record）：说要教什么、选标签页、开始；录的时候计时和三个数在一张卡上，
// 步骤一条条出现，可以加标记、删步骤；停下后选“整理成技能”（交给助手）或“只保存”，上传给 omem，按钮固定在底部。
// 录制的数据在后台和 IndexedDB 里，关掉侧边栏不丢。
// 演示中（shared/demo.ts）停下后只有“记进演示”：录制带上 demoId，演示结束时和别的材料一起整理。

const props = defineProps<{ omem: OmemContext; demo: DemoContext }>();
const demoCurrent = props.demo.current;
const emit = defineEmits<{ status: [status: PageStatus] }>();
const rec = useRecording();
const chat = useConversation();
const { session, items, isRecording, notice, pointing, pointed, now, loading } = rec;

// 告诉壳是不是正在录（导航上的红点；打开侧边栏时正在录就切到这一页，见 pages.ts 的 preferWhenLive）
watch(
  () => [loading.value, isRecording.value] as const,
  ([pending, live]) => {
    if (!pending) emit("status", { live });
  },
  { immediate: true }
);

const goal = ref("");
const tabChoices = ref<TabChoice[]>([]);
const tabId = ref<number | null>(null);
const marking = ref(false);
const note = ref("");
const targets = ref<RecordingTarget[]>([]);
const target = ref("");
const editedGoal = ref("");

type UploadState =
  | { phase: "sending"; organize: boolean }
  | { phase: "error"; message: string }
  | { phase: "done"; organize: boolean; recordingId: string; conversationId: string | null; link: string | null; demoGoal?: string };
const uploadState = ref<UploadState | null>(null);
watch(props.omem.account, () => { uploadState.value = null; });

async function refreshTabs(): Promise<void> {
  tabChoices.value = await rec.tabs();
  if (!tabChoices.value.some((tab) => tab.id === tabId.value)) tabId.value = tabChoices.value.find((tab) => tab.active)?.id ?? tabChoices.value[0]?.id ?? null;
}

const onActivated = () => void refreshTabs();
onMounted(() => {
  void refreshTabs();
  chrome.tabs.onActivated.addListener(onActivated);
});
onBeforeUnmount(() => chrome.tabs.onActivated.removeListener(onActivated));

// 停下后再读能接着的关注和事项（只读一次）
watch(
  () => session.value?.status === "stopped" && props.omem.status.value.state === "ok",
  async (ready) => {
    if (ready && !targets.value.length) targets.value = await props.omem.recordingTargets().catch(() => []);
  },
  { immediate: true }
);
watch(
  () => session.value?.goal,
  (value) => (editedGoal.value = value ?? ""),
  { immediate: true }
);

const tabOptions = computed(() => tabChoices.value.map((tab) => ({ value: tab.id, label: tab.title || tab.url, hint: tab.active ? "当前" : undefined })));
const targetOptions = computed(() => [
  { value: "", label: "新对话" },
  ...targets.value.map((t) => ({ value: `${t.kind}:${t.id}`, label: t.name, group: t.kind === "context" ? "关注（发到它的对话）" : "事项（消息里提到它）" }))
]);
const marks = computed(() => items.value.filter((item) => item.step.action.kind === "mark").length);

const elapsed = computed(() => {
  const s = session.value;
  if (!s) return "";
  // 和页面上控制条的计时同一个写法（shared/recording/record-overlay.ts）
  return formatElapsed((s.stoppedAt ?? now.value) - s.startedAt);
});

const isOwner = computed(() => props.omem.status.value.state === "ok" && props.omem.status.value.me.id === "owner");
const uploadHint = computed(() => {
  const status = props.omem.status.value;
  if (!props.omem.active.value) return "先连接 omem";
  if (status.state === "error") return status.message;
  if (status.state !== "ok") return "正在连接 omem";
  if (!isOwner.value) return "只有 omem 的本人能上传录制";
  return items.value.length ? "" : "还没有记下任何一步";
});
const canUpload = computed(() => !uploadHint.value && uploadState.value?.phase !== "sending");

async function start(): Promise<void> {
  if (tabId.value === null) return;
  uploadState.value = null;
  if (await rec.start(goal.value, tabId.value)) goal.value = "";
}

async function addCurrentTab(): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (typeof tab?.id === "number") await rec.addTab(tab.id);
}

function openMark(): void {
  marking.value = true;
  note.value = "";
  pointed.value = null;
}

async function saveMark(): Promise<void> {
  if (!note.value.trim()) return;
  if (await rec.mark(note.value)) {
    marking.value = false;
    note.value = "";
  }
}

function cancelMark(): void {
  marking.value = false;
  pointed.value = null;
}

// 删步骤、放弃整段录制都用扩展自己的确认框（shared/ui/dialog.ts）问一次：删掉的步骤和截图找不回来。
async function remove(id: string): Promise<void> {
  const index = items.value.findIndex((item) => item.step.id === id);
  const ok = await confirmDialog(index >= 0 ? `删掉第 ${index + 1} 步？` : "删掉这一步？", { message: "这一步和它的截图都不会交给 omem，不能恢复。", okText: "删掉", danger: true });
  if (ok) await rec.deleteStep(id);
}

async function discard(): Promise<void> {
  const ok = await confirmDialog("放弃这段录制？", { message: `记下的 ${items.value.length} 步、请求和截图都会清掉，不能恢复。`, okText: "放弃", danger: true });
  if (ok) await rec.discard();
}

async function upload(organize: boolean): Promise<void> {
  // 演示中上传的录制记进演示，不单独整理（选的关注和事项不用，演示自己连着）。
  const demo = demoCurrent.value;
  const account = props.omem.account.value;
  uploadState.value = { phase: "sending", organize: demo ? false : organize };
  try {
    if (editedGoal.value !== (session.value?.goal ?? "")) await rec.setGoal(editedGoal.value);
    if (account !== props.omem.account.value) return;
    const [kind, id] = target.value.split(":");
    const result = await rec.upload(props.omem, importFieldsForDemo(demo, { organize, ...(kind === "context" ? { contextId: id } : kind === "item" ? { itemId: id } : {}) }));
    if (account !== props.omem.account.value) return;
    uploadState.value = { phase: "done", organize: demo ? false : organize, recordingId: result.recording.id,
      conversationId: result.conversationId, link: result.conversationId ? props.omem.webUrl(`/ask/${result.conversationId}`) : null,
      ...(demo ? { demoGoal: demo.goal } : {}) };
    if (!demo && organize && result.conversationId) chat.open({ conversationId: result.conversationId });
    if (demo) void props.demo.refresh();
  } catch (error) {
    if (account === props.omem.account.value) uploadState.value = { phase: "error", message: (error as Error).message };
  }
}

function host(url: string | undefined): string {
  try {
    return url ? new URL(url).host : "";
  } catch {
    return "";
  }
}

function time(value: number): string {
  return new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

</script>

<template>
  <section class="side-body rec" aria-label="录制">
    <div class="side-scroll">
      <div v-if="uploadState && !session" class="send-result rec-result" :class="`is-${uploadState.phase}`" role="status" data-testid="record-upload-result">
        <template v-if="uploadState.phase === 'error'">上传失败：{{ uploadState.message }}</template>
        <template v-else-if="uploadState.phase === 'done'">
          <span>{{ uploadState.demoGoal ? `已记进演示「${uploadState.demoGoal}」，结束时一起整理。` : uploadState.organize ? "已交给助手整理成技能。" : "已保存到 omem。" }}录制 {{ uploadState.recordingId }}</span>
          <button v-if="uploadState.conversationId && uploadState.organize" type="button" class="ui-link" @click="chat.open({ conversationId: uploadState.conversationId })">查看对话</button>
          <a v-if="uploadState.link" :href="uploadState.link" target="_blank" rel="noreferrer">在 omem 中继续</a>
        </template>
      </div>

      <!-- 没有录制：说要教什么、选标签页 -->
      <div v-if="!session" class="side-card rec-setup">
        <UiNotice v-if="demoCurrent" tone="accent" :live="false">这次录制会记进演示「{{ demoCurrent.goal }}」。</UiNotice>
        <label class="ui-field">
          <span class="ui-field-label">要教助手做什么</span>
          <UiTextarea v-model="goal" :rows="2" placeholder="例如：在后台给某个商户开通退款权限" data-testid="record-goal" />
        </label>
        <div class="ui-field">
          <span class="ui-field-label">录哪个标签页</span>
          <UiSelect v-model="tabId" :options="tabOptions" icon="globe" aria-label="录哪个标签页" empty-text="没有可以录的网页" data-testid="record-tab" @open="refreshTabs" />
        </div>
        <ul class="rec-tips">
          <li>点击、填写、提交和打开的页面都会记下，每步截一张可视区；从这个页面打开的新标签页一起录。</li>
          <li>密码、验证码、卡号一类的输入框只记“填了”，不记内容；请求里的 cookie、令牌换成占位。</li>
          <li>请求默认只有地址、状态和请求体；同时开着这个页面的 DevTools，还会记下响应体。</li>
        </ul>
        <UiNotice v-if="!tabChoices.length">这个窗口里没有可以录制的网页。chrome:// 页面、扩展页面和网上应用店录不了，切到要录的网页再来。</UiNotice>
        <UiNotice v-if="notice" tone="warn" class="side-notice">{{ notice }}</UiNotice>
        <UiButton variant="primary" block :disabled="tabId === null" data-testid="record-start" @click="start">
          <UiDot v-if="tabId !== null" tone="danger" />开始录制
        </UiButton>
      </div>

      <!-- 录制中 / 已停止 -->
      <template v-else>
        <div class="side-card rec-live" :class="{ 'is-recording': isRecording }">
          <div class="rec-live-top">
            <UiDot :tone="isRecording ? 'live' : 'default'" />
            <span class="rec-clock">{{ elapsed }}</span>
            <span class="ui-grow" />
            <UiBadge :tone="isRecording ? 'danger' : 'default'" size="sm">{{ isRecording ? "录制中" : "已停止" }}</UiBadge>
          </div>
          <p v-if="isRecording" class="rec-goal-text">{{ session.goal || "（没写要做的事）" }}</p>
          <UiTextarea v-else v-model="editedGoal" :rows="2" placeholder="要教助手做什么（上传前可以改）" aria-label="要教助手做什么" @blur="rec.setGoal(editedGoal)" />
          <div class="rec-tally" data-testid="record-counts">
            <div><b>{{ items.length }}</b><small>步骤</small></div>
            <div><b>{{ session.requests ?? 0 }}</b><small>请求{{ session.bodies ? ` · ${session.bodies} 个带响应体` : "" }}</small></div>
            <div><b>{{ marks }}</b><small>标记</small></div>
          </div>
          <div class="rec-live-acts">
            <template v-if="isRecording">
              <UiButton size="sm" icon="flag" data-testid="record-mark" @click="openMark">加标记</UiButton>
              <UiButton size="sm" variant="ghost" title="把当前显示的标签页也加进这次录制" @click="addCurrentTab">也录当前标签页</UiButton>
              <span class="ui-grow" />
              <UiButton size="sm" variant="primary" icon="stop" data-testid="record-stop" @click="rec.stop()">停止</UiButton>
            </template>
            <template v-else>
              <span class="ui-grow" />
              <UiButton size="sm" variant="ghost" icon="play" data-testid="record-resume" @click="rec.resume()">接着录</UiButton>
            </template>
          </div>
        </div>
        <UiNotice v-if="notice" tone="warn" class="side-notice">{{ notice }}</UiNotice>

        <div v-if="marking && isRecording" class="side-card rec-mark">
          <UiTextarea v-model="note" :rows="2" placeholder="这里看的是……（例如：这里看的是可退金额，大于 0 才能开通）" aria-label="标记的说明" data-testid="record-mark-note" @submit="saveMark" />
          <div class="rec-mark-target">
            <span v-if="pointed" class="rec-pointed">指着：{{ pointed.role ? `${pointed.role} ` : "" }}「{{ pointed.label || pointed.text || pointed.tag }}」</span>
            <span v-else class="rec-pointed is-none">{{ pointing ? "在页面上点一下要标记的元素，Esc 取消" : "没有指元素：标记记在整个页面上" }}</span>
            <UiButton size="xs" variant="ghost" :disabled="pointing" @click="rec.point()">{{ pointed ? "换一个" : "在页面上指出" }}</UiButton>
          </div>
          <div class="rec-mark-acts">
            <UiButton size="sm" variant="ghost" @click="cancelMark">取消</UiButton>
            <UiButton size="sm" variant="primary" :disabled="!note.trim()" data-testid="record-mark-save" @click="saveMark">加上</UiButton>
          </div>
        </div>

        <div class="side-ph">
          <h2>{{ isRecording ? "刚记下的" : "记下的步骤" }}</h2>
          <span class="ui-grow">{{ items.length }} 步</span>
        </div>
        <ol class="rec-steps" data-testid="record-steps">
          <li v-for="(item, index) in items" :key="item.step.id" class="rec-step" :class="`is-${item.step.action.kind}`">
            <span class="rec-step-no">{{ index + 1 }}</span>
            <div class="rec-step-body">
              <!-- stepTitle 已经以动作开头（点击「…」、填写「…」），不再另写一个动作名 -->
              <div class="rec-step-title"><span :title="stepTitle(item.step)">{{ stepTitle(item.step) }}</span></div>
              <div class="rec-step-sub">
                {{ host(item.step.action.url) }} · {{ time(item.step.at) }}<template v-if="item.step.action.heading"> · {{ item.step.action.heading }}</template>
              </div>
            </div>
            <a v-if="item.thumbUrl" class="rec-step-thumb" :href="item.thumbUrl" target="_blank" rel="noreferrer" title="看截图"><img :src="item.thumbUrl" alt="" /></a>
            <UiButton
              class="rec-step-delete"
              size="xs"
              variant="ghost"
              icon="x"
              label="删掉这一步（试错、多余的操作）"
              @click="remove(item.step.id)"
            />
          </li>
          <li v-if="!items.length" class="rec-empty">{{ isRecording ? "在页面上操作，步骤会出现在这里。" : "没有记下任何一步。" }}</li>
        </ol>
      </template>
    </div>

    <footer v-if="session && !isRecording" class="side-foot rec-upload">
      <UiNotice v-if="demoCurrent" tone="accent" :live="false">记进演示「{{ demoCurrent.goal }}」，演示结束时和在页面上选的内容、飞书消息一起整理。</UiNotice>
      <UiSelect v-else-if="targets.length" v-model="target" size="sm" :options="targetOptions" aria-label="接着哪件事" title="整理的消息发到哪里" />
      <div v-if="uploadState && uploadState.phase !== 'done'" class="send-result" :class="`is-${uploadState.phase}`" role="status">
        <template v-if="uploadState.phase === 'sending'">正在上传{{ uploadState.organize ? "并交给助手" : "" }}…</template>
        <template v-else>上传失败：{{ uploadState.message }}</template>
      </div>
      <div class="composer-actions">
        <UiButton size="sm" variant="ghost" data-testid="record-discard" @click="discard">放弃</UiButton>
        <span class="send-hint" :title="uploadHint">{{ uploadHint }}</span>
        <UiButton v-if="demoCurrent" size="sm" variant="primary" :disabled="!canUpload" title="存进 omem、记进这次演示，演示结束时一起整理" data-testid="record-demo" @click="upload(false)">记进演示</UiButton>
        <template v-else>
          <UiButton size="sm" :disabled="!canUpload" title="存进 omem，之后可以在对话里让助手整理" data-testid="record-save" @click="upload(false)">只保存</UiButton>
          <UiButton size="sm" variant="primary" :disabled="!canUpload" title="存进 omem 并交给助手，按技能 skill-from-recording 整理" data-testid="record-organize" @click="upload(true)">整理成技能</UiButton>
        </template>
      </div>
    </footer>
  </section>
</template>
