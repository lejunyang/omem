<script setup lang="ts">
import { ref } from "vue";
import { normalizePageContext, type PageContextState } from "../shared/here/page-context";
import {
  confirmDialog,
  promptDialog,
  UiBadge,
  UiBrand,
  UiButton,
  UiButtonGroup,
  UiCheckbox,
  UiChips,
  UiCode,
  UiCountDot,
  UiDialogHost,
  UiDiff,
  UiDisclosure,
  UiDot,
  UiEmpty,
  UiInput,
  UiListRow,
  UiNotice,
  UiSegmented,
  UiSelect,
  UiSkeleton,
  UiTabs,
  UiTextarea
} from "../shared/ui";
import UiIcon from "../shared/ui/icons/UiIcon.vue";
import HereConsent from "../sidepanel/here/HereConsent.vue";
import HereRow from "../sidepanel/here/HereRow.vue";
import HereSheet from "../sidepanel/here/HereSheet.vue";
import type { PageStatus } from "../sidepanel/pages";
import SideNav from "../sidepanel/SideNav.vue";

// 组件一览（开发和截图用）。演示数据是虚构的：示例商城 · 退款改造。

const theme = ref(document.documentElement.dataset.theme === "dark" ? "dark" : "light");
function setTheme(value: string | number): void {
  document.documentElement.dataset.theme = String(value);
}

const text = ref("");
const filter = ref("");
const note = ref("");
const account = ref("b");
const space = ref("refund");
const tab = ref<number | null>(1);
const accounts = [
  { value: "b", label: "测试账号 B", hint: "代理商", group: "shop.example.test" },
  { value: "a", label: "测试账号 A", hint: "商家", group: "shop.example.test" },
  { value: "long", label: "平台运营（一个名字很长、会省略掉的档案）", hint: "运营", group: "shop.example.test" },
  { value: "off", label: "停用的档案", disabled: true, group: "console.example.test" }
];
const spaces = [
  { value: "refund", label: "退款改造" },
  { value: "personal", label: "个人" },
  { value: "orders", label: "订单中心" }
];
const manySpaces = Array.from({ length: 14 }, (_, index) => ({ value: `s${index}`, label: `项目 ${String.fromCharCode(65 + index)}` }));
const many = ref("s0");
const checked = ref(true);
const unchecked = ref(false);
const switchOn = ref(true);
const switchOff = ref(false);
const mode = ref("fixed");
const kind = ref("all");
const detailTab = ref("headers");
const dim = ref<string | null | string[]>("agent");
const toggles = ref<string | null | string[]>(["timeout"]);
const answer = ref("");

async function askConfirm(): Promise<void> {
  answer.value = (await confirmDialog("删除这个观察任务？", { message: "“出现状态是失败的行就叫我”和它起草的规则会一起删掉，删了不能恢复。", okText: "删除", danger: true })) ? "点了删除" : "取消了";
}
async function askPrompt(): Promise<void> {
  const value = await promptDialog("给这次录制起个名字", { value: "导出本周的退款明细", okText: "保存" });
  answer.value = value === null ? "取消了" : `填了「${value}」`;
}

const pickModes = [
  { value: "element", label: "元素", icon: "select" as const },
  { value: "region", label: "区域", icon: "region" as const },
  { value: "viewport", label: "可视区", icon: "viewport" as const },
  { value: "page", label: "整页", icon: "fullpage" as const }
];

// 侧边栏六页导航的演示：以后六页都做出来时的样子（现在只有「选择」「录制」两页是真的）
const sixPages = [
  { id: "pick", title: "选择", icon: "select" as const },
  { id: "record", title: "录制", icon: "record" as const },
  { id: "diag", title: "诊断", icon: "diag" as const },
  { id: "act", title: "操作", icon: "hand" as const },
  { id: "watch", title: "观察", icon: "watch" as const },
  { id: "mock", title: "Mock", icon: "mock" as const }
];
const sixStatuses: Record<string, PageStatus> = { pick: { count: 3, tone: "muted" }, diag: { count: 12, tone: "danger" }, act: { count: 1, tone: "warn" }, watch: { dot: "accent" }, mock: { dot: "ok" } };
const liveStatuses: Record<string, PageStatus> = { ...sixStatuses, record: { live: true } };
const navCurrent = ref("pick");
const twoPages = sixPages.slice(0, 2);

const result = normalizePageContext({
  groups: [
    { id: "url-sources", total: 2, items: [
      { type: "source", id: "s-1", title: "退款列表的错位，窄屏下按钮挤成两行", kind: "image", spaceId: "refund", updatedAt: "2026-11-27T02:00:00Z" },
      { type: "source", id: "s-2", title: "退款管理页 · 字段说明", kind: "web", spaceId: "refund", updatedAt: "2026-11-20T02:00:00Z" }
    ] },
    { id: "site-sources", total: 2, items: [
      { type: "source", id: "s-3", title: "商户权限设置页 · 单笔上限和审批人的关系，以及代理商账号看到的差别", kind: "web", spaceId: "refund", updatedAt: "2026-11-18T02:00:00Z" },
      { type: "source", id: "s-4", title: "批量通过以后抽屉白屏", kind: "note", spaceId: "refund", updatedAt: "2026-11-17T02:00:00Z" }
    ] },
    { id: "wiki", total: 1, items: [{ type: "page", id: "refund/approval", slug: "approval", title: "退款审批流程", spaceId: "refund" }] },
    { id: "related", total: 1, items: [{ type: "memory", id: "m-1", title: "代理商账号只能看自己名下商户的退款", spaceId: "refund", snippet: "记忆 · 退款改造" }] },
    { id: "skills", total: 2, items: [
      { type: "skill", name: "批准小额退款", description: "固定步骤 · 7 步" },
      { type: "skill", name: "导出本周退款明细", description: "助手按说明做" }
    ] }
  ]
});
const ready: PageContextState = { tabId: 1, url: "shop.example.test/admin/refunds?status=pending&page=2", title: "退款管理", status: "ready", result };
const waiting: PageContextState = { tabId: 1, url: "shop.example.test/admin/refunds", title: "退款管理", status: "waiting" };
const none: PageContextState = { tabId: 2, url: "console.example.test/billing", title: "账单", status: "ready", result: { groups: [] } };
const notWeb: PageContextState = { tabId: 3, url: "chrome://extensions", title: "扩展程序", status: "skipped", skip: "not-web" };
const sheetOpen = ref(true);
const webUrl = (hash: string) => `https://omem.example.test/#${hash}`;
const diff = [
  { kind: "same" as const, text: '{ "list": [' },
  { kind: "same" as const, text: '  { "id": "r-88129", "status": "done" },' },
  { kind: "same" as const, text: '  { "id": "r-88130", "status": "done" },' },
  { kind: "del" as const, text: '  { "id": "r-88131", "status": "pending" }' },
  { kind: "add" as const, text: '  { "id": "r-88131", "status": "failed", "failReason": "余额不足" }' },
  { kind: "same" as const, text: "]," },
  { kind: "same" as const, text: '"total": 3 }' }
];
const json = '{\n  "list": [{ "id": "r-88131", "amount": 128.5, "urgent": true, "note": null }],\n  "total": 3\n}';
</script>

<template>
  <div class="gallery">
    <header class="gallery-head">
      <UiBrand class="side-brand" :size="22" />
      <div class="ui-grow">
        <h1>扩展的组件</h1>
        <p class="ui-muted">和 omem 网页同一套 token；扩展默认用 30px 一档，紧凑处 26 / 22px。演示数据是虚构的。</p>
      </div>
      <UiSegmented
        v-model="theme"
        :options="[
          { value: 'light', label: '浅色' },
          { value: 'dark', label: '深色' }
        ]"
        aria-label="深浅色"
        @change="setTheme"
      />
    </header>

    <div class="gallery-grid">
      <section class="gallery-box">
        <h2>按钮 <small>UiButton · UiButtonGroup</small></h2>
        <div class="gallery-row"><UiButton variant="primary">问 omem</UiButton><UiButton variant="accent">在这个标签页试试</UiButton><UiButton>存为材料</UiButton><UiButton variant="ghost">取消</UiButton></div>
        <div class="gallery-row"><UiButton variant="danger">停下</UiButton><UiButton variant="danger-fill">删除</UiButton><UiButton disabled>没连上</UiButton><UiButton busy>发送中</UiButton><UiButton variant="ok" icon="check">已放行</UiButton></div>
        <div class="gallery-row">
          <UiButton size="sm">sm 26</UiButton><UiButton size="xs">xs 22</UiButton><UiButton icon="gear" label="设置" /><UiButton size="sm" icon="copy" label="复制" /><UiButton size="xs" variant="ghost" icon="x" label="关闭" /><button class="ui-link" type="button">文字链接</button>
        </div>
        <UiButtonGroup :items="pickModes" aria-label="在页面上选" block />
        <UiButtonGroup :items="pickModes" aria-label="在页面上选（一行）" layout="row" />
      </section>

      <section class="gallery-box">
        <h2>输入 <small>UiInput · UiTextarea</small></h2>
        <UiInput v-model="filter" icon="search" kbd="/" placeholder="筛选接口，例如 /api/refunds method:POST" aria-label="筛选" />
        <label class="ui-field"><span class="ui-field-label">条件</span><UiInput v-model="text" placeholder="出现状态是“失败”的行就叫我" /><span class="ui-hint">一句话，助手判断是否命中</span></label>
        <div class="gallery-row"><UiInput model-value="*.example.test" size="sm" mono aria-label="站点" /><UiInput model-value="20" size="sm" style="width: 80px" aria-label="间隔" /><span class="ui-muted">分钟</span></div>
        <UiTextarea v-model="note" :rows="2" placeholder="说说你刚才在做什么" aria-label="说明" />
      </section>

      <section class="gallery-box">
        <h2>下拉 <small>UiSelect</small></h2>
        <UiSelect v-model="account" :options="accounts" aria-label="登录态档案" />
        <div class="gallery-row">
          <UiSelect v-model="tab" size="sm" icon="globe" :options="[{ value: 1, label: '退款管理 · 示例商城后台', hint: '当前' }, { value: 2, label: '商户列表' }]" aria-label="录哪个标签页" />
          <span class="ui-muted gallery-nowrap">发到<UiSelect v-model="space" variant="inline" size="sm" :options="spaces" aria-label="发到哪个空间" /></span>
        </div>
        <UiSelect v-model="many" :options="manySpaces" aria-label="空间（选项多时带筛选）" />
        <UiSelect :model-value="null" :options="[]" aria-label="没有选项" empty-text="没有可以录的网页" />
      </section>

      <section class="gallery-box">
        <h2>开关和勾选 <small>UiCheckbox</small></h2>
        <div class="gallery-row gallery-gap">
          <UiCheckbox v-model="checked">带上截图</UiCheckbox><UiCheckbox v-model="unchecked">只记 console.error</UiCheckbox><UiCheckbox :model-value="false" mixed>部分</UiCheckbox><UiCheckbox :model-value="false" disabled>不可用</UiCheckbox>
        </div>
        <div class="gallery-row gallery-gap"><UiCheckbox v-model="switchOn" switch>Mock</UiCheckbox><UiCheckbox v-model="switchOff" switch>CDP 增强</UiCheckbox><UiCheckbox :model-value="false" switch disabled>需要 CDP</UiCheckbox></div>
      </section>

      <section class="gallery-box">
        <h2>分段、页签、胶囊 <small>UiSegmented · UiTabs · UiChips</small></h2>
        <UiSegmented
          v-model="mode"
          :options="[
            { value: 'fixed', label: '固定返回' },
            { value: 'patch', label: '透传后改' },
            { value: 'script', label: '脚本' }
          ]"
          aria-label="变体的做法"
        />
        <UiSegmented
          v-model="kind"
          size="xs"
          block
          :options="[
            { value: 'all', label: '全部 12' },
            { value: 'error', label: '报错 4' },
            { value: 'req', label: '请求 3' },
            { value: 'console', label: 'console 5' }
          ]"
          aria-label="诊断的种类"
        />
        <UiTabs
          v-model="detailTab"
          :tabs="[
            { value: 'headers', label: 'Headers' },
            { value: 'payload', label: 'Payload' },
            { value: 'response', label: 'Response' },
            { value: 'mock', label: 'Mock', count: 2 }
          ]"
          aria-label="请求详情"
        />
        <UiChips
          v-model="dim"
          mode="single"
          :options="[
            { value: 'merchant', label: '商家' },
            { value: 'agent', label: '代理商' },
            { value: 'ops', label: '平台运营' }
          ]"
          aria-label="账号类型"
        />
        <UiChips
          v-model="toggles"
          mode="multi"
          :options="[
            { value: 'save', label: '保存失败' },
            { value: 'timeout', label: '列表超时' }
          ]"
          aria-label="开关"
        />
      </section>

      <section class="gallery-box">
        <h2>标志 <small>UiBrand</small></h2>
        <div class="gallery-row gallery-wrap" data-testid="gallery-brand">
          <UiBrand :size="16" /><UiBrand :size="20" /><UiBrand :size="22" /><UiBrand :size="26" /><UiBrand :size="28" /><UiBrand :size="48" label="omem" />
        </div>
      </section>

      <section class="gallery-box">
        <h2>角标和状态点 <small>UiBadge · UiCountDot · UiDot</small></h2>
        <div class="gallery-row gallery-wrap">
          <UiBadge>默认</UiBadge><UiBadge tone="ok">已放行</UiBadge><UiBadge tone="warn">等你批准</UiBadge><UiBadge tone="danger">12 条报错</UiBadge><UiBadge tone="accent">命中</UiBadge><UiBadge tone="outline">只读</UiBadge><UiBadge tone="dashed">等 T2</UiBadge>
        </div>
        <div class="gallery-row gallery-wrap">
          <UiCountDot :count="3" /><UiCountDot :count="3" tone="muted" /><UiCountDot :count="12" tone="danger" /><UiCountDot :count="1" tone="warn" /><UiCountDot :count="120" tone="accent" />
          <UiDot /><UiDot tone="ok" /><UiDot tone="warn" /><UiDot tone="danger" /><UiDot tone="accent" /><UiDot tone="ring" /><UiDot tone="live" label="录制中" />
        </div>
        <div class="gallery-row gallery-wrap">
          <span class="ui-method">GET</span><span class="ui-method is-write">POST</span><span class="ui-method is-write">PUT</span><span class="ui-method is-delete">DELETE</span><span class="ui-status is-ok">200</span><span class="ui-status is-bad">500</span><kbd>Alt</kbd>
        </div>
      </section>

      <section class="gallery-box">
        <h2>提示条 <small>UiNotice</small></h2>
        <UiNotice :live="false">没有 CDP 时，Mock 只改 fetch 和 XHR。</UiNotice>
        <UiNotice tone="accent" :live="false">这一页带着项目自己的 Mock。</UiNotice>
        <UiNotice tone="warn" :live="false">
          console.example.test 没授权，只能记到之后的报错。
          <template #actions><UiButton size="xs">授权这个站点</UiButton></template>
        </UiNotice>
        <UiNotice tone="danger" :live="false">发送失败：omem 拒绝了令牌，重新登录一次。</UiNotice>
        <UiNotice tone="ok" :live="false">已保存为材料。</UiNotice>
        <div><span class="ui-toast">已复制链接 <button class="ui-link" type="button">撤销</button></span></div>
      </section>

      <section class="gallery-box">
        <h2>可折叠的明细 <small>UiDisclosure</small></h2>
        <p class="ui-muted">一句常驻的话下面收着明细，点开再看；连接表单上“会发给 omem 什么”用的就是它。</p>
        <UiDisclosure summary="具体会发什么">
          <ul class="gallery-list"><li>每个标签页的主机名和路径：查有没有 Mock 集。</li><li>同意过的站点上的页面地址：查「这一页」。</li></ul>
        </UiDisclosure>
      </section>

      <section class="gallery-box">
        <h2>对话框 <small>confirmDialog · promptDialog</small></h2>
        <p class="ui-muted">代替 window.confirm / prompt：Esc 和点遮罩是取消，关上后焦点回到点开它的按钮。</p>
        <div class="gallery-row"><UiButton variant="danger" data-testid="gallery-confirm" @click="askConfirm">删除…</UiButton><UiButton data-testid="gallery-prompt" @click="askPrompt">改名…</UiButton></div>
        <p class="ui-muted" role="status" data-testid="gallery-answer">{{ answer || "还没点" }}</p>
      </section>

      <section class="gallery-box">
        <h2>空状态和骨架 <small>UiEmpty · UiSkeleton</small></h2>
        <UiEmpty icon="watch" title="还没有观察的内容">
          说清现状，再给一个能点的动作。
          <template #actions><UiButton size="sm" variant="primary">去选一块</UiButton></template>
        </UiEmpty>
        <UiSkeleton kind="row" :count="2" />
        <UiSkeleton :count="2" width="60%" />
      </section>

      <section class="gallery-box">
        <h2>列表行 <small>UiListRow</small></h2>
        <div>
          <UiListRow title="/api/refunds" sub="5 个变体 · 当前 多条" active clickable>
            <template #lead><span class="ui-method">GET</span></template>
            <template #end><UiDot tone="ok" /></template>
          </UiListRow>
          <UiListRow title="/api/merchants/:merchantId/settlement-accounts/:accountId/verification" sub="2 个变体 · 透传" clickable>
            <template #lead><span class="ui-method is-write">POST</span></template>
            <template #end><UiButton size="xs" variant="ghost" icon="more" label="更多" /></template>
          </UiListRow>
          <UiListRow title="给商户开通退款权限，并把单笔上限从五千改成两万，顺便确认一下审批人" sub="昨天 · 14 步" clamp>
            <template #lead><UiIcon name="film" /></template>
            <template #end><UiBadge tone="ok" size="sm">已整理成技能</UiBadge></template>
          </UiListRow>
        </div>
      </section>

      <section class="gallery-box">
        <h2>代码和 JSON <small>UiCode</small></h2>
        <UiCode :code="json" lang="json" label="响应体" />
        <UiCode code="  return items.reduce((sum, it) =>&#10;    sum + it.refund.refundAmount, 0);" lines :start="87" :mark="[88]" label="出错处" />
        <div class="ui-mono-line"><span>shop.example.test/admin/merchants/m-20931/settlement?tab=history&amp;from=2026-10-01</span><UiButton size="xs" variant="ghost" icon="copy" label="复制" /></div>
      </section>

      <section class="gallery-box">
        <h2>差异块 <small>UiDiff</small></h2>
        <UiDiff :lines="diff">
          <template #head><span class="ui-method">GET</span><span class="ui-grow ui-ellipsis">/api/refunds · 多条（含一条失败）</span></template>
        </UiDiff>
      </section>
    </div>

    <h2 class="gallery-section">侧边栏的导航和「这一页」</h2>
    <p class="ui-muted">六格导航是以后六页都做出来时的样子；现在只有「选择」「录制」两页，按六格的宽度靠左排（右边一列）。</p>
    <div class="gallery-sides">
      <div v-for="width in [320, 400]" :key="width" class="gallery-side" :style="{ width: `${width}px` }" :data-shot="`nav-six-${width}`">
        <HereRow :state="ready" :open="false" />
        <SideNav :pages="sixPages" :current="navCurrent" :statuses="width === 400 ? liveStatuses : sixStatuses" @choose="navCurrent = $event" />
      </div>
      <div class="gallery-side" style="width: 320px" data-shot="nav-two-320">
        <HereRow :state="waiting" :open="false" />
        <SideNav :pages="twoPages" current="pick" :statuses="{ pick: { count: 3, tone: 'muted' }, record: { live: true } }" />
        <HereRow :state="none" :open="false" />
        <HereRow :state="notWeb" :open="false" />
      </div>
      <div class="gallery-side" style="width: 320px" data-shot="here-consent-320">
        <HereConsent site="shop.example.test" />
        <SideNav :pages="twoPages" current="pick" :statuses="{}" />
      </div>
    </div>
    <div class="gallery-sides">
      <div v-for="width in [320, 400]" :key="width" class="gallery-side gallery-sheet" :style="{ width: `${width}px` }" :data-shot="`here-${width}`">
        <HereRow :state="ready" :open="sheetOpen" @toggle="sheetOpen = !sheetOpen" />
        <SideNav :pages="twoPages" current="pick" :statuses="{ pick: { count: 3, tone: 'muted' } }" />
        <div class="side-pages gallery-page">
          <div class="side-scroll"><UiButtonGroup :items="pickModes" aria-label="在页面上选" block /><UiSkeleton kind="row" :count="3" /></div>
          <HereSheet :open="sheetOpen" :result="result" :web-url="webUrl" @close="sheetOpen = false" />
        </div>
      </div>
    </div>
    <UiDialogHost />
  </div>
</template>

<style>
body {
  overflow: auto;
}
.gallery {
  padding: 20px;
}
.gallery-head {
  display: flex;
  gap: 12px;
  align-items: center;
  margin-bottom: 16px;
}
.gallery-head h1 {
  font-size: 20px;
  font-weight: 650;
}
.gallery-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
  gap: 12px;
  align-items: start;
}
.gallery-box {
  display: grid;
  gap: 10px;
  min-width: 0;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--panel);
}
.gallery-box > h2 {
  display: flex;
  gap: 8px;
  align-items: baseline;
  font-size: 13px;
  font-weight: 650;
}
.gallery-box > h2 small {
  color: var(--muted);
  font-family: var(--mono);
  font-size: 11.5px;
  font-weight: 400;
}
.gallery-list {
  margin: 0;
  padding-left: 16px;
  color: var(--ink-2);
  font-size: 12.5px;
}
.gallery-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  min-width: 0;
}
.gallery-row > .ui-select:not(.is-inline) {
  flex: 1;
}
.gallery-gap {
  gap: 14px;
}
.gallery-nowrap {
  display: inline-flex;
  align-items: center;
  white-space: nowrap;
}
.gallery-section {
  margin: 24px 0 4px;
  font-size: 15px;
}
.gallery-sides {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  align-items: flex-start;
  margin-top: 12px;
}
.gallery-side {
  display: grid;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--bg);
}
.gallery-sheet {
  grid-template-rows: auto auto 520px;
}
.gallery-page {
  overflow: hidden;
}
</style>
