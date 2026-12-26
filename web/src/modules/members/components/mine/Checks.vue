<script setup lang="ts">
import { onMounted, ref } from "vue";
import { get } from "../../../../api";
import { fmtTime, relTime } from "../../../../store";
import Skeleton from "../../../../ui/Skeleton.vue";
import { percent } from "../../lib/my-material";
import { useMyMaterial } from "../../lib/use-my-material";

/**
 * 插件、账号密码的识别和一句话规则对我的材料做了什么（GET /api/my/material-checks，留 90 天）：哪一份、谁、几处、为什么，
 * 不显示内容。模型没把握的，当场说该不该照那条规则来。
 */
type Check = { moment: "collect" | "share"; by: string; label: string; result: string; says: string; hits?: number; tags?: string[]; reason?: string; rule?: string; sure?: number; own?: boolean };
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
const OPEN: Record<string, string> = { later: "模型没有响应，还没判过，先采集进来，不给团队看", doubt: "模型没把握，先采集进来，不给团队看" };
const ruled = (c: Check) => (c.own !== undefined ? `${c.says}，你说的` : `${OPEN[c.result] ?? `${c.says}，模型判的`}${c.sure ? `，把握 ${percent(c.sure)}` : ""}`);
const said = (c: Check) => (c.rule ? ruled(c) : [`${c.says}${c.hits ? ` ${c.hits} 处` : ""}${c.tags?.length ? `“${c.tags.join("”“")}”` : ""}`, c.reason, c.moment === "share" ? "给团队那份" : ""].filter(Boolean).join(" · "));
const { info, sayApplies } = useMyMaterial();
const busy = ref(false);
// 没开飞书时没有规则，设置还没读回来时也先不给按钮。
const ruleOf = (c: Check) => info.value && [...info.value.rules, ...info.value.everyone].find((r) => r.id === c.rule);
/** 能当场定的：规则还在，模型没判出来，或判的结果他不同意。 */
const mayTell = (c: Check) => c.own === undefined && !!ruleOf(c);
const drops = (c: Check) => ruleOf(c)!.collect === "skip";
async function tell(r: Row, c: Check, applies: boolean) {
  busy.value = true;
  if (await sayApplies({ ...r, rule: c.rule! }, applies, !applies ? "记下了，这一条不算" : drops(c) ? "删掉了" : "照这条规则办了")) await load();
  busy.value = false;
}
</script>

<template>
  <div class="stack">
    <p class="small muted none">处理插件、账号密码的识别和一句话规则做过什么，留 90 天。只记是哪一份、谁做的、几处、为什么，不记内容；omem 的主人只看得到总数。</p>
    <section class="card">
      <Skeleton v-if="!rows && !failed" class="pad" :rows="4" />
      <div v-else-if="failed" class="pad row wrap small"><span class="warn-text">没读到：{{ failed }}</span><button type="button" class="btn sm" @click="load()">再试一次</button></div>
      <p v-else-if="!rows!.length" class="pad small muted none">最近没有。内容里认出账号密码，经过的插件改了什么、没采集哪些内容，或模型按一句话规则判过什么，会记在这里。</p>
      <div v-for="r in rows ?? []" :key="`${r.channel}:${r.kind}:${r.target}:${r.messageId}`" class="one">
        <span class="name"><a v-if="link(r)" class="ellipsis" :href="link(r)" target="_blank" rel="noopener noreferrer" :title="r.name || r.target">{{ r.name || r.target }}</a><span v-else class="ellipsis" :title="r.name">{{ r.name || WHAT[r.kind] || "一份材料" }}</span></span>
        <span class="small muted meta"><span>{{ WHAT[r.kind] ?? "一份材料" }}</span><span :title="fmtTime(r.at)">{{ relTime(r.at) }}</span></span>
        <ul class="small did"><li v-for="(c, i) in r.checks" :key="i"><b>{{ c.label }}</b>：{{ said(c) }}<span v-if="mayTell(c)" class="tell"><template v-if="OPEN[c.result]"><button type="button" class="btn sm" :disabled="busy" @click="tell(r, c, true)">{{ drops(c) ? "不该收，删掉" : "算，照规则办" }}</button><button type="button" class="btn sm" :disabled="busy" @click="tell(r, c, false)">{{ drops(c) ? "该收，留着" : "不算" }}</button></template><button v-else type="button" class="btn ghost sm" :disabled="busy" @click="tell(r, c, false)">判错了</button></span></li></ul>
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
.tell { display: inline-flex; flex-wrap: wrap; gap: 6px; margin: 2px 0 2px 8px; vertical-align: middle; }
.more { justify-content: center; }
@media (max-width: 720px) { .one { padding: 10px 14px; } }
</style>
