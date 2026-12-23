<script setup lang="ts">
import { onMounted, ref } from "vue";
import { get } from "../../../../api";
import { fmtTime, relTime } from "../../../../store";
import Skeleton from "../../../../ui/Skeleton.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import { canKeep, COLLECT, collectLabel, draftOf, notKeptWhat, type Collect, type NotKept } from "../../lib/my-material";
import { useMyMaterial } from "../../lib/use-my-material";

/** 没收的记录（GET /api/lark/my-capture/not-kept，留 90 天）：哪个会话、哪条消息、因为哪条规则，不显示内容；当场能改规则，或改成收。 */
const { info, decide, editing, goto } = useMyMaterial();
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
/** 已经改成收的：这一行不用再改了。 */
const kept = (r: NotKept) => info.value!.settings.find((s) => (s.kind === "chat" ? s.target === r.target : s.url === r.target.replace(/[?#].*$/, "")) && s.collect && s.collect !== "skip");
const KEEP = COLLECT.filter((o) => o.value !== "skip") as { value: Collect | null; label: string; hint: string }[];
const busy = ref(false);
async function keep(r: NotKept, collect: Collect) {
  busy.value = true;
  await decide(r.target, { ...(r.name ? { name: r.name } : {}), collect }, r.kind === "chat" ? `这个会话以后${collectLabel(collect)}；没收的那些不会补回来` : `这篇以后${collectLabel(collect)}，下一轮会再读一次`);
  busy.value = false;
}
</script>

<template>
  <div class="stack">
    <p class="small muted none">因为你的设置没收下的，留 90 天。只记是哪个会话、哪一条、因为什么，不记内容。整个会话都不收的，一天记一次。</p>
    <section class="card">
      <Skeleton v-if="!rows && !failed" class="pad" :rows="5" />
      <div v-else-if="failed" class="pad row wrap small"><span class="warn-text">没读到：{{ failed }}</span><button type="button" class="btn sm" @click="load()">再试一次</button></div>
      <p v-else-if="!rows!.length" class="pad small muted none">最近没有因为设置而没收的。在“收什么”里把会话或一类内容设成不收以后，没收的会记在这里。</p>
      <div v-for="r in rows ?? []" :key="`${r.kind}:${r.target}:${r.messageId}`" class="gone">
        <div class="what">
          <span class="name"><a v-if="r.kind === 'doc'" class="ellipsis" :href="r.target" target="_blank" rel="noopener noreferrer" :title="r.name || r.target">{{ r.name || r.target }}</a><span v-else class="ellipsis" :title="r.name">{{ r.name || notKeptWhat(r) }}</span></span>
          <span class="small muted meta">
            <span v-if="r.name || r.kind === 'doc'">{{ notKeptWhat(r) }}</span><span :title="fmtTime(r.at)">{{ relTime(r.at) }}</span>
            <span>因为<template v-if="r.by === 'setting'">你单独设了不收</template><template v-else-if="r.by === 'default'">这类默认不收</template><button v-else-if="ruleOf(r)" type="button" class="lnk" @click="editing = draftOf(ruleOf(r)!)">规则“{{ ruleOf(r)!.name }}”</button><template v-else>规则“{{ r.ruleName ?? "已删掉的规则" }}”，它已经删了</template></span>
          </span>
        </div>
        <div class="acts">
          <span v-if="kept(r)" class="badge ok">已改成{{ collectLabel(kept(r)!.collect!) }}</span>
          <template v-else>
            <button v-if="ruleOf(r)" type="button" class="btn sm" @click="editing = draftOf(ruleOf(r)!)">改这条规则</button>
            <button v-else-if="r.by === 'default'" type="button" class="btn sm" @click="goto('collect')">看默认</button>
            <UiSelect v-if="canKeep(r)" :model-value="null" size="sm" width="122px" :placeholder="r.kind === 'chat' ? '会话改成收…' : '改成收…'" :disabled="busy" :aria-label="`把${r.name || '这一份'}改成收`" :options="KEEP" @change="(v) => v && keep(r, v)" />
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
