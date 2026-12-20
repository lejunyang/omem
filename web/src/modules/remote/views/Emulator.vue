<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { del, get, post } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import { toast } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import HostedScreen from "../components/HostedScreen.vue";
import RemoteChat from "../components/RemoteChat.vue";

const phases = { starting: "正在启动", restoring: "正在恢复存档", ready: "已就绪", saving: "正在存档", failed: "启动失败" };
type Access = "off" | "chat" | "direct";
type Phone = {
  id: string; mode: "host" | "browser"; name: string; memory: number; network: boolean; adb?: string;
  debugging?: "waiting" | "listening" | "failed"; width: number; height: number;
  phase: keyof typeof phases; problem?: string; access: Access; spaceId: string; conversationId?: string;
};
type Status = {
  installed: boolean; browser: boolean; host: boolean; network: boolean; adb: boolean; chat: boolean;
  chromium: boolean; version: string; phones: Phone[];
};
const status = ref<Status>(), current = ref(""), src = ref(""), problem = ref("");
const mode = ref<Phone["mode"]>("browser"), memory = ref(3072), name = ref("Android");
const adb = ref(false), network = ref(false), busy = ref(""), saved = ref(false);
const frame = ref<HTMLIFrameElement>();
const active = computed(() => status.value?.phones.find(p => p.id === current.value));
const ready = computed(() => active.value?.phase === "ready");
const locked = computed(() => !!active.value && active.value.access !== "off");
const isolated = globalThis.crossOriginIsolated;
const browserError = computed(() => {
  if (mode.value === "host") return status.value?.chromium ? "" : "请在服务端安装 Chrome 或 Chromium，也可以用 OMEM_EMULATOR_CHROME 指定路径。";
  if (!window.isSecureContext) return "浏览器运行需要 HTTPS 或本机回环地址。";
  if (!isolated) return "浏览器还没有开启跨源隔离。请重新打开本页，并检查反向代理是否保留了隔离响应头。";
  if (!navigator.storage?.getDirectory) return "这个浏览器不支持保存模拟器文件。";
  const gl = document.createElement("canvas").getContext("webgl2");
  if (!gl) return "当前浏览器不能使用 WebGL2，请检查图形加速设置。";
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  return "";
});
const endpoint = (p: Phone) => "/api/emulator/phones/" + p.id;
let poll = 0, serial = 0;
async function refresh() {
  const seq = ++serial;
  try {
    const data = await get<Status>("/api/emulator/status");
    if (seq !== serial) return;
    // During a service upgrade the previous API allowed browser mode and reserved host for the owner.
    data.browser ??= true;
    data.adb ??= data.host;
    data.chat ??= true;
    status.value = data;
    if (!data[mode.value]) mode.value = data.host ? "host" : "browser";
    if (!data.adb) adb.value = false;
    if (!data.network) network.value = false;
    problem.value = "";
    if (current.value && !active.value) {
      current.value = src.value = "";
      toast("模拟器已经断开，授权已收回");
    }
  } catch (e) {
    if (seq !== serial) return;
    if ((e as { status?: number }).status === 403) {
      status.value = undefined;
      current.value = src.value = "";
    }
    problem.value = (e as Error).message;
  }
}
async function task(label: string, work: () => Promise<void>) {
  if (busy.value) return;
  busy.value = label;
  ++serial;
  try { await work(); }
  catch (e) { toast((e as Error).message, "error"); }
  finally { busy.value = ""; }
}
function open(p: Phone, path = "") {
  // A phone reopened from the running list must keep the same save slot after a stop.
  name.value = p.name;
  mode.value = p.mode;
  memory.value = p.memory;
  network.value = p.network;
  if (!path) adb.value = false;
  current.value = p.id;
  src.value = path;
  saved.value = false;
}
function start() {
  void task("start", async () => {
    const phone = await post<Phone & { src?: string }>("/api/emulator/phones", {
      mode: mode.value, memory: memory.value, name: name.value.trim(),
      network: network.value, adb: mode.value === "host" && adb.value,
    });
    status.value!.phones.push(phone);
    open(phone, phone.src);
  });
}
async function access(p: Phone, value: Access) {
  if (value === "direct" && !await confirmDialog("也允许从飞书私聊操作这台手机？", {
    message: "你的飞书私聊和这个网页对话都能截图和操作手机。群聊没有权限。服务端手机在关掉网页后仍可接收操作，直到你接管或停止。",
    okText: "允许私聊",
  })) return;
  const change = async () => {
    const next = await post<Phone>(endpoint(p) + "/access", { access: value });
    Object.assign(p, next);
    await refresh();
  };
  if (value === "off" && busy.value === "save") {
    try { await change(); } catch (e) { toast((e as Error).message, "error"); }
  } else void task("access", change);
}
function save(p: Phone) {
  void task("save", async () => {
    saved.value = false;
    const result = await post<{ saved: boolean }>(endpoint(p) + "/act", { kind: "save" });
    saved.value = result.saved;
    toast("已保存当前状态");
    await refresh();
  });
}
async function close(p: Phone) {
  if (!await confirmDialog("停止这台模拟器？", {
    message: "未存档的更改会丢失。已保存的状态会保留，助手授权和连接会立即结束。", okText: "停止", danger: true,
  })) return;
  void task("stop", async () => {
    await del(endpoint(p));
    if (p.id === current.value) current.value = src.value = "";
    await refresh();
  });
}
function disconnected(e: MessageEvent) {
  if (e.origin === location.origin && e.source === frame.value?.contentWindow && e.data?.type === "omem-phone-closed")
    void refresh();
}
function leaving(e: BeforeUnloadEvent) {
  if (!src.value || !active.value || active.value.mode !== "browser") return;
  e.preventDefault();
  e.returnValue = true;
}
onMounted(() => {
  if (window.isSecureContext && !isolated && !new URLSearchParams(location.search).has("emulator")) {
    location.replace("/?emulator=1#/remote/emulator");
    return;
  }
  void refresh();
  poll = window.setInterval(() => { if (!busy.value && !document.hidden) void refresh(); }, 3000);
  window.addEventListener("message", disconnected);
  window.addEventListener("beforeunload", leaving);
});
onBeforeUnmount(() => {
  clearInterval(poll);
  window.removeEventListener("message", disconnected);
  window.removeEventListener("beforeunload", leaving);
});
</script>

<template>
  <div class="emulator">
    <header class="bar">
      <div class="title">
        <a class="btn ghost sm" href="/#/remote?tab=device" aria-label="返回远程设备"><Icon name="phone" :size="16" />设备</a>
        <span class="muted">/</span>
        <h1 class="ellipsis">{{ active?.name ?? "Android 模拟器" }}</h1>
      </div>
      <div v-if="active" class="actions">
        <button v-if="active.mode === 'host'" class="btn ghost sm" :disabled="!!busy" @click="current = ''">设备列表</button>
        <button class="btn sm" :disabled="!!busy || !ready" @click="save(active)">{{ busy === "save" ? "正在存档…" : "存档" }}</button>
        <button class="btn danger sm" :disabled="!!busy || active.phase === 'saving'" @click="close(active)">停止</button>
      </div>
      <span v-else-if="status" class="muted small">WasmDroid {{ status.version }}</span>
    </header>

    <div v-if="problem" class="err small" role="alert">{{ problem }} <button class="btn sm" @click="refresh">重试</button></div>
    <div v-if="!status && !problem" class="setup"><Skeleton :rows="6" /></div>
    <div v-else-if="status && !active" class="setup">
      <section v-if="status.phones.length" class="stack">
        <h2>正在运行</h2>
        <div v-for="p in status.phones" :key="p.id" class="device">
          <Icon :name="p.mode === 'host' ? 'monitor' : 'phone'" />
          <div class="grow">
            <strong>{{ p.name }}</strong>
            <p class="muted small">{{ p.mode === "host" ? "服务端" : "其他浏览器标签页" }} · {{ p.memory / 1024 }} GiB · {{ phases[p.phase] }}{{ p.access === "off" ? "" : " · 助手已获授权" }}</p>
          </div>
          <button v-if="p.mode === 'host'" class="btn sm" @click="open(p)">进入</button>
          <button v-else-if="p.access !== 'off'" class="btn sm" :disabled="!!busy" @click="access(p, 'off')">收回授权</button>
          <button class="btn ghost danger sm" :disabled="!!busy || p.phase === 'saving'" @click="close(p)">停止</button>
        </div>
      </section>
      <section v-if="!status.installed" class="card pad stack">
        <h2>先准备 Android 镜像</h2>
        <p>请在运行 omem 的机器上执行 <code>omem setup emulator</code>。需要 osdk 0.0.17 或更新版，首次下载约 952 MiB。</p>
        <p class="muted small">已有 WasmDroid 原始发布文件时，用 <code>omem setup emulator --from 目录</code> 导入。安装后本页会自动更新。</p>
      </section>
      <form v-else class="card pad stack launch" @submit.prevent="start">
        <h2>启动手机</h2>
        <div class="field">
          <span>运行位置</span>
          <UiSegmented v-if="status.host && status.browser" v-model="mode" :options="[{ value: 'browser', label: '我的浏览器' }, { value: 'host', label: 'omem 服务端' }]" aria-label="运行位置" />
          <strong v-else>{{ status.host ? "omem 服务端" : "我的浏览器" }}</strong>
          <p class="muted small">{{ mode === "host" ? "用服务端的 Chromium 运行。关掉网页后仍会继续，适合从飞书私聊操作。" : "由当前设备运行，从 omem 按需读取镜像。存档保存在这个浏览器，关闭标签页会断开。" }}</p>
        </div>
        <label class="field"><span>手机名称</span><input v-model="name" class="input" required maxlength="32" autocomplete="off" /></label>
        <div class="field">
          <span>内存</span>
          <UiSegmented v-model="memory" :options="[2, 3, 4].map(n => ({ label: n + ' GiB', value: n * 1024 }))" aria-label="内存" />
          <p class="muted small">用相同的名称、运行位置、内存和联网设置恢复存档。虚拟数据盘为 4 GiB，存档最多保留 2 GiB 的磁盘变更。</p>
        </div>
        <UiCheckbox v-if="status.network" v-model="network">经服务端联网（公网 TCP 80 和 443）</UiCheckbox>
        <UiCheckbox v-if="status.adb && mode === 'host'" v-model="adb">允许服务端本机通过 ADB 调试</UiCheckbox>
        <p v-if="adb && mode === 'host'" class="muted small">仅监听回环地址。本机其他进程也能请求连接，请核对手机上的调试指纹。</p>
        <div v-if="browserError" class="err small" role="alert">{{ browserError }}
          <a v-if="mode === 'browser' && !isolated" href="/?emulator=1#/remote/emulator">重新打开</a>
        </div>
        <div class="launch-row">
          <span class="muted small">首次冷启动可能需要几分钟</span>
          <button type="submit" class="btn primary" :disabled="!!busy || !name.trim() || !!browserError"><Icon name="play" :size="15" />{{ busy === "start" ? "正在准备…" : "启动手机" }}</button>
        </div>
      </form>
    </div>

    <main v-else-if="active" class="running">
      <div class="stage">
        <iframe v-if="src" ref="frame" :src="src" title="Android 模拟器" :inert="locked" allow="cross-origin-isolated; fullscreen" />
        <HostedScreen v-else-if="ready" :key="active.id" :id="active.id" :width="active.width" :height="active.height" :manual="!locked" />
        <div v-else class="waiting" role="status">
          <Icon name="phone" :size="28" /><strong>{{ phases[active.phase] }}</strong>
          <p class="muted small">{{ active.problem ?? "稍后会在这里显示手机屏幕" }}</p>
        </div>
      </div>
      <aside>
        <div class="summary">
          <strong>{{ active.mode === "host" ? "服务端" : "我的浏览器" }} · {{ active.memory / 1024 }} GiB</strong>
          <span class="state" :class="{ ready }">{{ phases[active.phase] }}</span>
        </div>
        <div class="muted small detail">
          {{ active.network ? "已启用网络中继" : "离线运行" }}{{ saved ? " · 已存档" : "" }}
          <p v-if="active.adb">ADB <code>{{ active.adb }}</code> · 首次连接需在手机上确认</p>
          <p v-else-if="active.debugging">{{ active.debugging === "waiting" ? "正在启动 ADB" : "ADB 启动失败" }}</p>
        </div>
        <div v-if="status?.chat || locked" class="grant">
          <h2>对话助手</h2>
          <button v-if="locked" class="btn sm" :disabled="busy === 'access'" @click="access(active, 'off')">我来接管</button>
        </div>
        <div v-if="!locked" class="stack">
          <p v-if="status?.chat" class="muted small">授权后，助手可以看截图、点按、滑动和输入。操作记录会保留在个人空间。你可以随时接管。</p>
          <button v-if="status?.chat" class="btn primary" :disabled="!ready || !!busy" @click="access(active, 'chat')">授权当前对话</button>
          <p class="muted small">{{ active.mode === "host" ? "离开页面不会停止手机。结束测试前先存档，再停止手机。" : "应用和登录只随存档保留。离开此页前请先存档。" }}</p>
        </div>
        <template v-else>
          <UiCheckbox :model-value="active.access === 'direct'" :disabled="!!busy" @change="access(active, $event ? 'direct' : 'chat')">也允许我的飞书私聊操作</UiCheckbox>
          <RemoteChat v-if="active.conversationId" :key="active.id" class="chat" :conversation-id="active.conversationId" :phone-space="active.spaceId" />
        </template>
      </aside>
    </main>
  </div>
</template>

<style scoped>
.emulator { height: 100%; display: flex; flex-direction: column; color: var(--ink); background: var(--bg); overflow: auto; }
.bar, .title, .actions, .device, .summary, .grant, .launch-row { display: flex; align-items: center; gap: 10px; min-width: 0; }
.bar, .grant, .summary, .launch-row { justify-content: space-between; }
.bar { padding: 12px 18px; border-bottom: 1px solid var(--line); background: var(--panel); flex-wrap: wrap; }
.title { flex: 1; }
h1 { font-size: 17px; font-weight: 650; margin: 0; }
h2 { font-size: 16px; margin: 0; }
p { margin: 0; overflow-wrap: anywhere; }
.setup { width: min(560px, 100%); padding: 32px 16px; margin: 0 auto; display: grid; gap: 28px; }
.device { padding: 12px 0; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
.launch { gap: 18px; padding: 24px; }
.launch-row { padding-top: 14px; border-top: 1px solid var(--line); flex-wrap: wrap; }
.err { color: var(--danger); padding: 8px 16px; }
.launch .err { padding: 0; }
.running { min-height: 0; flex: 1; display: grid; grid-template-columns: minmax(0,1fr) clamp(320px, 27vw, 440px); }
.stage { min-height: 0; overflow: hidden; }
iframe { width: 100%; height: 100%; border: 0; display: block; }
.waiting { height: 100%; display: grid; place-content: center; justify-items: center; gap: 12px; }
aside { display: flex; min-height: 0; flex-direction: column; overflow: auto; gap: 12px; padding: 18px; background: var(--panel); border-left: 1px solid var(--line); }
.state { color: var(--muted); font-size: 13px; }
.ready { color: var(--ok); }
.detail { word-break: break-word; }
.grant { border-top: 1px solid var(--line); padding-top: 18px; }
.chat { flex: 1; min-height: 220px; }
@media (max-width: 760px) {
  .bar { padding: 10px; gap: 8px; }
  .title { flex-basis: 130px; gap: 6px; }
  .actions { gap: 4px; }
  .actions .btn { padding-inline: 7px; }
  .setup { padding: 16px 12px; gap: 18px; }
  .launch { padding: 16px; gap: 15px; }
  .running { display: flex; flex: none; flex-direction: column; }
  .stage { height: max(440px, 63dvh); }
  aside { border: none; border-top: 1px solid var(--line); padding: 14px; overflow: visible; }
  .chat { height: 50dvh; flex: none; }
}
</style>
