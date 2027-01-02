<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { state } from "../../../store";
import { accessKey, hasCap, hasPerm, settingsAnywhere, settingsArea, settingsKey } from "../../../lib/caps";
import { mayViewSchedules } from "../lib/schedule-access";
import { provideSettings } from "../lib/ctx";
import { moduleSettings } from "../..";
import type { SettingsTab as Tab } from "../../types";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import ApprovalSettings from "../../asks/components/ApprovalSettings.vue";
import OutsideCheck from "../components/OutsideCheck.vue";
import OperationRulesSettings from "../components/OperationRulesSettings.vue";
import AuditTrail from "../components/AuditTrail.vue";
const EgressSettings = defineAsyncComponent(() => import("../../agent/components/security/EgressSettings.vue"));
const AiRules = defineAsyncComponent(() => import("../../agent/components/AiRules.vue"));
const CloudToolsSettings = defineAsyncComponent(() => import("../../agent/components/security/CloudToolsSettings.vue"));
const SandboxSettings = defineAsyncComponent(() => import("../../agent/components/security/SandboxSettings.vue"));
const OperationFacts = defineAsyncComponent(() => import("../components/OperationFacts.vue"));
const CredentialLending = defineAsyncComponent(() => import("../../agent/components/security/CredentialLending.vue"));
const LearnedTroubles = defineAsyncComponent(() => import("../../improve/components/LearnedTroubles.vue"));

/**
 * The settings page: the categories on the left (by what the owner is thinking about), the open one in
 * the middle (each a component in views/settings/, loaded when first opened), its cards on the right.
 * The configuration is loaded once here and shared with the tabs (settings/ctx.ts).
 */
const NAV: { label: string; tabs: [Tab, string][] }[] = [
  { label: "知识", tabs: [["spaces", "空间"], ["connect", "采集"], ["search", "检索与记忆"], ["storage", "占用"]] },
  { label: "助手", tabs: [["notify", "通知与打扰"], ["reply", "代你回复"], ["advance", "推进工作"], ["review", "自检与复盘"], ["schedules", "定时任务"]] },
  { label: "AI", tabs: [["agents", "后端与模型"]] },
  { label: "渠道与协作", tabs: [["lark", "渠道"], ["members", "成员"], ["peers", "设备"], ["shares", "分享"]] },
  { label: "系统", tabs: [["context", "预设与模块"], ["security", "安全"], ["plugins", "插件"], ["commands", "命令"], ["about", "外观与说明"]] },
];
/**
 * The configuration keys each tab's cards read and write (src/kernel/identity/settings-sections.ts says which area
 * each is in). The owner has every tab. Someone else gets a tab when they may see any of its keys
 * (lib/caps.ts `settingsKey`); `legacy`: the tab's contents come from interfaces that still answer only
 * the owner or the old `settings.manage`, so it also needs that. 外观与说明 is everyone's own; 安全 also
 * holds the trail, which whoever manages members reads.
 */
const TAB_KEYS: Record<Tab, { keys: string[]; legacy?: boolean }> = {
  context: { keys: [] },
  spaces: { keys: ["wiki", "archive"], legacy: true },
  connect: { keys: ["lark.capture", "lark.knowledge", "documents"], legacy: true },
  search: { keys: ["embeddings", "rerank", "memory", "notes", "search", "citations"] },
  storage: { keys: ["media"], legacy: true },
  notify: { keys: ["notify", "agents.progress"] },
  reply: { keys: ["mentions", "firstLook", "rules", "lark.guests", "lark.commands", "lark.invite", "replies"] },
  advance: { keys: ["agents.autoAdvance", "flows", "agents.design", "agents.tour", "agents.codeCi", "items", "studies"] },
  review: { keys: ["quality", "replay", "pairing", "answers.outputs"] },
  schedules: { keys: ["timezone", "heartbeat", "supervise", "workState"] },
  agents: { keys: ["agents", "ai", "concurrency", "interactiveConcurrency"] },
  plugins: { keys: ["plugins"], legacy: true },
  lark: { keys: ["lark", "telegram", "onebot"], legacy: true },
  members: { keys: ["auth", "agents.accounts", "agents.accountIsolation", "agents.members", "members.ownerSeesPersonal", "members.hideMemberPersonalSpaces", "members.librarySpace"] },
  peers: { keys: ["node", "webUrl", "backups", "preview"], legacy: true },
  shares: { keys: ["shares"] },
  security: { keys: ["security", "approvals", "guard", "agents.cloudTools", "agents.ownSandbox", "agents.fullAccess", "credentials", "agents.accountsDefault"] },
  commands: { keys: ["commands"] },
  about: { keys: [] },
};
const owner = computed(() => !state.me || state.me.role === "owner");
// Only the policy and group cards use the AI area permissions throughout.
// Installing backends and managing keys still require the original settings access.
const rulesOnly = computed(() => !owner.value && !hasPerm("settings.manage"));
function offered(t: Tab) {
  if (t === "schedules") return mayViewSchedules();
  if (t === "context") return settingsArea("system", "view");
  // Everyone who talks to the assistant uses commands: the list is theirs to read, the cards say what they may change.
  if (owner.value || t === "about" || t === "commands") return true;
  if (t === "agents" && rulesOnly.value) return settingsArea("ai", "view");
  const { keys, legacy } = TAB_KEYS[t];
  if (legacy && !hasPerm("settings.manage")) return false;
  const extra = moduleSettings().filter(s => s.tab === t).flatMap(s => s.keys);
  return [...keys, ...extra].some((k) => settingsKey(k).view) || (t === "security" && hasPerm("users.manage")) || (t === "members" && (hasCap("settings.members") || settingsArea("members", "view")));
}
const shownNav = computed(() => NAV.map((g) => ({ ...g, tabs: g.tabs.filter(([t]) => offered(t)) })).filter((g) => g.tabs.length));
/** Only the members, the trail and one's own look (whoever manages members): the page says so. */
const full = computed(() => owner.value || shownNav.value.some((g) => g.tabs.some(([t]) => !["members", "security", "commands", "about"].includes(t))));
/** Some area of the configuration may be seen: it is loaded once for the tabs (settings/ctx.ts). */
const readable = computed(() => owner.value || settingsAnywhere());
const TABS = computed(() => shownNav.value.flatMap((g) => g.tabs.map(([t]) => t)));
/** Who is using the page is known (a page opened straight at this address is set up before that). */
const known = computed(() => !!state.me);
const VIEWS: Partial<Record<Tab, ReturnType<typeof defineAsyncComponent>>> = {
  context: defineAsyncComponent(() => import("./Context.vue")),
  spaces: defineAsyncComponent(() => import("../../spaces/views/Spaces.vue")),
  connect: defineAsyncComponent(() => import("./Connect.vue")),
  search: defineAsyncComponent(() => import("./Search.vue")),
  storage: defineAsyncComponent(() => import("../components/StorageUsage.vue")),
  notify: defineAsyncComponent(() => import("./Notify.vue")),
  reply: defineAsyncComponent(() => import("./Reply.vue")),
  advance: defineAsyncComponent(() => import("./Advance.vue")),
  review: defineAsyncComponent(() => import("./Review.vue")),
  schedules: defineAsyncComponent(() => import("./Schedules.vue")),
  agents: defineAsyncComponent(() => import("./Agents.vue")),
  plugins: defineAsyncComponent(() => import("../../plugins/components/PluginsSettings.vue")),
  lark: defineAsyncComponent(() => import("./Lark.vue")),
  members: defineAsyncComponent(() => import("./Members.vue")),
  peers: defineAsyncComponent(() => import("./Peers.vue")),
  shares: defineAsyncComponent(() => import("../../share/components/ShareSettings.vue")),
  commands: defineAsyncComponent(() => import("./Commands.vue")),
};
/**
 * Cards that can be linked to (`?card=<id>`, the card's element id is `set-<id>`), by the tab they are in.
 * Cards that moved keep working from the old links: `?tab=lark&focus=mentions` and the like.
 */
const CARDS: Record<string, Tab> = {
  presets: "context", context: "context",
  mentions: "reply", "first-look": "reply", others: "reply", guests: "reply", commands: "reply", invite: "reply", "reply-check": "reply", "reply-outcome": "reply",
  "notify-times": "notify", "notify-outlets": "notify", "item-push": "notify", progress: "notify",
  "auto-advance": "advance", "flow-follow": "advance", "gate-ladder": "advance", "commit-claim": "advance", design: "advance", tour: "advance", "code-ci": "advance", "study-envs": "advance", "item-expiry": "advance", "team-line-ask": "advance", "item-sync": "advance",
  audit: "review", replay: "review", pairing: "review", "output-check": "review",
  backends: "agents", "default-ai": "agents", fallback: "agents", "ai-say": "agents", "decision-plan": "agents", "ai-rules": "agents", "ai-groups": "agents",
  "memory-quality": "search", rerank: "search", embeddings: "search", "passive-memory": "search", "opening-leads": "search", "search-uses": "search", "run-context": "search", "search-providers": "search", "search-plan": "search", "asks-backfill": "search", "distill-limits": "search", citations: "search",
  "agent-accounts": "members", "credential-holds": "members", "member-assist": "members", "member-privacy": "members", "member-library": "members", "member-space-work": "members", desktop: "peers", device: "peers", "web-url": "peers", "preview-share": "peers", "accept-work": "peers", "peer-share": "peers", "node-mode": "peers",
  "lark-docs": "connect", "lark-recent-docs": "connect", "lark-kb": "connect", "lark-capture": "connect", "capture-rules": "connect", platforms: "connect", "source-parsers": "connect", "capture-judge": "connect",
  timezone: "schedules", "chat-ingest": "schedules", "reading-tiers": "schedules",
  shortcuts: "commands", "ai-commands": "commands", "builtin-commands": "commands", "command-match": "commands", "command-conflicts": "commands",
  outside: "security", "operation-rules": "security", "rule-packs": "security", "operation-facts": "security", sandbox: "security", "sandbox-grants": "security", "sandbox-conformance": "security", "full-access": "security", "tool-approvals": "security", egress: "security", "cloud-tools": "security", credentials: "security", "learned-troubles": "security", trail: "security",
};
/** Cards that were renamed: the old link lands on the new card. */
const RENAMED: Record<string, string> = { "network-conditions": "backends", "command-rules": "operation-rules", tiers: "ai-groups" };
const route = useRoute();
const router = useRouter();
/** Where a link points: its tab, and the card to scroll to (from `card`, or an old link's `focus`). */
function target(q: typeof route.query): { tab: Tab; card: string | null } {
  const raw = typeof q.card === "string" ? q.card : typeof q.focus === "string" ? q.focus : null;
  const card = raw && RENAMED[raw] ? RENAMED[raw] : raw;
  const asked = typeof q.tab === "string" && TABS.value.includes(q.tab as Tab) ? (q.tab as Tab) : null;
  const linked = card && (CARDS[card] ?? moduleSettings().find(s => s.cards.includes(card))?.tab);
  if (linked && TABS.value.includes(linked)) return { tab: linked, card };
  // The AI sub-sections (?section=decision) are in 后端与模型.
  if (!asked && typeof q.section === "string" && TABS.value.includes("agents")) return { tab: "agents", card: null };
  return { tab: asked ?? TABS.value[0] ?? "about", card };
}
const first = target(route.query);
const tab = ref<Tab>(first.tab);
let pendingCard: string | null = first.card;
function show(t: Tab) {
  if (tab.value === t) return;
  tab.value = t;
  void router.replace({ query: { tab: t } });
}
// A link to another tab or card while the page is open (the same route, so no remount).
watch(
  () => route.query,
  (q) => {
    const t = target(q);
    tab.value = t.tab;
    if (t.card) {
      pendingCard = t.card;
      scrollToCard();
    }
  },
);
/** Scroll to the linked card once it is rendered (the tab loads on its own, its cards after their data). */
function scrollToCard(tries = 0) {
  if (!pendingCard) return;
  const el = document.getElementById(`set-${pendingCard}`);
  if (el) {
    el.scrollIntoView({ block: "start" });
    pendingCard = null;
  } else if (tries < 40) window.setTimeout(() => scrollToCard(tries + 1), 100);
}

const { config, home, load, loadSections, ownerName, saveConfig } = provideSettings();

// The page's own contents (the right column): the cards of the open tab, by their titles. Read from
// what is rendered, so cards of the sub-components (members, devices, plugins…) are listed too.
const content = ref<HTMLElement>();
const toc = ref<{ id: string; title: string }[]>([]);
const tocAt = ref("");
let tocTimer = 0;
let tocWatch: MutationObserver | null = null;
let tocSpy: IntersectionObserver | null = null;
function buildToc() {
  const el = content.value;
  if (!el) return;
  const out: { id: string; title: string }[] = [];
  let i = 0;
  for (const card of el.querySelectorAll<HTMLElement>(".card")) {
    if (card.parentElement?.closest(".card") || card.closest(".modal") || card.closest("[data-no-toc]")) continue;
    const head = card.firstElementChild;
    // A card's title: its .set-title, or a <strong> / .section-title first in it or inside its first row.
    const heading = head?.matches("strong, .section-title, .set-title") ? head : head?.querySelector(".set-title, strong, .section-title");
    const title = (heading?.textContent ?? "").trim();
    if (!title || title.length > 24) continue;
    card.id ||= `set-${tab.value}-${i++}`;
    out.push({ id: card.id, title });
  }
  toc.value = out.length > 1 ? out : [];
  tocSpy?.disconnect();
  tocSpy = new IntersectionObserver((entries) => {
    const top = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
    if (top) tocAt.value = top.target.id;
  }, { rootMargin: "-8% 0px -70% 0px" });
  for (const t of out) tocSpy.observe(document.getElementById(t.id)!);
}
const tocSoon = () => {
  clearTimeout(tocTimer);
  tocTimer = window.setTimeout(buildToc, 150);
};
function goCard(id: string) {
  tocAt.value = id;
  document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
}
const ready = ref(false);
watch([tab, ready], () => {
  // The open category stays in sight in the narrow layout's scrolling row.
  void nextTick(() => document.querySelector(".set-nav button.on")?.scrollIntoView({ block: "nearest", inline: "center" }));
}, { immediate: true });
onMounted(() => {
  tocWatch = new MutationObserver(tocSoon);
  if (content.value) tocWatch.observe(content.value, { childList: true, subtree: true });
  tocSoon();
});
// Once it is known who this is: what they may see by area, then the part of the configuration they may
// see (someone who may see none of it gets only the tabs that load what they need themselves).
watch(accessKey, async (viewer, _, onCleanup) => {
  let current = true;
  onCleanup(() => { current = false; });
  ready.value = false;
  if (!viewer) return;
  await loadSections();
  if (!current) return;
  ready.value = true;
  const t = target(route.query);
  tab.value = TABS.value.includes(t.tab) ? t.tab : TABS.value[0] ?? "about";
  if (readable.value) void load().then(() => scrollToCard()).catch(() => scrollToCard());
  else scrollToCard();
}, { immediate: true });
onBeforeUnmount(() => {
  tocWatch?.disconnect();
  tocSpy?.disconnect();
  clearTimeout(tocTimer);
});
</script>

<template>
  <div class="page settings">
    <div class="page-head"><div><h1>{{ full ? "设置" : "成员与记录" }}</h1><p v-if="home" class="mono small muted">数据目录：{{ home }}</p></div></div>
    <div class="set-layout">
      <nav class="set-nav" aria-label="设置分类">
        <Skeleton v-if="!ready" :rows="4" />
        <div v-for="g in ready ? shownNav : []" :key="g.label" class="group">
          <span>{{ g.label }}</span>
          <button v-for="[k, l] in g.tabs" :key="k" type="button" :class="{ on: tab === k }" :aria-current="tab === k ? 'page' : undefined" @click="show(k)">{{ l }}</button>
        </div>
      </nav>
      <div ref="content" class="set-content">
        <Skeleton v-if="!known || !ready" :rows="4" />
        <section v-else-if="tab === 'agents' && rulesOnly" class="stack">
          <AiRules v-if="config?.agents" />
          <Skeleton v-else :rows="4" />
        </section>
        <section v-else-if="tab === 'security'" class="stack">
          <template v-if="owner">
            <OperationRulesSettings />
            <OperationFacts />
            <SandboxSettings />
            <OutsideCheck v-if="config" />
            <CredentialLending v-if="config" />
            <LearnedTroubles />
            <ApprovalSettings v-if="config" :config="config" :save="saveConfig" />
            <EgressSettings />
            <CloudToolsSettings />
          </template>
          <template v-else>
            <CredentialLending v-if="config" />
            <p class="card set-link muted">操作规则、沙箱、工具审批、出网和云端工具只有{{ ownerName }}能看和改。</p>
          </template>
          <AuditTrail v-if="owner || hasPerm('users.manage')" />
        </section>
        <section v-else-if="tab === 'about'" class="stack">
          <div class="card set-card">
            <header class="set-card-head"><h3 class="set-title">外观</h3></header>
            <div class="set-row">
              <div class="set-row-text"><div class="set-row-label">主题</div></div>
              <div class="set-row-ctl"><UiSegmented v-model="state.theme" size="sm" aria-label="主题" :options="[{ value: 'auto', label: '跟随系统' }, { value: 'light', label: '浅色' }, { value: 'dark', label: '深色' }]" /></div>
            </div>
          </div>
          <div class="card set-card">
            <header class="set-card-head"><h3 class="set-title">快捷键与接入</h3></header>
            <div class="set-pad small">
              <div><kbd>Ctrl K</kbd> 搜索或提问 · <kbd>Ctrl J</kbd> 保存材料 · <kbd>Esc</kbd> 关闭引用层</div>
              <div class="muted">omem 也可以作为 MCP 服务给其他 Agent 使用：<span class="mono">omem mcp</span>（加 <span class="mono">--read-only</span> 只开放读取）。</div>
            </div>
          </div>
        </section>
        <section v-else class="stack">
          <component :is="VIEWS[tab]" v-if="VIEWS[tab]" :key="tab" />
          <Skeleton v-else :rows="4" />
        </section>
      </div>
      <aside v-if="toc.length" class="set-toc" aria-label="本页内容">
        <span class="muted small">本页</span>
        <a v-for="t in toc" :key="t.id" href="#" :class="{ on: tocAt === t.id }" @click.prevent="goCard(t.id)">{{ t.title }}</a>
      </aside>
    </div>
  </div>
</template>

<style scoped>
/* Categories on the left, the open one in the middle, its cards listed on the right. */
.settings {
  max-width: 1320px;
}
.set-layout {
  display: grid;
  grid-template-columns: 136px minmax(0, 1fr) 160px;
  gap: 32px;
  align-items: start;
}
.set-content {
  min-width: 0;
  max-width: 880px;
}
.set-nav {
  position: sticky;
  top: 12px;
  display: grid;
  gap: 16px;
}
.set-nav .group {
  display: grid;
  gap: 1px;
}
.set-nav .group > span {
  padding: 0 10px 4px;
  font-size: 12px;
  color: var(--muted);
}
.set-nav button {
  border: 0;
  background: none;
  padding: 6px 10px;
  border-radius: 7px;
  text-align: left;
  font-size: 14px;
  color: var(--ink-2);
  cursor: pointer;
  white-space: nowrap;
}
.set-nav button:hover {
  background: var(--hover);
}
.set-nav button.on {
  background: var(--panel);
  box-shadow: var(--shadow);
  color: var(--ink);
  font-weight: 550;
}
.set-toc {
  position: sticky;
  top: 12px;
  max-height: calc(100vh - 96px);
  overflow-y: auto;
  display: grid;
  gap: 2px;
  padding-left: 12px;
  border-left: 1px solid var(--line);
  font-size: 13px;
}
.set-toc > span {
  padding-bottom: 4px;
}
.set-toc a {
  padding: 4px 0;
  color: var(--muted);
  text-decoration: none;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.set-toc a:hover {
  color: var(--ink);
}
.set-toc a.on {
  color: var(--accent);
}
.set-content :deep(.card) {
  scroll-margin-top: 12px;
}
/* Cards of the older sub-components title themselves with a small grey .section-title or a <strong>:
   in the settings they read as the same 15px card title as SetCard's. */
.set-content :deep(.card.pad > .section-title:first-child),
.set-content :deep(.card.pad > strong:first-child),
.set-content :deep(.card.pad > .row:first-child > .section-title),
.set-content :deep(.card.pad > .row:first-child > strong:first-child) {
  font-size: 15px;
  font-weight: 650;
  letter-spacing: 0;
  color: var(--ink);
}
@media (max-width: 1200px) {
  .set-layout {
    grid-template-columns: 136px minmax(0, 1fr);
  }
  .set-toc {
    display: none;
  }
}
@media (max-width: 760px) {
  .set-layout {
    grid-template-columns: minmax(0, 1fr);
    gap: 16px;
  }
  .set-nav {
    position: static;
    display: flex;
    gap: 2px;
    overflow-x: auto;
    scrollbar-width: none;
    border-bottom: 1px solid var(--line);
    padding-bottom: 8px;
  }
  .set-nav .group {
    display: contents;
  }
  .set-nav .group > span {
    display: none;
  }
}
</style>
