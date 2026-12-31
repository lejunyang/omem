<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import CaptureDialog from "./modules/intake/components/CaptureDialog.vue";
import CitationDrawer from "./ui/citations/CitationDrawer.vue";
import CommandPalette from "./ui/CommandPalette.vue";
import DialogHost from "./ui/DialogHost.vue";
import ImagePreview from "./ui/ImagePreview.vue";
import Skeleton from "./ui/Skeleton.vue";
import UiSelect from "./ui/UiSelect.vue";
import Icon from "./ui/Icon.vue";
import { get, setLiveEvents } from "./api";
import { loadSpaces, navigationSpaces, refreshUnread, state, toast } from "./store";
import { canShowRemote, type RemoteAvailability } from "./modules/remote/lib/devices";
import { spaceOptions } from "./modules/spaces/lib/spaces";
import { activeContextIds, capAnywhere, hasCap, hasPerm, moduleOn, runningModules, settingsAnywhere, settingsArea, type RuntimeModule } from "./lib/caps";
import { pageOn, visibleCodeTabs } from "./modules/pages";
import { preloadRoute, preloadWhenIdle } from "./preload";
import { activeModules, withModuleNav } from "./modules";
import type { NavEntry } from "./modules/types";
import { setTimeZone } from "./lib/time";

const route = useRoute();
const router = useRouter();
async function selectSpace(space: string) {
  if (space === state.space) return;
  // Leave the old requirement before the space key remounts the page. A requirement link can still set
  // state.space itself to open its own business tree.
  if (route.path.startsWith("/code/reqs/")) await router.replace("/code/reqs");
  state.space = space;
}
watch(() => state.space, () => {
  const section = route.path.split("/")[1];
  // The knowledge-base list is not per space: it stays.
  if (["ask", "sources", "runs"].includes(section) && route.path !== "/sources/kb") void router.replace(`/${section}`);
  // An open delegation (编码 → 交办) leaves with the space too; 方案 has its own space filter.
  else if (route.matched.at(-1)?.path === "/code/:id?" && route.params.id) void router.replace("/code");
  else if (route.meta.module) {
    const target = activeModules().find(m => m.id === route.meta.module)?.spaceChange?.(route);
    if (target) void router.replace(target);
  }
});
const menu = ref(false);
const loadError = ref("");
// Who gets an entry (lib/caps.ts): `cap` a global capability, `space` a space-scoped one held in any
// space (`own`: the person's own items and runs count), `spaces` any of several such, `perm` an old
// global permission, `member` anyone. An entry with none of these is the owner's.
const reviewEntry: NavEntry = { to: "/agents?tab=review", label: "评审设置", icon: "layers", cap: "settings.assistant.view" };
const reviewTab = computed(() => route.path === "/agents" && route.query.tab === "review");
/** The skill page for whoever reads the team's skills or has skills of their own (技能 → 我的), without managing agents. */
const skillsEntry: NavEntry = { to: "/agents?tab=skills", label: "技能", icon: "box", caps: ["agents.view", "skills.own"] };
const skillsTab = computed(() => route.path === "/agents" && route.query.tab !== "review");
const nav = ref<NavEntry[]>([
  // The work lines (views/Work.vue): the start page. Others with 看工作线 read the owner's lines there.
  { to: "/", label: "工作", icon: "home", exact: true, space: "work.view" },
  { to: "/ask", label: "问答", icon: "chat", member: true },
  { to: "/wiki", label: "Wiki", icon: "book", spaces: ["wiki.view", "wiki.review.view"] },
  { to: "/items", label: "事项", icon: "checkbox", space: "items.view", own: true },
  // A member's own 关注 (观察自己的群, views/Listens.vue); the owner's are under 设置 → 采集 and on his lines.
  { to: "/listen", label: "关注", icon: "eye", cap: "listen.own" },
  // Items moving through a flow, by stage: for the owner it is the work page's 按阶段 (no entry of its own);
  // everyone else keeps the board here.
  { to: "/board", label: "流程", icon: "branch", space: "flows.view" },
  // 交办, 方案 and 需求 (components/CodeTabs.vue): for whoever may read any of them.
  { to: "/code", label: "编码", icon: "code", spaces: ["code.work.view", "designs.view", "requirements.view"], own: true },
  { to: "/memory", label: "记忆", icon: "brain", space: "memories.view" },
  { to: "/sources", label: "材料", icon: "file", space: "sources.view" },
  { to: "/learn", label: "学习", icon: "cap" },
  { to: "/agents", label: "Agent", icon: "layers", perm: "agents.manage" },
  { to: "/rules", label: "规则", icon: "zap", member: true },
  // 进化 (views/Evolution.vue): everyone's 提议 (the unified proposals they may decide, made or saw settled;
  // a notice's `?proposal=` lands here); the owner also has the change history and the evaluation sets.
  { to: "/evolution", label: "进化", icon: "trend", member: true },
  { to: "/quality", label: "抽检", icon: "sample" },
  { to: "/insights", label: "数据", icon: "chart", member: true },
  // 运行 stays last: pages added later (远程) go before it.
  { to: "/runs", label: "运行", icon: "activity", space: "runs.view", own: true },
]);
// Plugins with a page (docs/v2/plugins.md) go right after 学习.
async function addPluginPages() {
  const plugins = await get<{ id: string; icon: string; page: { title: string } | null }[]>("/api/plugins").catch(() => []);
  const rest = nav.value.filter((n) => !n.to.startsWith("/plugin/"));
  const at = rest.findIndex((n) => n.to === "/learn") + 1;
  rest.splice(at, 0, ...plugins.filter((p) => p.page).map((p) => ({ to: `/plugin/${p.id}`, label: p.page!.title, icon: p.icon, member: true })));
  nav.value = rest;
}
const remoteCaps = ["remote.browser", "remote.view", "remote.operate", "remote.devices", "emulator.browser", "emulator.host"];
const maySeeRemote = computed(() => hasPerm("desktop.control") || remoteCaps.some(c => hasCap(c)));
// The server lists only the live sessions and recent grant endings visible to this user.
async function addRemotePage() {
  if (!maySeeRemote.value) return;
  const r = await get<RemoteAvailability>("/api/remote").catch(() => null);
  if (r && canShowRemote(r) && !nav.value.some((n) => n.to === "/remote")) {
    const list = [...nav.value];
    const at = list.findIndex((n) => n.to === "/runs");
    list.splice(at < 0 ? list.length : at, 0, { to: "/remote", label: "远程", icon: "monitor", perm: "desktop.control", caps: remoteCaps });
    nav.value = list;
  }
}
// Settings → 插件 changed an icon.
watch(() => state.pluginsChanged, addPluginPages);
// The owner's flows live on the work page (按阶段, and 流程定义 from there): 工作 stays lit for them.
const isActive = (to: string, exact?: boolean) =>
  to === reviewEntry.to ? reviewTab.value
  : to === skillsEntry.to ? skillsTab.value
  : to === "/" ? route.path === "/" || route.path.startsWith("/work/") || (owner.value && route.path === "/flows")
  : to === "/board" ? route.path === "/board" || route.path === "/flows"
  : exact ? route.path === to : route.path === to || route.path.startsWith(to + "/") || (to === "/wiki" && route.path.startsWith("/graph"));

function onKey(e: KeyboardEvent) {
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key.toLowerCase() === "k") {
    e.preventDefault();
    state.palette = !state.palette;
  } else if (mod && e.key.toLowerCase() === "j") {
    e.preventDefault();
    state.capture = true;
  }
}
const owner = computed(() => state.me?.role === "owner");
/** The settings page: any area of the settings (lib/caps.ts), or the members and the trail for whoever manages members. */
const settingsEntry = computed(() => !!state.me && (owner.value || settingsAnywhere() || hasCap("settings.members") || hasPerm("users.manage")));
const settingsLabel = computed(() => (owner.value || ["knowledge", "assistant", "ai", "channels", "system"].some((a) => settingsArea(a as "ai", "view")) ? "设置" : "成员与记录"));
const allowed = (n: NavEntry) =>
  owner.value || !!n.member || (!!n.cap && hasCap(n.cap)) || (!!n.caps && n.caps.some((c) => hasCap(c))) || (!!n.space && capAnywhere(n.space, { own: n.own })) || (!!n.spaces && n.spaces.some((c) => capAnywhere(c, { own: n.own }))) || (!!n.perm && hasPerm(n.perm));
// The owner finds the flow board on the work page (按阶段); everyone else in the nav.
const shownNav = computed(() => (state.me ? withModuleNav(nav.value) : [])
  .flatMap(n => n.to === "/agents" && (!hasPerm("agents.manage") || !pageOn(n.to)) ? [skillsEntry, reviewEntry] : [n])
  .map(entry => {
    if (entry.to !== "/code") return entry;
    const tabs = visibleCodeTabs();
    return { ...entry, to: tabs[0]?.to ?? entry.to, label: tabs.length === 1 && tabs[0].id !== "work" ? tabs[0].label : entry.label };
  })
  .filter(entry => {
    const target = router.resolve(entry.to);
    return pageOn(target.path, target.query.tab) && allowed(entry);
  })
  .filter(entry => !(owner.value && pageOn("/") && (entry.to === "/board" || entry.to === "/listen"))));
// The list scrolls on its own in a short window: keep the current page's entry in sight.
watch([() => route.path, () => shownNav.value.length], () => {
  void nextTick(() => document.querySelector(".side nav .nav.on")?.scrollIntoView({ block: "nearest" }));
});
// A page of a module that is off (an old link, a bookmark) goes to the start page, for the owner too.
const moduleOff = computed(() => !!state.me && routed.value && (!pageOn(route.path, route.query.tab) || (typeof route.meta.module === "string" && !moduleOn(route.meta.module))));
// Pages someone other than the owner may open: the nav they see, a line's page under 工作, the graph (Wiki), their account, what deleting something would touch,
// and a question or view sent to them (`#/ui/<id>`, a notice's link: /api/ui/:id answers only its recipients; a
// proposal's card goes on to the unified detail on 进化).
const open = computed(() => [...shownNav.value.map((n) => n.to), ...(shownNav.value.some((n) => n.to === "/") ? ["/work"] : []), ...(capAnywhere("wiki.view") ? ["/graph"] : []), "/account", "/erase", "/ui", ...activeModules().flatMap(m => m.open ?? []), ...(settingsEntry.value ? ["/settings"] : []),
  // 远程 joins the nav only after asking whether this machine has it: a link opened straight at it is judged before that.
  ...(maySeeRemote.value ? ["/remote"] : []),
  ...visibleCodeTabs().map(entry => entry.to),
  // 流程定义: a card asking to start one links to it, so whoever sees flows may read it there.
  ...(capAnywhere("flows.view") ? ["/flows"] : []),
  ...(hasCap("rules.view") && hasPerm("agents.manage") ? ["/rules/archive"] : []),
  ...(hasCap("rules.view") ? ["/rules/probes"] : []),
]);
// Landing on a page they cannot use (the start page, an old link) goes to 问答, without drawing it first
// (its requests would only come back refused).
// Until the router has resolved the address the page was opened at (its view loads on demand), the path
// still reads "/": judging then would send a member's deep link to 问答.
// A share link is opened by people without a token, the login page before logging in: no frame, nothing else loaded.
const login = computed(() => route.path === "/login" || route.path === "/cli-login");
const bare = computed(() => login.value || route.path.startsWith("/share/") || (!route.matched.length && /^#\/(?:share\/|(?:cli-)?login(?:[?#]|$))/.test(location.hash)));
const routed = ref(!!route.matched.length);
void router.isReady().then(() => (routed.value = true));
const pathOpen = computed(() => !moduleOff.value && (owner.value || !state.me || !routed.value || bare.value || (reviewTab.value
  ? allowed(reviewEntry) : skillsTab.value && !hasPerm("agents.manage") ? allowed(skillsEntry) : open.value.some((p) => route.path === p || (p !== "/rules" && route.path.startsWith(p + "/"))))));
const workFlow = computed(() => owner.value && /^\/items\/[^/]+\/flow$/.test(route.path) && pageOn("/"));
watch([pathOpen, workFlow], ([ok, redirect]) => {
  if (!ok) void router.replace(route.path === "/code" && visibleCodeTabs().length ? visibleCodeTabs()[0].to : "/ask");
  else if (redirect) void router.replace({ path: `/work/${encodeURIComponent(String(route.params.id))}`, query: { ...route.query, tab: "flow" }, hash: route.hash });
}, { immediate: true });
// One remote session on a page of its own (Remote.vue): no sidebar, still logged in, dialogs and toasts.
const solo = computed(() => /^\/remote\/[^/]+/.test(route.path));
/**
 * The knowledge kinds in effect. Not getting them (an error, a malformed answer) does not stop the page:
 * every kind counts as on (module and permission checks still apply) and a notice says so.
 */
async function loadActiveContext(): Promise<ReadonlySet<string> | null> {
  try {
    const context = await get<{ activeContextIds: string[] }>("/api/modules/context");
    if (!Array.isArray(context?.activeContextIds) || !context.activeContextIds.every(id => typeof id === "string")) throw new Error("生效的知识种类列表格式有误");
    return new Set(context.activeContextIds);
  } catch (e) {
    if ((e as { login?: boolean }).login) throw e;
    toast(`没取到哪些知识种类开着，先都按开着显示：${(e as Error).message}`, "error");
    return null;
  }
}
// 从登录页或分享页进入应用时，App 本身不会重新挂载。
let initialized = false;
watch(bare, async (hidden, _, onCleanup) => {
  setLiveEvents(!hidden);
  if (hidden) return;
  let stale = false;
  window.addEventListener("keydown", onKey);
  onCleanup(() => {
    stale = true;
    window.removeEventListener("keydown", onKey);
  });
  if (initialized) return;
  loadError.value = "";
  try {
    // Publishing me enables both the nav and deep links. Wait for both runtime lists first.
    if (!state.me) {
      const me = await get<NonNullable<typeof state.me>>("/api/me");
      if (stale) return;
      const [modules, context] = await Promise.all([get<RuntimeModule[]>("/api/modules"), loadActiveContext()]);
      if (stale) return;
      if (!Array.isArray(modules)) throw new Error("模块列表格式有误");
      runningModules.value = modules;
      activeContextIds.value = context;
      state.me = me;
    }
    setTimeZone(state.me?.timezone);
    void router.isReady().then(() => preloadWhenIdle(activeModules().flatMap(m => m.preload ?? [])));
    await loadSpaces();
    if (stale) return;
    await refreshUnread();
    if (stale) return;
    await addPluginPages();
    if (stale) return;
    initialized = true;
    void addRemotePage();
  } catch (e) {
    // Going to the login page: nothing failed.
    if (!stale && !(e as { login?: boolean }).login) loadError.value = (e as Error).message;
  }
}, { immediate: true });
watch(
  () => route.path,
  () => {
    menu.value = false;
    state.trail = [];
  },
);
const cycleTheme = () => (state.theme = state.theme === "auto" ? "dark" : state.theme === "dark" ? "light" : "auto");
</script>

<template>
  <template v-if="bare">
    <!-- 登录确认码或授权范围变了就重读。分享页自己按编号定位。 -->
    <router-view :key="login ? route.fullPath : undefined" />
    <DialogHost v-if="login" />
  </template>
  <div v-else-if="solo" class="solo">
    <router-view :key="route.path" />
    <DialogHost />
    <ImagePreview />
    <div class="toasts" aria-live="polite">
      <div v-for="t in state.toasts" :key="t.id" class="toast" :class="t.kind"><span>{{ t.text }}</span></div>
    </div>
  </div>
  <div v-else class="shell" :class="{ 'menu-open': menu }">
    <aside class="side">
      <div class="brand row">
        <span class="logo" aria-hidden="true"><svg viewBox="0 0 32 32" width="22" height="22"><rect width="32" height="32" rx="8" fill="currentColor" /><circle cx="16" cy="16" r="7" fill="none" stroke="var(--bg)" stroke-width="3" /></svg></span>
        <strong>omem</strong>
        <span class="spacer" />
        <button class="btn ghost sm icon only-mobile" aria-label="关闭菜单" @click="menu = false"><Icon name="x" /></button>
      </div>

      <div class="space-pick">
        <span class="small muted">空间</span>
        <UiSelect :model-value="state.space" @update:model-value="selectSpace" aria-label="当前空间" :placeholder="state.spaces.length ? '请选择' : '加载中…'" :options="spaceOptions(navigationSpaces)" />
      </div>

      <button class="search-btn" @click="state.palette = true"><Icon name="search" :size="16" /><span>搜索或提问</span><kbd>Ctrl K</kbd></button>

      <nav>
        <router-link v-for="n in shownNav" :key="n.to" :to="n.to" class="nav" :class="{ on: isActive(n.to, n.exact) }" @mouseenter="preloadRoute(router.resolve(n.to).path)" @focus="preloadRoute(router.resolve(n.to).path)"><Icon :name="n.icon" :size="17" />{{ n.label }}</router-link>
      </nav>

      <div class="spacer" />
      <button class="btn capture" @click="state.capture = true"><Icon name="plus" :size="16" />保存材料<kbd>Ctrl J</kbd></button>
      <div class="foot row">
        <router-link v-if="owner" to="/notifications" class="btn ghost sm icon bell" title="通知" @mouseenter="preloadRoute('/notifications')"><Icon name="bell" :size="17" /><span v-if="state.unread" class="dot">{{ state.unread > 9 ? "9+" : state.unread }}</span></router-link>
        <router-link to="/account" class="btn ghost sm icon" :title="state.me ? `账号：${state.me.name}` : '账号'" @mouseenter="preloadRoute('/account')"><Icon name="user" :size="17" /></router-link>
        <router-link v-if="settingsEntry" to="/settings" class="btn ghost sm icon" :title="settingsLabel" @mouseenter="preloadRoute('/settings')"><Icon name="settings" :size="17" /></router-link>
        <button class="btn ghost sm icon" :title="`主题：${state.theme}`" @click="cycleTheme"><Icon :name="state.theme === 'dark' ? 'moon' : 'sun'" :size="17" /></button>
      </div>
    </aside>
    <div class="scrim" @click="menu = false" />

    <main class="main">
      <div class="topbar only-mobile row">
        <button class="btn ghost icon" aria-label="打开菜单" @click="menu = true"><Icon name="menu" /></button>
        <strong>omem</strong>
        <span class="spacer" />
        <button class="btn ghost icon" aria-label="搜索" @click="state.palette = true"><Icon name="search" /></button>
        <button class="btn ghost icon" aria-label="保存材料" @click="state.capture = true"><Icon name="plus" /></button>
      </div>
      <div v-if="loadError" class="page"><div class="card pad err">无法连接 omem 服务：{{ loadError }}</div></div>
      <!-- A page whose path names the space (/wiki/<space>, /graph/<space>) follows the path: picking a space pushes the new path first. -->
      <router-view v-else-if="routed && state.me && state.spaces.length && pathOpen && !workFlow" :key="route.path.split('/')[1] + String(route.params.space || state.space)" />
      <div v-else class="page"><Skeleton variant="text" :rows="8" /></div>
    </main>

    <CitationDrawer />
    <CommandPalette />
    <CaptureDialog />
    <DialogHost />
    <ImagePreview />
    <div class="toasts" aria-live="polite">
      <div v-for="t in state.toasts" :key="t.id" class="toast" :class="t.kind">
        <span>{{ t.text }}</span>
        <a v-if="t.link" :href="t.link">查看</a>
      </div>
    </div>
  </div>
</template>

<style scoped>
.shell {
  display: flex;
  height: 100%;
}
.solo {
  height: 100%;
}
.side {
  width: var(--sidebar);
  flex: none;
  border-right: 1px solid var(--line);
  background: var(--sunken);
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 12px;
  overflow-y: auto;
}
.brand {
  padding: 2px 6px;
  font-size: 16px;
  gap: 10px;
}
.logo {
  display: flex;
  color: var(--ink);
}
.space-pick {
  display: grid;
  gap: 4px;
  padding: 0 4px;
}
.space-pick :deep(.ui-select) {
  font-weight: 550;
  background: var(--panel);
}
.search-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  border: 1px solid var(--line-strong);
  background: var(--panel);
  border-radius: 8px;
  padding: 7px 10px;
  color: var(--muted);
  cursor: pointer;
  text-align: left;
}
.search-btn span {
  flex: 1;
}
/* With many modules on, the pages scroll and the buttons under them (save, notices, account, settings) stay on screen. */
nav {
  display: grid;
  align-content: start;
  gap: 1px;
  min-height: 160px;
  overflow-y: auto;
  scrollbar-width: thin;
}
.nav {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 10px;
  border-radius: 7px;
  color: var(--ink-2);
  font-weight: 500;
}
.nav:hover {
  background: var(--hover);
  text-decoration: none;
}
.nav.on {
  background: var(--panel);
  color: var(--ink);
  box-shadow: var(--shadow);
}
.capture {
  justify-content: flex-start;
}
.capture kbd {
  margin-left: auto;
}
.foot {
  gap: 2px;
}
.bell {
  position: relative;
}
.dot {
  position: absolute;
  top: -2px;
  right: -4px;
  background: var(--danger);
  color: white;
  border-radius: 999px;
  font-size: 10px;
  padding: 0 4px;
  line-height: 15px;
}
.main {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  /* Room for the scrollbar kept either way: a short page (a tab while it loads) must not shift sideways. */
  scrollbar-gutter: stable;
  position: relative;
}
.err {
  color: var(--danger);
}
.toasts {
  position: fixed;
  bottom: 18px;
  left: 50%;
  transform: translateX(-50%);
  display: grid;
  gap: 8px;
  z-index: 80;
}
.toast {
  background: var(--ink);
  color: var(--bg);
  padding: 9px 14px;
  border-radius: 10px;
  box-shadow: var(--shadow-lg);
  display: flex;
  gap: 12px;
  align-items: center;
  max-width: min(560px, 90vw);
}
.toast.error {
  background: var(--danger);
  color: white;
}
.toast a {
  color: inherit;
  text-decoration: underline;
}
.only-mobile,
.scrim {
  display: none;
}
@media (max-width: 860px) {
  .only-mobile {
    display: flex;
  }
  .side {
    position: fixed;
    inset: 0 auto 0 0;
    z-index: 50;
    transform: translateX(-100%);
    transition: transform 0.18s;
    width: min(300px, 85vw);
  }
  .menu-open .side {
    transform: none;
  }
  .menu-open .scrim {
    display: block;
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.3);
    z-index: 45;
  }
  .topbar {
    position: sticky;
    top: 0;
    z-index: 10;
    background: var(--bg);
    border-bottom: 1px solid var(--line);
    padding: 6px 8px;
  }
}
</style>
