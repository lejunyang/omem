<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { connectionLabel, DEFAULT_LOCAL_URL } from "../shared/connections";
import type { OmemPeer } from "../shared/omem-client";
import { confirmDialog } from "../shared/ui/dialog";
import UiBadge from "../shared/ui/feedback/UiBadge.vue";
import UiButton from "../shared/ui/controls/UiButton.vue";
import UiDot from "../shared/ui/feedback/UiDot.vue";
import UiInput from "../shared/ui/controls/UiInput.vue";
import UiNotice from "../shared/ui/feedback/UiNotice.vue";
import UiSegmented from "../shared/ui/controls/UiSegmented.vue";
import UiSelect from "../shared/ui/controls/UiSelect.vue";
import LoginPending from "../sidepanel/act/LoginPending.vue";
import type { OmemContext } from "../sidepanel/use-omem";
import UiSetRow from "../shared/ui/UiSetRow.vue";
import ConnectionDisclosure from "./ConnectionDisclosure.vue";

// 管理页「omem 连接」（设计说明第 6 节）：连接列表（当前用哪条、重新登录、改名、删除）、默认发到的空间、添加连接
// （本机 / 远程地址 / 配对的设备）。原来在侧边栏连接行下面展开，管理页做出来后搬到这里；侧边栏只留快速切换。
// 连接存在 omem.connections（shared/connections.ts），侧边栏经 storage.onChanged 跟着变。
const props = defineProps<{ omem: OmemContext }>();

const { connections, activeId, status, spaces, space } = props.omem;
type Kind = "local" | "remote" | "peer";
const kind = ref<Kind>("local");
const name = ref("");
const url = ref(DEFAULT_LOCAL_URL);
const via = ref("");
const peers = ref<OmemPeer[]>([]);
const peer = ref("");
const busy = ref(false);
const error = ref("");
const renaming = ref<string | null>(null);
const renameText = ref("");

// 已经有连接时，添加的多半是远程的
watch(
  () => props.omem.loaded.value,
  (loaded) => loaded && connections.value.length && (kind.value = "remote"),
  { immediate: true }
);

/** 提交按钮上的字：披露里那句“点「…」表示同意”跟着它 */
const submitLabel = computed(() => (kind.value === "peer" ? "添加" : "连接并登录"));
const directConnections = computed(() => connections.value.filter((item) => item.kind !== "peer" && item.token));
const kindOptions = computed(() => [
  { value: "local" as Kind, label: "本机" },
  { value: "remote" as Kind, label: "远程地址" },
  { value: "peer" as Kind, label: "配对的设备", disabled: !directConnections.value.length, title: directConnections.value.length ? "" : "先添加并登录一条本机或远程连接" }
]);
const viaOptions = computed(() => directConnections.value.map((item) => ({ value: item.id, label: item.name })));
const peerOptions = computed(() => peers.value.map((item) => ({ value: item.id, label: item.id, hint: item.via ? `经 ${item.via}` : undefined })));
const spaceOptions = computed(() => spaces.value.map((item) => ({ value: item.id, label: item.name })));
const dotTone = computed(() => ({ ok: "ok", error: "danger", checking: "ring", idle: "default" })[status.value.state] as "ok" | "danger" | "ring" | "default");
const statusText = computed(() => {
  const value = status.value;
  if (value.state === "ok") return `已连上 · ${value.me.name}`;
  if (value.state === "error") return value.message;
  return value.state === "checking" ? "正在连接…" : "";
});

watch(kind, (value) => {
  error.value = "";
  if (value === "local") url.value = DEFAULT_LOCAL_URL;
  if (value === "remote") url.value = "";
  if (value === "peer" && !via.value) via.value = directConnections.value[0]?.id ?? "";
});

watch(via, async (value) => {
  peers.value = [];
  peer.value = "";
  if (!value || kind.value !== "peer") return;
  try {
    peers.value = await props.omem.listPeers(value);
    peer.value = peers.value[0]?.id ?? "";
  } catch (reason) {
    error.value = `读不到配对的设备：${(reason as Error).message}`;
  }
});

async function add(): Promise<void> {
  error.value = "";
  busy.value = true;
  try {
    if (kind.value === "peer") {
      if (!via.value || !peer.value) throw new Error("先选经过哪条连接、转到哪台设备");
      await props.omem.addPeer(via.value, peer.value, name.value);
    } else {
      await props.omem.addDirect(kind.value, name.value, url.value);
    }
    name.value = "";
    kind.value = "remote";
  } catch (reason) {
    error.value = (reason as Error).message;
  } finally {
    busy.value = false;
  }
}

async function relogin(id: string): Promise<void> {
  error.value = "";
  try {
    await props.omem.login(id);
  } catch (reason) {
    error.value = (reason as Error).message;
  }
}

function startRename(id: string, current: string): void {
  renaming.value = id;
  renameText.value = current;
}

async function finishRename(): Promise<void> {
  if (renaming.value) await props.omem.rename(renaming.value, renameText.value);
  renaming.value = null;
}

async function remove(id: string, label: string): Promise<void> {
  const through = connections.value.filter((item) => item.via === id).length;
  const ok = await confirmDialog(`删除连接「${label}」？`, {
    message: through ? `经它转发的 ${through} 条设备连接也会一起删掉。令牌只存在这台浏览器里，删了要重新登录。` : "令牌只存在这台浏览器里，删了要重新登录。",
    okText: "删除",
    danger: true
  });
  if (ok) await props.omem.remove(id);
}
</script>

<template>
  <section class="adm-card" aria-labelledby="adm-conn-title" data-testid="admin-connections">
    <h2 id="adm-conn-title">omem 连接<span class="ui-grow" /><UiBadge v-if="connections.length">{{ connections.length }} 条</UiBadge></h2>
    <p class="adm-lead">侧边栏、DevTools 面板发给哪个 omem。可以存几条（本机、服务器、配对的设备），侧边栏点连接名就能切换。令牌只存在这台浏览器的扩展里。</p>

    <ul v-if="connections.length" class="adm-conn-list">
      <li v-for="item in connections" :key="item.id" :class="{ 'is-active': item.id === activeId }" data-testid="admin-connection">
        <div class="adm-conn-main">
          <UiInput v-if="renaming === item.id" v-model="renameText" size="sm" aria-label="名称" @enter="finishRename" @blur="finishRename" />
          <b v-else>{{ item.name }}</b>
          <small>{{ connectionLabel(item, connections) }}{{ item.user ? ` · ${item.user.name}` : item.kind !== "peer" && !item.token ? " · 没登录" : "" }}</small>
          <small v-if="item.id === activeId && statusText" class="adm-conn-status"><UiDot :tone="dotTone" />{{ statusText }}</small>
        </div>
        <div class="adm-conn-acts">
          <UiBadge v-if="item.id === activeId" tone="accent">在用</UiBadge>
          <UiButton v-else size="xs" @click="omem.setActive(item.id)">用这条</UiButton>
          <UiButton v-if="item.kind !== 'peer'" size="xs" variant="ghost" @click="relogin(item.id)">{{ item.token ? "重新登录" : "登录" }}</UiButton>
          <UiButton size="xs" variant="ghost" @click="startRename(item.id, item.name)">改名</UiButton>
          <UiButton size="xs" variant="danger" data-testid="admin-connection-remove" @click="remove(item.id, item.name)">删除</UiButton>
        </div>
      </li>
    </ul>
    <p v-else class="adm-none">还没有连接。在下面添加一条，连上以后侧边栏和 DevTools 面板就能发给 omem。</p>

    <LoginPending :omem="omem" />

    <UiSetRow bare wrap divided v-if="status.state === 'ok' && spaceOptions.length" title="默认发到的空间" sub="当前这条连接；侧边栏连接行上也能临时换">
      <UiSelect :model-value="space" :options="spaceOptions" size="sm" aria-label="默认发到的空间" data-testid="admin-space" @change="(id) => omem.setSpace(String(id))" />
    </UiSetRow>
  </section>

  <section class="adm-card" aria-labelledby="adm-add-title">
    <h2 id="adm-add-title">添加连接</h2>
    <form class="adm-form" data-testid="admin-connection-form" @submit.prevent="add">
      <UiSegmented v-model="kind" :options="kindOptions" aria-label="连接方式" />
      <p class="ui-hint">
        {{
          kind === "local"
            ? "这台电脑上运行的 omem。连接时会打开 omem 的确认页，点「允许」后扩展拿到一个只给它用的令牌（账号页可以撤销）。"
            : kind === "remote"
              ? "填 omem 网页的地址（局域网或服务器）。浏览器里已经登录的话，确认页点一下「允许」就行。"
              : "经一条已登录的连接转到它配对的设备（omem peer 那套），不用在那台设备上单独登录。"
        }}
      </p>
      <div class="adm-form-grid">
        <label v-if="kind !== 'peer'" class="ui-field">
          <span class="ui-field-label">地址</span>
          <UiInput v-model="url" :placeholder="kind === 'local' ? DEFAULT_LOCAL_URL : 'https://omem.example.test'" required />
        </label>
        <template v-else>
          <div class="ui-field">
            <span class="ui-field-label">经过</span>
            <UiSelect v-model="via" :options="viaOptions" aria-label="经过哪条连接" empty-text="没有已登录的连接" />
          </div>
          <div class="ui-field">
            <span class="ui-field-label">设备</span>
            <UiSelect v-model="peer" :options="peerOptions" aria-label="转到哪台设备" empty-text="这条连接没有配对的设备" />
          </div>
        </template>
        <label class="ui-field">
          <span class="ui-field-label">名称</span>
          <UiInput v-model="name" placeholder="可不填" />
        </label>
      </div>
      <UiNotice v-if="error" tone="danger" class="form-error">{{ error }}</UiNotice>
      <!-- 商店要求的披露：连上以后会发什么，点按钮即同意（ConnectionDisclosure.vue）。这是扩展里唯一能新增连接的表单 -->
      <ConnectionDisclosure :button="submitLabel" />
      <div>
        <UiButton variant="primary" type="submit" :busy="busy" data-testid="admin-connection-submit">{{ busy ? "连接中…" : submitLabel }}</UiButton>
      </div>
    </form>
  </section>
</template>
