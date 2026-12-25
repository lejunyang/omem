<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { ApiError, post } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import { toast } from "../../../store";
import Skeleton from "../../../ui/Skeleton.vue";
import { scopeFrom, scopeQuery } from "../../../../../src/kernel/base/erase-scope";
import ImpactBlock from "../components/ImpactBlock.vue";
import LeftoverList from "../components/LeftoverList.vue";
import RequestSheet from "../components/RequestSheet.vue";
import ScopePicker from "../components/ScopePicker.vue";
import { scopeSource, scopeText, type Erasure, type Impact, type Listed } from "../lib/erasure";

/**
 * 删之前先看会影响什么（docs/v2/context/capture-privacy.md 4.2，`POST /api/erasures/preview`）：会一起删的、会去掉这份
 * 依据再写的、清不掉的，每条能取消勾选，看过再确认。删哪些写在地址里（src/kernel/base/erase-scope.ts），刷新、从助手给的
 * 链接打开都是同一份；取消了哪些记在这个标签页里。取消勾选一份材料，由它写出来的就要重算，会问一次服务端。
 */
const route = useRoute(), router = useRouter();
const onPage = computed(() => route.path === "/erase");
const scope = computed(() => (onPage.value ? scopeFrom(route.query) : null));
const address = computed(() => (scope.value ? new URLSearchParams(scopeQuery(scope.value)).toString() : ""));
const remembered = () => `omem:erase-off:${address.value}`;

/** `full`：一份都没取消时的；`impact`：去掉取消了的材料以后的。 */
const full = ref<Impact | null>(null), impact = ref<Impact | null>(null), failed = ref(""), missing = ref(false), recounting = ref(false);
const off = ref<ReadonlySet<string>>(new Set());
const without = () => (full.value?.targets ?? []).map((t) => t.key).filter((k) => off.value.has(k));
let seq = 0;
const ask = (except: string[] = []) => post<Impact>("/api/erasures/preview", { scope: scope.value, ...(except.length ? { except } : {}) });
async function load() {
  const mine = ++seq;
  full.value = impact.value = null;
  failed.value = "";
  missing.value = recounting.value = false;
  if (!scope.value) return;
  try { off.value = new Set(JSON.parse(sessionStorage.getItem(remembered()) ?? "[]") as string[]); } catch { off.value = new Set(); }
  try {
    const all = await ask();
    if (mine !== seq) return;
    full.value = all;
    if (without().length) await recount();
    else impact.value = all;
  } catch (e) {
    if (mine !== seq) return;
    missing.value = e instanceof ApiError && e.status === 404;
    failed.value = (e as Error).message;
  }
}
async function recount() {
  const mine = ++seq, except = without();
  if (!except.length) return void ([impact.value, recounting.value] = [full.value, false]);
  recounting.value = true;
  try {
    const r = await ask(except);
    if (mine === seq) impact.value = r;
  } catch (e) {
    if (mine === seq) failed.value = (e as Error).message;
  }
  if (mine === seq) recounting.value = false;
}
watch(address, load, { immediate: true });
let timer: ReturnType<typeof setTimeout> | undefined;
onBeforeUnmount(() => { seq++; clearTimeout(timer); });
function toggle(keys: string[], on: boolean) {
  const next = new Set(off.value);
  for (const k of keys) if (on) next.delete(k); else next.add(k);
  off.value = next;
  sessionStorage.setItem(remembered(), JSON.stringify([...next]));
  if (!keys.some((k) => k.startsWith("source:"))) return;
  // 连着点几份只重算一次；算好之前先不让确认。
  recounting.value = true;
  clearTimeout(timer);
  timer = setTimeout(recount, 400);
}

const going = (list: Listed[]) => list.filter((r) => !off.value.has(r.key)).length;
const targets = computed(() => (full.value ? going(full.value.targets) : 0));
/** 只有别人也采了的那几份：撤掉自己那份，别的都不动。 */
const onlyMine = computed(() => !targets.value && !!full.value?.withdraw.length);
const nothing = computed(() => !!full.value && !full.value.targets.length && !full.value.withdraw.length);
const summary = computed(() => {
  const i = impact.value;
  if (!i) return "";
  if (onlyMine.value) return `撤掉你自己采的 ${i.withdraw.length} 份，别人的留着`;
  if (!targets.value) return "一份都没勾";
  const also = going(i.only), again = going(i.shared);
  return [`删 ${targets.value} 份`, also ? `一起删 ${also} 处` : "", again ? `去掉依据再写 ${again} 处` : ""].filter(Boolean).join("，");
});
const title = computed(() => {
  if (!scope.value) return "";
  const id = scopeSource(scope.value);
  return scopeText(scope.value, [...(full.value?.targets ?? []), ...(full.value?.withdraw ?? [])].find((t) => t.id === id)?.title);
});

const reason = ref(""), busy = ref<"" | "day" | "now">(""), refused = ref("");
const ready = computed(() => !!impact.value && !recounting.value && !busy.value && (targets.value > 0 || onlyMine.value) && (!impact.value.needsReason || !!reason.value.trim()));
async function confirm(now: boolean) {
  if (!ready.value) return;
  if (now && !(await confirmDialog("现在就擦掉？", { message: "原文、索引、附件和由它写出来的内容马上擦掉，不能反悔，也找不回来。", okText: "擦掉，不留反悔", danger: true }))) return;
  busy.value = now ? "now" : "day";
  refused.value = "";
  try {
    const e = await post<Erasure>("/api/erasures", { scope: scope.value, except: [...off.value], ...(reason.value.trim() ? { reason: reason.value.trim() } : {}), ...(now ? { now: true } : {}) });
    sessionStorage.removeItem(remembered());
    toast(now ? "正在擦，擦完给你回执" : "已经读不到了，24 小时内能反悔", "ok");
    await router.replace({ path: "/account", query: { section: "mine", tab: "log", erasure: e.id } });
  } catch (e) {
    refused.value = (e as Error).message;
  }
  busy.value = "";
}
const asking = ref<Listed | null>(null);
</script>

<template>
  <div class="page erase">
    <header class="page-head">
      <div><h1>删之前先看影响</h1><p>{{ title || "选要删的范围。先看会影响什么，确认以后才删。" }}</p></div>
    </header>
    <ScopePicker v-if="!scope" :key="String(route.query.within ?? '')" :within="typeof route.query.within === 'string' ? route.query.within : undefined" />
    <div v-else-if="missing" class="card pad row wrap"><span class="small">这份内容已经不在了，可能已经删过。</span><router-link class="btn sm" :to="{ path: '/account', query: { section: 'mine', tab: 'log' } }">看删过的</router-link></div>
    <div v-else-if="failed" class="card pad row wrap"><span class="warn-text small">没算出来：{{ failed }}</span><button type="button" class="btn sm" @click="load">再试一次</button></div>
    <template v-else-if="!full">
      <p class="small muted none" role="status">正在找由它写出来的记忆、页面和事项，内容多的时候要几秒。</p>
      <Skeleton variant="cards" :rows="4" />
    </template>
    <template v-else>
      <div v-if="nothing && !full.apply.length" class="card pad"><p class="none">这个范围里没有采集过内容，不用删。</p></div>
      <ImpactBlock v-if="full.targets.length" block="targets" title="要删的" hint="确认以后马上读不到，以后也不再采集" :rows="full.targets" :off="off" :disabled="!!busy" @toggle="toggle" />
      <template v-if="full.targets.length">
        <ImpactBlock block="only" title="会一起删的" hint="只靠它写出来的" :rows="impact?.only ?? []" :off="off" :loading="!impact || recounting" :disabled="!!busy" empty="没有只靠它写出来的东西。" @toggle="toggle" />
        <ImpactBlock block="shared" title="会去掉这份依据再写的" hint="还有别的依据，留着" :rows="impact?.shared ?? []" :off="off" :loading="!impact || recounting" :disabled="!!busy" empty="没有同时靠它和别的材料写的东西。" @toggle="toggle" />
      </template>
      <section v-if="full.withdraw.length" class="card pad part">
        <h2>只撤你自己那份的<span class="n">{{ full.withdraw.length }}</span></h2>
        <p class="small muted">别人也采了同一份。以后不再替你采集，这份留着给他们用。</p>
        <ul><li v-for="r in full.withdraw" :key="r.key">{{ r.title }}<span class="small muted"> · {{ r.space }}</span></li></ul>
      </section>
      <section v-if="full.targets.length" class="card pad part">
        <h2>清不掉的</h2>
        <Skeleton v-if="!impact || recounting" :rows="2" />
        <LeftoverList v-else-if="impact.beyond.length" :rows="impact.beyond" />
        <p v-else class="small muted">没有。</p>
        <p v-if="impact?.traces.length && !recounting" class="small muted">各处记录里带出来的那几段会一起清掉：{{ impact.traces.map((t) => `${t.label} ${t.n}`).join("、") }}。</p>
      </section>
      <section v-if="full.apply.length" class="card pad part">
        <h2>不归你删的<span class="n">{{ full.apply.length }}</span></h2>
        <p class="small muted">别人或机器人采进来的。里面有你说的话、或者写到你，可以申请删除。</p>
        <ul><li v-for="r in full.apply" :key="r.key" class="theirs"><span>{{ r.title }}<span class="small muted"> · {{ r.space }}</span></span><button type="button" class="btn sm" @click="asking = r">申请删除</button></li></ul>
      </section>
      <label v-if="impact?.needsReason" class="card pad field">
        <span>为什么删</span>
        <textarea v-model="reason" class="textarea" rows="2" maxlength="500" placeholder="里面有别人采进空间的材料，你以管理者的身份删，要写原因，会记进审计" :disabled="!!busy" />
      </label>
      <div v-if="!nothing" class="bar">
        <span class="sum" aria-live="polite">{{ recounting ? "正在重算…" : summary }}<span v-if="impact?.needsReason && !reason.trim() && targets" class="small muted">，先写原因</span></span>
        <p v-if="refused" class="small bad" role="alert">{{ refused }}</p>
        <div class="acts">
          <button v-if="!onlyMine" type="button" class="btn ghost danger" :disabled="!ready" @click="confirm(true)">{{ busy === "now" ? "正在擦…" : "现在就擦，不能反悔" }}</button>
          <button type="button" class="btn danger-fill" :class="{ busy: busy === 'day' }" :disabled="!ready" @click="confirm(false)">{{ busy === "day" ? "正在删…" : onlyMine ? "撤掉我那份" : "删除，24 小时内能反悔" }}</button>
        </div>
      </div>
    </template>
    <RequestSheet v-if="asking" :source="asking.id" :title="asking.title" :chat="!!asking.chat" @close="asking = null" />
  </div>
</template>

<style scoped>
.erase { max-width: 860px; margin: 0 auto; padding: 24px 24px 0; display: grid; gap: 14px; align-content: start; min-height: 100%; min-width: 0; }
.erase > * { min-width: 0; }
.none { margin: 0; }
.page-head p { overflow-wrap: anywhere; }
.part { display: grid; gap: 8px; min-width: 0; }
.part h2 { margin: 0; font-size: 15px; font-weight: 650; }
.part > p { margin: 0; }
.n { margin-left: 6px; color: var(--muted); font-weight: 500; }
.part ul { list-style: none; margin: 0; padding: 0; font-size: 14px; overflow-wrap: anywhere; }
.part > ul > li { padding: 7px 0; }
.part > ul > li + li { border-top: 1px solid var(--line); }
.theirs { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.theirs > span { min-width: 0; }
.theirs .btn { flex: none; }
.bar { position: sticky; bottom: 0; z-index: 3; display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; margin: 0 -24px; padding: 12px 24px 16px; border-top: 1px solid var(--line); background: var(--bg); }
.sum { flex: 1 1 200px; min-width: 0; font-size: 14px; }
.bar .bad { flex-basis: 100%; order: -1; margin: 0; color: var(--danger); }
.acts { display: flex; flex-wrap: wrap; gap: 8px; }
@media (max-width: 720px) {
  .erase { padding: 16px 14px 0; }
  .bar { margin: 0 -14px; padding: 10px 14px 14px; }
  .acts { width: 100%; }
  .acts .btn { flex: 1 1 100%; }
  .acts .danger-fill { order: -1; }
}
</style>
