<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { get, put } from "../../../api";
import { toast } from "../../../store";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import { answerLists } from "../../agent/lib/answer-lists";
import { whyText, type Audience } from "../../agent/lib/answers";

/**
 * 飞书群的页面 → 群里有哪几种人（`GET/PUT /api/lark/chats/:id/answers`）：主动发到群里的话按这几种人写。
 * 没定时写明推出来的是哪几种、凭什么。几个机器人共用这一份。
 */
const props = defineProps<{ chatId: string }>();
type ChatAnswers = { audiences: string[]; effective: { audiences: { id: string; name: string }[]; why: string } };
const chat = ref<ChatAnswers | null>(null);
const audiences = ref<Audience[]>([]);
const error = ref("");
const url = `/api/lark/chats/${encodeURIComponent(props.chatId)}/answers`;
async function load() {
  error.value = "";
  try {
    const [c, lists] = await Promise.all([get<ChatAnswers>(url), answerLists()]);
    audiences.value = lists.audiences;
    chat.value = c;
  } catch (e) {
    error.value = (e as Error).message;
  }
}
onMounted(load);

const options = computed(() => [
  ...audiences.value.map((a) => ({ value: a.id, label: a.name, hint: a.description })),
  ...(chat.value?.audiences ?? []).filter((id) => !audiences.value.some((a) => a.id === id)).map((id) => ({ value: id, label: `${id}（已经删掉了）`, hint: "点一下去掉" })),
]);
/** 推出来或选中的几种，越不懂技术的越靠前（服务端排好的）；下面一行说主动发到群里的话会怎么写、凭什么。 */
const reads = computed(() => {
  const { audiences: kinds, why } = chat.value!.effective, [first, ...rest] = kinds.map((a) => a.name);
  const how = rest.length ? `开头写给${first}，${rest.join("、")}要的细节各折叠成一段。` : `按“${first}”写。`;
  return `主动发到这个群的话，${chat.value!.audiences.length ? how : `现在${how}${whyText(why, "群里的人")}。`}有人 @ 机器人提问时，先看他自己在账号页选的。`;
});
let seq = 0;
async function pick(ids: string[]) {
  const mine = ++seq, before = chat.value!;
  chat.value = { ...before, audiences: ids };
  try {
    const saved = await put<ChatAnswers>(url, { audiences: ids });
    if (mine === seq) chat.value = saved;
  } catch (e) {
    toast((e as Error).message, "error");
    if (mine === seq) chat.value = before;
  }
}
</script>

<template>
  <section class="people">
    <h2>群里有哪几种人</h2>
    <p v-if="error" class="small warn-text">{{ error }}</p>
    <Skeleton v-else-if="!chat" variant="lines" :rows="2" />
    <template v-else>
      <UiSelect :model-value="chat.audiences" multiple :options="options" width="min(320px, 100%)" placeholder="没定，看谁在说话" aria-label="群里有哪几种人" @update:model-value="(v) => pick(v as string[])" />
      <p class="muted small">{{ reads }}</p>
    </template>
  </section>
</template>

<style scoped>
.people {
  display: grid;
  gap: 10px;
  min-width: 0;
}
.people h2 {
  font-family: var(--serif);
  font-size: 19px;
}
.people p {
  margin: 0;
}
</style>
