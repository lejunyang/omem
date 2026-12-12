<script setup lang="ts">
import { computed } from "vue";
import type { BridgePresence } from "../../shared/bridge/bridge-messages";
import { presenceReasons } from "../../shared/bridge/bridge-view";
import UiIcon from "../../shared/ui/icons/UiIcon.vue";

/**
 * 「操作」页最上面的在场块（设计稿 side-act-*，设计说明 3.4）：在场和不在场一眼分得开——
 * 在场是绿底、实心绿圆里一个人；不在场是虚线灰框、空心虚线圆。下面一行三条依据各自打勾或打叉。
 * 三条依据和判定都在后台（background/bridge/bridge-service.ts 的 presence），这里只照着画；状态变了后台会广播。
 */
const props = defineProps<{ presence: BridgePresence }>();
const reasons = computed(() => presenceReasons(props.presence));
const missing = computed(() => reasons.value.filter((reason) => !reason.ok).map((reason) => reason.label).join("、"));
</script>

<template>
  <section class="act-presence" :class="props.presence.present ? 'is-present' : 'is-away'" aria-label="你在不在场" data-testid="act-presence" :data-present="props.presence.present">
    <div class="act-presence-head">
      <span class="act-presence-avatar" aria-hidden="true"><UiIcon name="user" /></span>
      <div class="act-presence-text">
        <strong>{{ props.presence.present ? "你在场" : "你不在场" }}</strong>
        <span v-if="props.presence.present">写请求直接放行，下面实时列出；随时可以暂停。</span>
        <span v-else>没见过的写请求要你批准，批了才发。<template v-if="missing">没满足：{{ missing }}。</template></span>
      </div>
    </div>
    <ul class="act-presence-reasons">
      <li v-for="reason in reasons" :key="reason.key" :class="{ 'is-ok': reason.ok }" :data-testid="`act-presence-${reason.key}`" :data-ok="reason.ok">
        <UiIcon :name="reason.ok ? 'check' : 'x'" size="xs" />{{ reason.label }}
      </li>
    </ul>
  </section>
</template>

<style>
.act-presence {
  display: grid;
  gap: 8px;
  min-width: 0;
  padding: 10px 12px;
  border-radius: var(--radius);
}
.act-presence.is-present {
  border: 1px solid transparent;
  background: var(--ok-soft);
}
.act-presence.is-away {
  border: 1px dashed var(--line-strong);
  background: var(--sunken);
}
.act-presence-head {
  display: flex;
  gap: 10px;
  align-items: center;
  min-width: 0;
}
.act-presence-avatar {
  display: grid;
  flex: none;
  place-items: center;
  width: 36px;
  height: 36px;
  border-radius: 50%;
}
.is-present .act-presence-avatar {
  color: var(--panel);
  background: var(--ok);
  box-shadow: 0 0 0 4px color-mix(in srgb, var(--ok) 22%, transparent);
}
.is-away .act-presence-avatar {
  color: var(--muted);
  border: 1.5px dashed var(--line-strong);
  background: var(--panel);
}
.act-presence-text {
  display: grid;
  gap: 2px;
  min-width: 0;
}
.act-presence-text strong {
  font-size: 14px;
}
.act-presence-text span {
  color: var(--ink-2);
  font-size: 12.5px;
}
.act-presence-reasons {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 10px;
  margin: 0;
  padding: 7px 0 0;
  border-top: 1px solid color-mix(in srgb, var(--line-strong) 60%, transparent);
  color: var(--muted);
  font-size: 12px;
  list-style: none;
}
.act-presence-reasons li {
  display: inline-flex;
  gap: 3px;
  align-items: center;
}
.act-presence-reasons li.is-ok {
  color: var(--ok);
}
</style>
