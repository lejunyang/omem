import { defineConfig, type DefaultTheme } from "vitepress";

// Published to GitHub Pages under /<repo>/; the workflow passes the base (DOCS_BASE), local dev serves at /.
const base = process.env.DOCS_BASE ?? "/";

const featureSidebar: DefaultTheme.SidebarItem[] = [
  {
    text: "开始",
    items: [
      { text: "omem 是什么", link: "/guide/what-is-omem" },
      { text: "安装与第一次使用", link: "/guide/getting-started" },
      { text: "命令行", link: "/guide/cli" },
    ],
  },
  {
    text: "飞书",
    collapsed: false,
    items: [
      { text: "概览与接入", link: "/features/lark" },
      { text: "机器人与卡片", link: "/features/lark-bot" },
      { text: "消息、文档与知识库", link: "/features/lark-capture" },
      { text: "会议", link: "/features/lark-meetings" },
      { text: "群里的协作", link: "/features/lark-groups" },
    ],
  },
  {
    text: "知识与记忆",
    collapsed: false,
    items: [
      { text: "材料与空间", link: "/features/sources" },
      { text: "问答：带依据的回答", link: "/features/ask" },
      { text: "Wiki：多份材料写成一页", link: "/features/wiki" },
      { text: "记忆", link: "/features/memory" },
      { text: "专题", link: "/features/topics" },
      { text: "工作线：本月在推进", link: "/features/work-lines" },
      { text: "事项", link: "/features/items" },
      { text: "工作近况与人物卡", link: "/features/work-state" },
      { text: "学习与进步", link: "/features/learning" },
    ],
  },
  {
    text: "Agent 与自动化",
    collapsed: false,
    items: [
      { text: "Agent 与技能", link: "/features/agents" },
      { text: "多 Agent 协作与会话", link: "/features/collaboration" },
      { text: "规则", link: "/features/rules" },
      { text: "数据", link: "/features/insights" },
      { text: "远程操作与录制技能", link: "/features/remote" },
    ],
  },
  {
    text: "编码",
    collapsed: false,
    items: [
      { text: "概览：云端编码", link: "/features/coding" },
      { text: "交办与评审", link: "/features/review" },
      { text: "工作分支与同步", link: "/features/git" },
      { text: "VS Code", link: "/features/ide" },
      { text: "引用与修改点", link: "/features/quotes" },
      { text: "界面设计协作", link: "/features/uidesign" },
      { text: "浏览器扩展：选择、录制与调试", link: "/features/chrome" },
    ],
  },
  {
    text: "插件",
    collapsed: false,
    items: [
      { text: "插件", link: "/features/plugins" },
      { text: "英语练习", link: "/features/english" },
      { text: "开发插件 →", link: "/features/plugin-dev" },
    ],
  },
  {
    text: "更多",
    collapsed: false,
    items: [
      { text: "多台设备与多人", link: "/features/devices" },
      { text: "设置参考 →", link: "/settings/" },
    ],
  },
];

const settingsSidebar: DefaultTheme.SidebarItem[] = [
  {
    text: "设置参考",
    items: [{ text: "总览：先看哪几项", link: "/settings/" }],
  },
  {
    text: "按类别",
    collapsed: false,
    items: [
      { text: "AI：后端与模型", link: "/settings/ai" },
      { text: "知识", link: "/settings/knowledge" },
      { text: "代你回复与通知", link: "/settings/reply" },
      { text: "渠道与分享", link: "/settings/channels" },
      { text: "推进工作与自检", link: "/settings/advance" },
      { text: "定时任务与时区", link: "/settings/schedules" },
      { text: "编码与评审", link: "/settings/coding" },
      { text: "成员与设备", link: "/settings/team" },
      { text: "安全", link: "/settings/security" },
      { text: "系统", link: "/settings/system" },
    ],
  },
  {
    text: "深度定制",
    collapsed: false,
    items: [
      { text: "Agent 档案与技能", link: "/settings/agents" },
      { text: "规则与判断方案", link: "/settings/rules" },
      { text: "事项流程与场景包", link: "/settings/flows" },
      { text: "回答方式与 Wiki 提纲", link: "/settings/output" },
    ],
  },
];

const developSidebar: DefaultTheme.SidebarItem[] = [
  {
    text: "开发插件",
    items: [
      { text: "总览与快速开始", link: "/features/plugin-dev" },
      { text: "清单字段", link: "/develop/manifest" },
      { text: "服务端接口与 ctx", link: "/develop/server-api" },
      { text: "扩展点逐个写法", link: "/develop/extensions" },
      { text: "回调、订阅与数据上报", link: "/develop/events" },
      { text: "页面、SDK 与插槽", link: "/develop/page" },
      { text: "调试、发布与信任", link: "/develop/publish" },
    ],
  },
  { text: "相关", items: [{ text: "插件功能页", link: "/features/plugins" }] },
];

export default defineConfig({
  lang: "zh-CN",
  title: "omem",
  description: "全面的个人助理，适合工作场景和复杂的个人事务：聊天、文档、会议和代码收在一处，回答带出处，记住约定、跟进事项，也能交办编码。",
  base,
  cleanUrls: true,
  lastUpdated: true,
  head: [["link", { rel: "icon", href: `${base}logo.svg` }]],
  themeConfig: {
    logo: { light: "/logo.svg", dark: "/logo-dark.svg" },
    nav: [
      { text: "开始使用", link: "/guide/getting-started" },
      {
        text: "功能",
        activeMatch: "^/(guide/what-is-omem|features/(?!plugin-dev))",
        items: [
          { text: "按任务找功能", link: "/guide/what-is-omem" },
          { text: "飞书", link: "/features/lark" },
          { text: "知识与记忆", link: "/features/sources" },
          { text: "Agent 与自动化", link: "/features/agents" },
          { text: "编码", link: "/features/coding" },
          { text: "插件", link: "/features/plugins" },
        ],
      },
      { text: "设置", link: "/settings/", activeMatch: "^/settings/" },
      { text: "开发插件", link: "/features/plugin-dev", activeMatch: "^/(develop/|features/plugin-dev)" },
      { text: "命令行", link: "/guide/cli" },
      { text: "GitHub", link: "https://github.com/lejunyang/omem" },
    ],
    // Three blocks, each with its own sidebar: what omem does (the default), what can be set, and writing plugins.
    sidebar: {
      "/settings/": settingsSidebar,
      "/develop/": developSidebar,
      "/features/plugin-dev": developSidebar,
      "/": featureSidebar,
    },
    socialLinks: [{ icon: "github", link: "https://github.com/lejunyang/omem" }],
    search: {
      provider: "local",
      options: {
        translations: {
          button: { buttonText: "搜索", buttonAriaLabel: "搜索" },
          modal: { noResultsText: "没有找到", resetButtonTitle: "清除", footer: { selectText: "打开", navigateText: "切换", closeText: "关闭" } },
        },
      },
    },
    outline: { label: "本页", level: [2, 3] },
    docFooter: { prev: "上一页", next: "下一页" },
    lastUpdated: { text: "更新于" },
    darkModeSwitchLabel: "外观",
    sidebarMenuLabel: "目录",
    returnToTopLabel: "回到顶部",
    footer: { message: "以 Apache-2.0 许可发布", copyright: "omem" },
  },
});
