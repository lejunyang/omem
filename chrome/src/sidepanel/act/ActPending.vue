<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { pendingReason, type BridgePendingView } from "../../shared/bridge/bridge-view";
import { getStorageItems } from "../../shared/extension-storage";
import { normalizeUserStateProfiles, USER_STATE_PROFILE_STORAGE_KEY } from "../../shared/user-state/user-state-profiles";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiIcon from "../../shared/ui/icons/UiIcon.vue";
import { loginPendingView } from "./login-pending";

/**
 * 「等你批准」的一条（设计稿 side-act 的审批卡）：左边暖色竖线；“方法 主机 路径”（长路径默认一行省略，点一下展开）；
 * 规则名或原因；请求内容（已遮盖的摘要，后台给了才有）折叠着；批准、拒绝，行尾“批准，以后不再问”。
 * 三个动作都经后台 omem-bridge:answer 答 omem 的同一个提问（和飞书卡片上点是同一件事），别处先答了这一条会从列表里消失。
 */
const props = defineProps<{ item: BridgePendingView; busy?: boolean }>();
const emit = defineEmits<{ answer: [approved: boolean, choice?: 0 | 1] }>();
const wide = ref(false);
const bodyOpen = ref(false);

// 登录态的两种待批（提议设定、存切停用）换成“字段：内容”的样子（login-pending.ts）；档案 id 换成扩展里存的名字
const profileNames = ref<Record<string, string>>({});
const login = computed(() => loginPendingView(props.item, profileNames.value));
onMounted(async () => {
  if (!login.value) return;
  const items = await getStorageItems(chrome.storage.local, [USER_STATE_PROFILE_STORAGE_KEY]).catch(() => ({}) as Record<string, unknown>);
  profileNames.value = Object.fromEntries(normalizeUserStateProfiles(items[USER_STATE_PROFILE_STORAGE_KEY]).map((profile) => [profile.id, profile.name]));
});
</script>

<template>
  <li v-if="login" class="act-pending is-login" data-testid="act-pending" :data-ask="props.item.askId" :data-login="login.kind">
    <strong class="act-pending-title" data-testid="act-pending-login-title">{{ login.title }}</strong>
    <dl class="act-pending-fields" data-testid="act-pending-login-fields">
      <template v-for="row in login.rows" :key="row.label">
        <dt>{{ row.label }}</dt>
        <dd :class="{ 'is-mono': row.mono }">{{ row.value }}</dd>
      </template>
    </dl>
    <p class="act-pending-reason">{{ login.reason }}</p>
    <div class="act-pending-acts">
      <UiButton size="sm" variant="primary" :busy="props.busy" data-testid="act-approve" @click="emit('answer', true, 0)">{{ login.approveText }}</UiButton>
      <UiButton size="sm" :disabled="props.busy" data-testid="act-deny" @click="emit('answer', false)">{{ login.kind === "propose" ? "不用" : "拒绝" }}</UiButton>
      <span class="ui-grow" />
      <button v-if="login.kind === 'switch' && props.item.remember !== false" type="button" class="act-link" :disabled="props.busy" data-testid="act-approve-always" @click="emit('answer', true, 1)">批准，以后不再问</button>
    </div>
  </li>
  <li v-else class="act-pending" data-testid="act-pending" :data-ask="props.item.askId">
    <button type="button" class="act-pending-line" :class="{ 'is-wide': wide }" :aria-expanded="wide" :title="wide ? '收起' : `${props.item.method} ${props.item.host}${props.item.path}`" data-testid="act-pending-line" @click="wide = !wide">
      <b class="act-method" :class="{ 'is-delete': props.item.method === 'DELETE' }">{{ props.item.method }}</b>
      <span class="act-pending-host">{{ props.item.host }}</span>
      <span class="act-pending-path">{{ props.item.path }}</span>
    </button>
    <p class="act-pending-reason">{{ pendingReason(props.item) }}</p>
    <template v-if="props.item.body">
      <button type="button" class="act-pending-toggle" :aria-expanded="bodyOpen" data-testid="act-pending-body-toggle" @click="bodyOpen = !bodyOpen">
        <UiIcon :name="bodyOpen ? 'chev' : 'chevr'" size="xs" />请求内容
      </button>
      <pre v-if="bodyOpen" class="act-pending-body" data-testid="act-pending-body">{{ props.item.body }}</pre>
    </template>
    <div class="act-pending-acts">
      <UiButton size="sm" variant="primary" :busy="props.busy" data-testid="act-approve" @click="emit('answer', true, 0)">批准</UiButton>
      <UiButton size="sm" :disabled="props.busy" data-testid="act-deny" @click="emit('answer', false)">拒绝</UiButton>
      <span class="ui-grow" />
      <button v-if="props.item.remember !== false" type="button" class="act-link" :disabled="props.busy" data-testid="act-approve-always" @click="emit('answer', true, 1)">批准，以后不再问</button>
    </div>
  </li>
</template>

<style>
.act-pending {
  display: grid;
  gap: 6px;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-left: 3px solid var(--warn);
  border-radius: var(--radius);
  background: var(--panel);
}
.act-pending-line {
  display: flex;
  gap: 6px;
  min-width: 0;
  padding: 0;
  color: var(--ink);
  font: inherit;
  font-family: var(--mono);
  font-size: 12px;
  text-align: left;
  white-space: nowrap;
  border: 0;
  background: none;
  cursor: pointer;
}
.act-pending-line.is-wide {
  flex-wrap: wrap;
  white-space: normal;
}
.act-method {
  flex: none;
  color: var(--warn);
  font-weight: 600;
}
.act-method.is-delete {
  color: var(--danger);
}
.act-pending-host {
  flex: 0 1 auto;
  min-width: 2em;
  overflow: hidden;
  color: var(--muted);
  text-overflow: ellipsis;
}
.act-pending-path {
  flex: 1 1 0;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.is-wide .act-pending-host,
.is-wide .act-pending-path {
  flex: 0 1 auto;
  overflow-wrap: anywhere;
}
.act-pending-title {
  font-size: 13px;
  font-weight: 650;
}
.act-pending-fields {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 3px 10px;
  margin: 0;
  font-size: 12px;
}
.act-pending-fields dt {
  color: var(--muted);
  white-space: nowrap;
}
.act-pending-fields dd {
  min-width: 0;
  margin: 0;
  color: var(--ink);
  overflow-wrap: anywhere;
}
.act-pending-fields dd.is-mono {
  font-family: var(--mono);
  font-size: 11.5px;
}
.act-pending-reason {
  color: var(--ink-2);
  font-size: 12.5px;
}
.act-pending-toggle {
  display: inline-flex;
  gap: 3px;
  align-items: center;
  justify-self: start;
  padding: 0;
  color: var(--muted);
  font: inherit;
  font-size: 12px;
  border: 0;
  background: none;
  cursor: pointer;
}
.act-pending-body {
  max-height: 160px;
  margin: 0;
  padding: 6px 8px;
  overflow: auto;
  font-family: var(--mono);
  font-size: 11.5px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  border-radius: 6px;
  background: var(--sunken);
}
.act-pending-acts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.act-link {
  padding: 0;
  color: var(--accent);
  font: inherit;
  font-size: 12.5px;
  white-space: nowrap;
  border: 0;
  background: none;
  cursor: pointer;
}
.act-link:disabled {
  opacity: 0.5;
  cursor: default;
}
</style>
