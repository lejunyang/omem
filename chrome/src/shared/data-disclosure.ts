// 连接 omem 的表单上那块“会发给 omem 什么”（Chrome 应用商店要求在扩展界面里说明收集什么并取得同意；
// 管理页 options/ConnectionDisclosure.vue 显示，点「连接并登录」/「添加」即视为同意，不另存同意记录）。
// 每一条都对着代码核过，注释里写着出处：改了这些地方（多发了什么、换了触发时机）要同步改这里和文档站的隐私政策页。

/**
 * 隐私政策页：文档站（site/，VitePress，发布到 GitHub Pages 的 /<仓库名>/ 下，仓库 README 里的文档站地址）的 chrome-privacy 页。
 * cleanUrls 打开着，所以不带 .html。
 */
export const PRIVACY_POLICY_URL = "https://lejunyang.github.io/omem/chrome-privacy";

export interface DisclosureItem {
  /** 加粗的那几个字：功能名 */
  title: string;
  text: string;
}

export interface DisclosureGroup {
  id: "auto" | "on-click" | "local";
  title: string;
  items: DisclosureItem[];
}

/** 常驻的一句概括（明细收着时也看得到） */
export const DISCLOSURE_SUMMARY =
  "连上以后，扩展会自动把你打开的网页的站点和路径、你同意过的站点上的页面地址发给这台 omem；选中的内容、录制、报错这些要你点了才发；令牌和登录态只留在这台浏览器里。";

export const DISCLOSURE_GROUPS: DisclosureGroup[] = [
  {
    id: "auto",
    title: "连上后会自动发给这台 omem 的",
    items: [
      // sidepanel/use-omem.ts check()：/api/me、/api/spaces；sidepanel/use-demo.ts 每 15 秒 GET /api/demos；
      // shared/mock/mock-connection.ts 侧边栏或 DevTools 面板开着时订阅 /api/events
      { title: "连接状态", text: "确认你的账号、能用的空间、有没有进行中的演示；侧边栏或 DevTools 面板开着时保持一条事件订阅。这些请求不带网页内容。" },
      // background/mock/mock-tab-service.ts install：tabs.onActivated / onUpdated(loading、url) → load() → mock-sync-service.ts list()
      // GET /api/mocks?site=<主机名>&path=<路径>；侧边栏 Mock 页开着时 MockPanel.vue 的 "site" → location() GET /api/browser/site?url=<来源+路径>
      { title: "Mock", text: "每个 http(s) 标签页加载或切换时，发这一页的主机名和路径，查有没有对应的 Mock 集；侧边栏的 Mock 页开着时，再发这一页的地址（不带查询参数）问它属于哪个项目。" },
      // background/context-service.ts refresh() → POST /api/browser/context { url, title, heading }；同意见 shared/here/here-settings.ts
      { title: "这一页", text: "只在你同意过的站点上：侧边栏开着时（或打开了“侧边栏关着也查”），在一页停留 3 秒后发这一页的地址（去掉追踪参数、遮住密钥参数）和标题；有这个站点的权限时带上页面的第一个大标题。" },
      // background/watch/watch-service.ts + watch-omem.ts：GET /api/browser/watches 对账，/checked、/changed 上报 { url, oldText, newText }
      { title: "观察", text: "你建的观察任务按设定的间隔检查，把检查结果、变化前后的文字和页面地址发过去，并定时核对任务清单。" },
      // background/bridge/bridge-service.ts：站点名单和标签页授权都没开时不连；bridge-client.ts hello { browserId, name, version, sites } 和 poll { presence }；
      // bridge-gate.ts judge { method, url, 遮盖后的 body, page { url, title } }；任务结果经 /result 交回
      { title: "助手通道", text: "在你把站点加进“允许助手使用的站点”，或打开“允许助手查看全部标签页”以后：报上这台浏览器的名字、扩展版本、站点名单和你在不在电脑前，等助手的任务；任务里读到的页面内容和执行结果、要在名单站点上发的写请求（方法、地址、遮住密钥的请求体、所在页面的地址和标题）会发过去，写请求由 omem 判断能不能发。" }
    ]
  },
  {
    id: "on-click",
    title: "你点了才发的",
    items: [
      // background/tabs/tab-tidy-assistant.ts askTabPlan → POST /api/browser/tabs/plan；
      // background/tabs/tab-tidy-service.ts execute(tabs-overview) → 通道清单结果
      { title: "整理标签页", text: "点「让助手整理」时，或打开「允许助手查看全部标签页」后助手调用时，发送全部普通标签页的标题、遮盖后的地址（可改成只发站点）和分组、闲置状态。不发无痕窗口、页面内容或收起来的完整地址。" },
      // sidepanel/pick/use-clip-send.ts → use-omem.ts send() POST /api/clips（shared/pick/pick-clip.ts 定内容）
      { title: "选择", text: "点发送时，选中的元素的内容和样式、截图和你写的话。" },
      // sidepanel/recording/use-recording.ts → use-omem.ts recordingDestination.send() POST /api/remote/recordings/import
      { title: "录制", text: "录完交给 omem 时，操作步骤、请求和响应（遮住密钥）、每一步的截图。" },
      // sidepanel/diagnostics/DiagnosticPanel.vue → POST /api/clips
      { title: "诊断", text: "点「问 omem」「存为材料」或「记进演示」时，发送保留的报错和网络请求。可附上遮盖常见凭据后的请求头、响应头、正文和可视区截图。" },
      // sidepanel/use-omem.ts startDemo / stopDemo：POST /api/demos、/api/demos/<id>/stop
      { title: "演示", text: "开始和结束演示；演示进行中你选的内容和录制。" },
      // background/mock/mock-sync-service.ts create / update / remove / revert / decide / assist
      { title: "Mock", text: "保存、发布、删除 Mock 集；和助手说话时，你的话、页面地址和标题、采到的请求样本（遮住密钥）、页面上的脚本地址。" },
      // background/watch/watch-omem.ts register：{ url, label, locator, condition, intervalMinutes, baselineText }
      { title: "观察", text: "点「观察这里」时登记的地址、那一块在页面上的位置、你写的条件和当时的文字。" },
      // shared/omem-client.ts /api/auth/cli/start、poll；background/bridge/bridge-service.ts POST /api/asks/<id>/answer
      { title: "登录和批准", text: "连接时的登录确认；在扩展里批准或拒绝助手的写请求。" }
    ]
  },
  {
    id: "local",
    title: "只留在这台浏览器里的",
    items: [
      // shared/connections.ts：omem.connections 只在 chrome.storage.local
      { title: "连接和令牌", text: "omem 的地址和令牌只存在扩展里。" },
      // background/user-state/user-state-service.ts、shared/user-state/user-state-profiles.ts；Mock 集里的 loginProfile 只是名字（shared/mock/mock-set.ts）
      { title: "登录态档案", text: "存下的 Cookie 和网页存储快照不发给 omem；Mock 集里只记档案的名字。" },
      // panel/：请求列表、筛选方案 omem.filterPresets、资源搜索
      { title: "DevTools 面板", text: "网络页记下的请求、筛选方案和资源搜索的结果。" },
      // IndexedDB omem-pick / omem-record / omem-mock 的 samples、diagnostic 缓冲、local- 开头的本地 Mock 集
      { title: "还没发出的", text: "「选择」的记录、录制的数据、诊断记录的请求、响应和报错、Mock 采到的样本和本地 Mock 集，在你点发送之前都只在这里。" },
      { title: "设置", text: "各项开关、站点名单和「这一页」同意过的站点。" }
    ]
  }
];
