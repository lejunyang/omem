import type { Manual, State, Result } from "./commands.ts";

// This function is serialized into the verified release's HTML. It has no imports or host credentials.
// The phone initiates the socket. Inputs select fixed guest programs, never a script or a shell.
export function phoneClient(hosted: boolean, connected: boolean, memory: number, adb: boolean) {
  type Vm = {
    memoryMiB: number;
    exec(file: "getprop" | "settings" | "screencap" | "input", args: string[], options: { signal: AbortSignal; encoding?: string }): Promise<{ stdout: Uint8Array | string; code?: number }>;
    connect(port: number, options: { timeout: number }): Promise<{ writable: WritableStream<Uint8Array>; readable: ReadableStream<Uint8Array>; close(): Promise<void> }>;
  };
  type Save = { outcome: string; error?: string };
  const phone = window as Window & {
    vm?: Vm;
    android?: { state: Record<string, string>; facts: { phoneSaves?: Save[] }; marks: Record<string, number> };
  };
  const base = new URL("./", location.href);
  base.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const url = new URL(location.href);
  url.search = new URLSearchParams({ fresh: "1", start: "1", wisp: connected ? base.href + "wisp" : "0" }).toString();
  history.replaceState(null, "", url);
  const ws = new WebSocket(base.href + "control");
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const canvas = () => document.querySelector<HTMLCanvasElement>("#fb");
  let restored = false, saving = false;
  const state = (): State => {
    const d = phone.android, marks = d?.marks, el = canvas();
    const more = document.querySelector<HTMLButtonElement>("#continue-saved");
    if (!restored && more?.offsetWidth && !more.disabled) {
      restored = true;
      more.click();
    }
    const ready = !!(phone.vm && marks?.touchable && (!String(d?.state.stage).startsWith("booting") || marks.home_screen_line));
    const wrongSize = ready && phone.vm?.memoryMiB !== memory;
    const failure = /failed|error|refused|stopped/.test(d?.state.stage ?? "") || document.querySelector("#unreadable-card");
    const problem = !crossOriginIsolated ? "这个页面没有跨源隔离，请检查 HTTPS 和响应头"
      : wrongSize ? "内存配置与当前存档不一致"
      : failure ? "模拟器启动失败或已停止，请检查 WebGL2、可用内存和存档" : undefined;
    return {
      phase: problem ? "failed" : saving ? "saving" : ready ? "ready" : restored ? "restoring" : "starting",
      width: el?.width ?? 0, height: el?.height ?? 0, problem,
      saved: !!d?.facts.phoneSaves?.some(s => s.outcome === "saved"),
    };
  };
  let last = "", checkingAdb = false;
  async function prepareAdb(vm: Vm) {
    const exec = (name: "getprop" | "settings", args: string[]) => vm.exec(name, args, { signal: AbortSignal.timeout(12000) });
    const property = async (key: string) => String((await exec("getprop", [key])).stdout).trim();
    // A saved adbd can still be waiting on a prompt for a transport that no longer exists.
    // Let Android finish starting SystemUI, then start a new debugging session with normal key approval.
    let restarted = false;
    for (let n = 0; n < 24 && ws.readyState === WebSocket.OPEN; n++) {
      try {
        if (await property("sys.boot_completed") !== "1") {
          await wait(1500);
          continue;
        }
        if (!restarted) {
          if (await property("init.svc.adbd") === "running") {
            await exec("settings", ["put", "global", "adb_enabled", "0"]);
            for (let i = 0; i < 8 && await property("init.svc.adbd") === "running"; i++) await wait(250);
          }
          restarted = true;
          await exec("settings", ["put", "global", "adb_enabled", "1"]);
        } else if (await property("init.svc.adbd") === "running") {
          ws.send(JSON.stringify({ debugging: true }));
          return;
        } else if (n % 4 === 0) await exec("settings", ["put", "global", "adb_enabled", "1"]);
      } catch { /* Boot may still be finishing. */ }
      await wait(1800);
    }
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ debugging: false }));
  }
  function update() {
    const current = state();
    const value = JSON.stringify({ state: current });
    if (last !== value && ws.readyState === WebSocket.OPEN) {
      ws.send(value);
      last = value;
    }
    if (ws.readyState === WebSocket.OPEN && hosted && adb && !checkingAdb && phone.vm && current.phase === "ready") {
      checkingAdb = true;
      void prepareAdb(phone.vm);
    }
  }
  const timer = setInterval(update, 1000);
  ws.onopen = update;
  ws.onclose = () => {
    clearInterval(timer);
    if (!hosted) window.parent.postMessage({ type: "omem-phone-closed" }, location.origin);
  };
  ws.onerror = () => ws.close();
  const displayBusy = new Error();
  async function save() {
    const start = performance.now();
    saving = true;
    update();
    try {
      for (let attempt = 0; ; attempt++) {
        const button = document.querySelector<HTMLButtonElement>("#row-save");
        if (!button || button.disabled || ws.readyState !== WebSocket.OPEN) throw Error();
        const previous = phone.android?.facts.phoneSaves?.length ?? 0;
        button.click();
        for (let n = 0; ; n++) {
          await wait(250);
          const result = phone.android?.facts.phoneSaves?.[previous];
          if (result?.outcome === "saved") return { saved: true };
          if (performance.now() - start >= 180000 || (!result && n > 20)) throw Error();
          if (!result || result.outcome === "saving") continue;
          // v0.0.1 can show the home screen while the theme is changing or frames still move.
          // Only retry an explicit pre-snapshot refusal, never an interrupted write or cancellation.
          const reason = result.error ?? "";
          const busy = /^Android's look is not in place yet \(.+\); try again when it is$/.test(reason) ||
            /^android did not quieten for a snapshot: the renderer and the scanout did not go idle for \d+ ms within \d+ ms$/.test(reason);
          if (result.outcome !== "refused" || !busy) throw Error();
          if (attempt >= 5 || performance.now() - start >= 30000) throw displayBusy;
          await wait(5000);
          break;
        }
      }
    } finally {
      saving = false;
      update();
    }
  }
  // Capture the rendered WebGL surface only while the owner is watching a hosted phone.
  let video: HTMLVideoElement | undefined;
  let still: string | undefined;
  let idle = 0;
  async function frame() {
    if (!hosted || !canvas()) throw Error();
    window.clearTimeout(idle);
    idle = window.setTimeout(() => {
      (video?.srcObject as MediaStream | undefined)?.getTracks().forEach(track => track.stop());
      video = undefined;
      still = undefined;
    }, 30000);
    if (!video) {
      video = document.createElement("video");
      video.muted = true;
      video.srcObject = canvas()!.captureStream(6);
      await Promise.race([video.play(), wait(1500)]);
    }
    // On a restored, idle desktop the WebGL canvas may not have painted since capture started.
    // Use a guest screenshot for the first frame until captureStream receives a fresh buffer.
    if (!video.videoWidth && still) return { jpeg: still };
    let first: ImageBitmap | undefined;
    if (!video.videoWidth) {
      const { stdout } = await phone.vm!.exec("screencap", ["-p"], { encoding: "buffer", signal: AbortSignal.timeout(15000) });
      if (typeof stdout === "string") throw Error();
      first = await createImageBitmap(new Blob([new Uint8Array(stdout)], { type: "image/png" }));
    }
    const width = first?.width ?? video.videoWidth, height = first?.height ?? video.videoHeight;
    const out = document.createElement("canvas");
    out.width = Math.min(540, width);
    out.height = Math.round(out.width * height / width);
    out.getContext("2d")!.drawImage(first ?? video, 0, 0, out.width, out.height);
    first?.close();
    still = out.toDataURL("image/jpeg", 0.78).split(",")[1];
    return { jpeg: still };
  }
  async function execute(a: Manual): Promise<Result> {
    const vm = phone.vm, s = state();
    if (!vm || s.phase !== "ready") throw Error();
    if (a.kind === "save") return save();
    if (a.kind === "frame") return frame();
    const signal = AbortSignal.timeout(20000);
    if (a.kind === "screen") {
      const b = (await vm.exec("screencap", ["-p"], { signal, encoding: "buffer" })).stdout;
      if (typeof b === "string" || b.length > 6 * 1024 * 1024 || b[0] !== 137 || b[1] !== 80) throw Error();
      let data = "";
      for (let i = 0; i < b.length; i += 8192) data += String.fromCharCode(...b.subarray(i, i + 8192));
      return { png: btoa(data) };
    }
    const point = (x: number, y: number) => {
      if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= s.width || y < 0 || y >= s.height) throw Error();
      return [String(x), String(y)];
    };
    let args: string[];
    if (a.kind === "key") {
      const key = ({ home: "HOME", back: "BACK", enter: "ENTER", delete: "DEL", recent: "APP_SWITCH" })[a.key];
      if (!key || typeof key !== "string") throw Error();
      args = ["keyevent", "KEYCODE_" + key];
    } else if (a.kind === "text" && /^[\x20-\x7e]{1,256}$/.test(a.text)) {
      args = ["text", a.text.replaceAll(" ", "%s")];
    } else if (a.kind === "tap") args = ["tap", ...point(a.x, a.y)];
    else if (a.kind === "swipe" && Number.isInteger(a.duration ?? 350) && (a.duration ?? 350) >= 50 && (a.duration ?? 350) <= 3000) {
      args = ["swipe", ...point(a.x, a.y), ...point(a.toX, a.toY), String(a.duration ?? 350)];
    } else throw Error();
    const r = await vm.exec("input", args, { signal });
    if (r.code) throw Error();
    return {};
  }
  async function bridge(id: string) {
    if (!hosted || !adb || !phone.vm || !/^[a-f0-9]{32}$/.test(id)) return;
    const channel = await phone.vm.connect(5555, { timeout: 8000 });
    const sock = new WebSocket(base.href + "adb/" + id);
    sock.binaryType = "arraybuffer";
    const writer = channel.writable.getWriter(), reader = channel.readable.getReader();
    let pending = Promise.resolve();
    sock.onmessage = e => { pending = pending.then(() => writer.write(new Uint8Array(e.data))).catch(() => sock.close()); };
    sock.onclose = () => void channel.close().catch(() => {});
    sock.onerror = () => sock.close();
    sock.onopen = async () => {
      try {
        while (sock.readyState === WebSocket.OPEN) {
          const { done, value } = await reader.read();
          if (done) break;
          sock.send(value as Uint8Array<ArrayBuffer>);
          while (sock.bufferedAmount > 1048576 && sock.readyState === WebSocket.OPEN) await wait(10);
        }
      } catch { /* Android closed the connection. */ } finally { sock.close(); }
    };
  }
  ws.onmessage = async e => {
    const { id, action, adb } = JSON.parse(e.data);
    if (adb) return void bridge(adb).catch(() => {});
    if (typeof id !== "string" || !action) return;
    try {
      const result = await execute(action);
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id, result }));
    } catch (err) {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id, failed: true, reason: err === displayBusy ? "display" : undefined }));
    }
  };
}
