<script setup lang="ts">
import { onMounted, ref } from "vue";
import { get } from "../../../../api";
import { fmtTime, relTime } from "../../../../store";
import Skeleton from "../../../../ui/Skeleton.vue";

/** 插件和账号密码的识别对我的材料做了什么（GET /api/my/material-checks，留 90 天）：哪一份、谁、几处、为什么，不显示内容。 */
type Check = { moment: "collect" | "share"; by: string; label: string; result: string; says: string; hits?: number; tags?: string[]; reason?: string };
type Row = { channel: string; kind: string; target: string; messageId: string; name: string; at: string; checks: Check[] };
const SIZE = 50;
const rows = ref<Row[] | null>(null), done = ref(false), more = ref(false), failed = ref("");
async function load(before?: string) {
  more.value = !!before;
  try {
    const page = (await get<{ rows: Row[] }>(`/api/my/material-checks?limit=${SIZE}${before ? `&before=${encodeURIComponent(before)}` : ""}`)).rows;
    rows.value = before ? [...rows.value!, ...page] : page;
    done.value = page.length < SIZE;
    failed.value = "";
  } catch (e) {
    failed.value = (e as Error).message;
  }
  more.value = false;
}
onMounted(() => load());
const WHAT: Record<string, string> = { chat: "里面的一条消息", heard: "里面的一条消息", doc: "一篇文档", web: "一个网页", note: "一份笔记", event: "一个日程", meeting: "一份妙记或会议记录", image: "一张图片" };
const link = (r: Row) => (/^https?:/.test(r.target) ? r.target : undefined);
const said = (c: Check) => [`${c.says}${c.hits ? ` ${c.hits} 处` : ""}${c.tags?.length ? `“${c.tags.join("”“")}”` : ""}`, c.reason, c.moment === "share" ? "给团队那份" : ""].filter(Boolean).join(" · ");
</script>

<template>
  <div class="stack">
    <p class="small muted none">处理插件和账号密码的识别做过什么，留 90 天。只记是哪一份、谁做的、几处、为什么，不记内容；omem 的主人只看得到总数。</p>
    <section class="card">
      <Skeleton v-if="!rows && !failed" class="pad" :rows="4" />
      <div v-else-if="failed" class="pad row wrap small"><span class="warn-text">没读到：{{ failed }}</span><button type="button" class="btn sm" @click="load()">再试一次</button></div>
      <p v-else-if="!rows!.length" class="pad small muted none">最近没有。内容里认出账号密码，或经过的插件改了什么、没收什么，会记在这里。</p>
      <div v-for="r in rows ?? []" :key="`${r.channel}:${r.kind}:${r.target}:${r.messageId}`" class="one">
        <span class="name"><a v-if="link(r)" class="ellipsis" :href="link(r)" target="_blank" rel="noopener noreferrer" :title="r.name || r.target">{{ r.name || r.target }}</a><span v-else class="ellipsis" :title="r.name">{{ r.name || WHAT[r.kind] || "一份材料" }}</span></span>
        <span class="small muted meta"><span>{{ WHAT[r.kind] ?? "一份材料" }}</span><span :title="fmtTime(r.at)">{{ relTime(r.at) }}</span></span>
        <ul class="small did"><li v-for="(c, i) in r.checks" :key="i"><b>{{ c.label }}</b>：{{ said(c) }}</li></ul>
      </div>
    </section>
    <div v-if="rows?.length && !done" class="row more"><button type="button" class="btn sm" :disabled="more" @click="load(rows.at(-1)!.at)">{{ more ? "正在读…" : "再看更早的" }}</button></div>
  </div>
</template>

<style scoped>
.none { margin: 0; }
.pad { padding: 14px 18px; }
.one { display: grid; gap: 2px; min-width: 0; padding: 10px 18px; font-size: 14px; }
.one + .one { border-top: 1px solid var(--line); }
.name { display: flex; min-width: 0; }
.meta { display: flex; flex-wrap: wrap; }
.meta > span + span::before { content: "·"; margin: 0 5px; }
.did { margin: 2px 0 0; padding-left: 16px; overflow-wrap: anywhere; }
.did b { font-weight: 550; }
.more { justify-content: center; }
@media (max-width: 720px) { .one { padding: 10px 14px; } }
</style>
