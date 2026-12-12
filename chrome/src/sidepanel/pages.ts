import type { Component } from "vue";
import type { IconName } from "../shared/ui/icons/icons";
import ActPanel from "./act/ActPanel.vue";
import DiagnosticPanel from "./diagnostics/DiagnosticPanel.vue";
import MockPanel from "./mock/MockPanel.vue";
import PickPanel from "./pick/PickPanel.vue";
import RecordPanel from "./recording/RecordPanel.vue";
import TabsPanel from "./tabs/TabsPanel.vue";
import WatchPanel from "./watch/WatchPanel.vue";

// 侧边栏里的各页。壳（SidepanelApp.vue）只管连接行、横幅、「这一页」、导航和放页面的位置，页面自己管自己的内容。
// 加一页：写一个组件（props 收 omem 和 demo，需要角标就 emit("status", …)），在下面加一个条目（带图标）。
// 导航是等分的格子（设计说明 3.2 方案 A）：六格起，现在七页（第七格「标签页」，320 宽每格约 45px，三个字还放得下）；八页以上要换做法。
// 不要为还没做的页放占位：点不开的格子比没有更糟。
// 页面 id 会存进 chrome.storage.local（上次停在哪一页）、也会出现在打开侧边栏的消息里（omem-side:open 的 view），
// 改 id 等于让旧的记录失效（读到不认识的 id 时用第一页，不会出错）。

/** 页面报给壳的状态：导航上的角标和状态点。 */
export interface PageStatus {
  /** 数量角标（例如记下了几条）；0 或不带时不显示 */
  count?: number;
  /** 数量角标的颜色：muted 灰（只是个数）、danger 红（报错）、warn 暖色（等你处理）；默认 muted */
  tone?: "muted" | "danger" | "warn" | "accent";
  /** 正在进行中（例如正在录制）：导航上显示一个跳动的红点 */
  live?: boolean;
  /** 没有数、只想提个醒（有变化、开着）：一个小圆点 */
  dot?: "accent" | "ok";
}

export interface SidepanelPage {
  id: string;
  /** 导航上的名字，两三个字 */
  title: string;
  /** 导航上的图标（shared/ui/icons/icons.ts） */
  icon: IconName;
  /** 鼠标悬停时的说明 */
  hint: string;
  component: Component;
  /**
   * 一直挂着（v-show），切走时不卸载：页面里有计时、正在进行的事，或者角标要一直报。
   * 不设的页面第一次打开时才创建，之后切走保留（KeepAlive）。
   */
  persistent?: boolean;
  /** live 时打开侧边栏优先显示这一页（除非打开时明确要了别的页） */
  preferWhenLive?: boolean;
  /** live 状态点的读屏文字 */
  liveLabel?: string;
}

export const SIDEPANEL_PAGES: SidepanelPage[] = [
  {
    id: "pick",
    title: "选择",
    icon: "select",
    hint: "在页面上选元素、框区域或截图，记下的内容在这里引用、补充说明，发给 omem",
    component: PickPanel,
    // 记下的条数要一直显示在导航上，输入框里写了一半的也不能因为切页丢掉
    persistent: true
  },
  {
    id: "record",
    title: "录制",
    icon: "record",
    hint: "把你在网页上的操作、请求和截图录下来，交给 omem 整理成技能",
    component: RecordPanel,
    // 录制的计时和导航上的红点靠它一直挂着
    persistent: true,
    preferWhenLive: true,
    liveLabel: "录制中"
  },
  {
    id: "diagnostic",
    title: "诊断",
    icon: "diag",
    hint: "这一页攒下的报错和失败的请求，写一句话交给 omem",
    component: DiagnosticPanel,
    // 导航上的报错数要跟着当前标签页一直更新
    persistent: true
  },
  // 顺序：选择、录制、诊断、操作、观察、Mock（设计说明 3.2 的六格）
  {
    id: "act",
    title: "操作",
    icon: "hand",
    hint: "助手在这台浏览器里做的事：做到第几步、等你批准的写请求、要你登录的页面，随时暂停或停下",
    component: ActPanel,
    // 等批准的数和“助手在操作”的点要一直报；壳的横幅用同一份状态（use-bridge.ts）
    persistent: true
  },
  {
    id: "watch",
    title: "观察",
    icon: "watch",
    hint: "观察页面上的一块：扩展按间隔看，变了交给 omem 判断要不要通知你",
    component: WatchPanel,
    // 导航角标（要处理的数、这一页上有没有）要一直报；页面上的标记也靠它连着后台（侧边栏开着才画）
    persistent: true
  },
  {
    id: "mock",
    title: "Mock",
    icon: "mock",
    hint: "这个标签页的 Mock：切场景、维度和开关，看命中了哪些接口，跟助手说要什么数据",
    component: MockPanel,
    // 开着时导航上的绿点要跟着当前标签页一直更新；页面看得见时才采样（见 MockPanel.vue）
    persistent: true
  },
  // 第七格（方案第十节）：整理标签页。id 是 tabs：后台收到助手的提议时用 omem-side:open { view: "tabs" } 把开着的侧边栏切过来
  {
    id: "tabs",
    title: "标签页",
    icon: "tabs",
    hint: "整理开着的标签页：分组、关掉重复的、收起很久没看的；先出方案，你点「应用」才会动",
    component: TabsPanel,
    // 导航角标是待处理的方案（助手在对话里提的），要一直报；清单等这一页第一次看得见时才取
    persistent: true
  }
];

export const SIDEPANEL_PAGE_IDS = SIDEPANEL_PAGES.map((page) => page.id);
