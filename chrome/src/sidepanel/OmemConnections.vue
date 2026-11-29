<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { connectionLabel, DEFAULT_LOCAL_URL } from "../shared/connections";
import type { OmemPeer } from "../shared/omem-client";
import UiButton from "../shared/ui/UiButton.vue";
import UiInput from "../shared/ui/UiInput.vue";
import UiNotice from "../shared/ui/UiNotice.vue";
import UiSegmented from "../shared/ui/UiSegmented.vue";
import UiSelect from "../shared/ui/UiSelect.vue";
import type { OmemContext } from "./use-omem";

// 管理连接：列表（切换、重新登录、改名、删除）和新建（本机 / 远程地址 / 配对的设备）。
// 设计说明里连接的管理以后搬到管理页；管理页做出来之前仍在侧边栏点连接时展开在连接行下面。
const props = defineProps<{ omem: OmemContext }>();
const emit = defineEmits<{ close: [] }>();

const { connections, activeId, pending } = props.omem;
type Kind = "local" | "remote" | "peer";
const kind = ref<Kind>(connections.value.length ? "remote" : "local");
const name = ref("");
const url = ref(DEFAULT_LOCAL_URL);
const via = ref("");
const peers = ref<OmemPeer[]>([]);
const peer = ref("");
const busy = ref(false);
const error = ref("");
const renaming = ref<string | null>(null);
const renameText = ref("");
const confirmRemove = ref<string | null>(null);

const directConnections = computed(() => connections.value.filter((item) => item.kind !== "peer" && item.token));
const kindOptions = computed(() => [
  { value: "local" as Kind, label: "本机" },
  { value: "remote" as Kind, label: "远程地址" },
  { value: "peer" as Kind, label: "配对的设备", disabled: !directConnections.value.length, title: directConnections.value.length ? "" : "先添加并登录一条本机或远程连接" }
]);
const viaOptions = computed(() => directConnections.value.map((item) => ({ value: item.id, label: item.name })));
const peerOptions = computed(() => peers.value.map((item) => ({ value: item.id, label: item.id, hint: item.via ? `经 ${item.via}` : undefined })));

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
    emit("close");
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

async function remove(id: string): Promise<void> {
  if (confirmRemove.value !== id) {
    confirmRemove.value = id;
    return;
  }
  confirmRemove.value = null;
  await props.omem.remove(id);
}
</script>

<template>
  <section class="connections" aria-label="omem 连接">
    <header class="connections-head">
      <strong>连接 omem</strong>
      <UiButton size="xs" variant="ghost" @click="emit('close')">完成</UiButton>
    </header>

    <ul v-if="connections.length" class="connection-list">
      <li v-for="item in connections" :key="item.id" :class="{ 'is-active': item.id === activeId }">
        <button class="connection-pick" type="button" :aria-pressed="item.id === activeId" @click="omem.setActive(item.id)">
          <span class="connection-radio" aria-hidden="true" />
          <span class="connection-text">
            <UiInput v-if="renaming === item.id" v-model="renameText" size="sm" aria-label="名称" @click.stop @enter="finishRename" @blur="finishRename" />
            <b v-else>{{ item.name }}</b>
            <small>{{ connectionLabel(item, connections) }}{{ item.user ? ` · ${item.user.name}` : "" }}</small>
          </span>
        </button>
        <div class="connection-actions">
          <UiButton v-if="item.kind !== 'peer'" size="xs" variant="ghost" @click="relogin(item.id)">{{ item.token ? "重新登录" : "登录" }}</UiButton>
          <UiButton size="xs" variant="ghost" @click="startRename(item.id, item.name)">改名</UiButton>
          <UiButton size="xs" :variant="confirmRemove === item.id ? 'danger' : 'ghost'" @click="remove(item.id)">{{ confirmRemove === item.id ? "确认删除" : "删除" }}</UiButton>
        </div>
      </li>
    </ul>

    <UiNotice v-if="pending" tone="accent" class="login-pending">
      <strong>在打开的页面里点「允许」</strong><br />
      确认码 <code>{{ pending.code }}</code>，和页面上显示的一致再允许。{{ pending.browserUser ? `浏览器里已登录为 ${pending.browserUser}，点一下即可。` : "浏览器里还没登录这个 omem，先登录再允许。" }}
      <template #actions>
        <a :href="pending.url" target="_blank" rel="noreferrer">重新打开确认页</a>
        <UiButton size="xs" variant="ghost" @click="omem.cancelLogin()">取消</UiButton>
      </template>
    </UiNotice>

    <form class="connection-form" @submit.prevent="add">
      <strong>添加连接</strong>
      <UiSegmented v-model="kind" :options="kindOptions" aria-label="连接方式" block />
      <p class="ui-hint">
        {{
          kind === "local"
            ? "这台电脑上运行的 omem。连接时会打开 omem 的确认页，点「允许」后扩展拿到一个只给它用的令牌（账号页可以撤销）。"
            : kind === "remote"
              ? "填 omem 网页的地址（局域网或服务器）。浏览器里已经登录的话，确认页点一下「允许」就行。"
              : "经一条已登录的连接转到它配对的设备（omem peer 那套），不用在那台设备上单独登录。"
        }}
      </p>
      <label v-if="kind !== 'peer'" class="ui-field">
        <span class="ui-field-label">地址</span>
        <UiInput v-model="url" :placeholder="kind === 'local' ? DEFAULT_LOCAL_URL : 'https://omem.example.com'" required />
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
      <UiNotice v-if="error" tone="danger" class="form-error">{{ error }}</UiNotice>
      <UiButton variant="primary" type="submit" :busy="busy">{{ busy ? "连接中…" : kind === "peer" ? "添加" : "连接并登录" }}</UiButton>
    </form>
  </section>
</template>

<style>
.connections {
  display: grid;
  gap: 10px;
  max-height: 70vh;
  padding: 10px;
  overflow-y: auto;
  border-bottom: 1px solid var(--line);
  background: var(--panel);
}
.connections-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.connection-list {
  display: grid;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.connection-list li {
  display: grid;
  gap: 2px;
  padding: 6px 8px;
  border-radius: 8px;
}
.connection-list li.is-active {
  background: var(--accent-soft);
}
.connection-pick {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  min-width: 0;
  padding: 0;
  color: inherit;
  font: inherit;
  text-align: left;
  border: 0;
  background: none;
  cursor: pointer;
}
.connection-radio {
  flex: none;
  width: 14px;
  height: 14px;
  margin-top: 3px;
  border: 1.5px solid var(--line-strong);
  border-radius: 50%;
  background: var(--panel);
}
.is-active .connection-radio {
  border: 4px solid var(--accent);
}
.connection-text {
  display: grid;
  flex: 1;
  min-width: 0;
}
.connection-text b {
  font-weight: 550;
}
.connection-text small {
  color: var(--muted);
  font-size: 11.5px;
  overflow-wrap: anywhere;
}
.connection-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 2px;
  padding-left: 18px;
}
.connection-form {
  display: grid;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--line);
}
</style>
