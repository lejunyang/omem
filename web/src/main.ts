import { createApp } from "vue";
import { createRouter, createWebHashHistory, type RouteRecordRaw } from "vue-router";
import App from "./App.vue";
import { setNavigation } from "./api";
import { preloadWhenIdle, view } from "./preload";
import { moduleRoutes } from "./modules";
import { moduleOn } from "./lib/caps";
import { compositionGuard } from "./lib/composition";
import { state, toast } from "./store";
import "./styles.css";

const routes: RouteRecordRaw[] = [
  view("/quality", () => import("./modules/sources/views/Quality.vue")),
  view("/insights", () => import("./modules/insights/views/Insights.vue")),
  // The start page: the work lines, by time and by stage (views/Work.vue); a line's or work item's own page.
  view("/", () => import("./modules/work/views/Work.vue")),
  view("/work/:id", () => import("./modules/work/views/WorkDetail.vue"), "/work"),
  view("/ask/:id?", () => import("./modules/chat/views/Ask.vue"), "/ask"),
  view("/ui/:id", () => import("./modules/asks/views/UiItem.vue"), "/ui"),
  view("/graph/:space?", () => import("./modules/wiki/views/Graph.vue"), "/graph"),
  view("/wiki/:space?/:slug(.*)*", () => import("./modules/wiki/views/Wiki.vue"), "/wiki"),
  // An item's flow is a tab of its page under 工作 (the owner's); members keep the flow page itself.
  {
    ...view("/items/:id/flow", () => import("./modules/flows/views/ItemFlowPage.vue"), "/items"),
    // Where in the flow to land (`?stage=`, `?trial=`… from the progress view) goes along.
    beforeEnter: (to) => (!state.me || state.me.role === "owner" ? { path: `/work/${String(to.params.id)}`, query: { ...to.query, tab: "flow" }, hash: to.hash } : true),
  } as RouteRecordRaw,
  view("/items/:id?", () => import("./modules/items/views/Items.vue"), "/items"),
  // 编码: 交办 (delegations and branch reviews), 方案 and 需求, one tab each (components/CodeTabs.vue).
  view("/code/designs/:id?", () => import("./modules/designs/views/Designs.vue"), "/code/designs"),
  view("/code/reqs/:id?", () => import("./modules/coding/views/Requirements.vue"), "/code/reqs"),
  view("/code/:id?", () => import("./modules/coding/views/Code.vue"), "/code"),
  // Their old addresses, in notifications, Feishu cards and links kept from before. A requirement opened
  // with one of its delegations (`?work=`) is that delegation now.
  { path: "/designs", redirect: (to) => ({ path: "/code/designs", query: to.query }) },
  { path: "/design/:id", redirect: (to) => ({ path: `/code/designs/${String(to.params.id)}`, query: to.query }) },
  {
    path: "/reqs/:id?",
    redirect: (to) => (typeof to.query.work === "string"
      ? { path: `/code/${to.query.work}`, query: typeof to.query.tab === "string" ? { tab: to.query.tab } : {} }
      : { path: `/code/reqs${to.params.id ? `/${String(to.params.id)}` : ""}`, query: to.query }),
  },
  ...moduleRoutes,
  view("/memory", () => import("./modules/memory/views/Memory.vue")),
  view("/sources/kb", () => import("./modules/intake/views/KnowledgeBases.vue"), "/sources/kb"),
  view("/sources/:id?", () => import("./modules/sources/views/Sources.vue"), "/sources"),
  view("/learn", () => import("./modules/learn/views/Learn.vue")),
  view("/plugin/:id", () => import("./modules/plugins/views/Plugin.vue"), "/plugin"),
  view("/runs/:id?", () => import("./modules/runs/views/Runs.vue"), "/runs"),
  // /remote/<会话> shows that session alone, filling the page (App.vue renders it without the app frame).
  view("/remote/:id?", () => import("./modules/remote/views/Remote.vue"), "/remote"),
  view("/agents", () => import("./modules/agent/views/Agents.vue")),
  // 进化 (views/Evolution.vue): the unified proposals; for the owner also the change history and the evaluation sets.
  view("/evolution", () => import("./modules/improve/views/Evolution.vue")),
  view("/rules/archive", () => import("./modules/intake/views/ArchiveRules.vue"), "/rules/archive"),
  view("/rules/probes", () => import("./modules/rules/views/Probes.vue"), "/rules/probes"),
  { path: "/rules/tasks", redirect: (to) => ({ path: "/rules", query: to.query }) },
  view("/rules", () => import("./modules/rules/views/Rules.vue")),
  view("/flows", () => import("./modules/flows/views/Flows.vue")),
  // The flow board: the owner's nav opens it as the work page's 按阶段 (/?view=stage), members here.
  view("/board", () => import("./modules/flows/views/Board.vue")),
  view("/notifications", () => import("./modules/asks/views/Notifications.vue")),
  view("/settings", () => import("./modules/settings/views/Settings.vue")),
  // 「关注」: the viewer's own (a member's with 观察自己的群), one 关注, and a Feishu group's own page (连接 → 飞书会话).
  view("/listen", () => import("./modules/intake/views/Listens.vue"), "/listens"),
  view("/listen/:id", () => import("./modules/intake/views/ListenDetail.vue"), "/listen"),
  view("/lark/chats/:chatId", () => import("./modules/intake/views/ListenDetail.vue"), "/lark"),
  view("/account", () => import("./modules/members/views/Account.vue")),
  // Logging in (src/auth): like a share link, shown without the app frame.
  view("/login", () => import("./modules/members/views/Login.vue")),
  // `omem login <地址>` asks here (docs/v2/app/remote-clients.md); also without the app frame.
  view("/cli-login", () => import("./modules/members/views/CliLogin.vue")),
  // A read-only share link (no token, no app frame): App.vue renders it alone.
  view("/share/:token/:item?", () => import("./modules/share/views/Share.vue"), "/share"),
];

const router = createRouter({
  history: createWebHashHistory(),
  routes,
  scrollBehavior: () => ({ top: 0 }),
});

// 进化 was a tab of the Agent page: its old address, in notifications and links kept from before, goes to the page.
router.beforeEach((to) => {
  if (typeof to.meta.module === "string" && !moduleOn(to.meta.module)) return { path: "/", replace: true };
  if (to.path !== "/agents" || to.query.tab !== "evolution") return true;
  const { tab: _tab, ...rest } = to.query;
  return { path: "/evolution", query: rest, replace: true };
});

setNavigation((to) => void router.isReady().then(() => router.replace(to)));

// After the first view has settled, pull every other chunk at idle; a share link or a login page
// (opened by someone who may never see the app) does not.
const BARE_START = /^\/(share\/|login|cli-login)/;
router.isReady().then(() => !BARE_START.test(router.currentRoute.value.path) && preloadWhenIdle(["/", "/work", "/ask", "/graph", "/wiki", "/items", "/code", "/code/designs", "/code/reqs", "/memory", "/sources", "/sources/kb", "/learn", "/plugin", "/runs", "/remote", "/agents", "/evolution", "/rules", "/rules/archive", "/rules/probes", "/flows", "/notifications", "/settings", "/listen", "/account"]));

// After the service is updated, chunks the open page knows by their old names are gone. Opening a
// view that needs one reloads once (the new index points at the new chunks); a part of a page that
// loads its own code later (diagrams, the editor) says so instead of failing without a word.
const CHUNK_GONE = /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i;
router.onError((e, to) => {
  if (!CHUNK_GONE.test(String((e as Error)?.message ?? e))) return;
  const last = Number(sessionStorage.getItem("omem:chunk-reload") ?? 0);
  if (Date.now() - last < 30_000) return;
  sessionStorage.setItem("omem:chunk-reload", String(Date.now()));
  location.hash = to.fullPath;
  location.reload();
});
let chunkNoticeShown = false;
window.addEventListener("vite:preloadError", () => {
  if (chunkNoticeShown) return;
  chunkNoticeShown = true;
  toast("omem 更新过，这一页有部分内容没加载出来：刷新页面后再看", "error");
});

createApp(App).use(compositionGuard).use(router).mount("#app");
