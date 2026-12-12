<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { TabRule } from "../../shared/tabs/tab-tidy";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiCountDot from "../../shared/ui/feedback/UiCountDot.vue";
import UiInput from "../../shared/ui/controls/UiInput.vue";
import UiNotice from "../../shared/ui/feedback/UiNotice.vue";
import TabsLibrary from "./TabsLibrary.vue";
import TabsOutcome from "./TabsOutcome.vue";
import TabsPlan from "./TabsPlan.vue";
import type { PageStatus } from "../pages";
import { quickCounts, ruleLabel } from "./tabs-view";
import type { DemoContext } from "../use-demo";
import type { OmemContext } from "../use-omem";
import { useTabs } from "./use-tabs";

// 侧边栏的「标签页」页（方案 docs/v2/adapters/browser-extension.md 第十节，后台约定 chrome/docs/changes/tab-tidy/design.md）。从上到下三块：
// 1. 快捷动作：三条本地规则（带数量，不连 omem 也能用）和「让助手整理」（可附一句话，等待时能取消）；
// 2. 方案（TabsPlan）：本地规则、本人让助手整理、助手在对话里提的，改名、勾选后点「应用」；应用后是结果（TabsOutcome）和撤销；
// 3. 收起来的、最近关掉的（TabsLibrary）。
// 页面常驻（导航角标是待处理方案的数），但清单和列表等第一次看得见时才读（use-tabs.ts 的 onVisible）。
const props = defineProps<{ omem: OmemContext; demo: DemoContext }>();
const emit = defineEmits<{ status: [status: PageStatus] }>();
const tabs = useTabs();
const { status: omemStatus, active: omemActive } = props.omem;
const root = ref<HTMLElement>();
const instruction = ref("");
const seconds = ref(0);
let observer: IntersectionObserver | null = null;
let ticker = 0;

watch(
  () => tabs.pendingCount.value,
  (count) => emit("status", count ? { count, tone: "accent" } : {}),
  { immediate: true }
);

const rules: TabRule[] = ["duplicates", "idle", "site"];
const counts = computed(() => (tabs.snapshot.value ? quickCounts(tabs.snapshot.value, tabs.settings.value) : null));
const RULE_HINT: Record<TabRule, string> = {
  duplicates: "地址完全一样的只留最近看的那个，其余关掉（7 天内能打开回来）",
  idle: "很久没切到的收起来，存在下面「收起来的」里",
  site: "同一个站点的两个以上标签页归成一组；已经在分组里的不动"
};
function countText(rule: TabRule): string {
  const count = counts.value?.[rule];
  if (count === undefined) return "";
  return rule === "site" ? `${count} 组` : `${count}`;
}

/** 开着几个、哪些没算进来（无痕窗口、不是网页的） */
const snapshotLine = computed(() => {
  const snap = tabs.snapshot.value;
  if (!snap) return tabs.snapshotLoading.value ? "正在数…" : "";
  const parts = [`开着 ${snap.tabs.length + snap.omitted} 个`];
  const other = (snap.skipped?.incognito ?? 0) + (snap.skipped?.nonHttp ?? 0);
  if (other) parts.push(`另有 ${other} 个无痕或不是网页的不算`);
  if (snap.omitted) parts.push(`助手只看最近的 ${snap.tabs.length} 个`);
  return parts.join(" · ");
});

/** 没有连接时按钮置灰；连接在但这会儿没连上时照样能点（后台按当前连接去问，连不上回 not_connected / failed，写成大白话） */
const noConnection = computed(() => !omemActive.value);
const offline = computed(() => noConnection.value || omemStatus.value.state === "error");
const askTitle = computed(() =>
  noConnection.value ? "要连着 omem：先在管理页连上" :"把开着的标签页清单（标题、遮盖后的地址、多久没看）交给 omem，助手出一份方案；不发页面内容"
);

function ask(): void {
  void tabs.ask(instruction.value);
}

// 等助手时显示过了几秒（最长 120 秒，后台到时回 timeout）
watch(
  () => tabs.asking.value,
  (asking) => {
    window.clearInterval(ticker);
    seconds.value = 0;
    if (!asking) return;
    ticker = window.setInterval(() => (seconds.value = Math.floor((Date.now() - asking.since) / 1000)), 1000);
  }
);

onMounted(() => {
  if (!root.value) return;
  // 常驻页切走时是 display:none：看得见了才读清单（同 use-diagnostic.ts）
  observer = new IntersectionObserver((records) => {
    if (records.some((record) => record.isIntersecting)) tabs.onVisible();
  });
  observer.observe(root.value);
});
onBeforeUnmount(() => {
  observer?.disconnect();
  window.clearInterval(ticker);
});

function openAdmin(): void {
  void chrome.runtime.openOptionsPage().catch(() => undefined);
}
</script>

<template>
  <div ref="root" class="side-body tabs-page" data-testid="tabs-page">
    <div class="side-scroll">
      <!-- 1. 快捷动作 -->
      <section class="tabs-quick" aria-label="整理标签页">
        <div class="side-ph">
          <h2>整理标签页</h2>
          <span class="ui-grow" data-testid="tabs-count">{{ snapshotLine }}</span>
          <UiButton size="xs" variant="ghost" icon="refresh" label="重新数一遍" :busy="tabs.snapshotLoading.value" data-testid="tabs-refresh" @click="tabs.refreshSnapshot()" />
        </div>
        <UiNotice v-if="tabs.snapshotError.value" tone="danger">{{ tabs.snapshotError.value }}</UiNotice>
        <div class="tabs-rules">
          <button
            v-for="rule in rules"
            :key="rule"
            class="tabs-rule"
            type="button"
            :title="RULE_HINT[rule]"
            :disabled="!!tabs.ruleBusy.value || tabs.applying.value"
            :aria-busy="tabs.ruleBusy.value === rule"
            :data-testid="`tabs-rule-${rule}`"
            @click="tabs.runRule(rule)"
          >
            <span class="tabs-rule-label">{{ ruleLabel(rule, tabs.settings.value) }}</span>
            <UiCountDot v-if="countText(rule)" class="tabs-rule-count" :count="counts![rule]" :tone="counts![rule] ? 'accent' : 'muted'" :label="countText(rule)" />
          </button>
        </div>
        <div class="tabs-ask">
          <UiInput
            v-model="instruction"
            class="tabs-ask-input"
            size="sm"
            maxlength="2000"
            placeholder="可以加一句，比如：只留和退款改造有关的"
            aria-label="给助手的一句话（可不填）"
            :disabled="!!tabs.asking.value"
            data-testid="tabs-ask-input"
            @enter="ask"
          />
          <UiButton variant="primary" size="sm" icon="spark" :disabled="!!tabs.asking.value || noConnection" :title="askTitle" data-testid="tabs-ask" @click="ask">让助手整理</UiButton>
        </div>
        <UiNotice v-if="tabs.asking.value" tone="accent" live data-testid="tabs-asking">
          助手在看你开着的标签页，出方案要几秒到一两分钟（已等 {{ seconds }} 秒）。
          <template #actions>
            <UiButton size="xs" data-testid="tabs-ask-cancel" @click="tabs.cancelAsk()">取消</UiButton>
          </template>
        </UiNotice>
        <UiNotice v-else-if="tabs.askError.value" tone="warn" data-testid="tabs-ask-error">
          {{ tabs.askError.value }}
          <template v-if="!omemActive" #actions>
            <UiButton size="xs" @click="openAdmin">打开管理页</UiButton>
          </template>
        </UiNotice>
        <p v-else-if="offline" class="tabs-hint">「让助手整理」要连着 omem；上面三个按钮在扩展里算，不连也能用。</p>
      </section>

      <UiNotice v-if="tabs.incoming.value" tone="accent" data-testid="tabs-incoming">
        助手在对话里提了一份方案。
        <template #actions>
          <UiButton size="xs" variant="primary" @click="tabs.takeIncoming()">看看</UiButton>
        </template>
      </UiNotice>
      <UiNotice v-if="!tabs.draft.value && tabs.planError.value" tone="danger">{{ tabs.planError.value }}</UiNotice>

      <!-- 2. 方案，或应用后的结果 -->
      <TabsPlan v-if="tabs.draft.value" :tabs="tabs" />
      <TabsOutcome
        v-else-if="tabs.outcome.value"
        :result="tabs.outcome.value.result"
        :snapshot="tabs.outcome.value.snapshot"
        :notes="tabs.outcome.value.notes"
        :declined-groups="tabs.outcome.value.declinedGroups"
        :undo-busy="tabs.undoBusy.value"
        :undo-text="tabs.undoText.value"
        @undo="tabs.undo()"
        @close="tabs.clearOutcome()"
      />
      <TabsOutcome
        v-else-if="tabs.lastApply.value"
        compact
        :result="tabs.lastApply.value"
        :snapshot="null"
        :undo-busy="tabs.undoBusy.value"
        :undo-text="tabs.undoText.value"
        @undo="tabs.undo()"
      />
      <p v-else-if="tabs.undoText.value" class="tabs-hint" role="status">{{ tabs.undoText.value }}</p>
      <p v-else class="tabs-intro" data-testid="tabs-intro">点上面一个按钮，先出一份方案给你看：哪些归成一组、哪些关掉、哪些收起来。改过、勾过再点「应用」，在那之前标签页不会动。</p>

      <!-- 3. 收起来的、最近关掉的 -->
      <TabsLibrary :tabs="tabs" />
    </div>
  </div>
</template>
