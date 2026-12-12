<script setup lang="ts">
import SetCard from "../../settings/components/SetCard.vue";
import SetRow from "../../settings/components/SetRow.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";

/**
 * 设置 → 通知与打扰 → 事项提醒推到飞书 (`notify.itemPush.owner`, src/context/items/item-push.ts): whether the item
 * notices the assistant starts by itself reach the owner's own Feishu. Off, they stay on the web list.
 * The members' are one item of 成员的助手 (设置 → 成员, components/MemberAssistSettings.vue): set in that
 * one place, so nothing here changes theirs. The owner's alone.
 */
const props = defineProps<{ config: any; save: (patch: Record<string, unknown>) => Promise<unknown> }>();
const owner = () => props.config.notify.itemPush?.owner !== false;
function saveOwner(on: boolean) {
  return props.save({ notify: { ...props.config.notify, itemPush: { ...(props.config.notify.itemPush ?? {}), owner: on } } });
}
</script>

<template>
  <SetCard id="set-item-push" title="事项提醒推到飞书" :keys="['notify.itemPush']">
    <template #help>整理新材料、巡检、事项跟进和收尾、流程、事项汇总这些助手自己发起的提醒，推不推到你的飞书私聊。不推的照样记在网页的通知列表和事项时间线里。对话里要的提醒、审批卡、到点的提醒和规则里写明的通知不受影响。</template>
    <SetRow label="推给你自己">
      <UiCheckbox switch :model-value="owner()" aria-label="助手自己发起的事项提醒推给你" @change="saveOwner($event)" />
    </SetRow>
    <SetRow label="推给成员" hint="成员的这一项和他们的例行推进、每天的事项卡放在一起设">
      <RouterLink to="/settings?card=member-assist">去 成员 → 成员的助手</RouterLink>
    </SetRow>
  </SetCard>
</template>
