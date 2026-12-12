<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { WatchOutcome } from "../../shared/watch/watch-messages";
import { WATCH_MAX_INTERVAL, WATCH_MIN_INTERVAL, type ElsewhereWatch, type WatchPatch, type WatchTask, type WatchWhenClosed } from "../../shared/watch/watch-task";
import {
  WATCH_INTERVAL_PRESETS,
  WATCH_STATE_LABELS,
  watchAgo,
  watchClock,
  watchDiffLines,
  watchInlineDiff,
  watchIntervalLabel,
  watchNextLabel,
  watchShortUrl,
  watchShownState,
  watchStateTone,
  watchVerdict
} from "../../shared/watch/watch-view";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiDiff from "../../shared/ui/UiDiff.vue";
import UiDot from "../../shared/ui/feedback/UiDot.vue";
import UiIcon from "../../shared/ui/icons/UiIcon.vue";
import UiInput from "../../shared/ui/controls/UiInput.vue";
import UiSegmented from "../../shared/ui/controls/UiSegmented.vue";
import UiTextarea from "../../shared/ui/controls/UiTextarea.vue";

/**
 * 「观察」页的一条（设计稿 side-watch）：条件那句话加粗，下面是看的哪一块和间隔（别的页面的写地址）；
 * 变过的有一块灰底写变化前后（删的红、加的绿），点开看完整对比；底下是上次看、下次看和几个链接。
 * 行尾：立刻看一次、暂停、删除；暂停的变灰带「继续」；失效的虚线框写原因，给「重新选一块」；没权限的给「授权这个站点」。
 * 变化那一块的标题后面写 omem 后来怎么处理的（命中，已通知你 / 没命中：理由 / 还在判断 / 没有规则处理），展开对比时整句理由写在下面。
 * 别的浏览器建的（elsewhere）：标“在另一台浏览器上建的”，只能看条件和状态、跳到规则、「也在这台浏览器上观察」；
 * omem 给了登记时的定位、当前页就是那一页时，还能「在页面上标出来」（highlight 事件，父组件按定位标）。
 * 动作经父组件（WatchPanel）调后台，这里只管显示和把输入收齐。
 */
const props = defineProps<{
  task: WatchTask | ElsewhereWatch;
  here: boolean;
  now: number;
  focused: boolean;
  /** 规则在 omem 网页上的地址；经配对设备转的连接没有网页，就不放链接 */
  ruleHref: string | null;
  /** 立刻看一次的结果（父组件给，几秒后清掉） */
  result?: { outcome?: WatchOutcome; changed: boolean; error?: string; note?: string } | null;
  busy: boolean;
}>();
const emit = defineEmits<{
  check: [];
  pause: [paused: boolean];
  remove: [];
  save: [patch: WatchPatch];
  highlight: [];
  relocate: [];
  grant: [];
  adopt: [];
}>();

/** 别的浏览器建的：这台浏览器没在看，状态和时间都是那边报给 omem 的 */
const elsewhere = computed(() => "elsewhere" in props.task);
const verdict = computed(() => watchVerdict(props.task));

const shown = computed(() => watchShownState(props.task));
const tone = computed(() => watchStateTone(shown.value));
const host = computed(() => {
  try {
    return new URL(props.task.url).hostname;
  } catch {
    return props.task.url;
  }
});
const sub = computed(() => (props.here ? [props.task.label, watchIntervalLabel(props.task.intervalMinutes)] : [watchShortUrl(props.task.url)]));
/** 别处建的：没有变化正文，只有 omem 记下的变化时间 */
const remoteChangedAt = computed(() => (elsewhere.value && !props.task.lastChange ? props.task.lastChangedAt : undefined));
const change = computed(() => props.task.lastChange);
const parts = computed(() => (change.value ? watchInlineDiff(change.value.oldText, change.value.newText) : null));
const diffOpen = ref(false);
const diffLines = computed(() => (diffOpen.value && change.value ? watchDiffLines(change.value.oldText, change.value.newText) : []));
const lastSeen = computed(() => {
  const parts = [];
  if (props.task.lastCheckedAt) parts.push(`${elsewhere.value ? "那边上次看" : "上次看"} ${watchAgo(props.task.lastCheckedAt, props.now)}`);
  else parts.push("还没看过");
  if (elsewhere.value) return parts.join(" · ");
  if (!props.task.lastChange && props.task.lastCheckedAt && shown.value === "ok") parts.push("没变化");
  const next = watchNextLabel(props.task, props.now);
  if (next && shown.value !== "paused") parts.push(next);
  return parts.join(" · ");
});
/** 状态那一句：正常的不写；别的写状态和后台给的原因 */
const stateLine = computed(() => {
  if (shown.value === "ok" || shown.value === "paused") return "";
  if (shown.value === "invalid") return `失效 · ${props.task.stateReason && !/^找不到/.test(props.task.stateReason) ? props.task.stateReason : "连续 3 次找不到这块内容"}`;
  if (shown.value === "rule_stopped") return "规则已停：变化照样记下，omem 不再通知你，去规则页重新打开";
  if (shown.value === "offline") return "没连 omem：照样在看，变化等连上以后补发";
  return [WATCH_STATE_LABELS[shown.value], props.task.stateReason].filter(Boolean).join(" · ");
});
const resultText = computed(() => {
  const result = props.result;
  if (!result) return "";
  if (result.error) return result.error;
  if (result.note) return result.note;
  if (result.outcome === "skipped") return "页面没开着，按设置跳过了";
  if (result.outcome === "deferred") return "后台正在开别的页面，等一下再看";
  if (result.outcome === "no_permission") return "没有这个站点的权限";
  if (result.outcome === "invalid") return "已经失效，先重新选一块";
  return result.changed ? "看过了：变了" : "看过了：没变化";
});

// ---------- 改 ----------
const editing = ref(false);
const label = ref("");
const condition = ref("");
const interval = ref<string>("20");
const custom = ref("");
const whenClosed = ref<WatchWhenClosed>("open_background");
const editError = ref("");
const intervalOptions = [...WATCH_INTERVAL_PRESETS.map((value) => ({ value: String(value), label: value < 60 ? `${value} 分钟` : watchIntervalLabel(value).replace("每 ", "") })), { value: "custom", label: "自定" }];
const closedOptions = [
  { value: "open_background" as const, label: "后台打开看一眼" },
  { value: "skip" as const, label: "跳过" }
];

function startEdit(): void {
  label.value = props.task.label;
  condition.value = props.task.condition;
  const preset = (WATCH_INTERVAL_PRESETS as readonly number[]).includes(props.task.intervalMinutes);
  interval.value = preset ? String(props.task.intervalMinutes) : "custom";
  custom.value = preset ? "" : String(props.task.intervalMinutes);
  whenClosed.value = props.task.whenClosed;
  editError.value = "";
  editing.value = true;
}

function save(): void {
  if (!condition.value.trim()) {
    editError.value = "写一句“变成什么样叫我”。";
    return;
  }
  const minutes = interval.value === "custom" ? Number(custom.value) : Number(interval.value);
  if (!Number.isInteger(minutes) || minutes < WATCH_MIN_INTERVAL || minutes > WATCH_MAX_INTERVAL) {
    editError.value = `间隔填 ${WATCH_MIN_INTERVAL} 到 ${WATCH_MAX_INTERVAL} 之间的整数分钟。`;
    return;
  }
  const patch: WatchPatch = {};
  if (label.value.trim() && label.value.trim() !== props.task.label) patch.label = label.value.trim();
  if (condition.value.trim() !== props.task.condition) patch.condition = condition.value.trim();
  if (minutes !== props.task.intervalMinutes) patch.intervalMinutes = minutes;
  if (whenClosed.value !== props.task.whenClosed) patch.whenClosed = whenClosed.value;
  editing.value = false;
  if (Object.keys(patch).length) emit("save", patch);
}

// 定位到这一条：滚到看得见的地方，闪一下
const root = ref<HTMLElement>();
watch(
  () => props.focused,
  (on) => {
    if (on) root.value?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  },
  { immediate: true, flush: "post" }
);
</script>

<template>
  <li
    ref="root"
    class="watch-card"
    :class="[`is-${shown}`, { 'is-focused': props.focused }]"
    :data-watch-id="props.task.id"
    data-testid="watch-item"
    :data-state="shown"
  >
    <div class="watch-top">
      <UiIcon v-if="shown === 'invalid'" name="warn" size="sm" class="watch-warn" />
      <UiDot v-else class="watch-dot" :tone="tone" :label="WATCH_STATE_LABELS[shown]" />
      <strong class="watch-cond">{{ props.task.condition }}</strong>
      <span v-if="elsewhere" class="watch-elsewhere" data-testid="watch-elsewhere">另一台浏览器上建的</span>
      <span v-else class="watch-actions">
        <template v-if="shown === 'paused'">
          <UiButton size="xs" data-testid="watch-resume" :disabled="props.busy" @click="emit('pause', false)">继续</UiButton>
          <UiButton size="xs" variant="ghost" icon="trash" label="删除" data-testid="watch-remove" :disabled="props.busy" @click="emit('remove')" />
        </template>
        <template v-else-if="shown !== 'invalid'">
          <UiButton size="xs" variant="ghost" icon="refresh" label="立刻看一次" data-testid="watch-check" :busy="props.busy" @click="emit('check')" />
          <UiButton size="xs" variant="ghost" icon="pause" label="暂停" data-testid="watch-pause" :disabled="props.busy" @click="emit('pause', true)" />
          <UiButton size="xs" variant="ghost" icon="trash" label="删除" data-testid="watch-remove" :disabled="props.busy" @click="emit('remove')" />
        </template>
      </span>
    </div>

    <p class="watch-sub">
      <template v-if="shown === 'invalid'"><span class="watch-bad">{{ stateLine }}</span><span class="watch-host">{{ host }}</span></template>
      <template v-else>{{ sub.join(" · ") }}</template>
    </p>

    <p v-if="stateLine && shown !== 'invalid'" class="watch-state" :class="`is-${tone}`" data-testid="watch-state">{{ stateLine }}</p>

    <div v-if="change && parts && shown !== 'invalid'" class="watch-change" data-testid="watch-change">
      <button type="button" class="watch-change-head" :aria-expanded="diffOpen" data-testid="watch-diff-toggle" @click="diffOpen = !diffOpen">
        <b>{{ watchClock(change.at, props.now) }} 变了</b>
        <span
          v-if="verdict"
          class="watch-verdict"
          :class="[`is-${verdict.tone}`, { 'is-pending': verdict.pending }]"
          :title="verdict.text"
          data-testid="watch-verdict"
        >· {{ verdict.text }}</span>
        <span class="watch-change-more">{{ diffOpen ? "收起" : "看前后对比" }}</span>
      </button>
      <p v-if="!diffOpen" class="watch-change-line">
        <template v-for="(part, index) in parts" :key="index"><del v-if="part.kind === 'del'">{{ part.text }}</del><ins v-else-if="part.kind === 'add'">{{ part.text }}</ins><span v-else>{{ part.text }}</span>{{ " " }}</template>
      </p>
      <template v-else>
        <!-- data-overflow-ok：差异行里给读屏的“删：”“加：”是有意裁成 1px 的（ui-sr-only），不算溢出 -->
        <UiDiff :lines="diffLines" data-testid="watch-diff" data-overflow-ok>
          <template #head>
            <span class="ui-grow">原来 → 现在</span>
          </template>
        </UiDiff>
        <p v-if="verdict?.reason" class="watch-reason" data-testid="watch-reason">omem 的判断：{{ verdict.reason }}</p>
        <p class="watch-hint">只留最近一次变化的前后文字（时间、空白已去掉）。</p>
      </template>
    </div>
    <div v-else-if="remoteChangedAt && verdict" class="watch-change" data-testid="watch-change">
      <p class="watch-change-head is-static">
        <b>{{ watchClock(remoteChangedAt, props.now) }} 变了</b>
        <span class="watch-verdict" :class="`is-${verdict.tone}`" :title="verdict.text" data-testid="watch-verdict">· {{ verdict.text }}</span>
      </p>
      <p class="watch-hint">变化是另一台浏览器看到的，前后文字留在那边。</p>
    </div>

    <form v-if="editing" class="watch-edit" data-testid="watch-edit" @submit.prevent="save">
      <label class="watch-field"><span>要观察的是什么</span><UiInput v-model="label" size="sm" aria-label="要观察的是什么" data-testid="watch-edit-label" /></label>
      <label class="watch-field"><span>变成什么样叫我</span><UiTextarea v-model="condition" :rows="2" aria-label="变成什么样叫我" data-testid="watch-edit-condition" /></label>
      <div class="watch-field">
        <span>多久看一次</span>
        <div class="watch-row">
          <UiSegmented v-model="interval" :options="intervalOptions" aria-label="多久看一次" size="xs" data-testid="watch-edit-interval" />
          <template v-if="interval === 'custom'"><UiInput v-model="custom" size="sm" type="number" class="watch-minutes" aria-label="每隔几分钟" data-testid="watch-edit-minutes" /><span class="ui-muted">分钟</span></template>
        </div>
      </div>
      <div class="watch-field">
        <span>页面没开着时</span>
        <UiSegmented v-model="whenClosed" :options="closedOptions" aria-label="页面没开着时" size="xs" />
      </div>
      <p v-if="editError" class="watch-error" role="alert">{{ editError }}</p>
      <div class="watch-row is-end">
        <UiButton size="xs" type="button" @click="editing = false">取消</UiButton>
        <UiButton size="xs" variant="primary" type="submit" data-testid="watch-edit-save">保存</UiButton>
      </div>
    </form>

    <div v-if="elsewhere" class="watch-foot">
      <span class="watch-seen">{{ lastSeen }}</span>
      <span v-if="resultText" class="watch-result" role="status" data-testid="watch-result">{{ resultText }}</span>
      <span class="watch-links">
        <UiButton size="xs" data-testid="watch-adopt" :busy="props.busy" title="这台浏览器也按间隔看这一块，变了一样交给 omem" @click="emit('adopt')">也在这台浏览器上观察</UiButton>
        <!-- omem 给了登记时的定位、当前页就是登记的那一页：按定位标出来（只高亮，不接手） -->
        <button v-if="props.here && 'locator' in props.task && props.task.locator" type="button" class="ui-link" data-testid="watch-mark" title="在当前页面上滚到并闪一下另一台浏览器观察的那一块" :disabled="props.busy" @click="emit('highlight')">在页面上标出来</button>
        <a v-if="props.ruleHref" class="ui-link" :href="props.ruleHref" target="_blank" rel="noreferrer" title="在 omem 的规则页上改怎么通知" data-testid="watch-rule">规则</a>
      </span>
    </div>
    <div v-else-if="shown === 'invalid'" class="watch-row">
      <UiButton size="sm" data-testid="watch-relocate" :disabled="props.busy" @click="emit('relocate')">{{ props.here ? "重新选一块" : "打开页面重新选" }}</UiButton>
      <button type="button" class="ui-link is-danger" data-testid="watch-remove" :disabled="props.busy" @click="emit('remove')">删除</button>
    </div>
    <div v-else-if="!editing" class="watch-foot">
      <span class="watch-seen">{{ lastSeen }}</span>
      <span v-if="resultText" class="watch-result" role="status" data-testid="watch-result">{{ resultText }}</span>
      <span class="watch-links">
        <UiButton v-if="shown === 'no_permission'" size="xs" data-testid="watch-grant" @click="emit('grant')">授权这个站点</UiButton>
        <button type="button" class="ui-link" data-testid="watch-locate" :title="props.here ? '在页面上闪一下观察的那一块' : '打开那个页面，再闪一下观察的那一块'" @click="emit('highlight')">在页面上看</button>
        <button type="button" class="ui-link" data-testid="watch-edit-open" @click="startEdit">改</button>
        <a v-if="props.ruleHref" class="ui-link" :href="props.ruleHref" target="_blank" rel="noreferrer" title="在 omem 的规则页上改怎么通知" data-testid="watch-rule">规则</a>
      </span>
    </div>
  </li>
</template>
