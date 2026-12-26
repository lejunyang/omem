<script setup lang="ts">
import { onMounted, ref } from "vue";
import { get } from "../../../../api";
import { fmtTime, relTime } from "../../../../store";
import Skeleton from "../../../../ui/Skeleton.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import { canKeep, COLLECT, collectLabel, draftOf, judgedText, notKeptWhat, type Collect, type NotKept } from "../../lib/my-material";
import { useMyMaterial } from "../../lib/use-my-material";

/**
 * 没采集的记录（GET /api/lark/my-capture/not-kept，留 90 天）：哪个会话、哪条消息、因为哪条规则，不显示内容；当场能改规则，或改成采集。
 * 模型按一句话规则判的写着把握，能说判错了，那一条马上采集。
 */
const { info, decide, sayApplies, editing, goto } = useMyMaterial();
const SIZE = 50;
const rows = ref<NotKept[] | null>(null), done = ref(false), more = ref(false), failed = ref("");
async function load(before?: string) {
  more.value = !!before;
  try {
    const page = (await get<{ rows: NotKept[] }>(`/api/lark/my-capture/not-kept?limit=${SIZE}${before ? `&before=${encodeURIComponent(before)}` : ""}`)).rows;
    rows.value = before ? [...rows.value!, ...page] : page;
    done.value = page.length < SIZE;
    failed.value = "";
  } catch (e) {
    failed.value = (e as Error).message;
  }
  more.value = false;
}
onMounted(() => load());
const ruleOf = (r: NotKept) => info.value!.rules.find((x) => x.id === r.rule);
/** 全局规则定的：还在的那条；成员只看得到名字。 */
const everyoneRule = (r: NotKept) => info.value!.everyone.find((x) => x.id === r.rule);
/** 已经改成采集的：这一行不用再改了。 */
const kept = (r: NotKept) => info.value!.settings.find((s) => (s.kind === "chat" ? s.target === r.target : s.url === r.target.replace(/[?#].*$/, "")) && s.collect && s.collect !== "skip");
const KEEP = COLLECT.filter((o) => o.value !== "skip") as { value: Collect | null; label: string; hint: string }[];
const busy = ref(false);
/** 说过的：这一条不再问。 */
const said = ref<Record<string, string>>({});
const keyOf = (r: NotKept) => `${r.kind}:${r.target}:${r.messageId}`;
async function say(r: NotKept, applies: boolean) {
  busy.value = true;
  if (await sayApplies(r, applies, applies ? "记下了，这一条不采集" : "已采集")) said.value[keyOf(r)] = applies ? "按你说的，不采集" : r.waits ? "已采集" : "你说判错了，已采集";
  busy.value = false;
}
async function keep(r: NotKept, collect: Collect) {
  busy.value = true;
  await decide(r.target, { ...(r.name ? { name: r.name } : {}), collect }, r.kind === "chat" ? `这个会话以后${collectLabel(collect)}；没采集的那些不会补回来` : `这篇以后${collectLabel(collect)}，下一轮会再读一次`);
  busy.value = false;
}
</script>

<template>
  <div class="stack">
    <p class="small muted none">因为你的设置没采集的，留 90 天。只记是哪个会话、哪一条、因为什么，不记内容。整个会话都不采集的，一天记一次。</p>
    <section class="card">
      <Skeleton v-if="!rows && !failed" class="pad" :rows="5" />
      <div v-else-if="failed" class="pad row wrap small"><span class="warn-text">没读到：{{ failed }}</span><button type="button" class="btn sm" @click="load()">再试一次</button></div>
      <p v-else-if="!rows!.length" class="pad small muted none">最近没有因为设置而没采集的。在“采集哪些内容”里把会话或一类内容设成不采集以后，没采集的会记在这里。</p>
      <div v-for="r in rows ?? []" :key="keyOf(r)" class="gone">
        <div class="what">
          <span class="name"><a v-if="r.kind === 'doc'" class="ellipsis" :href="r.target" target="_blank" rel="noopener noreferrer" :title="r.name || r.target">{{ r.name || r.target }}</a><span v-else class="ellipsis" :title="r.name">{{ r.name || notKeptWhat(r) }}</span></span>
          <span class="small muted meta">
            <span v-if="r.name || r.kind === 'doc'">{{ notKeptWhat(r) }}</span><span :title="fmtTime(r.at)">{{ relTime(r.at) }}</span>
            <span>因为<template v-if="r.by === 'setting'">你单独设了不采集</template><template v-else-if="r.by === 'default'">这类默认不采集</template><template v-else-if="everyoneRule(r)">全局规则“{{ everyoneRule(r)!.name }}”</template><button v-else-if="ruleOf(r)" type="button" class="lnk" @click="editing = draftOf(ruleOf(r)!)">规则“{{ ruleOf(r)!.name }}”</button><template v-else>{{ r.everyone ? "全局" : "" }}规则“{{ r.ruleName ?? "已删掉的规则" }}”，它已经删了</template></span>
            <span v-if="judgedText(r)" :class="{ 'warn-text': r.waits }">{{ judgedText(r) }}</span>
          </span>
        </div>
        <div class="acts">
          <span v-if="said[keyOf(r)]" class="badge ok">{{ said[keyOf(r)] }}</span>
          <template v-else-if="judgedText(r) && (ruleOf(r) || everyoneRule(r))">
            <button type="button" class="btn sm" :disabled="busy" @click="say(r, false)">{{ r.waits ? "采集" : "判错了" }}</button>
            <button v-if="r.waits" type="button" class="btn sm" :disabled="busy" @click="say(r, true)">不采集</button>
            <button v-if="ruleOf(r)" type="button" class="btn ghost sm" @click="editing = draftOf(ruleOf(r)!)">改这条规则</button>
            <router-link v-else-if="info!.reads.host" class="btn ghost sm" to="/settings?card=capture-rules">改这条规则</router-link>
          </template>
          <span v-else-if="kept(r)" class="badge ok">已改成{{ collectLabel(kept(r)!.collect!) }}</span>
          <template v-else>
            <button v-if="ruleOf(r)" type="button" class="btn sm" @click="editing = draftOf(ruleOf(r)!)">改这条规则</button>
            <router-link v-else-if="everyoneRule(r) && info!.reads.host" class="btn sm" to="/settings?card=capture-rules">改这条规则</router-link>
            <button v-else-if="r.by === 'default'" type="button" class="btn sm" @click="goto('collect')">看默认</button>
            <UiSelect v-if="canKeep(r)" :model-value="null" size="sm" width="122px" :placeholder="r.kind === 'chat' ? '会话改成采集…' : '改成采集…'" :disabled="busy" :aria-label="`把${r.name || '这一份'}改成采集`" :options="KEEP" @change="(v) => v && keep(r, v)" />
          </template>
        </div>
      </div>
    </section>
    <div v-if="rows?.length && !done" class="row more"><button type="button" class="btn sm" :disabled="more" @click="load(rows.at(-1)!.at)">{{ more ? "正在读…" : "再看更早的" }}</button></div>
  </div>
</template>

<style scoped>
.none { margin: 0; }
.pad { padding: 14px 18px; }
.gone { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 6px 14px; padding: 10px 18px; }
.gone + .gone { border-top: 1px solid var(--line); }
.what { display: grid; gap: 2px; min-width: 0; font-size: 14px; }
.name { display: flex; min-width: 0; }
.meta { display: flex; flex-wrap: wrap; overflow-wrap: anywhere; }
.meta > span + span::before { content: "·"; margin: 0 5px; }
.acts { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 6px; }
.more { justify-content: center; }
@media (max-width: 720px) {
  .gone { grid-template-columns: minmax(0, 1fr); padding: 10px 14px; }
  .acts { justify-content: flex-start; }
}
</style>
