<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { get, post } from "../../../api";
import Icon from "../../../ui/Icon.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import { addressProblem, deviceName, deviceState, expiresIn, sortDevices, type DeviceList, type DeviceOpen, type DeviceProvider, type DeviceTool } from "../lib/devices";

/**
 * Picking a device for a new remote session (the opener's 设备): the phones on this machine's adb, one
 * connected by its address, and the device sources plugins bring in. Opening one hands the new session
 * up (`opened`); a device that already has a session switches to it (`show`).
 */
type Session = { id: string };
const props = defineProps<{ tool: DeviceTool | null; local: boolean; emulator: boolean }>();
const showPool = computed(() => props.local || !!props.tool?.providers);
const emit = defineEmits<{ opened: [session: Session]; show: [id: string] }>();

const list = ref<DeviceList | null>(null);
const loading = ref(false);
const loadError = ref("");
/** `aactl` went missing since the page loaded (the server answers 409 with what to do). */
const missing = ref("");
let seq = 0;
async function load() {
  if (!showPool.value || !props.tool?.available) return;
  const mine = ++seq;
  loading.value = true;
  try {
    const r = await get<DeviceList>("/api/remote/devices");
    if (mine !== seq) return;
    list.value = r;
    loadError.value = missing.value = "";
  } catch (e) {
    if (mine !== seq) return;
    list.value = null;
    if ((e as { status?: number }).status === 409) missing.value = (e as Error).message;
    else loadError.value = `没能列出设备：${(e as Error).message}`;
  } finally {
    if (mine === seq) loading.value = false;
  }
}
const devices = computed(() => sortDevices(list.value?.devices ?? []));
const providers = computed<DeviceProvider[]>(() => list.value?.providers ?? []);

// Connecting a phone on the network (`adb connect`): the list again afterwards, no session opened.
const address = ref("");
const connecting = ref(false);
const connectError = ref("");
async function connect() {
  const problem = addressProblem(address.value);
  if (problem) return void (connectError.value = problem);
  connecting.value = true;
  connectError.value = "";
  try {
    await post<{ serial: string }>("/api/remote/devices/connect", { address: address.value.trim() });
    address.value = "";
    await load();
  } catch (e) {
    connectError.value = (e as Error).message;
  } finally {
    connecting.value = false;
  }
}

/**
 * The one being opened (`serial:…`, `offer:<source>:<key>`, `any:<source>`) and since when: taking a
 * device from a source can take a while, so every other open waits and the button counts the seconds.
 */
const opening = ref<{ key: string; since: number } | null>(null);
const openError = ref<{ at: string; text: string } | null>(null);
const now = ref(Date.now());
const timer = setInterval(() => (now.value = Date.now()), 1000);
onBeforeUnmount(() => { ++seq; clearInterval(timer); });
const waited = computed(() => (opening.value ? Math.floor((now.value - opening.value.since) / 1000) : 0));
async function open(key: string, at: string, body: DeviceOpen) {
  if (opening.value) return;
  opening.value = { key, since: Date.now() };
  openError.value = null;
  try {
    emit("opened", await post<Session>("/api/remote/sessions", body));
  } catch (e) {
    openError.value = { at, text: (e as Error).message };
    void load();
  } finally {
    opening.value = null;
  }
}
const isOpening = (key: string) => opening.value?.key === key;
/** The label of a button that is opening: seconds once it has taken a moment. */
const openingText = (verb: string) => (waited.value >= 2 ? `${verb} · ${waited.value} 秒` : `${verb}…`);

watch(() => showPool.value && !!props.tool?.available, enabled => {
  ++seq;
  list.value = null;
  missing.value = loadError.value = "";
  if (enabled) void load();
}, { immediate: true });
</script>

<template>
  <div class="devices stack">
    <section v-if="emulator" class="dv-sec" aria-labelledby="dv-emulator">
      <div class="dv-head">
        <strong id="dv-emulator">Android 模拟器</strong>
        <a class="btn sm" href="/?emulator=1#/remote/emulator" target="_blank" rel="noopener" aria-label="打开 Android 模拟器（新标签页）">打开模拟器<Icon name="external" :size="13" /></a>
      </div>
      <p class="muted small">在新标签页启动手机或恢复存档，授权后可以在对话里让助手操作。</p>
    </section>
    <div v-if="local && (!tool?.available || missing)" class="dv-missing">
      <p class="muted">{{ missing || "这台机器还没有装 ai-auto-android（aactl）。到 设置 → 设备 里安装后，这里可以看和操作连在这台机器上的 Android 手机。" }}</p>
      <router-link to="/settings?card=device" class="btn sm">去设置</router-link>
    </div>
    <template v-else-if="showPool && tool?.available">
      <section v-if="!local" class="dv-sec" aria-labelledby="dv-pool">
        <div class="dv-head">
          <strong id="dv-pool">设备池</strong>
          <button type="button" class="btn ghost sm" :disabled="loading" @click="load"><Icon name="refresh" :size="13" />{{ loading && list ? "刷新中…" : "刷新" }}</button>
        </div>
        <Skeleton v-if="!list && !loadError && !missing" :rows="2" />
        <p v-else-if="loadError || missing" class="dv-bad small" role="alert">{{ loadError || missing }}</p>
        <p v-else-if="!providers.length" class="muted small">暂时没有可用的设备池。</p>
      </section>
      <section v-else class="dv-sec" aria-labelledby="dv-local">
        <div class="dv-head">
          <strong id="dv-local">这台机器上的设备</strong>
          <button type="button" class="btn ghost sm" :disabled="loading" title="重新列出设备和设备来源" @click="load"><Icon name="refresh" :size="13" />{{ loading && list ? "刷新中…" : "刷新" }}</button>
        </div>
        <Skeleton v-if="!list && !loadError" :rows="2" />
        <p v-else-if="loadError" class="dv-bad small" role="alert">{{ loadError }}</p>
        <p v-else-if="!devices.length" class="dv-empty muted small">还没有连着的设备。用数据线连上手机并打开 USB 调试，或在下面按地址连接。</p>
        <ul v-else class="dv-list">
          <li v-for="d in devices" :key="d.serial" class="dv-row">
            <Icon name="phone" :size="16" class="dv-icon" />
            <div class="dv-main">
              <div class="dv-name ellipsis" :title="deviceName(d)">{{ deviceName(d) }}</div>
              <div class="dv-meta small">
                <span v-if="d.model" class="mono dv-serial" :title="d.serial">{{ d.serial }}</span>
                <span class="dv-state" :class="d.session ? 'accent' : deviceState(d.state).tone"><span class="dv-dot" />{{ d.session ? "已经开着会话" : deviceState(d.state).text }}</span>
              </div>
            </div>
            <button v-if="d.session" type="button" class="btn ghost sm" :aria-label="`切到 ${deviceName(d)} 的会话`" title="切到已经开着的这个会话" @click="emit('show', d.session)">已打开</button>
            <button v-else-if="deviceState(d.state).openable" type="button" class="btn sm" :disabled="!!opening" :aria-label="`打开 ${deviceName(d)}`" @click="open(`serial:${d.serial}`, 'local', { kind: 'device', serial: d.serial })">
              <template v-if="isOpening(`serial:${d.serial}`)">{{ openingText("正在打开") }}</template><template v-else>打开</template>
            </button>
          </li>
        </ul>
        <p v-if="openError?.at === 'local'" class="dv-bad small" role="alert">{{ openError.text }}</p>
        <form class="dv-connect" @submit.prevent="connect">
          <label class="dv-label small" for="dv-address">按地址连接</label>
          <div class="row">
            <input id="dv-address" v-model="address" class="input grow mono" placeholder="192.0.2.10:5555" autocomplete="off" spellcheck="false" :aria-invalid="!!connectError" @input="connectError = ''" />
            <button class="btn sm" :disabled="connecting">{{ connecting ? "连接中…" : "连接" }}</button>
          </div>
          <p v-if="connectError" class="dv-bad small" role="alert">{{ connectError }}</p>
          <p v-else class="muted small">手机打开了无线调试、和这台机器在同一个网络时，填它的地址和端口。连上后出现在上面的列表里。</p>
        </form>
      </section>

      <section v-for="p in providers" :key="p.id" class="dv-sec" :aria-label="p.label">
        <div class="dv-head">
          <strong class="ellipsis" :title="p.label">{{ p.label }}</strong>
          <router-link v-if="p.login" :to="{ path: '/account', query: { login: p.login.kind } }" class="btn sm">连接账号</router-link>
        </div>
        <p v-if="p.login" class="muted small">请先连接自己的{{ p.login.name }}，再回来刷新设备列表。</p>
        <p v-else-if="p.error" class="dv-bad small" role="alert">暂时列不出这里的设备：{{ p.error }}</p>
        <template v-else>
          <ul v-if="p.offers.length" class="dv-list">
            <li v-for="o in p.offers" :key="o.key" class="dv-row">
              <Icon name="phone" :size="16" class="dv-icon" />
              <div class="dv-main">
                <div class="dv-name ellipsis" :title="o.label">{{ o.label }}</div>
                <div v-if="o.detail || o.held" class="dv-meta small">
                  <span v-if="o.held" class="dv-state accent"><span class="dv-dot" />已占用<template v-if="o.expiresAt"> · {{ expiresIn(o.expiresAt, now) }}</template></span>
                  <span v-if="o.detail" class="muted dv-detail">{{ o.detail }}</span>
                </div>
              </div>
              <button type="button" class="btn sm" :disabled="!!opening" :aria-label="`打开 ${o.label}`" @click="open(`offer:${p.id}:${o.key}`, p.id, { kind: 'device', provider: p.id, key: o.key })">
                <template v-if="isOpening(`offer:${p.id}:${o.key}`)">{{ openingText(o.held ? "正在打开" : "正在占用") }}</template><template v-else>打开</template>
              </button>
            </li>
          </ul>
          <p v-else class="dv-empty muted small">现在没有列出可选的设备，可以让它随便分一台。</p>
        </template>
        <div v-if="!p.login" class="row wrap dv-any">
          <button type="button" class="btn sm" :disabled="!!opening" @click="open(`any:${p.id}`, p.id, { kind: 'device', provider: p.id })">
            <Icon name="plus" :size="13" /><template v-if="isOpening(`any:${p.id}`)">{{ openingText("正在占用") }}</template><template v-else>占用一台并打开</template>
          </button>
          <span v-if="opening && (isOpening(`any:${p.id}`) || opening.key.startsWith(`offer:${p.id}:`))" class="muted small" role="status">占用一台通常要几秒到十几秒，好了会直接打开画面。</span>
        </div>
        <p v-if="openError?.at === p.id" class="dv-bad small" role="alert">{{ openError.text }}</p>
      </section>
      <p v-if="local || providers.some(p => !p.login)" class="muted small">真机会话连续 30 分钟无人查看时自动关闭。</p>
    </template>
  </div>
</template>

<style scoped>
.devices {
  gap: 14px;
}
.dv-missing {
  display: grid;
  gap: 10px;
  justify-items: start;
}
.dv-missing p,
.dv-sec p {
  margin: 0;
}
.dv-sec {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  min-width: 0;
}
.dv-sec + .dv-sec {
  padding-top: 12px;
  border-top: 1px solid var(--line);
}
.dv-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 26px;
  min-width: 0;
}
.dv-head strong {
  font-size: 14px;
  font-weight: 650;
  min-width: 0;
}
.dv-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
}
.dv-row {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  min-width: 0;
}
.dv-row + .dv-row {
  border-top: 1px solid var(--line);
}
.dv-icon {
  color: var(--muted);
  align-self: start;
  margin-top: 2px;
}
.dv-main {
  min-width: 0;
  display: grid;
  gap: 2px;
}
.dv-name {
  font-size: 14px;
  font-weight: 550;
}
.dv-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 10px;
  min-width: 0;
  color: var(--muted);
}
.dv-serial,
.dv-detail {
  min-width: 0;
  overflow-wrap: anywhere;
}
.dv-state {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}
.dv-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  flex: none;
}
.dv-state.ok {
  color: var(--ok);
}
.dv-state.warn {
  color: var(--warn);
}
.dv-state.accent {
  color: var(--accent);
}
.dv-state.muted .dv-dot {
  background: var(--line-strong);
}
.dv-empty {
  padding: 10px 12px;
  border: 1px dashed var(--line-strong);
  border-radius: var(--radius-sm);
}
.dv-bad {
  color: var(--danger);
  overflow-wrap: anywhere;
}
.dv-connect {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
  margin-top: 4px;
}
.dv-label {
  color: var(--muted);
  font-weight: 550;
}
.dv-any {
  gap: 6px 10px;
}
</style>
