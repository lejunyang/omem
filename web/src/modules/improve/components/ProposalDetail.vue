<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { ApiError, get, onServerEvent, post } from "../../../api";
import { confirmDialog, promptDialog } from "../../../lib/dialog";
import { diffLayout, diffLayoutOptions, splitFits } from "../../../lib/diffLayout";
import { fmtTime, relTime, state, toast } from "../../../store";
import { ACTION, deadline, detailPath, diffFiles, kindLabel, levelText, loadKinds, loadLibrary, open, originText, promotesToLibrary, routeText, STATE,
  type LibraryInfo, type ProposalAction, type ProposalDetail, type ProposalKindInfo, type ProposalRef } from "../lib/proposals";
import ChangeBlocks from "../../../ui/diff/ChangeBlocks.vue";
import Icon from "../../../ui/Icon.vue";
import RichText from "../../../ui/RichText.vue";
import SideSheet from "../../../ui/SideSheet.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import RequestBody from "../../erasure/components/RequestBody.vue";
import { ERASE_KIND } from "../../erasure/lib/erasure";
import BreakdownProposal from "../../tracking/components/plan/BreakdownProposal.vue";
import { BREAKDOWN_KIND } from "../../tracking/lib/plan";
import OutlineProposal from "../../wiki/components/outline/OutlineProposal.vue";
import { OUTLINE_KIND } from "../../wiki/lib/outline";

/**
 * One proposal of any kind (`GET /api/proposals/:kind/:id`), in a sheet over the page it was opened from:
 * what it would change (the server's diff as ChangeBlocks), the public excerpt and where it came from, its
 * state and deadline, and the actions the server computed for this person — nothing is offered from a
 * role. Opened from a notice or an old card it carries that card's question and version (`ask`, `version`):
 * the server checks them, and a link to a question that was asked again, ran out or was answered shows as
 * lapsed, never as the record's newer version. The parent owns the address (Evolution.vue `?proposal=`).
 */
const props = defineProps<{ target: ProposalRef; ask?: string; version?: string }>();
const emit = defineEmits<{ close: []; changed: []; settled: []; list: [] }>();

const loading = ref(true);
const detail = ref<ProposalDetail | null>(null);
/** 409 on reading: the link's question or version no longer stands. */
const stale = ref("");
const error = ref("");
/** 409 on an action: what changed meanwhile, above the record as it is now. */
const conflict = ref("");
const kinds = ref<ProposalKindInfo[]>([]);
void loadKinds(get).then((k) => (kinds.value = k)).catch(() => {});
/** The library's shared space (`members.librarySpace`), or that none is set: whether “提到全库” can be offered. */
const library = ref<LibraryInfo | null>(null);
void loadLibrary(get).then((l) => (library.value = l)).catch(() => {});
let seq = 0;
async function load() {
  const mine = ++seq;
  error.value = stale.value = "";
  try {
    const d = await get<ProposalDetail>(detailPath(props.target, { ask: props.ask, version: props.version }));
    if (mine !== seq) return;
    detail.value = d;
  } catch (e) {
    if (mine !== seq) return;
    detail.value = null;
    const status = e instanceof ApiError ? e.status : 0;
    if (status === 409) stale.value = (e as Error).message;
    else error.value = status === 404 ? "提议不存在，或者你没有权限查看它。" : (e as Error).message;
  } finally {
    if (mine === seq) loading.value = false;
  }
}
watch(() => [props.target.kind, props.target.id, props.ask, props.version], () => {
  loading.value = true;
  detail.value = null;
  conflict.value = "";
  void load();
}, { immediate: true });
// The card it is bound to was answered elsewhere (a Feishu card, another tab): read it again.
const off = onServerEvent((e) => {
  if (e.type === "ask" && detail.value && e.id === (props.ask ?? detail.value.review?.askId)) void load();
});
onBeforeUnmount(() => { ++seq; off(); });

const p = computed(() => detail.value?.proposal ?? null);
const me = computed(() => state.me?.id);
const spaceName = (id: string) => state.spaces.find((s) => s.id === id)?.name ?? id;
const label = computed(() => kindLabel(kinds.value, props.target.kind));
const files = computed(() => diffFiles(detail.value?.diff ?? []));
const outlineRevision = computed(() => p.value?.ref.kind === OUTLINE_KIND && !!(p.value.change as { revision?: unknown })?.revision);
const sideable = computed(() => !erases.value && splitFits.value && files.value.some((f) => f.status === "changed"));
const width = computed(() => (props.target.kind === BREAKDOWN_KIND ? 1080 : erases.value ? 640 : diffLayout.value === "split" && sideable.value ? 1180 : 860));
const due = computed(() => (p.value ? deadline(p.value, Date.now(), !!detail.value?.actions.includes("undo")) : null));
const draft = computed(() => p.value?.state === "draft");
const revision = computed(() => {
  const d = detail.value, mode = (d?.originView as { revision?: unknown } | null)?.revision;
  if (!d || d.proposal.ref.kind !== "profile.change" || d.proposal.state !== "pending" || (mode !== "draft" && mode !== "apply")) return null;
  const { ref, version } = d.proposal;
  return { mode, to: { path: "/ask", query: { evolution: "proposal:" + ref.id, evolutionVersion: version,
    draft: mode === "draft" ? "接着改这条档案提议，先保存草稿。\n\n" : "接着改这条档案提议。\n\n" } } };
});
const own = computed(() => !!p.value && p.value.origin.userId === me.value);
/** An open record this person does not decide: say who does, so a view without those buttons does not look broken. */
const readonly = computed(() => {
  const d = detail.value;
  if (!d || revision.value || draft.value || !open(d.proposal.state) || d.actions.some((a) => a === "adopt" || a === "reject")) return "";
  if (own.value) return d.actions.includes("withdraw") ? "等有权决定的人处理；不想提了可以撤回。" : "等有权决定的人处理。";
  return "你只能查看这条提议：决定权不在你这里，或者你已经不在当时的决定名单里。";
});
/** On a draft, withdrawing is dropping it. */
const actionText = (a: ProposalAction) => (erases.value && a === "adopt" ? "同意删除" : erases.value && a === "reject" ? "不同意" : a === "withdraw" && draft.value ? "放弃草稿" : a === "adopt" && breakdown.value ? "确认，一次建好" : a === "adopt" && outline.value?.said ? "按改过的采纳" : ACTION[a]);
/** A Wiki outline and a 拆分表 are read and edited as cards instead of a diff; adopting sends what the decider changed. */
const outline = ref<{ said: string; take(): { change?: unknown } | false }>(), breakdown = computed(() => props.target.kind === BREAKDOWN_KIND);
/** “申请删除”: adopting deletes something, so its buttons and notes say so, and saying no takes a reason. */
const erases = computed(() => props.target.kind === ERASE_KIND);
async function close() {
  if (outline.value?.said && !(await confirmDialog(breakdown.value ? "改过的拆分表还没确认，关掉就丢了" : "改过的提纲还没采纳，关掉就丢了", { okText: "不要了，关掉", danger: true }))) return;
  emit("close");
}
const decidedLine = computed(() => {
  const x = p.value;
  if (!x?.decided) return "";
  const who = x.decided.by === me.value ? "你" : "有权决定的人";
  if (erases.value) return `${who}在 ${fmtTime(x.decided.at)} ${x.state === "applied" ? "同意删除" : "没有同意删除"}`;
  return `${who}在 ${fmtTime(x.decided.at)} ${x.state === "applied" ? "采纳" : x.state === "rejected" ? "没有采纳" : "处理"}了它`;
});
const settledLine = computed(() => {
  const s = p.value?.state;
  if (s === "expired") return "没有人在期限内决定，提议已过期；要的话请提议人重新提出。";
  if (s === "withdrawn") return "这条提议已撤回，不再等人决定。";
  return "";
});

// ---- where it came from -----------------------------------------------------------------------
const published = computed(() => p.value?.evidence.published ?? []);
/** Citations among the evidence (材料 / 记忆 / 消息), written as RichText links. */
const citeRefs = computed(() => (p.value?.evidence.refs ?? []).filter((r) => /^(src|mem|msg):/.test(r)));
const citeText = computed(() => citeRefs.value.map((r, i) => `[${r.startsWith("src:") ? "材料" : r.startsWith("mem:") ? "记忆" : "消息"} ${i + 1}](${r})`).join("　"));
const runRefs = computed(() => (p.value?.evidence.refs ?? []).flatMap((r) => (/^run:/.test(r) ? [r.slice(4)] : [])));
/** The provider's public view: only the plain fields every reader of this record may see. */
const view = computed(() => {
  const v = detail.value?.originView;
  const o = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const str = (k: string) => (typeof o[k] === "string" && o[k] ? (o[k] as string) : "");
  return { itemId: str("itemId"), fromSpace: str("fromSpace"), reason: str("reason") || str("note"), target: str("target"), askId: p.value?.ref.kind === "ai.policy" ? str("askId") : "" };
});
/** What adopting made, where the page can open it. */
const results = computed(() => (p.value?.resultRefs ?? []).map((r) => {
  const [kind, ...rest] = r.split(":");
  const id = rest.join(":");
  if (kind === "page") return { text: `Wiki 页 ${id.split("/").slice(1).join("/")}`, to: `/wiki/${id}` };
  if (kind === "item") return { text: "事项", to: `/items/${id}` };
  if (kind === "src" || kind === "mem") return { text: "", cite: `[${kind === "src" ? "材料" : "记忆"}](${r})` };
  if (kind === "flow") return { text: "改好的流程", to: `/flows?flow=${encodeURIComponent(id)}` };
  if (kind === "skill") return { text: `技能 ${id}`, to: "" };
  // Whoever agreed carried it out: the receipt and taking it back are theirs.
  if (kind === "erasure") return p.value?.decided?.by === me.value ? { text: "这次删除的回执，还能反悔时在那里反悔", to: `/account?section=mine&tab=log&erasure=${encodeURIComponent(id)}` } : { text: "已经删掉了", to: "" };
  return { text: r, to: "" };
}));

// ---- a draft: choose where it goes, then submit it -------------------------------------------
const kindInfo = computed(() => kinds.value.find((k) => k.id === props.target.kind));
const promotes = computed(() => kindInfo.value?.promotions ?? []);
/** 提给团队空间: only from the level this kind promotes from (个人 → 团队空间). */
const toSpace = computed(() => !!p.value && promotes.value.some((x) => x.from === p.value!.from.level && x.to === "space"));
/** 提到全库: only from a team space, for kinds that take it, and only once a shared space is set as the library. */
const toLibrary = computed(() => !!p.value && promotesToLibrary(kindInfo.value, p.value.from.level));
/** Not a space id: the library has none of its own here. */
const LIBRARY = "*library";
const libraryName = computed(() => (library.value?.configured ? library.value.name : ""));
const targets = computed(() => [
  ...(toSpace.value ? state.spaces.filter((s) => s.kind !== "personal").map((s) => ({ value: s.id, label: s.name, hint: s.id })) : []),
  ...(toLibrary.value && libraryName.value ? [{ value: LIBRARY, label: "全库", hint: `共享空间「${libraryName.value}」，全体成员可读` }] : []),
]);
const chosen = ref("");
watch(p, (x) => { chosen.value = x?.to?.level === "space" ? x.to.spaceId : x?.to?.level === "library" ? LIBRARY : ""; });
/** Who decides where it goes: settings managers for the library, the space's managers otherwise. */
const toLibraryNow = computed(() => !!kindInfo.value?.librarySpace && (p.value?.to?.level === "library" || (!p.value?.to && chosen.value === LIBRARY)));
const decider = computed(() => (toLibraryNow.value ? "能管理设置的人" : "目标空间的管理者"));
async function submit() {
  const x = p.value!;
  const to = x.to ? undefined : chosen.value === LIBRARY ? { level: "library" as const } : chosen.value ? { level: "space" as const, spaceId: chosen.value } : null;
  if (to === null) return toast("先选好提到哪里", "error");
  await run("submit", async () => {
    await post(`${base()}/submit`, { version: x.version, ...(to ? { to } : {}) });
    toast(`已提交，等${decider.value}决定`, "ok");
  });
}

// ---- actions ----------------------------------------------------------------------------------
const busy = ref<ProposalAction | "submit" | "">("");
const base = () => `/api/proposals/${encodeURIComponent(props.target.kind)}/${encodeURIComponent(props.target.id)}`;
async function act(a: ProposalAction) {
  const d = detail.value!;
  const edits = a === "adopt" ? outline.value?.take() : {};
  if (edits === false) return;
  let note = "";
  if (erases.value && (a === "adopt" || a === "reject")) {
    const r = await promptDialog(a === "adopt" ? "同意删除？" : "不同意删除？", a === "adopt"
      ? { message: "按你的权限删掉：马上读不到，24 小时后擦掉，在这之前你可以在“采集设置 → 记录”里反悔。可以写一句，会告诉申请的人。", placeholder: "可以不写", okText: "同意，删掉", danger: true }
      : { message: "写一句为什么，会告诉申请的人。", placeholder: "比如：这份是项目分工，要留着", okText: "不同意" });
    if (r === null) return;
    note = r.trim();
    if (a === "reject" && !note) return toast("不同意要写原因，会告诉申请的人", "error");
  } else if (a === "reject") {
    const r = await promptDialog("不采纳这条提议？", { message: "可以写一句原因，会转告提议人；不写也行。", placeholder: "比如：团队里已经有同样的约定", okText: "不采纳" });
    if (r === null) return;
    note = r.trim();
  } else if (a === "withdraw") {
    const dropping = draft.value;
    if (!(await confirmDialog(dropping ? "放弃这份草稿？" : "撤回这条提议？", { message: dropping ? "草稿不会交给任何人；要再提得重新提出。" : "撤回后不再等人决定；要再提得重新提出。", okText: dropping ? "放弃" : "撤回", danger: true }))) return;
  } else if (a === "undo") {
    const r = await promptDialog("撤销这次采纳？", { message: "采纳时写进去的成果会收回。可以写一句原因，会记在记录里。", okText: "撤销", danger: true });
    if (r === null) return;
    note = r.trim();
  }
  // The question it is bound to: the link's, else the one the detail names; the version read with it.
  const body = { version: d.proposal.version, ...(props.ask ?? d.review?.askId ? { askId: props.ask ?? d.review!.askId } : {}), note, ...edits };
  await run(a, async () => {
    if (a === "adopt" || a === "reject") await post(`${base()}/decide`, { ...body, action: a });
    else await post(`${base()}/${a}`, body);
    toast(erases.value && a === "adopt" ? "已经读不到了，24 小时内能反悔" : erases.value && a === "reject" ? "没有同意，告诉了申请的人" : a === "adopt" ? "已采纳" : a === "reject" ? "已不采纳，告诉了提议人" : a === "withdraw" ? (draft.value ? "已放弃草稿" : "已撤回") : "已撤销", "ok");
  });
}
async function run(what: ProposalAction | "submit", step: () => Promise<void>) {
  const proposal = p.value;
  busy.value = what;
  conflict.value = "";
  try {
    await step();
    emit("changed");
    // 未选目标的草稿放弃后就删掉了，不再请求它的详情。
    if (what === "withdraw" && proposal?.state === "draft" && !proposal.to) {
      if (p.value === proposal) emit("close");
      return;
    }
    // Done with the link's own question and version: from here on the record as it is.
    emit("settled");
    await load();
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) {
      conflict.value = e.message;
      await load();
    } else toast((e as Error).message, "error");
  } finally {
    busy.value = "";
  }
}
</script>

<template>
  <SideSheet :label="p ? `提议：${p.title}` : '提议'" :tag="label" :tone="p?.state === 'pending' && detail?.actions.length ? 'warn' : ''" :width="width" @close="close">
    <template #head>
      <button type="button" class="btn ghost sm back" @click="close"><Icon name="left" :size="14" />返回</button>
    </template>
    <Skeleton v-if="loading" variant="lines" :rows="6" />
    <div v-else-if="stale" class="notice warn" role="status">
      <Icon name="alert" :size="16" />
      <div class="grow">
        <strong>这个链接里的提议已经失效</strong>
        <p>{{ stale }}</p>
        <p class="muted small">链接带着当时的提问和版本。提议重提过、过期了或已经处理过时，这里不按旧内容给出采纳；要看它现在的样子，到提议列表里找。</p>
      </div>
      <button type="button" class="btn sm" @click="emit('list')">看提议列表</button>
    </div>
    <p v-else-if="error" class="muted">{{ error }}</p>
    <article v-else-if="p && detail" class="prop">
      <header class="head">
        <div class="meta small">
          <span class="badge" :class="STATE[p.state].tone">{{ STATE[p.state].text }}</span>
          <span v-if="due" class="nowrap" :class="due.tone === 'warn' ? 'warn-text' : 'muted'">{{ due.text }}</span>
          <span class="muted">{{ originText(p, me) }} · <span :title="fmtTime(p.createdAt)">{{ relTime(p.createdAt) }}</span></span>
          <span class="muted">{{ routeText(p, spaceName) }}</span>
        </div>
        <h1>{{ p.title }}</h1>
        <p v-if="p.to?.level === 'library' && kindInfo?.librarySpace && libraryName" class="muted small">全库是共享空间「{{ libraryName }}」：采纳后写进那里，全体成员都能读；由能管理设置的人决定。</p>
        <p v-if="decidedLine" class="muted small">{{ decidedLine }}</p>
        <p v-if="settledLine" class="muted small">{{ settledLine }}</p>
      </header>

      <div v-if="conflict" class="notice warn" role="alert">
        <Icon name="alert" :size="16" />
        <div class="grow"><strong>没有做成：提议在这期间变了</strong><p>{{ conflict }}</p><p class="muted small">下面是它现在的样子，确认后再决定。</p></div>
      </div>

      <div v-if="detail.origins" class="notice" :class="{ warn: detail.origins.items?.some((o) => o.private) }">
        <Icon v-if="detail.origins.items?.some((o) => o.private)" name="alert" :size="16" />
        <div class="grow">
          <template v-if="detail.origins.items">
            <strong>{{ detail.origins.items.some((o) => o.private) ? "用到了你设成仅私下的内容" : "来源里有私聊" }}</strong>
            <p class="small">这条提议取自你个人空间里的这些内容。对方看到的是下面的公开内容，不是它们的原文；分享整份材料时，对方能读到原件。</p>
            <ul class="origins small">
              <li v-for="o in detail.origins.items" :key="o.ref">{{ o.title }}<span v-if="o.private" class="badge warn">仅私下</span><span v-if="o.chat" class="badge">私聊</span></li>
            </ul>
          </template>
          <p v-else class="small">来源里有提议人的私聊。</p>
        </div>
      </div>

      <div v-if="draft" class="notice draft">
        <div class="grow">
          <strong>这是你的草稿，只有你看得到</strong>
          <p class="small">确认下面的公开内容没问题，再提交给{{ decider }}决定；提交前不会有人收到它。</p>
          <div v-if="!p.to" class="pick">
            <UiSelect v-if="targets.length" v-model="chosen" size="sm" width="220px" :options="targets" :placeholder="toSpace ? '提给哪个空间' : '提到全库'" aria-label="提到哪里" />
            <span v-if="toLibrary && library && !library.configured" class="muted small">管理员还没在设置里指定全库对应的共享空间，{{ toSpace ? "现在只能提给团队空间" : "暂时不能从这里提交" }}。</span>
            <span v-else-if="!targets.length && !toLibrary" class="muted small">这类草稿没有可以从这里提交的落点。</span>
          </div>
        </div>
        <button v-if="p.to || targets.length" type="button" class="btn sm primary" :disabled="!!busy || (!p.to && !chosen)" @click="submit">提交</button>
      </div>

      <div class="row acts">
        <button v-for="a in detail.actions" :key="a" type="button" class="btn sm" :class="a === 'adopt' ? 'primary' : a === 'undo' ? 'danger' : 'ghost'" :disabled="!!busy" @click="act(a)">{{ busy === a ? "处理中…" : actionText(a) }}</button>
        <router-link v-if="revision && !busy" class="btn sm ghost" :to="revision.to">接着改</router-link>
        <span v-if="revision?.mode === 'draft'" class="muted small">修改后仍需采纳才生效。</span>
        <span v-else-if="readonly" class="muted small">{{ readonly }}</span>
        <span class="spacer" />
        <UiSegmented v-if="sideable" v-model="diffLayout" size="sm" :options="diffLayoutOptions" aria-label="对照的排列" />
      </div>

      <p v-if="outlineRevision" class="muted small">只改下方列出的栏目。删除栏目会保留原有页面和链接。</p>
      <OutlineProposal v-if="p.ref.kind === OUTLINE_KIND && !outlineRevision" :key="p.version" ref="outline" :proposal="p" :editable="detail.actions.includes('adopt')" />
      <RequestBody v-else-if="erases" :rows="detail.diff" />
      <BreakdownProposal v-else-if="breakdown" :key="p.version" ref="outline" :proposal="p" :editable="detail.actions.includes('adopt')" />
      <ChangeBlocks v-else-if="files.length" :files="files" :sides="['现在的', '提议的']" />
      <p v-else class="muted small">这条提议没有你可以查看的正文对照。</p>

      <section v-if="published.length" class="part">
        <h2 class="section-title">公开摘录</h2>
        <p class="muted small">提议人愿意公开的那一段；原来的个人内容不公开。</p>
        <blockquote v-for="x in published" :key="x.ref + x.version" class="excerpt">{{ x.text }}</blockquote>
      </section>

      <section v-if="citeRefs.length || runRefs.length || p.origin.runId || p.evidence.usage || view.itemId || view.reason || view.target || view.askId || view.fromSpace" class="part">
        <h2 class="section-title">来源</h2>
        <p v-if="view.reason" class="why"><span class="muted">为什么提：</span><RichText :text="view.reason" breaks /></p>
        <p class="links small">
          <RichText v-if="citeRefs.length" :text="citeText" />
          <router-link v-if="p.origin.runId" :to="`/runs/${p.origin.runId}`">提出它的那次运行</router-link>
          <router-link v-for="(r, i) in runRefs.filter((r) => r !== p!.origin.runId)" :key="r" :to="`/runs/${r}`">运行 {{ i + 1 }}</router-link>
          <router-link v-if="view.itemId" :to="`/items/${view.itemId}`">对应的事项</router-link>
          <span v-if="view.fromSpace" class="muted">来自{{ levelText({ level: "space", spaceId: view.fromSpace }, spaceName) }}</span>
          <span v-if="view.target" class="muted">对象 <code>{{ view.target }}</code></span>
          <router-link v-if="view.askId" :to="`/ui/${view.askId}`">原来的确认卡（可以改一下再定）</router-link>
          <span v-if="p.evidence.usage" class="muted">最近 {{ p.evidence.usage.days }} 天用了 {{ p.evidence.usage.runs }} 次</span>
        </p>
      </section>

      <section v-if="results.length" class="part">
        <h2 class="section-title">{{ erases ? "删除" : "采纳的成果" }}</h2>
        <p class="links small">
          <template v-for="(r, i) in results" :key="i">
            <RichText v-if="r.cite" :text="r.cite" />
            <router-link v-else-if="r.to" :to="r.to">{{ r.text }}</router-link>
            <span v-else>{{ r.text }}</span>
          </template>
        </p>
      </section>
    </article>
  </SideSheet>
</template>

<style scoped>
.back { display: inline-flex; align-items: center; gap: 4px; margin-left: -8px; }
.prop { display: grid; gap: 18px; min-width: 0; }
.head { display: grid; gap: 6px; min-width: 0; }
.head h1 { margin: 0; font-size: 20px; font-weight: 650; line-height: 1.4; overflow-wrap: anywhere; }
.head p { margin: 0; }
.meta { display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: center; min-width: 0; }
.meta > span { overflow-wrap: anywhere; min-width: 0; }
.nowrap { white-space: nowrap; }
.warn-text { color: var(--warn); }
.notice { display: flex; gap: 10px; align-items: flex-start; padding: 10px 12px; border-radius: var(--radius-sm); background: var(--sunken); min-width: 0; }
.notice.warn { background: var(--warn-soft); }
.notice.warn > :deep(svg) { color: var(--warn); flex: none; margin-top: 2px; }
.notice.draft { background: var(--accent-soft); }
.notice p { margin: 4px 0 0; overflow-wrap: anywhere; }
.notice .btn { flex: none; }
.grow { flex: 1; min-width: 0; }
.pick { margin-top: 8px; }
.origins { margin: 6px 0 0; padding-left: 18px; overflow-wrap: anywhere; }
.origins .badge { margin-left: 6px; }
.acts { gap: 8px; flex-wrap: wrap; align-items: center; min-width: 0; }
.part { display: grid; gap: 6px; min-width: 0; }
.part p { margin: 0; }
.section-title { margin: 0; }
.excerpt { margin: 0; padding: 6px 0 6px 12px; border-left: 2px solid var(--accent); white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ink-2); }
.why { overflow-wrap: anywhere; }
.links { display: flex; flex-wrap: wrap; gap: 4px 14px; align-items: baseline; min-width: 0; }
.links code { overflow-wrap: anywhere; word-break: break-all; }
</style>
