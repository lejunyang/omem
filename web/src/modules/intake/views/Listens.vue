<script setup lang="ts">
import { kindOn, moduleOn } from "../../../lib/caps";
import { computed, ref } from "vue";
import { get } from "../../../api";
import { fmtTime, relTime, state } from "../../../store";
import { groupOptions, observableOptions, type ListenChats, type ListenView } from "../lib/listen";
import ListenContexts from "../components/ListenContexts.vue";

/**
 * The 关注 page (/listen): the viewer's own 关注, each opening its page (views/ListenDetail.vue), and a
 * new one. A member reaches it with 观察自己的群 (docs/v2/context/team-work.md 第 3 节): his own only, the groups
 * he may watch, and why his 关注 last did not run. The owner keeps his under 设置 → 采集 too; members'
 * he reads in 设置 → 成员.
 */
const owner = computed(() => !state.me || state.me.role === "owner");
const items = ref<ListenView[] | null>(null);
const error = ref("");
const chats = ref<ListenChats | null>(null);
const captured = ref<{ chatId: string; name: string; kind: string }[]>([]);

async function load() {
  error.value = "";
  try {
    // 持续跟进 rules live on the rules page.
    items.value = (await get<ListenView[]>("/api/listen")).filter((v) => v.kind !== "situation");
  } catch (e) {
    error.value = (e as Error).message;
    items.value = [];
    return;
  }
  if (owner.value && moduleOn("lark") && kindOn("chats")) captured.value = (await get<{ chats: { chatId: string; name: string; kind: string }[] }>("/api/lark/captured").catch(() => ({ chats: [] }))).chats;
  else if (!owner.value) chats.value = await get<ListenChats>("/api/listen/chats").catch(() => null);
}
void load();

const groups = computed(() => (owner.value ? groupOptions(captured.value) : observableOptions(chats.value?.chats ?? [])));
const skipped = computed(() => chats.value?.skipped ?? null);
</script>

<template>
  <div class="page listens">
    <div class="page-head">
      <div>
        <h1>关注</h1>
        <p>{{ owner ? "助手替你看着的群和事情。" : "助手替你看着的群：用你的身份运行，回群里的先给你看。" }}</p>
      </div>
    </div>
    <div v-if="error" class="card pad empty-state">
      <p>{{ error }}</p>
    </div>
    <template v-else>
      <p v-if="skipped" class="card pad small skip-note" role="note">
        最近一次没处理：{{ skipped.reason }}<span class="muted" :title="fmtTime(skipped.at)">（{{ relTime(skipped.at) }}）</span>
      </p>
      <ListenContexts :items="items" :groups="groups" :member="!owner" default-reply="回复方式在 设置 → 代你回复 → 有人找你" @created="load" />
    </template>
  </div>
</template>

<style scoped>
.listens {
  max-width: 880px;
  margin: 0 auto;
  display: grid;
  gap: 16px;
  min-width: 0;
}
.skip-note {
  margin: 0;
  border-color: var(--warn);
  overflow-wrap: anywhere;
}
.empty-state p {
  margin: 0;
}
</style>
