<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { groupFindings, LEVEL_WORDS, markLabel, PAGE_CHANGE_WORDS, pageLabel, walkSummary, type WalkFinding } from "../../shared/pick/walk";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiCheckbox from "../../shared/ui/controls/UiCheckbox.vue";
import UiEmpty from "../../shared/ui/feedback/UiEmpty.vue";
import UiNotice from "../../shared/ui/feedback/UiNotice.vue";
import UiSegmented from "../../shared/ui/controls/UiSegmented.vue";
import UiSelect from "../../shared/ui/controls/UiSelect.vue";
import UiSkeleton from "../../shared/ui/feedback/UiSkeleton.vue";
import type { OmemContext } from "../use-omem";
import { useWalk } from "./use-walk";
import WalkFindingItem from "./WalkFindingItem.vue";
import "./walk-panel.css";

// 「选择」页的「走查」分段（仓库 docs/v2/loops/ui-design.md §8.6）：一个主按钮“走查这一页”，下面是结果——
// 顶上一行摘要（几个错误、几个提醒、查了多少元素、哪份规范），问题按规则分组；点一条在页面上框出元素，
// 悬停临时框一下；每条可以忽略（可记成例外）、提给原型（原型预览页）、复制。
// 状态和副作用在 use-walk.ts，纯函数在 shared/pick/walk.ts。每个标签页上一次的结果留着，页面刷新或地址变了提示重新走查。

const props = defineProps<{ omem: OmemContext; active: boolean }>();
const walk = useWalk(props.omem);
const { tab, current, changed, busy, offer, compareOn } = walk;

const which = ref<"open" | "ignored">("open");
const pickedSpace = ref("");
const result = computed(() => current.value?.result ?? null);
const summary = computed(() => (result.value ? walkSummary(result.value) : null));
const groups = computed(() => (result.value ? groupFindings(result.value.findings, which.value) : []));
const missing = computed(() => new Set(current.value?.missing ?? []));
const canProto = computed(() => !!(result.value?.proto ?? offer.value) && walk.isPreview.value);
const checkUrl = computed(() => (result.value ? props.omem.webUrl(`/uidesign/checks/${result.value.page.id}`) : null));
const compareUrl = computed(() => (result.value?.compare ? props.omem.webUrl(`/uidesign/checks/${result.value.compare.id}`) : null));
const phaseText = computed(() => ({ preparing: "正在问 omem 用哪份规范…", reading: "正在读页面的元素和样式…", checking: "正在按规范检查…" })[current.value?.phase as "preparing"] ?? "");
const spaceOptions = computed(() => (current.value?.choose?.spaces ?? []).map((space) => ({ value: space.id, label: space.name })));

// 选空间的下拉默认选第一个；换了标签页从“要处理的”看起
watch(spaceOptions, (options) => (pickedSpace.value = options[0]?.value ?? ""), { immediate: true });
watch(() => tab.value?.id, () => (which.value = "open"));
// 切回「选择」时撤掉页面上的框（不然页面上留着一个和侧边栏对不上的标记）
watch(
  () => props.active,
  (active) => {
    if (!active) void walk.clearMarks();
  }
);

function start(): void {
  void walk.clearMarks();
  void walk.run(current.value?.space);
}

function select(finding: WalkFinding): void {
  if (current.value?.selected === finding.id) {
    void walk.clearMarks();
    return;
  }
  void walk.mark(finding, markLabel(finding), "select");
}

function hover(finding: WalkFinding, on: boolean): void {
  if (changed.value) return; // 页面变了以后框出来的多半不是那个元素，不画
  void walk.mark(on ? finding : null, on ? markLabel(finding) : "", on ? "hover" : "unhover");
}

async function ignore(finding: WalkFinding, note: string, exception: boolean, done: (error?: string) => void): Promise<void> {
  const r = await walk.ignore(finding, note, exception);
  done(r.error ? `没能忽略：${r.error}` : undefined);
  if (!r.error && current.value?.selected === finding.id) void walk.clearMarks();
}

async function reopen(finding: WalkFinding): Promise<void> {
  await walk.reopen(finding);
}

async function proto(finding: WalkFinding, done: (text: string, ok: boolean) => void): Promise<void> {
  const r = await walk.toProto(finding, markLabel(finding));
  done(r.error ? `没能提给原型：${r.error}` : `已记成原型的第 ${r.seq} 条批注`, !r.error);
}

function open(url: string | null): void {
  if (url) void chrome.tabs.create({ url });
}
</script>

<template>
  <div class="side-scroll walk" data-testid="walk-panel">
    <section class="walk-head" aria-label="走查这一页">
      <div class="walk-page">
        <span class="walk-page-url" :title="tab?.url">{{ tab ? pageLabel(tab.url) : "这个窗口没有网页" }}</span>
      </div>
      <UiButton variant="primary" icon="search" block :busy="busy" :disabled="!tab" data-testid="walk-start" @click="start">
        {{ result ? "重新走查" : "走查这一页" }}
      </UiButton>
      <div v-if="offer" class="walk-baseline">
        <UiCheckbox v-if="offer.baseline" v-model="compareOn" switch size="sm" data-testid="walk-compare">
          和确认的第 {{ offer.confirmedVersion }} 版对照<span class="walk-muted"> · {{ offer.scene }}</span>
        </UiCheckbox>
        <span v-else class="walk-muted">原型「{{ offer.title }}」：{{ offer.why }}，只按规范查</span>
      </div>
    </section>

    <!-- 页面变了：结果留着，提示重新走查 -->
    <UiNotice v-if="changed && !busy" tone="accent" data-testid="walk-stale">
      {{ PAGE_CHANGE_WORDS[changed] }}，下面的结果是之前的页面，元素可能对不上。
      <template #actions>
        <UiButton size="xs" @click="start">重新走查</UiButton>
      </template>
    </UiNotice>

    <!-- 出错：原因和能做的事 -->
    <UiNotice v-if="current?.phase === 'error' && current.problem" tone="warn" data-testid="walk-error">
      {{ current.problem.text }}
      <template v-if="current.problem.action === 'grant' || current.problem.action === 'retry'" #actions>
        <UiButton v-if="current.problem.action === 'grant'" size="xs" data-testid="walk-grant" @click="walk.grant()">授权这个站点</UiButton>
        <UiButton v-else size="xs" @click="start">再试一次</UiButton>
      </template>
    </UiNotice>
    <section v-if="current?.phase === 'error' && current.choose" class="side-card walk-choose" data-testid="walk-choose">
      <p>{{ current.choose.message }}</p>
      <template v-if="spaceOptions.length">
        <UiSelect v-model="pickedSpace" :options="spaceOptions" aria-label="按哪个空间的规范走查" size="sm" />
        <UiButton size="sm" variant="primary" :disabled="!pickedSpace" @click="walk.run(pickedSpace)">按这个空间走查</UiButton>
      </template>
    </section>

    <!-- 走查中：三步的进度，下面占位 -->
    <section v-if="busy" class="walk-progress" aria-live="polite" data-testid="walk-progress">
      <ol class="walk-steps">
        <li :class="{ 'is-now': current?.phase === 'preparing', 'is-done': current?.phase !== 'preparing' }">找规范</li>
        <li :class="{ 'is-now': current?.phase === 'reading', 'is-done': current?.phase === 'checking' }">读页面</li>
        <li :class="{ 'is-now': current?.phase === 'checking' }">检查</li>
      </ol>
      <p class="walk-muted">{{ phaseText }}</p>
      <UiSkeleton kind="row" :count="3" label="正在走查" />
    </section>

    <template v-else-if="result && summary && current?.phase !== 'error'">
      <section class="walk-summary" :class="{ 'is-clean': summary.clean }" data-testid="walk-summary">
        <div class="walk-counts">
          <span v-if="summary.error" class="walk-count is-error"><b>{{ summary.error }}</b> 个错误</span>
          <span v-if="summary.warn" class="walk-count is-warn"><b>{{ summary.warn }}</b> 个提醒</span>
          <span v-if="summary.design" class="walk-count is-design"><b>{{ summary.design }}</b> 处规范要改</span>
          <span v-if="summary.clean" class="walk-count is-ok">没有要处理的问题</span>
        </div>
        <div class="walk-meta">
          <span>查了 {{ summary.nodes }} 个元素</span>
          <span class="walk-meta-spec" :title="summary.spec">{{ summary.spec }}</span>
        </div>
        <div class="walk-links">
          <UiButton v-if="checkUrl" size="xs" variant="ghost" icon="ext" data-testid="walk-open" @click="open(checkUrl)">在 omem 里打开</UiButton>
          <UiButton v-if="compareUrl" size="xs" variant="ghost" icon="ext" @click="open(compareUrl)">对照的检查</UiButton>
        </div>
      </section>
      <UiNotice v-if="result.compare" tone="default" :live="false" data-testid="walk-compare-result">
        对照 {{ result.compare.label }}：{{ result.compare.summary.error }} 个错误、{{ result.compare.summary.warn }} 个提醒
      </UiNotice>
      <UiNotice v-if="result.compareError" tone="warn">没有对照：{{ result.compareError }}</UiNotice>
      <UiNotice v-if="result.note" tone="default" :live="false">快照不完整：{{ result.note }}</UiNotice>

      <div class="walk-filter">
        <UiSegmented
          v-model="which"
          size="xs"
          aria-label="看哪些问题"
          :options="[
            { value: 'open', label: `要处理 ${summary.error + summary.warn + summary.design}` },
            { value: 'ignored', label: `已忽略 ${summary.ignored}`, disabled: !summary.ignored }
          ]"
        />
      </div>

      <UiEmpty v-if="!groups.length" icon="check" :title="which === 'open' ? '这一页没有要处理的问题' : '没有忽略的问题'">
        {{ which === "open" ? "按这份规范查过的颜色、间距、字号、对比度和组件都对得上。" : "忽略过的问题会列在这里，可以重新打开。" }}
      </UiEmpty>
      <section v-for="group in groups" :key="group.rule" class="walk-group" :aria-label="group.name">
        <h3 class="walk-group-head">
          <span class="walk-group-dot" :class="`is-${group.level}`" aria-hidden="true" />
          <span class="walk-group-name">{{ group.name }}</span>
          <span class="walk-group-count">{{ group.items.length }} · {{ LEVEL_WORDS[group.level] }}</span>
        </h3>
        <ul class="walk-list">
          <WalkFindingItem
            v-for="finding in group.items"
            :key="finding.id"
            :finding="finding"
            :selected="current?.selected === finding.id"
            :missing="missing.has(finding.id)"
            :can-proto="canProto"
            @select="select(finding)"
            @hover="(on) => hover(finding, on)"
            @ignore="(note, exception, done) => ignore(finding, note, exception, done)"
            @reopen="reopen(finding)"
            @proto="(done) => proto(finding, done)"
          />
        </ul>
      </section>
    </template>

    <UiEmpty v-else-if="current?.phase !== 'error'" icon="search" title="走查这一页">
      按这个页面所在空间的设计规范，查颜色、间距、字号、对比度和该用组件的地方。点一条问题，页面上会框出那个元素。
      <template #hint>页面里的文字会先遮盖敏感内容再发给 omem</template>
    </UiEmpty>
  </div>
</template>
