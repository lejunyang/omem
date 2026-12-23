<script setup lang="ts">
import { onMounted, ref } from "vue";
import { get } from "../../../api";
import { fmtTime, relTime, state } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import { ERASE_KIND } from "../lib/erasure";
import { proposalQuery, type Proposal, type ProposalPage } from "../../improve/lib/proposals";

/** 他提过的“申请删除”（提议种类 erase-request）：等答复、同意了、没同意。点开看是哪份材料和答复写了什么。 */
const rows = ref<Proposal[] | null>(null), failed = ref(""), next = ref<string | null>(null), more = ref(false);
async function load(cursor?: string) {
  more.value = !!cursor;
  try {
    const page = await get<ProposalPage>(`/api/proposals?kind=${ERASE_KIND}&limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    const mine = page.entries.filter((p) => p.origin.userId === state.me?.id);
    rows.value = cursor ? [...rows.value!, ...mine] : mine;
    [next.value, failed.value] = [page.next, ""];
  } catch (e) {
    failed.value = (e as Error).message;
  }
  more.value = false;
}
onMounted(() => load());
const SAYS: Partial<Record<Proposal["state"], [string, string]>> = { applied: ["同意了，已经删掉", "ok"], rejected: ["没有同意", ""], expired: ["没人答复，过期了", ""], withdrawn: ["你撤回了", ""] };
const says = (p: Proposal) => SAYS[p.state] ?? ["等答复", "accent"];
</script>

<template>
  <div class="stack">
    <p class="small muted none">别人或机器人采进来的材料里有你说的话、或者写到你，在材料页上可以申请删除。这里是你提过的。</p>
    <section class="card">
      <Skeleton v-if="!rows && !failed" class="pad" :rows="3" />
      <div v-else-if="!rows" class="pad row wrap small"><span class="warn-text">没读到：{{ failed }}</span><button type="button" class="btn sm" @click="load()">再试一次</button></div>
      <p v-else-if="!rows.length" class="pad small muted none">你还没有申请过。</p>
      <router-link v-for="p in rows ?? []" :key="p.ref.id" class="one" :to="{ path: '/evolution', query: proposalQuery(p.ref) }">
        <span class="what"><span class="clamp2">{{ p.title }}</span><span class="small muted clamp2">{{ (p.change as { reason?: string }).reason }}</span></span>
        <span class="badge" :class="says(p)[1]">{{ says(p)[0] }}</span>
        <span class="small muted when" :title="fmtTime(p.createdAt)">{{ relTime(p.createdAt) }}</span>
        <Icon name="right" :size="14" />
      </router-link>
    </section>
    <div v-if="next" class="row more"><button type="button" class="btn sm" :disabled="more" @click="load(next)">{{ more ? "正在读…" : "再看更早的" }}</button></div>
  </div>
</template>

<style scoped>
.none { margin: 0; }
.pad { padding: 14px 18px; }
.one { display: flex; align-items: center; gap: 12px; padding: 11px 18px; color: var(--muted); }
.one:hover { background: var(--hover); text-decoration: none; }
.one + .one { border-top: 1px solid var(--line); }
.what { flex: 1; display: grid; gap: 2px; min-width: 0; font-size: 14px; color: var(--ink); overflow-wrap: anywhere; }
.one .badge, .when { flex: none; }
.more { justify-content: center; }
@media (max-width: 720px) { .one { padding: 11px 14px; flex-wrap: wrap; } .what { flex-basis: 100%; } .one > :last-child { margin-left: auto; } }
</style>
