<script setup lang="ts">
import { onMounted, ref } from "vue";
import { get } from "../api";
import SetCard from "./SetCard.vue";
import SetRow from "./SetRow.vue";
import UiCheckbox from "./UiCheckbox.vue";
import UiSegmented from "./UiSegmented.vue";

/**
 * 设置 → 通知与打扰 → 事项提醒推到飞书 (`notify.itemPush`, src/core/item-push.ts): whether the item
 * notices the assistant starts by itself go to someone's Feishu — the owner's own, the members' default,
 * one per member. Off, they stay on the web list. The owner's alone.
 */
type Push = { owner: boolean; members: boolean; people: Record<string, boolean> };
type Person = { id: string; name: string; role: string; disabledAt: string | null };
type Choice = "default" | "on" | "off";
const props = defineProps<{ config: any; save: (patch: Record<string, unknown>) => Promise<unknown> }>();
const people = ref<Person[]>([]);
onMounted(async () => {
  const all = await get<Person[]>("/api/users").catch(() => []);
  people.value = all.filter((u) => u.role !== "owner" && !u.disabledAt);
});
const push = (): Push => props.config.notify.itemPush ?? { owner: true, members: false, people: {} };
function savePush(change: Partial<Push>) {
  return props.save({ notify: { ...props.config.notify, itemPush: { ...push(), ...change } } });
}
const choiceOf = (id: string): Choice => (id in push().people ? (push().people[id] ? "on" : "off") : "default");
function choose(id: string, v: Choice) {
  const next = { ...push().people };
  if (v === "default") delete next[id];
  else next[id] = v === "on";
  return savePush({ people: next });
}
const options = (): { value: Choice; label: string }[] => [
  { value: "default", label: push().members ? "跟默认（推）" : "跟默认（不推）" },
  { value: "on", label: "推" },
  { value: "off", label: "不推" },
];
</script>

<template>
  <SetCard id="set-item-push" title="事项提醒推到飞书" :keys="['notify.itemPush']">
    <template #help>整理新材料、巡检、事项跟进和收尾、流程、事项汇总这些助手自己发起的提醒，推不推到各人的飞书私聊。不推的照样记在网页的通知列表和事项时间线里。对话里要的提醒、审批卡、到点的提醒和规则里写明的通知不受影响。</template>
    <SetRow label="你自己">
      <UiCheckbox switch :model-value="push().owner" aria-label="助手自己发起的事项提醒推给你" @change="savePush({ owner: $event })" />
    </SetRow>
    <SetRow label="成员默认" hint="没有单独设过的成员按这一项">
      <UiCheckbox switch :model-value="push().members" aria-label="助手自己发起的事项提醒默认推给成员" @change="savePush({ members: $event })" />
    </SetRow>
    <SetRow v-for="p in people" :key="p.id" :label="p.name">
      <UiSegmented :model-value="choiceOf(p.id)" size="sm" :aria-label="`给${p.name}推不推`" :options="options()" @change="(v: Choice) => choose(p.id, v)" />
    </SetRow>
  </SetCard>
</template>
