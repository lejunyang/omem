<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useRouter } from "vue-router";
import { get, type Source } from "../../../api";
import UiDateTime from "../../../ui/UiDateTime.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import { scopeQuery } from "../../../../../src/kernel/base/erase-scope";

/** 还没说删哪些时，选一段时间，或者和某人有关的。`within`：只在这一个会话里选时间。 */
const props = defineProps<{ within?: string }>();
const router = useRouter();
const by = ref<"period" | "person">("period"), from = ref<string | null>(null), to = ref<string | null>(null), person = ref(""), title = ref("");
onMounted(async () => {
  if (props.within) title.value = (await get<{ source: Source }>(`/api/sources/${props.within}?from=1&to=1`).catch(() => null))?.source.title ?? "";
});
const wrong = computed(() => (by.value === "period" && from.value && to.value && Date.parse(from.value) >= Date.parse(to.value) ? "开始要早于结束" : ""));
const ready = computed(() => (by.value === "person" ? !!person.value.trim() : !!from.value && !!to.value && !wrong.value));
const go = () => ready.value && router.push({ path: "/erase", query: scopeQuery(by.value === "person" ? { kind: "person", person: person.value.trim() } : { kind: "period", from: from.value!, to: to.value!, ...(props.within ? { chat: props.within } : {}) }) });
</script>

<template>
  <form class="card pad pick" @submit.prevent="go">
    <UiSegmented v-if="!within" v-model="by" size="sm" class="by" aria-label="按什么选" :options="[{ value: 'period', label: '一段时间' }, { value: 'person', label: '和某人有关的' }]" />
    <template v-if="by === 'period'">
      <p class="small muted">{{ within ? `只删${title ? `「${title}」` : "这个会话"}里这段时间的消息。` : "这段时间采集到你个人空间的：会话里的消息，和那时采集的文档、日程、网页。和助手的对话不在内，到问答页删。" }}</p>
      <div class="row wrap when"><UiDateTime v-model="from" placeholder="从什么时候" aria-label="从什么时候" /><span class="muted">到</span><UiDateTime v-model="to" placeholder="到什么时候" aria-label="到什么时候" /></div>
      <p v-if="wrong" class="small warn-text">{{ wrong }}</p>
    </template>
    <template v-else>
      <p class="small muted">和他的私聊整段删；群里只删他说的和提到他的。只管你自己采集的那份。</p>
      <input v-model="person" class="input who" placeholder="他在飞书里的名字或邮箱" aria-label="谁" />
    </template>
    <div class="row"><button class="btn primary" :disabled="!ready">看会影响什么</button></div>
  </form>
</template>

<style scoped>
.pick { display: grid; gap: 12px; min-width: 0; }
.pick p { margin: 0; }
.by { justify-self: start; }
.when { gap: 8px; align-items: center; }
.who { max-width: 320px; }
</style>
