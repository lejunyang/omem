import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { post } from "../../../api";
import { toast } from "../../../store";
import type { RemoteKind, SessionDevice } from "./devices";
import type { RemoteGrant } from "./remote-grants";
import type { Ref } from "vue";

// aad displays desktops and browsers. aactl displays Android devices without recording or navigation.
export type Session = { id: string; kind: RemoteKind; title: string; createdAt: string; browser: { name: string; url: string | null; profile: string | null } | null; window: string | null; recording: string | null; viewers: number; src?: string; guarded?: boolean;
  /** Whose it is; `grant`: what this person was handed; `grants`: who the owner handed it to (owner only); `runId`: opened by a run. */
  ownerId?: string; ownerName?: string; mine?: boolean; grant?: RemoteGrant | null; grants?: RemoteGrant[]; runId?: string | null; spaceId?: string | null;
  /** A browser on this person's profile, lent to someone's run: they watch it and may take it back. `lend`: on the borrower's side too. */
  lentOut?: string | null; lend?: { lender: string; mode: string } | null; device?: SessionDevice | null };

export function useRemoteViewer(active: Ref<Session | null>, sessions: Ref<Session[]>, endHandedWhy: (session: Session) => Promise<void>, loadRecordings: () => Promise<void>) {
  // Full screen: the picture with its address bar. Where the browser allows it (Chromium, https or
  // localhost) the keyboard is locked too, so Esc, Alt+Tab and the like go to the remote machine and
  // holding Esc leaves full screen; elsewhere Esc leaves full screen.
  const frameBox = ref<HTMLElement>();
  const fullscreen = ref(false);
  const canFullscreen = typeof document !== "undefined" && !!document.fullscreenEnabled;
  type KeyboardLock = { lock?: (keys?: string[]) => Promise<void>; unlock?: () => void };
  const keyboard = () => (navigator as unknown as { keyboard?: KeyboardLock }).keyboard;
  const keysLocked = ref(false);
  async function toggleFullscreen() {
    if (document.fullscreenElement) return void (await document.exitFullscreen().catch(() => {}));
    const box = frameBox.value;
    if (!box) return;
    try {
      await box.requestFullscreen({ navigationUI: "hide" });
    } catch (e) {
      return void toast(`没能全屏：${(e as Error).message}`, "error");
    }
    keysLocked.value = !!(await keyboard()?.lock?.().then(() => true, () => false));
    frame.value?.focus();
  }
  function onFullscreenChange() {
    fullscreen.value = !!document.fullscreenElement && document.fullscreenElement === frameBox.value;
    if (!fullscreen.value && keysLocked.value) {
      keyboard()?.unlock?.();
      keysLocked.value = false;
    }
  }
  onMounted(() => document.addEventListener("fullscreenchange", onFullscreenChange));
  onBeforeUnmount(() => document.removeEventListener("fullscreenchange", onFullscreenChange));
  const fullscreenTitle = computed(() => (fullscreen.value ? (keysLocked.value ? "退出全屏（也可以按住 Esc）" : "退出全屏（Esc）") : "全屏操作"));

  // The viewer's WebSocket can drop (a proxy closing it, the machine sleeping) and aad's page does not
  // try again: it shows "已断开". omem serves that page from its own origin, so watch its status line
  // and load the viewer again; a session that ended meanwhile leaves the list.
  const frame = ref<HTMLIFrameElement>();
  const frameKey = ref(0);
  const reconnecting = ref<"" | "waiting" | "failed">("");
  let watcher: MutationObserver | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let attempts = 0;
  const DISCONNECTED = ["已断开", "Disconnected"];
  // aad's viewer has its own look (system font, grey outlines, heavy shadows). It is served from this
  // origin, so its status line, buttons, paste notice and clipboard tray get omem's tokens: the values
  // are copied over (custom properties do not cross into a frame) and again when the theme changes.
  const TOKENS = ["bg", "panel", "sunken", "hover", "line", "line-strong", "ink", "muted", "accent", "radius", "radius-sm", "shadow", "sans"];
  const SKIN = `
:root{--bg:var(--o-sunken);--fg:var(--o-ink);--muted:var(--o-muted)}
body{font:13px/1.5 var(--o-sans)}
header{padding:6px 12px;font-size:12px}
canvas{box-shadow:var(--o-shadow)}
#take,#remote-clip,#transfer button,#tray button{height:24px;padding:0 10px;border-radius:var(--o-radius-sm);border:1px solid var(--o-line-strong);background:var(--o-panel);color:var(--o-ink);font:inherit;font-size:12px;cursor:pointer}
#take:hover,#remote-clip:hover,#transfer button:hover,#tray button:hover{background-image:linear-gradient(var(--o-hover),var(--o-hover))}
#transfer,#tray{background:var(--o-panel);color:var(--o-ink);border:1px solid var(--o-line);border-radius:var(--o-radius);box-shadow:var(--o-shadow);font-size:13px}
#transfer{top:10px;right:16px;padding:6px 8px 6px 12px;min-height:24px}
#transfer progress{accent-color:var(--o-accent)}
#tray{top:10px;right:16px;padding:10px 12px}
#tray h2{font-size:13px;font-weight:600}
#tray h2 button{border:0;background:none;height:22px;padding:0 6px;color:var(--o-muted)}
#tray .row{border-top-color:var(--o-line)}
#tray .muted{color:var(--o-muted)}
#tray a{color:var(--o-accent);text-decoration:none}
#tray a:hover{text-decoration:underline}
#tray img{border-radius:var(--o-radius-sm);border:1px solid var(--o-line)}`;
  let themeWatch: MutationObserver | null = null;
  function skinViewer() {
    let doc: Document | null | undefined;
    try {
      doc = frame.value?.contentDocument;
    } catch { /* not the viewer */ }
    if (!doc?.getElementById("screen")) return;
    const css = getComputedStyle(document.documentElement);
    const vars = TOKENS.map((t) => `--o-${t}:${css.getPropertyValue(`--${t}`).trim()}`).join(";");
    let style = doc.getElementById("omem-skin");
    if (!style) {
      style = doc.createElement("style");
      style.id = "omem-skin";
      doc.head.append(style);
    }
    style.textContent = `:root{${vars};color-scheme:${css.colorScheme || "light"}}${SKIN}`;
  }
  onMounted(() => {
    themeWatch = new MutationObserver(skinViewer);
    themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class", "style"] });
  });
  onBeforeUnmount(() => themeWatch?.disconnect());

  function frameLoaded() {
    skinViewer();
    watcher?.disconnect();
    watcher = null;
    let status: HTMLElement | null | undefined;
    try {
      status = frame.value?.contentDocument?.getElementById("status");
    } catch { /* not the viewer */ }
    if (!status) return;
    const check = () => {
      const text = status!.textContent?.trim() ?? "";
      if (DISCONNECTED.includes(text)) scheduleReconnect();
      else if (text && reconnecting.value === "waiting" && !retry) (attempts = 0), (reconnecting.value = "");
    };
    watcher = new MutationObserver(check);
    watcher.observe(status, { childList: true, characterData: true, subtree: true });
    check();
  }
  function scheduleReconnect() {
    if (retry) return;
    if (attempts >= 8) return void (reconnecting.value = "failed");
    reconnecting.value = "waiting";
    const wait = Math.min(30_000, 1000 * 2 ** attempts++);
    retry = setTimeout(() => {
      retry = null;
      if (document.hidden) return void document.addEventListener("visibilitychange", () => void reconnect(), { once: true });
      void reconnect();
    }, wait);
  }
  function clearReconnect() {
    if (retry) clearTimeout(retry);
    retry = null;
    attempts = 0;
    reconnecting.value = "";
  }
  /** Load the viewer again; by hand (the refresh button) it starts over from the first attempt. */
  async function reconnect(byHand = false) {
    const s = active.value;
    if (!s) return;
    if (byHand) clearReconnect();
    try {
      const next = await post<Session>(`/api/remote/sessions/${s.id}/view`);
      if (active.value?.id !== s.id) return;
      active.value = { ...s, ...next };
      frameKey.value++;
    } catch (e) {
      if (s.grant && !s.mine && ([403, 404].includes((e as { status?: number }).status ?? 0) || /有效授权|已经结束/.test((e as Error).message))) void endHandedWhy(s);
      else if ((e as { status?: number }).status === 404 || (s.kind === "device" && (e as { status?: number }).status === 403) || /已经结束/.test((e as Error).message)) {
        toast("远程会话已经结束", "error");
        sessions.value = sessions.value.filter((x) => x.id !== s.id);
        if (active.value?.id === s.id) active.value = null;
        clearReconnect();
        if (s.kind !== "device") void loadRecordings();
      } else scheduleReconnect();
    }
  }
  onBeforeUnmount(() => {
    watcher?.disconnect();
    if (retry) clearTimeout(retry);
  });

  return {
    frameBox, fullscreen, canFullscreen, toggleFullscreen, fullscreenTitle, frame, frameKey, reconnecting,
    frameLoaded, clearReconnect, reconnect,
  };
}
