<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useRoute } from "vue-router";
import { del, get, logout, patch, post, put } from "../../../api";
import UiSelect from "../../../ui/UiSelect.vue";
import ReceptionLink from "../components/ReceptionLink.vue";
import AssistantsSettings from "../../settings/components/AssistantsSettings.vue";
import AgentAccounts from "../../agent/components/AgentAccounts.vue";
import SharedQueries from "../../remote/components/SharedQueries.vue";
import MyCloudLevels from "../../agent/components/security/MyCloudLevels.vue";
import MyDecisionPlan from "../../agent/components/decision/MyDecisionPlan.vue";
import MemberQuietHours from "../components/MemberQuietHours.vue";
import ModuleSlot from "../../ModuleSlot.vue";
import NotifyOutlets from "../../asks/components/NotifyOutlets.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import ChipPicker from "../../../ui/ChipPicker.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import HelpText from "../../../ui/HelpText.vue";
import LarkDocExclusions from "../../intake/components/LarkDocExclusions.vue";
import RunAsConsents from "../../rules/components/RunAsConsents.vue";
import MonoLine from "../../../ui/MonoLine.vue";
import { fmtTime, state, toast } from "../../../store";
import { confirmDialog } from "../../../lib/dialog";
import { featureOn as active, kindOn, moduleOn, hasCap, capAnywhere } from "../../../lib/caps";
import { OTHERS, othersLabel, spaceOthersOptions, type Others } from "../../../lib/session-others";
import { ownerCalled } from "../../../lib/owner-name";
import { selfHint, SWITCH_LABEL, usesText, type AssistView } from "../lib/member-assist";
import Icon from "../../../ui/Icon.vue";
import { LEVEL_HINT, LEVEL_NAME, contents } from "../../plugins/lib/telemetry";

/**
 * One's own account (src/auth): who I am, the providers I can log in with (binding another one),
 * where I am logged in (signing a device out). Everyone has this page; the owner manages the others
 * in 设置 → 成员.
 */
type Identity = { channel: string; externalId: string; kind: "login" | "alias"; display: string; appId: string | null; provider: string; createdAt: string; verifiedAt: string | null };
type Session = { id: string; via: string; restricted: boolean; createdAt: string; lastSeenAt: string; ip: string; userAgent: string; current: boolean };
type Provider = { id: string; label: string; unavailable: string | null; primary: boolean };
type Account = {
  user: { id: string; name: string; role: string; status: string; email: string | null; avatar: string | null; loginAny: boolean };
  via: "local" | "token" | "session";
  restricted: boolean;
  identities: Identity[];
  sessions: Session[];
  providers: Provider[];
  ownerSeesPersonal: boolean;
};

const route = useRoute();
const acc = ref<Account | null>(null);
const loginProviders = computed(() => acc.value?.providers.filter(provider => provider.id !== "lark" || moduleOn("lark")) ?? []);
// Spaces this person manages (space.manage): their members, by user id. The owner does this in 设置 → 成员.
type Member = { id: string; name: string; spaceRole: string };
const managed = computed(() => (state.me && state.me.role !== "owner" ? state.spaces.filter((s) => s.kind !== "personal" && (state.me!.manages ?? []).includes(s.id)) : []));
const members = ref<Record<string, Member[]>>({});
/** Plugins that receive a member's runs (GET /api/me `telemetry`); the owner grants these in 设置 → 插件, so it is not repeated for them. */
const telemetry = computed(() => (state.me && state.me.role !== "owner" ? state.me.telemetry ?? [] : []));
const spaceRoles = ref<{ id: string; name: string }[]>([]);
const addForm = ref<Record<string, { user: string; role: string }>>({});
async function loadManaged() {
  if (!managed.value.length) return;
  const r = await get<{ roles: { id: string; name: string; scope: string }[] }>("/api/access/roles");
  spaceRoles.value = r.roles.filter((x) => x.scope === "space");
  for (const s of managed.value) {
    members.value[s.id] = await get<Member[]>(`/api/spaces/${s.id}/members`);
    addForm.value[s.id] ??= { user: "", role: "reader" };
  }
}
/** A space's Feishu documents shown in full only to those Feishu lets read them (src/kernel/identity/visibility.ts). */
async function setLarkAccess(space: string, on: boolean) {
  try {
    await patch(`/api/spaces/${space}`, { settings: { larkAccess: on } });
    const s = state.spaces.find((x) => x.id === space);
    if (s) s.settings = { ...s.settings, larkAccess: on };
    toast(on ? "已打开：飞书文档要各人在飞书里有权限才能看全文" : "已关闭：空间成员都能看", "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
// Who I am arrives with the frame (App.vue): load once it is known.
watch(() => managed.value.map((s) => s.id).join(), () => void loadManaged().catch((e) => toast((e as Error).message, "error")));
async function setMember(space: string, user: string, role: string | null) {
  try {
    await put(`/api/spaces/${space}/members/${encodeURIComponent(user)}`, { role });
    members.value[space] = await get<Member[]>(`/api/spaces/${space}/members`);
    if (addForm.value[space]) addForm.value[space].user = "";
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
const notice = computed(() =>
  typeof route.query.error === "string" ? { kind: "err", text: route.query.error } : typeof route.query.connected === "string" ? { kind: "ok", text: "已连接，新授权的权限已生效" } : typeof route.query.bound === "string" ? { kind: "ok", text: "已绑定" } : null,
);
// Connected platforms (src/kernel/identity/connections/connections.ts): features turned on one at a time (an incremental authorization each).
type Feature = { id: string; label: string; description: string; on?: boolean; paused?: boolean; lacking?: string[] };
type ShareScope = "self" | "members" | "all";
type Conn = { id: string; provider: string; label: string; accountName: string; status: "active" | "expired" | "error"; scopes: string[]; features: Feature[]; background: boolean; lastError: string | null; updatedAt: string; capture?: { group: boolean; p2p: boolean; docs: boolean }; sharing?: { scope: ShareScope; members: string[] } };
type KeyField = { key: string; label: string; secret: boolean; optional: boolean; hint: string };
type Available = { id: string; label: string; unavailable: string | null; group: string; docs: string; identity: boolean; credentials: KeyField[] | null; features: Feature[] };
type Connections = { connections: Conn[]; available: Available[]; may: boolean; shareWith?: { id: string; name: string }[]; sharedWithMe?: { provider: string; owner: string; ownerName: string }[] };
const conns = ref<Connections | null>(null);
const picked = ref<Record<string, string[]>>({});
// A call ran into a missing scope (a link from a notification): ask for just that one.
const askScopes = computed(() => (moduleOn("lark") && route.query.connect === "lark" && typeof route.query.scopes === "string" ? route.query.scopes : ""));
// The owner reads and writes Feishu through lark-cli's own login (设置 → 渠道), not a connection here.
const connQuery = ref("");
const offeredProviders = computed(() => (conns.value?.available ?? []).filter((p) => p.id !== "lark" || (moduleOn("lark") && state.me?.role !== "owner")));
// Connected ones first; a search box once there are more than a few.
const shownProviders = computed(() => {
  const q = connQuery.value.trim().toLowerCase();
  return offeredProviders.value
    .filter((p) => !q || p.label.toLowerCase().includes(q) || p.id.includes(q) || p.group.includes(q))
    .sort((a, b) => Number(!!connOf(b.id)) - Number(!!connOf(a.id)));
});
const keyDraft = ref<Record<string, Record<string, string>>>({});
async function connectKey(p: Available) {
  try {
    conns.value = { ...conns.value!, ...(await post<{ connections: Conn[] }>(`/api/auth/connections/${p.id}/credentials`, { values: keyDraft.value[p.id] ?? {} })) };
    keyDraft.value[p.id] = {};
    toast(`已连接${p.label}`, "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
const connOf = (provider: string) => conns.value?.connections.find((c) => c.provider === provider) ?? null;
// Things kept in sync from connected platforms (src/kernel/modules/plugins/catalog/platforms.ts): set up by asking an agent, listed and removed here.
type Watch = { id: string; provider: string; kind: string; target: string; title: string; spaceId: string; lastRunAt: string | null; lastError: string | null };
const watches = ref<Watch[]>([]);
const watchesOf = (provider: string) => watches.value.filter((w) => w.provider === provider);
async function syncWatch(w: Watch) {
  try {
    watches.value = (await post<{ watches: Watch[] }>(`/api/auth/watches/${w.id}/sync`)).watches;
    toast("已同步", "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
async function dropWatch(w: Watch) {
  if (!(await confirmDialog(`不再同步“${w.title || w.target}”？`, { message: "已经存下的材料保留。", okText: "不再同步" }))) return;
  watches.value = (await del<{ watches: Watch[] }>(`/api/auth/watches/${w.id}`)).watches;
}
async function loadConnections() {
  conns.value = await get<Connections>("/api/auth/connections");
  watches.value = (await get<{ watches: Watch[] }>("/api/auth/watches").catch(() => ({ watches: [] }))).watches;
  // A platform with one thing to turn on has it chosen already.
  for (const a of conns.value.available) {
    picked.value[a.id] ??= a.features.length === 1 ? [a.features[0].id] : [];
    keyDraft.value[a.id] ??= {};
  }
}
/** Turn a granted feature off in omem or back on; Feishu keeps the grant either way. */
async function useFeature(provider: string, f: Feature, on: boolean) {
  try {
    conns.value = { ...conns.value!, ...(await put<{ connections: Conn[] }>(`/api/auth/connections/${provider}/features/${f.id}`, { on })) };
    toast(on ? `omem 会用「${f.label}」` : `omem 不再用「${f.label}」；飞书那边的授权还在`, "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
/** Which Feishu chats omem saves in the background; granting the messages features alone saves nothing. */
async function setCapture(patch: { group?: boolean; p2p?: boolean; docs?: boolean }) {
  try {
    conns.value = { ...conns.value!, ...(await put<{ connections: Conn[] }>("/api/auth/connections/lark/capture", patch)) };
    toast("已保存采集范围", "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
const featureOn = (c: Conn, id: string) => c.features.some((f) => f.id === id && f.on && !f.paused);
/**
 * Sharing a connection with members (src/kernel/identity/connections/connection-sharing.ts), on platforms that allow it: they
 * use it when they have not connected their own. 指定成员 is saved once someone is picked.
 */
const SHARE_LABEL: Record<ShareScope, string> = { self: "只给自己", members: "指定成员", all: "所有成员" };
const sharePicking = ref<Record<string, boolean>>({});
const sharePeople = computed(() => (conns.value?.shareWith ?? []).map((u) => ({ value: u.id, label: u.name })));
const shareScopeOf = (c: Conn) => (sharePicking.value[c.provider] ? "members" : c.sharing?.scope ?? "self");
const shareOptions = (c: Conn) => (["self", "members", "all"] as ShareScope[]).filter((s) => s !== "members" || sharePeople.value.length || c.sharing?.scope === "members").map((s) => ({ value: s, label: SHARE_LABEL[s] }));
const sharedFrom = (provider: string) => conns.value?.sharedWithMe?.find((s) => s.provider === provider) ?? null;
function chooseShare(c: Conn, scope: ShareScope) {
  if (scope === "members" && c.sharing?.scope !== "members") sharePicking.value = { ...sharePicking.value, [c.provider]: true };
  else {
    sharePicking.value = { ...sharePicking.value, [c.provider]: false };
    if (scope !== c.sharing?.scope) void shareConn(c, scope, []);
  }
}
async function shareConn(c: Conn, scope: ShareScope, members: string[]) {
  sharePicking.value = { ...sharePicking.value, [c.provider]: false };
  try {
    conns.value = { ...conns.value!, ...(await put<{ connections: Conn[] }>(`/api/auth/connections/${c.provider}/sharing`, { scope, members: scope === "members" ? members : [] })) };
    toast(scope === "self" ? "已保存：只给你自己用" : scope === "all" ? "已保存：所有成员都能用" : `已保存：${members.length} 位成员能用`, "ok");
  } catch (e) {
    toast((e as Error).message, "error");
    await loadConnections();
  }
}
function connect(provider: string, features: string[], scopes = "") {
  const q = new URLSearchParams({ purpose: "connect" });
  if (features.length) q.set("features", features.join(","));
  if (scopes) q.set("scopes", scopes);
  location.href = `/api/auth/${provider}/start?${q}`;
}
/** A platform's features that are not granted yet, and the ones of them ticked to authorize together. */
// What the platform app has not enabled for a feature (marked on `available`): it cannot be authorized until the owner enables it.
const lackingOf = (p: Available, id: string) => p.features.find((f) => f.id === id)?.lacking ?? null;
const pendingOf = (p: Available) => (connOf(p.id)?.features ?? p.features).filter((f) => !f.on && !lackingOf(p, f.id)).map((f) => f.id);
const chosenOf = (p: Available) => (picked.value[p.id] ?? []).filter((id) => pendingOf(p).includes(id));
function pickAll(p: Available) {
  const all = pendingOf(p);
  picked.value[p.id] = chosenOf(p).length === all.length ? [] : all;
}
async function disconnectProvider(c: Conn) {
  if (!(await confirmDialog(`断开${c.label}连接？`, { message: "omem 不再以你的身份读写，已经保存的内容保留。之后要用再连接。", okText: "断开", danger: true }))) return;
  try {
    await del(`/api/auth/connections/${c.provider}`);
    await loadConnections();
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
// Each platform's permissions, Feishu's capture choices and synced items stay folded until opened: a
// platform with many features would otherwise push everything below it off the page.
const openProv = ref<Record<string, boolean>>({});
const provOpen = (id: string) => !!openProv.value[id] || (id === "lark" && !!askScopes.value);
const toggleProv = (id: string) => (openProv.value[id] = !provOpen(id));
/** The line next to a folded platform: how much of it is on. */
function provSummary(p: Available) {
  const c = connOf(p.id);
  if (p.credentials) return c ? "用 key 连接" : "填一个 key 就能连接";
  const fs = c?.features ?? p.features;
  const on = c ? fs.filter((f) => f.on && !f.paused).length : 0;
  const n = watchesOf(p.id).length;
  return [c ? `已打开 ${on} / ${fs.length} 项权限` : `${fs.length} 项权限可选`, n ? `定时同步 ${n} 项` : ""].filter(Boolean).join(" · ");
}
/** Connecting from a folded card: with nothing chosen yet, open it to choose first. */
function connectFolded(p: Available) {
  const chosen = chosenOf(p);
  if (p.credentials || !chosen.length) openProv.value[p.id] = true;
  else connect(p.id, chosen);
}
const VIA: Record<string, string> = { lark: "飞书", link: "机器人登录链接", cli: "命令行（omem open）", invite: "邀请", local: "本机", token: "令牌" };

/** API tokens of mine (omem login, omem user token): the command line and MCP on my own computers. */
type Token = { id: string; label: string; client: string; createdAt: string; lastUsedAt: string | null };
const tokens = ref<Token[] | null>(null);
const origin = location.origin;
async function loadTokens() {
  tokens.value = (await get<{ tokens: Token[] }>("/api/auth/tokens")).tokens;
}
async function revokeToken(t: Token) {
  if (!(await confirmDialog("撤销这个令牌？", { message: `${t.client || t.label || "这个令牌"} 上的 omem 命令行和 MCP 之后连不上，要在那台电脑上重新 omem login。`, okText: "撤销", danger: true }))) return;
  try {
    tokens.value = (await del<{ tokens: Token[] }>(`/api/auth/tokens/${t.id}`)).tokens;
    toast("已撤销", "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
const viaLabel = (v: string) => VIA[v] ?? acc.value?.providers.find((p) => p.id === v)?.label ?? v;
const logins = computed(() => (acc.value?.identities ?? []).filter((i) => i.kind === "login"));
const aliases = computed(() => (acc.value?.identities ?? []).filter((i) => i.kind === "alias"));
const bound = (p: Provider) => logins.value.some((i) => i.provider === p.label);
const device = (ua: string) => {
  const os = /Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "macOS" : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Linux/.test(ua) ? "Linux" : "";
  const app = /Lark|Feishu/.test(ua) ? "飞书" : /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "";
  return [app, os].filter(Boolean).join(" · ") || "浏览器";
};

async function load() {
  acc.value = await get<Account>("/api/auth/account");
}
function bind(p: Provider) {
  location.href = `/api/auth/${p.id}/start?purpose=bind`;
}
async function unbind(i: Identity) {
  if (!(await confirmDialog(`解绑${i.provider}账号？`, { message: `${i.display || i.externalId} 之后不能再用来登录这个账号。`, okText: "解绑", danger: true }))) return;
  try {
    await del("/api/auth/identities", { channel: i.channel, externalId: i.externalId });
    await load();
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
async function signOut(s: Session) {
  if (s.current) return logout();
  try {
    await del(`/api/auth/sessions/${s.id}`);
    await load();
    toast("已让那台设备退出", "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
/**
 * 助手替我做的事 (GET/PUT /api/me/assist, src/kernel/identity/member-assist.ts): what the owner turned on for me — the
 * routine work on my lines and whose AI it uses, the review when a flow of mine ends, my daily item
 * card and whether item notices reach my Feishu. The last two are mine to turn off.
 */
const assist = ref<AssistView | null>(null);
async function loadAssist() {
  if (!state.me || state.me.role === "owner" || state.me.role === "observer" || !active("items") || !capAnywhere("items.edit")) return;
  assist.value = await get<AssistView>("/api/me/assist").catch(() => null);
}
const routine = computed(() => assist.value?.routine ?? null);
async function setSelf(key: "push" | "today" | "groupAsk", on: boolean) {
  try {
    assist.value = await put<AssistView>("/api/me/assist", { [key]: on });
    toast(on ? "已打开" : "已关掉", "ok");
  } catch (e) {
    toast((e as Error).message, "error");
    assist.value = await get<AssistView>("/api/me/assist").catch(() => assist.value);
  }
}
// What someone else's message does to a turn I started (GET/PUT /api/me/sessions/settings); the owner sets the default in 设置 → 代你回复.
type OthersSettings = { others: Others | null; defaultOthers: Others; effectiveOthers: Others };
const OTHERS_HINT: Record<Others, string> = {
  follow: "补充和改方向都照做；我没要求过的改动会先向我确认。",
  material: "对我原来的事有帮助就采纳；改目标或另加要求要我确认。",
  separate: "不并入我的这一轮，别人的消息另开一个会话处理。",
};
const sessionOthers = ref<OthersSettings | null>(null);
const othersOptions = [{ value: "", label: "沿用空间设置" }, ...OTHERS];
const savingOthers = ref(new Set<string>());
async function setSpaceOthers(id: string, value: string) {
  if (savingOthers.value.has(id)) return;
  savingOthers.value.add(id);
  try {
    const sessionOthers = value || null;
    await patch(`/api/spaces/${id}`, { settings: { sessionOthers } });
    const space = state.spaces.find(s => s.id === id);
    if (space) space.settings = { ...space.settings, sessionOthers };
    toast(sessionOthers ? "已保存空间设置" : "已沿用实例设置", "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  } finally { savingOthers.value.delete(id); }
}
async function loadOthers() {
  sessionOthers.value = await get<OthersSettings>("/api/me/sessions/settings").catch(() => null);
}
async function setOthers(v: string) {
  try {
    sessionOthers.value = await put<OthersSettings>("/api/me/sessions/settings", { others: v || null });
    toast("已保存", "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
const ownerName = computed(() => ownerCalled(state.me));
// 判断方案: members change their own layer here (src/kernel/asks/plans/manage.ts planEditor); the owner does it in 设置 → 决策.
const planEditor = computed(() => !!state.me && !["owner", "viewer", "observer"].includes(state.me.role));
const routineHint = computed(() => {
  const r = routine.value;
  if (!r) return "";
  const what = "每天看一次你自己的线：写现状、提下一步、跟进没动的事、问要不要结束。";
  if (!r.on) return `${what}要花 AI 的钱，只有${ownerName.value}能打开。`;
  const use = r.sources?.find((s) => s.ok);
  const count = r.perDay !== undefined ? `今天 ${r.today ?? 0}/${r.perDay} 次。` : "";
  return r.ready ? `${what}现在走${use?.label ?? "能用的账号"}。${count}` : `开着，但现在不会跑：${r.reason ?? "没有可用的 AI 账号"}。`;
});
onMounted(() => Promise.all([load(), loadManaged(), loadConnections(), loadTokens(), loadAssist(), loadOthers()]).catch((e) => toast((e as Error).message, "error")));
</script>

<template>
  <div class="page stack account">
    <div class="page-head"><div><h1>账号</h1><p>登录方式和登录过的设备。</p></div></div>
    <div v-if="notice" class="card pad small" :class="notice.kind === 'err' ? 'err' : 'ok'">{{ notice.text }}</div>
    <Skeleton v-if="!acc" variant="text" :rows="6" />
    <template v-else>
      <div class="card pad row who">
        <img v-if="acc.user.avatar" :src="acc.user.avatar" alt="" class="avatar" referrerpolicy="no-referrer" />
        <div class="stack tight">
          <strong>{{ acc.user.name }}</strong>
          <span class="muted small">{{ acc.user.id }}{{ acc.user.email ? ` · ${acc.user.email}` : "" }} · {{ acc.user.role === "owner" ? "omem 的主人" : "成员" }}</span>
          <span class="muted small">这次是{{ viaLabel(acc.via) }}{{ acc.via === "session" ? "登录" : "访问" }}</span>
        </div>
        <span class="spacer" />
        <button v-if="acc.via === 'session' || acc.via === 'token'" class="btn sm" @click="logout">退出登录</button>
      </div>
      <p v-if="acc.user.role !== 'owner'" class="muted small">{{ acc.ownerSeesPersonal
        ? "omem 的主人能看到所有空间，包括你的个人空间。"
        : "omem 的主人已关闭查看成员个人空间的权限，当前看不到你的个人空间。" }}</p>

      <h2 class="section-title">登录方式</h2>
      <div class="list">
        <div v-for="p in loginProviders" :key="p.id" class="card pad row wrap">
          <strong>{{ p.label }}</strong>
          <span v-if="p.primary" class="badge accent">主要登录方</span>
          <span class="spacer" />
          <template v-if="bound(p)">
            <span v-for="i in logins.filter((x) => x.provider === p.label)" :key="i.externalId" class="row tight-row">
              <span class="muted small">{{ i.display || i.externalId }}</span>
              <button v-if="!p.primary || acc.user.role === 'owner'" class="btn ghost sm danger" @click="unbind(i)">解绑</button>
            </span>
          </template>
          <button v-else class="btn sm" :disabled="!!p.unavailable" :title="p.unavailable ?? ''" @click="bind(p)">绑定</button>
        </div>
        <p v-if="!loginProviders.length" class="muted small">还没有打开任何登录方式。</p>
      </div>
      <p v-if="aliases.length" class="muted small aliases"><span>渠道里的身份（机器人靠它认出你）：</span><span v-for="a in aliases" :key="`${a.provider}:${a.externalId}`" class="alias">{{ a.provider }} <MonoLine :text="a.externalId" copy /></span></p>

      <ReceptionLink v-if="moduleOn('lark') && hasCap('lark.reception')" />
      <AssistantsSettings v-if="moduleOn('lark')" own />

      <h2 class="section-title">已连接的应用</h2>
      <div v-if="askScopes" class="card pad stack warn-box">
        <strong>需要补一项飞书权限</strong>
        <p class="small">助手刚才以你的身份用飞书时缺少权限：<span class="mono">{{ askScopes }}</span>。授权后再让助手试一次。</p>
        <div class="row"><button class="btn sm primary" @click="connect('lark', [], askScopes)">去飞书授权</button></div>
      </div>
      <HelpText>连接后，助手和后台采集以你的身份读你在这个平台上能看到的内容；写入（文档、表格）不在你自己的文件里时先问你。令牌只存在运行 omem 的这台机器上。<template v-if="state.me?.role === 'owner'">你本人用 lark-cli 的登录读写飞书（设置 → 采集），不用在这里连接；可以连接的其他平台在 设置 → 采集 → 其他平台 里开放。</template></HelpText>
      <div v-if="conns && !conns.may" class="card pad muted small">你的角色不能连接第三方平台，需要的话请 omem 的主人调整。</div>
      <input v-if="offeredProviders.length > 6" v-model="connQuery" class="input" type="search" placeholder="搜平台" aria-label="搜可以连接的平台" />
      <div v-for="p in shownProviders" :key="p.id" class="card pad stack prov" :class="{ open: provOpen(p.id) }">
        <div class="row wrap prov-head">
          <button type="button" class="prov-toggle" :aria-expanded="provOpen(p.id)" :aria-label="`${provOpen(p.id) ? '收起' : '展开'}${p.label}的权限`" @click="toggleProv(p.id)">
            <Icon name="right" :size="14" class="chev" />
            <strong>{{ p.label }}</strong>
          </button>
          <span v-if="!connOf(p.id)" class="badge">未连接</span>
          <span v-else-if="connOf(p.id)!.status !== 'active'" class="badge danger">需要重新授权</span>
          <span v-else class="badge ok">已连接</span>
          <span v-if="connOf(p.id)?.accountName" class="muted small acct" :title="connOf(p.id)!.accountName">{{ connOf(p.id)!.accountName }}</span>
          <span v-if="connOf(p.id)?.status === 'active' && !connOf(p.id)!.background" class="badge warn">只在你在线时可用</span>
          <span class="spacer" />
          <button v-if="connOf(p.id) && connOf(p.id)!.status !== 'active' && !p.credentials" class="btn sm primary" @click="connect(p.id, connOf(p.id)!.features.filter((f) => f.on).map((f) => f.id))">重新授权</button>
          <button v-if="connOf(p.id)" class="btn ghost sm danger" @click="disconnectProvider(connOf(p.id)!)">断开</button>
          <button v-else-if="!provOpen(p.id)" class="btn sm" :disabled="!conns?.may || !!p.unavailable" @click="connectFolded(p)">连接</button>
        </div>
        <button v-if="!provOpen(p.id)" type="button" class="lnk small muted prov-sum" @click="toggleProv(p.id)">{{ provSummary(p) }}</button>
        <p v-if="p.unavailable" class="small warn-text">暂时不能用：{{ p.unavailable }}</p>
        <p v-if="!provOpen(p.id) && connOf(p.id)?.lastError" class="small warn-text">{{ connOf(p.id)!.lastError }}</p>
        <template v-if="provOpen(p.id)">
        <template v-if="p.credentials">
          <p v-if="!connOf(p.id)" class="muted small">在{{ p.label }}里生成一个 key 填在这里，omem 先用它试一次再保存。<a v-if="p.docs" :href="p.docs" target="_blank" rel="noopener noreferrer">怎么生成</a></p>
          <template v-if="!connOf(p.id) || connOf(p.id)!.status !== 'active'">
            <label v-for="f in p.credentials" :key="f.key" class="field">
              <span>{{ f.label }}<span v-if="f.optional" class="muted">（可不填）</span></span>
              <input v-model="keyDraft[p.id][f.key]" class="input" :type="f.secret ? 'password' : 'text'" autocomplete="off" />
              <span v-if="f.hint" class="hint">{{ f.hint }}</span>
            </label>
            <div class="row"><button class="btn sm primary" :disabled="!conns?.may || !!p.unavailable" @click="connectKey(p)">连接{{ p.label }}</button></div>
          </template>
        </template>
        <div v-else class="features">
          <div v-for="f in connOf(p.id)?.features ?? p.features" :key="f.id" class="row wrap feature">
            <div class="stack tight">
              <span>{{ f.label }}</span>
              <span class="muted small">{{ f.description }}</span>
              <span v-if="!f.on && lackingOf(p, f.id)" class="warn-text small">omem 的应用还没开通这项要用的权限（{{ lackingOf(p, f.id)!.join("、") }}），请 omem 的主人开通</span>
            </div>
            <span class="spacer" />
            <template v-if="f.on && f.id !== 'offline'">
              <span v-if="f.paused" class="badge">已在 omem 里关掉</span>
              <UiCheckbox :model-value="!f.paused" switch size="sm" :aria-label="`omem 使用${f.label}`" @change="(v) => useFeature(p.id, f, v)" />
            </template>
            <span v-else-if="f.on" class="badge accent">已打开</span>
            <span v-else-if="lackingOf(p, f.id)" class="badge">暂不可用</span>
            <UiCheckbox v-else v-model="picked[p.id]" :value="f.id" size="sm" :disabled="!conns?.may || !!p.unavailable" :aria-label="f.label" />
          </div>
          <!-- What is not granted yet is ticked and authorized in one go, connected or not: one trip to the platform. -->
          <div v-if="pendingOf(p).length" class="row wrap">
            <button class="btn sm primary" :disabled="!conns?.may || !!p.unavailable || !chosenOf(p).length" @click="connect(p.id, chosenOf(p))">{{ connOf(p.id) ? `授权选中的 ${chosenOf(p).length} 项` : `连接${p.label}` }}</button>
            <button v-if="pendingOf(p).length > 1" class="btn ghost sm" :disabled="!conns?.may || !!p.unavailable" @click="pickAll(p)">{{ chosenOf(p).length === pendingOf(p).length ? "全不选" : "全选" }}</button>
          </div>
        </div>
        <div v-if="p.id === 'lark' && connOf('lark')?.capture" class="stack tight capture">
          <strong class="small">采集到 omem</strong>
          <p v-if="kindOn('chats')" class="muted small">授权消息只让助手在你让它看时读。要把聊天保存到你的个人空间（之后能检索、整理），在这里打开；默认不采集。每次读最近活跃的 30 个会话，已经在共享空间里的群不再存一份。文档是你最近打开过的，连同它们链接的文档。</p>
          <div v-if="kindOn('chats')" class="row wrap feature">
            <div class="stack tight"><span>群聊</span><span class="muted small">{{ featureOn(connOf('lark')!, "messages") ? "你所在的群" : "先授权“群聊消息”" }}</span></div>
            <span class="spacer" />
            <UiCheckbox :model-value="connOf('lark')!.capture!.group" switch size="sm" :disabled="!featureOn(connOf('lark')!, 'messages')" aria-label="采集群聊" @change="(v) => setCapture({ group: v })" />
          </div>
          <div v-if="kindOn('chats')" class="row wrap feature">
            <div class="stack tight"><span>单聊</span><span class="muted small">{{ featureOn(connOf('lark')!, "messages-p2p") ? "你和别人的私聊" : "先授权“单聊消息”" }}</span></div>
            <span class="spacer" />
            <UiCheckbox :model-value="connOf('lark')!.capture!.p2p" switch size="sm" :disabled="!featureOn(connOf('lark')!, 'messages-p2p')" aria-label="采集单聊" @change="(v) => setCapture({ p2p: v })" />
          </div>
          <div class="row wrap feature">
            <div class="stack tight"><span>读过的文档</span><span class="muted small">{{ featureOn(connOf('lark')!, "docs") ? "你最近一周打开过的飞书文档" : "先授权“飞书文档”" }}</span></div>
            <span class="spacer" />
            <UiCheckbox :model-value="connOf('lark')!.capture!.docs" switch size="sm" :disabled="!featureOn(connOf('lark')!, 'docs')" aria-label="采集读过的文档" @change="(v) => setCapture({ docs: v })" />
          </div>
          <LarkDocExclusions v-if="featureOn(connOf('lark')!, 'docs')" :disabled="!connOf('lark')!.capture!.docs" />
        </div>
        <div v-if="connOf(p.id)?.sharing" class="stack tight capture">
          <strong class="small">共享给成员</strong>
          <p class="muted small">没连{{ p.label }}的成员可以用你的连接读稿子、发评论；{{ p.label }}里显示的是你的名字，评论末尾会注明是谁让发的，每次写都记审计。</p>
          <div class="row wrap feature">
            <UiSegmented :model-value="shareScopeOf(connOf(p.id)!)" size="sm" :aria-label="`${p.label}连接共享给谁`" :options="shareOptions(connOf(p.id)!)" @change="(v) => chooseShare(connOf(p.id)!, v as ShareScope)" />
            <ChipPicker v-if="shareScopeOf(connOf(p.id)!) === 'members' && sharePeople.length" :model-value="connOf(p.id)!.sharing!.members" :options="sharePeople" labels add-label="＋ 成员" @update:model-value="(m: string[]) => shareConn(connOf(p.id)!, m.length ? 'members' : 'self', m)" />
            <span v-if="sharePicking[p.id]" class="small muted">选了人才保存</span>
          </div>
        </div>
        <p v-if="!connOf(p.id) && sharedFrom(p.id)" class="muted small">{{ sharedFrom(p.id)!.ownerName }} 把{{ p.label }}连接共享给了你：你没连时助手用它读写，{{ p.label }}里显示的是对方的名字。</p>
        <p v-if="connOf(p.id) && !p.credentials" class="muted small">关掉的功能 omem 不再使用，{{ p.label }}那边的授权还在；要连授权一起撤销，在{{ p.label }}里取消对这个应用的授权。</p>
        <p v-if="connOf(p.id)?.lastError" class="small warn-text">{{ connOf(p.id)!.lastError }}</p>
        <div v-if="watchesOf(p.id).length" class="stack tight">
          <span class="small muted">定时同步（让助手“盯着”某个文件、页面或仓库后出现在这里）：</span>
          <div v-for="w in watchesOf(p.id)" :key="w.id" class="row wrap feature">
            <div class="stack tight">
              <span>{{ w.title || w.target }}</span>
              <span class="muted small">{{ w.kind }} {{ w.target }} → 空间 {{ w.spaceId }} · {{ w.lastRunAt ? `上次 ${fmtTime(w.lastRunAt)}` : "还没同步" }}</span>
              <span v-if="w.lastError" class="small warn-text">{{ w.lastError }}</span>
            </div>
            <span class="spacer" />
            <button class="btn ghost sm" @click="syncWatch(w)">立即同步</button>
            <button class="btn ghost sm danger" @click="dropWatch(w)">不再同步</button>
          </div>
        </div>
        </template>
      </div>
      <p v-if="conns && !shownProviders.length && state.me?.role !== 'owner'" class="muted small">omem 还没有可以连接的平台。</p>
      <ModuleSlot place="account" />

      <SharedQueries v-if="moduleOn('queries')" />
      <AgentAccounts />
      <MyCloudLevels />

      <!-- 助手替我做的事 (src/kernel/identity/member-assist.ts): what the owner turned on for me; the last two are mine to turn off. -->
      <template v-if="assist && routine">
        <h2 class="section-title">助手替我做的事</h2>
        <p class="muted small sec-note">{{ ownerName }}给你开了哪些、现在能不能跑。推到飞书和每天的事项卡你可以自己关；例行推进和用谁的 AI 要花钱，只有{{ ownerName }}能开。</p>
        <div class="card pad stack assist">
          <div v-if="active('lines')" class="row wrap feature">
            <div class="stack tight">
              <span>{{ SWITCH_LABEL.routine }}<span class="badge" :class="routine.on ? (routine.ready ? 'accent' : 'warn') : ''">{{ routine.on ? (routine.ready ? "开着" : "开着，现在不跑") : "没开" }}</span></span>
              <span class="muted small">{{ routineHint }}</span>
            </div>
          </div>
          <div v-if="active('lines') && routine.on" class="stack tight small">
            <span class="muted">用谁的 AI：{{ usesText(assist.effective.uses) }}</span>
            <ul class="sources">
              <li v-for="s in routine.sources ?? []" :key="s.use"><span :class="s.ok ? 'ok-text' : 'muted'">{{ s.ok ? "能用" : "用不了" }}</span> {{ s.label }}<template v-if="!s.ok && s.reason">：{{ s.reason }}</template></li>
            </ul>
          </div>
          <div v-if="active('flows')" class="row wrap feature">
            <div class="stack tight">
              <span>{{ SWITCH_LABEL.flowReview }}<span class="badge" :class="assist.effective.flowReview ? 'accent' : ''">{{ assist.effective.flowReview ? "开着" : "没开" }}</span></span>
              <span class="muted small">你事项上的流程走完或停下时，把写好的回顾发给你。{{ ownerName }}给你开的。</span>
            </div>
          </div>
          <div class="row wrap feature">
            <div class="stack tight">
              <span>{{ SWITCH_LABEL.today }}</span>
              <span class="muted small">{{ selfHint("today", assist, ownerName) }}</span>
            </div>
            <span class="spacer" />
            <UiCheckbox :model-value="assist.today.on" switch size="sm" :disabled="assist.today.locked" aria-label="每天一张我的事项卡" @change="(v) => setSelf('today', v)" />
          </div>
          <div v-if="moduleOn('lark')" class="row wrap feature">
            <div class="stack tight">
              <span>{{ SWITCH_LABEL.push }}</span>
              <span class="muted small">{{ selfHint("push", assist, ownerName) }}</span>
            </div>
            <span class="spacer" />
            <UiCheckbox :model-value="assist.push.on" switch size="sm" :disabled="assist.push.locked" aria-label="助手自己发起的事项提醒推到我的飞书" @change="(v) => setSelf('push', v)" />
          </div>
          <div v-if="active('lines')" class="row wrap feature">
            <div class="stack tight">
              <span>问进度时在群里 @ 我</span>
              <span class="muted small">{{ assist.self.groupAsk === false ? "不在群里 @ 你：问题只出现在工作页的“需要你处理”和每天的事项卡上。" : "机器人问你手上的事到哪了时，在相关的群里 @ 你。关掉后只在工作页和每天的事项卡上问。" }}</span>
            </div>
            <span class="spacer" />
            <UiCheckbox :model-value="assist.self.groupAsk !== false" switch size="sm" aria-label="问进度时在群里 @ 我" @change="(v) => setSelf('groupAsk', v)" />
          </div>
          <MemberQuietHours v-if="active('lines')" :assist="assist" @update="(v) => (assist = v)" />
        </div>
      </template>

      <MyDecisionPlan v-if="planEditor" />

      <template v-if="sessionOthers">
        <h2 class="section-title">别人补充我的会话</h2>
        <div class="card pad row wrap feature">
          <div class="stack tight">
            <span>我交代的事还在做，别人在同一个会话里 @ 机器人时</span>
            <span class="muted small">{{ sessionOthers.others ? OTHERS_HINT[sessionOthers.others] : `空间没设时按实例设置处理（${othersLabel(sessionOthers.defaultOthers)}）。` }}只有我能看的内容不会对别人说。</span>
          </div>
          <span class="spacer" />
          <UiSelect :model-value="sessionOthers.others ?? ''" size="sm" aria-label="别人补充我的会话时" :options="othersOptions" @change="(v) => setOthers(v as string)" />
        </div>
      </template>

      <!-- Where one's own notifications go (the owner sets theirs under 设置 → 通知与打扰). -->
      <NotifyOutlets v-if="state.me && state.me.role !== 'owner'" />

      <RunAsConsents />

      <!-- 插件上报 (docs/v2/kernel/plugin-telemetry.md): which plugins the owner lets receive this member's runs. -->
      <template v-if="telemetry.length">
        <h2 class="section-title">这些插件会收到你的运行数据</h2>
        <div class="card pad stack tight">
          <div v-for="t in telemetry" :key="t.name" class="row wrap tele-row">
            <strong>{{ t.name }}</strong>
            <span class="badge" :class="{ warn: t.level === 'content' }">{{ LEVEL_NAME[t.level] }}</span>
            <span class="muted small">{{ t.level === "content" ? `含会话内容：${contents(t.content)}` : LEVEL_HINT[t.level] }}</span>
          </div>
          <span class="muted small">{{ state.me?.ownerName ?? "主人" }}打开了这些插件的上报，你在 omem 里的运行（用时、模型、错误{{ telemetry.some((t) => t.level !== "metrics") ? "、标题" : "" }}）会交给它们发到外部系统。有疑问找{{ state.me?.ownerName ?? "主人" }}。</span>
        </div>
      </template>

      <h2 class="section-title">登录的设备</h2>
      <div v-if="!acc.sessions.length" class="card pad muted small">{{ acc.via === "local" ? "你在运行 omem 的这台机器上，不用登录。" : "没有登录的设备。" }}</div>
      <div v-else class="list">
        <div v-for="s in acc.sessions" :key="s.id" class="card pad row wrap">
          <div class="stack tight">
            <strong>{{ device(s.userAgent) }}<span v-if="s.current" class="badge">这台</span></strong>
            <span class="muted small">{{ viaLabel(s.via) }}登录 · {{ fmtTime(s.createdAt) }} · 最近 {{ fmtTime(s.lastSeenAt) }}{{ s.ip ? ` · ${s.ip}` : "" }}</span>
          </div>
          <span class="spacer" />
          <button class="btn ghost sm" @click="signOut(s)">{{ s.current ? "退出登录" : "让它退出" }}</button>
        </div>
      </div>
      <h2 class="section-title">命令行与 MCP</h2>
      <div class="card pad stack tight">
        <span class="small">在自己的电脑上用 omem 的工具（Claude Code、Codex 等通过 MCP，或终端里的 omem tool）：</span>
        <code class="mono small cmd">omem login {{ origin }}</code>
        <span class="muted small">浏览器里确认后，那台电脑拿到一个只属于你的令牌，之后 <span class="mono">omem mcp --url {{ origin }}</span> 就以你的身份、在你能看的空间里用工具。也可以用 <span class="mono">OMEM_AUTH_CMD</span> 给一条输出凭据的命令。</span>
      </div>
      <div v-if="tokens?.length" class="list">
        <div v-for="t in tokens" :key="t.id" class="card pad row wrap">
          <div class="stack tight">
            <strong>{{ t.client || t.label || "API 令牌" }}</strong>
            <span class="muted small">{{ fmtTime(t.createdAt) }} 发出 · {{ t.lastUsedAt ? `最近使用 ${fmtTime(t.lastUsedAt)}` : "还没用过" }}</span>
          </div>
          <span class="spacer" />
          <button class="btn ghost sm" @click="revokeToken(t)">撤销</button>
        </div>
      </div>
      <template v-if="managed.length">
        <h2 class="section-title">我管理的空间</h2>
        <div v-for="sp in managed" :key="sp.id" class="card pad stack">
          <div class="row wrap">
            <strong>{{ sp.name }}</strong>
            <span class="spacer" />
            <UiCheckbox v-if="moduleOn('lark')" :model-value="!!sp.settings?.larkAccess" size="sm" @change="(v) => setLarkAccess(sp.id, v)">飞书文档按各人的飞书权限显示</UiCheckbox>
          </div>
          <div class="row wrap feature">
            <div class="stack tight grow">
              <span>别人补充进行中的会话</span>
              <span class="muted small">只影响在这个空间发起、且发起人没有另选一档的会话。</span>
            </div>
            <UiSelect :model-value="sp.settings.sessionOthers ?? ''" size="sm" :aria-label="`${sp.name}的会话补充方式`"
              :disabled="savingOthers.has(sp.id)" :options="spaceOthersOptions" @change="v => setSpaceOthers(sp.id, v)" />
          </div>
          <div v-for="m in members[sp.id] ?? []" :key="m.id" class="row wrap member">
            <span>{{ m.name }} <span class="muted small mono">{{ m.id }}</span></span>
            <span class="spacer" />
            <span v-if="m.id === acc.user.id" class="badge">{{ spaceRoles.find((r) => r.id === m.spaceRole)?.name ?? m.spaceRole }}（你）</span>
            <template v-else>
              <UiSelect :model-value="m.spaceRole" size="sm" width="110px" :aria-label="`${m.name}的角色`" :options="spaceRoles.map((r) => ({ value: r.id, label: r.name }))" @change="(v) => setMember(sp.id, m.id, v)" />
              <button class="btn ghost sm danger" @click="setMember(sp.id, m.id, null)">移出</button>
            </template>
          </div>
          <div v-if="addForm[sp.id]" class="row wrap">
            <input v-model="addForm[sp.id].user" class="input" placeholder="对方的用户 id（他的账号页能看到）" />
            <UiSelect v-model="addForm[sp.id].role" size="sm" width="110px" aria-label="空间角色" :options="spaceRoles.map((r) => ({ value: r.id, label: r.name }))" />
            <button class="btn sm" :disabled="!addForm[sp.id].user.trim()" @click="setMember(sp.id, addForm[sp.id].user.trim(), addForm[sp.id].role)">加入</button>
          </div>
        </div>
      </template>
      <p v-if="acc.user.role === 'owner'" class="muted small">管理其他人：<router-link to="/settings?tab=members">设置 → 成员</router-link></p>
    </template>
  </div>
</template>

<style scoped>
.account { max-width: 760px; }
.aliases { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; min-width: 0; }
.alias { display: inline-flex; align-items: center; gap: 6px; min-width: 0; max-width: 100%; }
.cmd {
  overflow-wrap: anywhere;
}
.who {
  gap: 14px;
  min-width: 0;
}
.who .stack {
  min-width: 0;
  overflow-wrap: anywhere;
}
.avatar {
  width: 44px;
  height: 44px;
  border-radius: 50%;
  flex: none;
}
.tight {
  gap: 2px;
}
.tight-row {
  gap: 6px;
  min-width: 0;
}
.list {
  display: grid;
  gap: 8px;
}
.list .card {
  gap: 8px;
  min-width: 0;
}
.err {
  color: var(--danger);
}
.ok {
  color: var(--ok);
}
.badge {
  margin-left: 6px;
}
.prov-head {
  gap: 8px;
  min-width: 0;
}
.prov-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  cursor: pointer;
  min-width: 0;
}
.prov-toggle .chev {
  flex: none;
  color: var(--muted);
  transition: transform 0.15s;
}
.prov.open .prov-toggle .chev {
  transform: rotate(90deg);
}
.prov-head .badge {
  margin-left: 0;
}
.acct {
  min-width: 0;
  max-width: 240px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tele-row {
  gap: 4px 10px;
  align-items: baseline;
}
.prov-sum {
  align-self: flex-start;
  text-align: left;
}
.features {
  display: grid;
  gap: 6px;
}
.feature {
  border-top: 1px solid var(--line);
  padding-top: 6px;
  gap: 8px;
  min-width: 0;
}
.member {
  border-top: 1px solid var(--line);
  padding-top: 6px;
  gap: 8px;
  min-width: 0;
}
/* 助手替我做的事: the note under the heading, and each item as a row like a connection's features. */
.sec-note {
  margin: -4px 0 0;
  max-width: 62ch;
}
.assist > .feature:first-child {
  border-top: 0;
  padding-top: 0;
}
.assist .badge {
  margin-left: 8px;
}
.sources {
  margin: 0;
  padding: 0;
  list-style: none;
  display: grid;
  gap: 2px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.ok-text {
  color: var(--ok);
}
.input {
  flex: 1;
  min-width: 180px;
}
</style>
