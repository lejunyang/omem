<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute } from "vue-router";
import { del, get, onServerEvent, post } from "../../../api";
import Icon from "../../../ui/Icon.vue";
import RemoteChat from "../components/RemoteChat.vue";
import RemoteGrants from "../components/RemoteGrants.vue";
import RemoteProfiles from "../components/RemoteProfiles.vue";
import RemoteDevices from "../components/RemoteDevices.vue";
import RemoteViewerSettings from "../components/RemoteViewerSettings.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect, { type SelectOption } from "../../../ui/UiSelect.vue";
import { confirmDialog, promptDialog } from "../../../lib/dialog";
import { relTime, toast } from "../../../store";
import { hasPerm, moduleOn } from "../../../lib/caps";
import { endedMessage, endedText, expiryLabel, isEnded, type EndedGrant, type EndReason } from "../lib/remote-grants";
import { canShowRemote, canStartRemote, deviceLine, deviceName, expiresIn, kindIcon, remoteKinds, type DeviceTool, type RemoteKind } from "../lib/devices";
import { type Session, useRemoteViewer } from "../lib/remote-viewer";

type BrowserProfile = { browser: "chrome" | "edge" | "brave"; id: string; name: string };
type RemoteStatus = {
  available: boolean; version: string | null; sessions: (Session | EndedGrant)[]; profiles: string[];
  browserLogins?: { profile: string; name: string }[];
  windowAvailable: boolean; mayBrowse?: boolean; desktop?: boolean; device?: DeviceTool; emulator?: boolean;
};
type Recording = { id: string; kind: "browser" | "desktop"; goal: string; target: string; status: "recording" | "done" | "failed"; summary: Record<string, any>; conversationId: string | null; skill: string | null; createdAt: string };
type Screens = { monitors: { monitor: number; name: string; primary?: boolean; width: number; height: number }[]; windows: { window: string; title: string }[]; recordable: { resourceId: string; name: string; process: string | null }[] };

// /remote/<会话>: that session alone, filling the page (opened from 「单独打开」).
const route = useRoute();
const soloId = computed(() => (typeof route.params.id === "string" && route.params.id) || "");
const ended = ref(false);

const loading = ref(true);
const available = ref(false);
const version = ref<string | null>(null);
const sessions = ref<Session[]>([]);
const profiles = ref<string[]>([]);
const recordings = ref<Recording[]>([]);
const active = ref<Session | null>(null);
const busy = ref("");

// Opening
const kind = ref<RemoteKind>("browser");
const url = ref("");
const profile = ref("");
const browserLogins = ref<NonNullable<RemoteStatus["browserLogins"]>>([]);
const privateProfile = computed(() => profile.value.startsWith("@"));
const browserProfiles = ref<BrowserProfile[] | null>(null);
const closeRunning = ref(false);
/** A new profile: kept for good ("") or this many days. */
const keepDays = ref("");
const managing = ref(false);
const visible = ref(false);
const windowAvailable = ref(true);
const area = ref("all");
const screens = ref<Screens | null>(null);

// How the picture is sent (components/remote/RemoteViewerSettings), kept once opened.
const showSettings = ref(false);
const settingsUsed = ref(false);
const deviceTool = ref<DeviceTool | null>(null);
const emulator = ref(false);
const availability = computed(() => ({
  available: available.value, desktop: machine.value, mayBrowse: mayBrowse.value, device: deviceTool.value, sessions: sessions.value, emulator: emulator.value,
}));
const showRemote = computed(() => canShowRemote(availability.value));
const kinds = computed(() => remoteKinds(availability.value));

// The address bar a browser session's viewer does not have.
const address = ref("");

// Recording
const goal = ref("");
const recordWindow = ref("");
const startedAt = ref(0);
const tick = ref(0);
let timer: ReturnType<typeof setInterval> | null = null;
const conversationId = ref<string | null>(null);
const chat = ref<InstanceType<typeof RemoteChat>>();

const KEY = "omem.remote.conversation";
try {
  conversationId.value = localStorage.getItem(KEY);
} catch { /* private mode */ }
function setConversation(id: string | null) {
  conversationId.value = id;
  try {
    if (id) localStorage.setItem(KEY, id);
    else localStorage.removeItem(KEY);
  } catch { /* private mode */ }
}

function applyAvailability(r: RemoteStatus) {
  browserLogins.value = r.browserLogins ?? [];
  if (privateProfile.value && !browserLogins.value.some(p => p.profile === profile.value)) profile.value = "";
  mayBrowse.value = r.mayBrowse ?? hasPerm("desktop.control");
  machine.value = r.desktop ?? hasPerm("desktop.control");
  deviceTool.value = r.device ?? null;
  emulator.value = !!r.emulator;
  available.value = r.available;
  version.value = r.version;
  if (!kinds.value.some(k => k.value === kind.value)) kind.value = kinds.value[0]?.value ?? "browser";
}
async function load() {
  try {
    const r = await get<RemoteStatus>("/api/remote");
    applyAvailability(r);
    const pickDevice = route.query.tab === "device" && kinds.value.some(k => k.value === "device");
    if (pickDevice || (!r.available && kinds.value.some(k => k.value === "device"))) kind.value = "device";
    sessions.value = live(r.sessions);
    profiles.value = r.profiles;
    windowAvailable.value = r.windowAvailable;
    if (!r.windowAvailable) visible.value = false;
    if (r.available && machine.value) {
      recordings.value = await get<Recording[]>("/api/remote/recordings");
      void loadBrowserProfiles();
    }
    if (r.available && !pickDevice) openFromLink();
    if (soloId.value) {
      const s = sessions.value.find((x) => x.id === soloId.value);
      const gone = r.sessions.find((x): x is EndedGrant => isEnded(x) && x.id === soloId.value);
      if (s) await show(s);
      else if (gone) lost.value = endedText(gone.ended, null);
      else ended.value = true;
    }
    // Back on the page with a session still open: show it again (the viewer cookie comes with it).
    else if (!active.value && !pickDevice && sessions.value.length) await show(sessions.value[0]);
  } finally {
    loading.value = false;
  }
}
/**
 * Opening browser sessions and the picture settings are for the owner and whoever has `remote.browser`
 * (`mayBrowse`); the desktop, recording and copying this machine's own browser logins only for the owner
 * (`machine`). Others' browsers never reach this machine's addresses (src/adapters/remote/bridge/browser-guard.ts).
 * Someone handed a session only sees the sessions handed to them.
 */
const mayBrowse = ref(hasPerm("desktop.control"));
const machine = ref(hasPerm("desktop.control"));
const canControl = computed(() => canStartRemote(availability.value));
const canAdjust = computed(() => machine.value ? available.value || deviceTool.value?.available :
  mayBrowse.value && available.value && (active.value?.kind ?? kind.value) !== "device");
/** The owner opening a browser to hand to members: kept off this machine's addresses like theirs. */
const forMembers = ref(false);
/**
 * A link that opens one's own long-lived profile at once (`#/remote?profile=后台&url=https://…`): sent to
 * someone to log in on a site in their own profile, which later work reuses.
 */
let linkUsed = false;
function openFromLink() {
  if (linkUsed || !mayBrowse.value || active.value) return;
  const p = typeof route.query.profile === "string" ? route.query.profile.trim().slice(0, 40) : "";
  const u = typeof route.query.url === "string" && /^https?:\/\//.test(route.query.url) ? route.query.url : "";
  if (p.startsWith("@") || !p && !u) return;
  linkUsed = true;
  const same = sessions.value.find((s) => s.mine !== false && s.kind === "browser" && p && s.browser?.profile === p);
  if (same) return void show(same);
  kind.value = "browser";
  profile.value = p;
  url.value = u;
  if (p && !profiles.value.includes(p)) profiles.value.push(p);
  void open();
}
/** Said in place of the picture when a session handed to this person was taken back or ran out. */
const lost = ref("");
/** The session whose 交给成员 sheet is open. */
const grantsFor = ref<string | null>(null);
const grantsSession = computed(() => sessions.value.find((s) => s.id === grantsFor.value) ?? null);

/** The list without the grants that ended lately (`GET /api/remote` lists those too, with why). */
const live = (list: (Session | EndedGrant)[]) => list.filter((s): s is Session => !isEnded(s));
/**
 * The list again (when the server says a grant ended, when one runs out, and every so often): who is
 * watching, grants changed by the owner. A session handed to this person that left the list ends with a
 * sentence saying why, not an error; a changed mode loads the picture again with it.
 */
async function refresh() {
  const current = active.value?.id;
  const r = await get<RemoteStatus>("/api/remote").catch(e => {
    if (e.status === 403) {
      clearReconnect();
      sessions.value = [];
      active.value = deviceTool.value = null;
      machine.value = available.value = mayBrowse.value = emulator.value = false;
      lost.value = "远程操作权限已收回";
    }
    return null;
  });
  if (!r) return;
  applyAvailability(r);
  if (active.value?.id !== current) return;
  sessions.value = live(r.sessions);
  const a = active.value;
  if (!a) return;
  const now = sessions.value.find((s) => s.id === a.id);
  const gone = r.sessions.find((s): s is EndedGrant => isEnded(s) && s.id === a.id);
  if (!now) {
    if (a.grant) endHanded(a, gone?.ended);
    else if (a.browser?.profile?.startsWith("@")) {
      clearReconnect();
      active.value = null;
      lost.value = "专用浏览器已关闭";
    }
    else if (a.kind === "device") {
      clearReconnect();
      active.value = null;
      lost.value = "设备会话已经结束";
    }
    return;
  }
  const modeChanged = !!a.grant && !!now.grant && now.grant.mode !== a.grant.mode;
  active.value = { ...a, ...now, src: a.src };
  if (modeChanged) void reconnect(true);
}
/** A session handed to this person ended: why, by the server's reason when it gave one. */
function endHanded(s: Session, reason?: EndReason) {
  if (!s.grant) return;
  lost.value = reason ? endedText(reason, s.ownerName) : endedMessage(s.grant, s.ownerName);
  sessions.value = sessions.value.filter((x) => x.id !== s.id);
  if (active.value?.id === s.id) active.value = null;
  clearReconnect();
}
/** Refused the picture of a session handed to this person: ask the list why (it keeps recent ends). */
async function endHandedWhy(s: Session) {
  const r = await get<{ sessions: (Session | EndedGrant)[] }>("/api/remote").catch(() => null);
  endHanded(s, r?.sessions.find((x): x is EndedGrant => isEnded(x) && x.id === s.id)?.ended);
}
// The server tells the member the moment a grant ends (taken back, ran out, the session closed).
const offGrant = onServerEvent((e) => {
  if (e.type !== "remote-grant-ended") return;
  const s = sessions.value.find((x) => x.id === e.sessionId && x.grant?.id === e.grantId);
  if (!s) return;
  if (active.value?.id === s.id) endHanded(active.value, e.ended);
  else {
    sessions.value = sessions.value.filter((x) => x.id !== s.id);
    toast(`「${s.title}」：${endedText(e.ended, s.ownerName)}`, "info");
  }
});
let poll: ReturnType<typeof setInterval> | null = null;
let expiry: ReturnType<typeof setTimeout> | null = null;
// Every so often as well: who is watching (for whoever hands sessions out), and in case an event was missed.
onMounted(() => (poll = setInterval(() => { if (!document.hidden) void refresh(); }, canControl.value ? 15_000 : 60_000)));
onBeforeUnmount(() => { offGrant(); if (poll) clearInterval(poll); if (expiry) clearTimeout(expiry); });
// A grant that runs out while it is open: look again right then.
watch(() => active.value?.grant?.expiresAt, (at) => {
  if (expiry) clearTimeout(expiry);
  expiry = at ? setTimeout(() => void refresh(), Math.min(2_147_483_647, Math.max(0, Date.parse(at) - Date.now()) + 1500)) : null;
});
const handedLine = computed(() => {
  const g = active.value?.grant;
  if (!g || active.value?.mine) return "";
  const owner = active.value?.ownerName ?? "会话的主人";
  const until = expiryLabel(g.expiresAt, tick.value || Date.now());
  return g.mode === "view" ? `只能看，不能点和输入 · ${owner}交给你的 · ${until}` : `${owner}交给你操作 · ${until}`;
});
const viewOnly = computed(() => !!active.value?.grant && !active.value.mine && active.value.grant.mode === "view");
async function loadScreens(again = false) {
  if (screens.value && !again) return;
  const next = await get<Screens>("/api/remote/screens").catch((e) => (toast((e as Error).message, "error"), null));
  if (next) screens.value = next;
}
async function loadBrowserProfiles() {
  if (browserProfiles.value) return;
  browserProfiles.value = await get<BrowserProfile[]>("/api/remote/browser-profiles").catch(() => []);
}
onMounted(() => {
  void load();
  timer = setInterval(() => (tick.value = Date.now()), 1000);
});
onBeforeUnmount(() => timer && clearInterval(timer));
const pageTitle = document.title;
watch(() => soloId.value && active.value?.title, (t) => t && (document.title = `${t} · 远程`));
onBeforeUnmount(() => (document.title = pageTitle));

/** The open session in a tab of its own, filling the page. */
function openAlone() {
  if (active.value) window.open(`${location.pathname}${location.search}#/remote/${encodeURIComponent(active.value.id)}`, "_blank");
}

const {
  frameBox, fullscreen, canFullscreen, toggleFullscreen, fullscreenTitle, frame, frameKey, reconnecting,
  frameLoaded, clearReconnect, reconnect,
} = useRemoteViewer(active, sessions, endHandedWhy, loadRecordings);

async function show(s: Session) {
  clearReconnect();
  lost.value = "";
  try {
    active.value = { ...s, ...(await post<Session>(`/api/remote/sessions/${s.id}/view`)) };
  } catch (e) {
    if (s.grant && !s.mine) return void endHandedWhy(s);
    throw e;
  }
  address.value = s.browser?.url ?? "";
  if (s.recording) startedAt.value = startedAt.value || Date.now();
  if (s.kind === "desktop") void loadScreens(true);
}

const BROWSER_NAMES: Record<string, string> = { chrome: "Chrome", edge: "Edge", brave: "Brave" };
const profileOptions = computed<SelectOption<string>[]>(() => [
  { value: "", label: "临时资料", hint: "关掉就清空" },
  ...browserLogins.value.map(p => ({ value: p.profile, label: p.name, hint: "使用已授权的登录", group: "我的专用资料" })),
  ...profiles.value.map((p) => ({ value: p, label: p, hint: "保留登录", group: "omem 的长期资料" })),
  { value: "__new", label: "新建资料…", group: "omem 的长期资料" },
  ...(machine.value && !forMembers.value ? browserProfiles.value ?? [] : []).map((p) => ({ value: `copy:${p.browser}:${p.id}`, label: p.name, hint: `${BROWSER_NAMES[p.browser]} · ${p.id}`, group: "复制这台机器上浏览器的登录" })),
]);
// A profile of this machine's own browser, copied: its logins come along.
const copying = computed(() => {
  const m = /^copy:(chrome|edge|brave):(.+)$/.exec(profile.value);
  return m ? { browser: m[1] as BrowserProfile["browser"], id: m[2] } : null;
});
async function pickProfile(v: string) {
  closeRunning.value = false;
  if (v !== "__new") return void (profile.value = v);
  const name = await promptDialog("新建浏览器资料", { message: "登录过的网站会留在这份资料里，下次选它不用再登录。", placeholder: "例如 后台" });
  if (name?.trim().startsWith("@")) return toast("专用资料由账号页授权后自动创建，请换个名称", "error");
  profile.value = name?.trim() ?? "";
  if (profile.value && !profiles.value.includes(profile.value)) {
    profiles.value.push(profile.value);
    created.value = [...created.value, profile.value];
  }
}
/** Profiles named here and not made yet: they get the “保留多久” choice. */
const created = ref<string[]>([]);
/** After the profiles sheet: what is on disk, plus names picked here and not made yet. */
function profilesChanged(names: string[]) {
  profiles.value = [...new Set([...names, ...created.value])];
  if (profile.value && !privateProfile.value && !profile.value.startsWith("copy:") && !profiles.value.includes(profile.value)) profile.value = "";
}
const isNew = computed(() => !!profile.value && created.value.includes(profile.value));
const KEEP_OPTIONS: SelectOption<string>[] = [
  { value: "", label: "长期保留" },
  { value: "1", label: "临时，留 1 天" },
  { value: "7", label: "临时，留 7 天" },
  { value: "30", label: "临时，留 30 天" },
];
const areaOptions = computed<SelectOption<string>[]>(() => [
  { value: "all", label: "整个桌面" },
  ...(screens.value?.monitors ?? []).map((m) => ({ value: `m:${m.monitor}`, label: `显示器 ${m.monitor + 1}${m.primary ? "（主）" : ""}`, hint: `${m.width}×${m.height}`, group: "显示器" })),
  ...(screens.value?.windows ?? []).map((w) => ({ value: `w:${w.window}`, label: w.title || w.window, group: "窗口" })),
]);
const recordOptions = computed<SelectOption<string>[]>(() => (screens.value?.recordable ?? []).map((r) => ({ value: r.resourceId, label: r.name, hint: r.process ?? undefined })));
// Sharing a whole screen, a recording needs the program to watch; sharing one window, it watches that.
const pickProgram = computed(() => active.value?.kind === "desktop" && !active.value.window);

async function open() {
  busy.value = "open";
  try {
    const shared = area.value.startsWith("w:") ? screens.value?.windows.find((w) => w.window === area.value.slice(2)) : undefined;
    const body = kind.value === "browser"
      ? { kind: "browser", url: url.value.trim() || undefined, ...(copying.value && machine.value && !forMembers.value ? { copyFrom: copying.value } : { profile: profile.value.startsWith("copy:") ? undefined : profile.value || undefined, ...(isNew.value && keepDays.value ? { keepDays: Number(keepDays.value) } : {}) }), closeRunning: closeRunning.value, ...(machine.value && !forMembers.value ? { visible: visible.value } : {}), ...(machine.value && forMembers.value ? { forMembers: true } : {}) }
      : { kind: "desktop", ...(area.value.startsWith("m:") ? { monitor: Number(area.value.slice(2)) } : shared ? { window: shared.window, title: shared.title } : {}) };
    adopt(await post<Session>("/api/remote/sessions", body));
    created.value = created.value.filter((p) => p !== profile.value);
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = "";
  }
}
/** A session just opened (or one already open on that profile or device, which the server hands back): show it. */
function adopt(s: Session) {
  sessions.value = sessions.value.some((x) => x.id === s.id) ? sessions.value.map((x) => (x.id === s.id ? { ...x, ...s } : x)) : [...sessions.value, s];
  active.value = s;
  if (s.kind === "device") void refresh(); // The list includes the owner’s current grants.
  address.value = s.browser?.url ?? "";
  if (s.kind === "desktop") void loadScreens(true);
}
/** 已打开 on a device in the picker: that session, from the list (looked up again if the list is behind). */
async function showById(id: string) {
  if (!sessions.value.some((x) => x.id === id)) await refresh();
  const s = sessions.value.find((x) => x.id === id);
  if (s) await show(s);
  else toast("这个会话已经不在了，刷新设备列表再试", "error");
}
async function go() {
  const s = active.value;
  let to = address.value.trim();
  if (!s || !to) return;
  if (!/^https?:\/\//.test(to)) to = `https://${to}`;
  busy.value = "go";
  try {
    const next = await post<Session>(`/api/remote/sessions/${s.id}/navigate`, { url: to });
    Object.assign(s, { title: next.title, browser: next.browser });
    sessions.value = sessions.value.map((x) => (x.id === s.id ? { ...x, title: next.title, browser: next.browser } : x));
    address.value = to;
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = "";
  }
}
async function close(s: Session) {
  if (!canControl.value || s.mine === false) return;
  if (s.recording && !(await confirmDialog("关闭会话？", { message: "正在进行的录制会停下并保存，但不会交给助手整理。", okText: "关闭", danger: true }))) return;
  await del(`/api/remote/sessions/${s.id}`).catch((e) => toast((e as Error).message, "error"));
  sessions.value = sessions.value.filter((x) => x.id !== s.id);
  if (active.value?.id === s.id) active.value = null;
  if (s.kind !== "device") void loadRecordings();
}
/** The owner of a lent profile takes it back: the borrowing run's browsers close and the lend ends. */
async function takeBack(s: Session) {
  if (!(await confirmDialog("收回借出的资料？", { message: `「${s.title}」所在运行的浏览器会关掉，借用到此结束。`, okText: "收回", danger: true }))) return;
  await del(`/api/remote/sessions/${s.id}`).catch((e) => toast((e as Error).message, "error"));
  sessions.value = sessions.value.filter((x) => x.id !== s.id);
  if (active.value?.id === s.id) active.value = null;
}
async function loadRecordings() {
  if (!available.value || !machine.value) return;
  recordings.value = await get<Recording[]>("/api/remote/recordings").catch(() => recordings.value);
}

async function startRecording() {
  const s = active.value;
  if (!s) return;
  if (pickProgram.value && !recordWindow.value) return void toast("先选录哪个程序：录制一次看一个程序，记下在它里面点了什么", "error");
  busy.value = "record";
  try {
    const r = await post<Recording>(`/api/remote/sessions/${s.id}/recording`, { goal: goal.value.trim(), window: pickProgram.value ? recordWindow.value : undefined, conversationId: conversationId.value ?? undefined });
    s.recording = r.id;
    startedAt.value = Date.now();
    recordings.value = [r, ...recordings.value];
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = "";
  }
}
async function stopRecording() {
  const s = active.value;
  if (!s) return;
  busy.value = "stop";
  try {
    const r = await del<{ recording: Recording; conversationId: string | null }>(`/api/remote/sessions/${s.id}/recording${conversationId.value ? `?conversationId=${encodeURIComponent(conversationId.value)}` : ""}`);
    s.recording = null;
    startedAt.value = 0;
    goal.value = "";
    if (r.conversationId) setConversation(r.conversationId);
    void chat.value?.load();
    await loadRecordings();
    toast(r.recording.status === "done" ? "录好了，已交给助手整理" : "录制没有完成", r.recording.status === "done" ? "ok" : "error");
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = "";
  }
}
const elapsed = computed(() => {
  void tick.value;
  if (!startedAt.value) return "";
  const s = Math.floor((Date.now() - startedAt.value) / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
});

async function organize(r: Recording) {
  try {
    const out = await post<{ conversationId: string }>(`/api/remote/recordings/${r.id}/organize`, { conversationId: conversationId.value ?? undefined });
    setConversation(out.conversationId);
    void chat.value?.load();
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
const counts = (r: Recording) => {
  const s = r.summary ?? {};
  if (r.status === "failed") return String(s.error ?? "没有完成");
  if (r.status === "recording") return "录制中";
  return [`${s.replayable ?? 0} 步`, s.skipped ? `跳过 ${s.skipped}` : "", s.requests ? `${s.requests} 个请求` : ""].filter(Boolean).join(" · ");
};
</script>

<template>
  <div class="remote" :class="{ solo: soloId }">
    <Skeleton v-if="loading" :rows="6" />
    <div v-else-if="soloId && !active" class="empty">
      <h1>远程会话已经结束</h1>
      <p class="muted">{{ lost ? `${lost}。` : ended ? "这个远程会话不在了：可能已经关掉，或者 30 分钟没人看自动关了。" : "画面已经关掉。" }}到远程页可以重新打开。</p>
      <router-link to="/remote" class="btn">去远程页</router-link>
    </div>
    <div v-else-if="!showRemote && !lost" class="empty">
      <h1>远程操作</h1>
      <p class="muted">这台机器还没有装 ai-auto-desktop（aad）。到 设置 → 设备 → 桌面与浏览器控制 里安装后，这里可以打开本机的浏览器页面或桌面，远程操作并录制成技能。<template v-if="machine">要看和操作连在这台机器上的 Android 手机，装 ai-auto-android（aactl）。</template></p>
      <router-link to="/settings" class="btn">去设置</router-link>
    </div>
    <template v-else>
      <section class="stage">
        <div v-if="!soloId && (sessions.length || canAdjust)" class="bar">
          <div v-if="sessions.length" class="stabs" role="tablist" aria-label="远程会话">
            <div
              v-for="s in sessions"
              :key="s.id"
              class="stab"
              :class="{ on: active?.id === s.id }"
              role="tab"
              tabindex="0"
              :aria-selected="active?.id === s.id"
              :title="s.device ? `${s.title}\n${deviceLine(s.device, tick || Date.now())}` : s.browser?.url || s.title"
              @click="show(s)"
              @keydown.enter.self="show(s)"
              @auxclick.middle="s.lentOut ? takeBack(s) : close(s)"
            >
              <Icon :name="kindIcon(s.kind)" :size="14" />
              <span class="ellipsis">{{ s.device ? deviceName(s.device) : s.title }}</span>
              <span v-if="s.device?.provider && s.device.expiresAt" class="stab-tag">{{ expiresIn(s.device.expiresAt, tick || Date.now()) }}</span>
              <span v-if="s.runId" class="stab-tag" title="助手在一次运行里打开的">助手</span>
              <span v-if="!s.mine && s.ownerName" class="stab-tag">{{ s.ownerName }}的</span>
              <span v-if="s.guarded && machine && s.mine !== false" class="stab-tag" title="访问不了这台机器上的地址，可以交给成员操作">给成员用</span>
              <span v-if="s.grants?.length" class="stab-tag on" :title="`交给了 ${s.grants.map((g) => g.userName).join('、')}`">交给 {{ s.grants.length }} 人</span>
              <span v-if="s.recording" class="dot" title="录制中" />
              <span v-if="s.lentOut" class="stab-tag on" title="这次运行借的是你的浏览器资料，运行结束时收回">借你的资料</span>
              <span v-else-if="s.lend && s.mine !== false" class="stab-tag" title="借来的别人的浏览器资料，只在这次运行里用">借来的</span>
              <button v-if="s.lentOut" class="x" :aria-label="`收回 ${s.title}`" title="收回借出的资料（关掉这个浏览器）" @click.stop="takeBack(s)"><Icon name="x" :size="13" /></button>
              <button v-else-if="canControl && s.mine !== false" class="x" :aria-label="`关闭 ${s.title}`" title="关闭会话" @click.stop="close(s)"><Icon name="x" :size="13" /></button>
            </div>
            <button v-if="canControl" class="stab add" :class="{ on: !active }" role="tab" :aria-selected="!active" title="打开新的远程画面" @click="active = null">
              <Icon name="plus" :size="14" /><span v-if="!sessions.length || !active">新会话</span>
            </button>
          </div>
          <span v-else class="spacer" />
          <div v-if="canAdjust" class="tools">
            <span class="muted small nowrap ver">{{ [available && `aad ${version}`, machine && deviceTool?.available && `aactl ${deviceTool.version}`].filter(Boolean).join(" · ") }}</span>
            <button class="btn sm" :class="showSettings ? 'primary' : 'ghost'" :aria-expanded="showSettings" @click="(showSettings = !showSettings), (settingsUsed = true)"><Icon name="settings" :size="14" />画面设置</button>
          </div>
        </div>

        <RemoteViewerSettings v-if="settingsUsed && !soloId && canAdjust" v-show="showSettings" :active="active?.mine === false ? null : active" :desktop-available="available" :version="version" @close="showSettings = false" @applied="(n) => active?.id === n.id && (active = { ...active, ...n })" />

        <div v-if="!active && !canControl" class="handed-empty card pad" role="status">
          <h2>{{ lost || "现在没有交给你的远程会话" }}</h2>
          <p class="muted small">{{ sessions.length ? "上面是别人交给你的会话，点一个打开。" : "有人把浏览器或设备会话交给你时，会出现在这里。" }}</p>
        </div>
        <div v-else-if="!active" class="opener card pad stack">
          <p v-if="lost" class="lost small" role="status">{{ lost }}</p>
          <h2>{{ kinds.length === 1 && kind === 'device' ? '设备' : '打开远程画面' }}</h2>
          <UiSegmented v-if="kinds.length > 1" v-model="kind" :options="kinds" aria-label="打开什么" @change="kind === 'desktop' && available && loadScreens(true)" />
          <RemoteDevices v-if="kind === 'device'" :tool="deviceTool" :local="machine" :emulator="emulator" @opened="(s) => adopt(s as Session)" @show="showById" />
          <div v-else-if="!available" class="stack">
            <p class="muted">这台机器还没有装 ai-auto-desktop（aad），打不开浏览器和桌面。到 设置 → 设备 → 桌面与浏览器控制 里安装。</p>
            <router-link to="/settings?card=desktop" class="btn sm manage">去设置</router-link>
          </div>
          <template v-else-if="kind === 'browser'">
            <label class="field"><span>网址</span><input v-model="url" class="input" placeholder="https://…（可以先空着，打开后再在上面输入）" @keydown.enter.prevent="open" /></label>
            <div class="field">
              <span>浏览器资料</span>
              <UiSelect :model-value="profile" :options="profileOptions" aria-label="浏览器资料" :search-at="10" @update:model-value="pickProfile" />
              <span v-if="privateProfile" class="hint">每次打开时验证你的登录，关闭后清理这次浏览的数据。仅限你和你的助手使用，可在账号页撤销。</span>
              <span v-else-if="copying" class="hint">把这份资料的登录复制到一份临时资料里打开，你平时用的资料不会被改动，关掉会话就删掉。个别网站的登录可能带不过来。</span>
              <span v-else-if="!profile" class="hint">什么都没登录，关掉就清空。要保留登录，新建一份资料{{ machine && !forMembers ? "，或复制这台机器上浏览器的登录" : "" }}。</span>
              <span v-else class="hint">已经有浏览器开着这份资料时（比如助手刚用过），直接接过来，在它里面开一个新标签页。</span>
              <button v-if="profiles.length" type="button" class="btn ghost sm manage" @click="managing = true"><Icon name="settings" :size="13" />管理资料（{{ profiles.length }} 份）</button>
            </div>
            <div v-if="isNew" class="field">
              <span>保留多久</span>
              <UiSelect v-model="keepDays" :options="KEEP_OPTIONS" aria-label="新资料保留多久" />
              <span class="hint">只为这一次验证用的选临时：到期、又没有浏览器开着它时自动删除。要长期留着登录的选长期保留。</span>
            </div>
            <UiCheckbox v-if="profile && !privateProfile && !isNew" v-model="closeRunning" aria-label="关掉开着这份资料的浏览器，重新打开">关掉开着这份资料的浏览器，重新打开（会关闭它的所有窗口）</UiCheckbox>
            <div v-if="machine" class="field">
              <UiCheckbox v-model="forMembers" aria-label="给成员用">给成员用</UiCheckbox>
              <span class="hint">交给成员操作的浏览器要这样开：它访问不了这台机器上的地址（包括 omem 自己），不在电脑桌面上显示，也不复制本机浏览器的登录。普通的浏览器只能交给成员看。</span>
            </div>
            <p v-else class="hint">这个浏览器开在运行 omem 的机器上，访问不了那台机器自己的地址（localhost、127.0.0.1 和它的局域网地址）。长期资料里的登录只有你能用。</p>
            <div v-if="machine && !forMembers" class="field">
              <UiCheckbox v-model="visible" :disabled="!windowAvailable" aria-label="在运行 omem 的电脑桌面上也显示浏览器窗口">在运行 omem 的电脑桌面上也显示浏览器窗口</UiCheckbox>
              <span v-if="windowAvailable" class="hint">默认只在当前远程画面里看和操作。勾选后，那台电脑前的人也能直接看和操作这个窗口。</span>
              <span v-else class="hint">后台服务没有连接到桌面，浏览器仍可在远程画面里使用。要在电脑上也显示窗口，请从那台电脑的桌面终端重启 omem 服务。</span>
            </div>
          </template>
          <div v-else-if="kind === 'desktop'" class="field">
            <span>共享哪部分</span>
            <UiSelect v-model="area" :options="areaOptions" aria-label="共享哪部分" :search-at="8" />
            <span class="hint">共享一个窗口时，录制就录这个窗口里的操作；共享整个屏幕时，开始录制前再选录哪个程序。</span>
          </div>
          <template v-if="kind !== 'device' && available">
            <div class="row"><button class="btn primary" :disabled="busy === 'open'" @click="open"><Icon name="play" :size="15" />{{ busy === "open" ? "正在打开…" : "打开" }}</button></div>
            <p class="muted small">画面在这台机器（omem 所在的电脑）上，你的鼠标键盘会转发过去。30 分钟没人看会自动关闭。</p>
          </template>
        </div>

        <div v-else ref="frameBox" class="frame" :class="{ full: fullscreen }">
          <component :is="active.kind === 'browser' ? 'form' : 'div'" class="address row" @submit.prevent="go">
            <router-link v-if="soloId && !fullscreen" to="/remote" class="btn ghost sm icon" aria-label="回到远程页" title="回到远程页（这个会话不会关）"><Icon name="left" :size="14" /></router-link>
            <template v-if="active.kind === 'browser' && !viewOnly">
              <Icon name="globe" :size="15" />
              <input v-model="address" class="input grow" placeholder="输入网址，回车前往" aria-label="网址" />
              <button class="btn sm" :disabled="busy === 'go'">{{ busy === "go" ? "前往中…" : "前往" }}</button>
            </template>
            <template v-else-if="active.device">
              <Icon name="phone" :size="15" />
              <span class="grow ellipsis small" :title="deviceLine(active.device, tick || Date.now())"><strong>{{ deviceName(active.device) }}</strong><template v-if="active.device.model"> · {{ active.device.serial }}</template><template v-if="active.device.provider && active.device.expiresAt"> · {{ expiresIn(active.device.expiresAt, tick || Date.now()) }}</template></span>
            </template>
            <span v-else class="muted small grow ellipsis" :title="active.browser?.url ?? undefined">{{ active.browser?.url || active.title }}</span>
            <button v-if="active.grants && active.kind !== 'desktop' && !fullscreen" type="button" class="btn ghost sm" :aria-label="`把 ${active.title} 交给成员`" :title="`把这个${active.kind === 'device' ? '设备' : '浏览器'}会话交给成员看或操作`" @click="grantsFor = active.id"><Icon name="user" :size="14" />交给成员<span v-if="active.grants.length" class="badge n">{{ active.grants.length }}</span></button>
            <span v-if="active.recording && (soloId || fullscreen)" class="rec small nowrap"><span class="dot" />录制中 {{ elapsed }}</span>
            <button type="button" class="btn ghost sm icon" aria-label="刷新画面" :title="active.kind === 'browser' ? '重新连接画面（页面本身不刷新）' : '重新连接画面'" @click="reconnect(true)"><Icon name="refresh" :size="14" /></button>
            <button v-if="!soloId && !fullscreen" type="button" class="btn ghost sm icon" aria-label="单独打开" title="在新标签页里单独打开这个画面，占满整个网页" @click="openAlone"><Icon name="external" :size="14" /></button>
            <button v-if="canFullscreen" type="button" class="btn ghost sm icon" :aria-label="fullscreen ? '退出全屏' : '全屏操作'" :aria-pressed="fullscreen" :title="fullscreenTitle" @click="toggleFullscreen"><Icon :name="fullscreen ? 'minimize' : 'maximize'" :size="14" /></button>
          </component>
          <div v-if="(handedLine || active.runId) && !fullscreen" class="handed small" :class="{ view: viewOnly }" role="status">
            <template v-if="handedLine">
              <Icon :name="viewOnly ? 'eye' : 'user'" :size="13" />
              <span class="ellipsis" :title="handedLine">{{ handedLine }}</span>
            </template>
            <template v-if="active.runId">
              <span v-if="handedLine" class="muted">·</span>
              <span class="muted">助手开的</span>
              <router-link v-if="active.mine || canControl" :to="`/runs/${active.runId}`">看这次运行</router-link>
            </template>
          </div>
          <div class="viewer">
            <iframe ref="frame" :key="`${active.id}:${frameKey}`" :src="active.src" :title="`远程画面：${active.title}`" allow="clipboard-read; clipboard-write" @load="frameLoaded" />
            <div v-if="reconnecting" class="reconnect small" role="status">
              {{ reconnecting === "waiting" ? "画面断开了，正在重新连接…" : "重新连接没有成功" }}
              <button class="btn ghost sm" @click="reconnect(true)"><Icon name="refresh" :size="13" />现在刷新</button>
            </div>
          </div>
          <div v-if="!soloId && !fullscreen && machine && active.mine !== false && active.kind !== 'device'" class="controls row">
            <template v-if="!active.recording">
              <input v-model="goal" class="input grow" placeholder="这次要教的事（一句话；也可以先在右边和助手说）" aria-label="这次要教的事" />
              <UiSelect
                v-if="pickProgram"
                v-model="recordWindow"
                :options="recordOptions"
                placeholder="录哪个程序"
                aria-label="录哪个程序"
                width="240px"
                :search-at="8"
                title="录制一次看一个程序，记下在它里面点了哪个元素"
              />
              <button v-if="pickProgram" class="btn ghost sm icon" aria-label="刷新程序列表" title="刚打开的程序不在列表里时刷新" @click="loadScreens(true)"><Icon name="refresh" :size="14" /></button>
              <button class="btn accent" :disabled="busy === 'record'" @click="startRecording"><Icon name="camera" :size="15" />开始录制</button>
            </template>
            <template v-else>
              <span class="rec"><span class="dot" />录制中 {{ elapsed }}</span>
              <span class="muted small grow">在画面里把要教的事做一遍，做完点停止。</span>
              <button class="btn danger-fill" :disabled="busy === 'stop'" @click="stopRecording"><Icon name="stop" :size="15" />{{ busy === "stop" ? "正在整理…" : "停止" }}</button>
            </template>
          </div>
        </div>
      </section>

      <aside v-if="!soloId && machine && available" v-show="(active?.kind ?? kind) !== 'device'" class="side">
        <div class="side-head row"><strong>助手</strong><span class="spacer" /><button v-if="conversationId" class="btn ghost sm" @click="setConversation(null)">新对话</button></div>
        <RemoteChat ref="chat" class="chat" :conversation-id="conversationId" @update:conversation-id="setConversation" />
        <div class="recs">
          <div class="side-head row"><strong>录制</strong></div>
          <div v-if="!recordings.length" class="muted small">还没有录制。</div>
          <div v-for="r in recordings.slice(0, 8)" :key="r.id" class="rec-row">
            <div class="grow">
              <div class="ellipsis" :title="r.goal">{{ r.goal || "（没写要做的事）" }}</div>
              <div class="muted small">{{ r.kind === "browser" ? "浏览器" : "桌面" }} · {{ relTime(r.createdAt) }} · {{ counts(r) }}<span v-if="r.skill"> · 技能 {{ r.skill }}</span></div>
            </div>
            <div v-if="r.status === 'done'" class="row acts">
              <router-link v-if="moduleOn('queries') && machine" class="btn ghost sm" :to="{path: '/account', query: {recording: r.id}}">创建查询</router-link>
              <button class="btn ghost sm" title="交给助手整理成技能" @click="organize(r)"><Icon name="sparkles" :size="13" />整理</button>
            </div>
          </div>
        </div>
      </aside>
    </template>
    <RemoteProfiles v-if="managing" @close="managing = false" @changed="profilesChanged" />
    <RemoteGrants v-if="grantsSession" :session="{ id: grantsSession.id, title: grantsSession.title, ownerId: grantsSession.ownerId ?? '', grants: grantsSession.grants }" @close="grantsFor = null" @changed="refresh" />
  </div>
</template>

<style scoped src="../styles/remote.css"></style>
