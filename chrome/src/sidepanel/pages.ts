import type { Component } from "vue";
import PickPanel from "./PickPanel.vue";
import RecordPanel from "./RecordPanel.vue";

// 侧边栏里的各页。壳（SidepanelApp.vue）只管连接条、演示横幅、导航和放页面的位置，页面自己管自己的内容。
// 加一页：写一个组件（props 收 omem 和 demo，需要角标就 emit("status", …)），在下面加一个条目。
// 页面 id 会存进 chrome.storage.local（上次停在哪一页）、也会出现在打开侧边栏的消息里（omem-side:open 的 view），
// 改 id 等于让旧的记录失效（读到不认识的 id 时用第一页，不会出错）。

/** 页面报给壳的状态：导航上的角标和状态点。 */
export interface PageStatus {
  /** 数量角标（例如记下了几条）；0 或不带时不显示 */
  count?: number;
  /** 正在进行中（例如正在录制）：导航上显示一个跳动的红点 */
  live?: boolean;
}

export interface SidepanelPage {
  id: string;
  /** 导航上的名字，两三个字 */
  title: string;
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
    hint: "在页面上选元素、框区域或截图，记下的内容在这里引用、补充说明，发给 omem",
    component: PickPanel,
    // 记下的条数要一直显示在导航上，输入框里写了一半的也不能因为切页丢掉
    persistent: true
  },
  {
    id: "record",
    title: "录制",
    hint: "把你在网页上的操作、请求和截图录下来，交给 omem 整理成技能",
    component: RecordPanel,
    // 录制的计时和导航上的红点靠它一直挂着
    persistent: true,
    preferWhenLive: true,
    liveLabel: "录制中"
  }
];

export const SIDEPANEL_PAGE_IDS = SIDEPANEL_PAGES.map((page) => page.id);
