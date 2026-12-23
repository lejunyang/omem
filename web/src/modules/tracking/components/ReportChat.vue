<script setup lang="ts">
import { computed } from "vue";
import UiSelect from "../../../ui/UiSelect.vue";
import SetCard from "../../settings/components/SetCard.vue";
import type { ReportChats } from "../lib/settings";

/** 推送到哪个群：能选哪些由服务端按这个人定，他不在的群不给名字。 */
const props = defineProps<{ chats: NonNullable<ReportChats>; owner: boolean; busy: boolean; save: (chatId: string | null) => Promise<boolean> }>();
const options = computed(() => [
  { value: "", label: "不推送" },
  ...(props.chats.current && props.chats.current.state !== "ok" ? [{ value: props.chats.current.id, label: props.chats.current.state === "gone" ? "原来选的群" : "一个你不在里面的群" }] : []),
  ...props.chats.choices.map(c => ({ value: c.id, label: c.name })),
]);
</script>

<template>
  <SetCard title="推送到哪个群">
    <template #help>需求的整体状态和重要变化由机器人发到这个群，发不发、什么时候发在下面的“推送和推进”里。{{ owner ? "能选的是机器人在里面的群。" : "能选的是机器人和你都在里面的群，和已经归到这个空间的群。" }}没有想要的群，先把机器人拉进去。</template>
    <div class="set-row">
      <div class="set-row-text"><div class="set-row-label">群</div><div v-if="chats.current?.state === 'gone'" class="set-row-hint gone">机器人不在这个群里了：把它拉回去，或者换一个群。</div></div>
      <div class="set-row-ctl"><UiSelect :model-value="chats.current?.id ?? ''" width="260px" :search-at="2" :disabled="busy" aria-label="推送到哪个群" :options="options" @change="v => save(v || null)" /></div>
    </div>
  </SetCard>
</template>

<style scoped>
.gone { color: var(--warn); }
</style>
