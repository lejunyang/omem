<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { get, post } from "../../../api";
import { promptDialog } from "../../../lib/dialog";
import { PROPOSAL_KIND, proposalCompare, proposalFile, udPath, type Spec, type SpecProposal } from "../lib/uidesign";
import { relTime, state, toast } from "../../../store";
import ChangeBlocks from "../../../components/ChangeBlocks.vue";
import RichText from "../../../components/RichText.vue";
import Skeleton from "../../../components/Skeleton.vue";
import UiSegmented from "../../../components/UiSegmented.vue";

/**
 * The proposals on a spec (docs/v2/ui-design.md §4.1): what each changes, the new content against the
 * spec as it is now, why, and what it rests on (citations open in the drawer). Whoever may edit specs
 * accepts (written into the file and committed) or rejects; everyone else reads.
 */
const props = defineProps<{ spec: string; chain: string[]; merged: Spec | null; editor: boolean }>();
const emit = defineEmits<{ changed: [] }>();
const status = ref<"pending" | "accepted" | "rejected">("pending");
const list = ref<SpecProposal[] | null>(null);
const errors = ref<Record<string, string>>({});
let seq = 0;
async function load() {
  const my = ++seq;
  list.value = null;
  // This spec's and those of the specs it extends: what is proposed on the team's spec changes this one too.
  const lists = await Promise.all(props.chain.map((n) => get<{ proposals: SpecProposal[] }>(`/api/uidesign/specs/${encodeURIComponent(n)}/proposals?status=${status.value}`).then((r) => r.proposals).catch(() => [] as SpecProposal[])));
  if (my === seq) list.value = lists.flat().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
watch([() => props.chain.join(" "), status], load, { immediate: true });

const MODE: Record<string, string> = { replace: "替换", add: "新增", append: "追加", remove: "删除" };
const shown = computed(() => (list.value ?? []).map((p) => ({ p, cmp: proposalCompare(p.change, props.merged), file: proposalFile(p, props.merged) })));
/** The evidence as citations: `src:` / `mem:` / `msg:` open in the drawer, an address opens as a link, a check (an exception proposed from its finding) links to that check. */
const CHECK_REF = "uidesign-check:";
/** The heading without the kind it repeats: the badge before it already says 规则 / Token / 组件. */
const heading = (p: SpecProposal, what: string) => (what.toLowerCase().startsWith(`${PROPOSAL_KIND[p.kind].toLowerCase()} `) ? what.slice(PROPOSAL_KIND[p.kind].length + 1) : what);
const evidence = (p: SpecProposal) => p.evidence.map((e, i) => (e.startsWith(CHECK_REF) ? `[这次检查](#${udPath("checks", e.slice(CHECK_REF.length))})` : /^(src|mem|msg):/.test(e) || /^https?:\/\//.test(e) ? `[依据 ${i + 1}](${e})` : `\`${e}\``)).join(" · ");
const who = (p: SpecProposal) => (p.createdBy === state.me?.id ? "你" : p.createdByName ?? p.createdBy);

async function decide(p: SpecProposal, accept: boolean) {
  let note: string | undefined;
  if (!accept) {
    const t = await promptDialog("拒绝这条提议", { message: "可以写一句为什么（可不写），提议的人会看到。", placeholder: "比如：工具条里统一用 32px，不单独放开", okText: "拒绝", danger: true });
    if (t === null) return;
    note = t.trim() || undefined;
  }
  try {
    await post(`/api/uidesign/specs/${encodeURIComponent(p.spec)}/proposals/${p.id}/${accept ? "accept" : "reject"}`, note ? { note } : {});
    toast(accept ? "已接受，规范文件已更新" : "已拒绝", "ok");
    delete errors.value[p.id];
    emit("changed");
    void load();
  } catch (e) {
    errors.value = { ...errors.value, [p.id]: (e as Error).message };
  }
}
</script>

<template>
  <section class="ud-props">
    <div class="row wrap">
      <UiSegmented v-model="status" size="sm" aria-label="提议的状态" :options="[{ value: 'pending', label: '待处理' }, { value: 'accepted', label: '已接受' }, { value: 'rejected', label: '已拒绝' }]" />
      <span v-if="!editor" class="small muted">你可以看提议；接受或拒绝要“改设计规范”的权限。</span>
    </div>
    <Skeleton v-if="!list" :rows="3" variant="cards" />
    <p v-else-if="!shown.length" class="muted small">{{ status === "pending" ? "没有待处理的提议。助手在对话、检查或评审里发现规范该补的地方会提议到这里；检查页里忽略问题时勾“记成例外”也会。" : "没有。" }}</p>
    <article v-for="{ p, cmp, file } in shown" :key="p.id" class="ud-prop">
      <header class="row wrap">
        <span class="badge accent">{{ PROPOSAL_KIND[p.kind] }}</span>
        <strong class="ud-what">{{ heading(p, cmp.what) }}</strong>
        <span class="badge">{{ MODE[cmp.mode] }}</span>
        <span class="spacer" />
        <span class="small muted">{{ who(p) }} · {{ relTime(p.createdAt) }} · <code>{{ p.file }}</code>{{ p.spec !== spec ? ` · 改的是上一级 ${p.spec}` : "" }}</span>
      </header>
      <p class="ud-reason"><RichText :text="p.reason" :space="p.space" /></p>
      <p v-if="p.evidence.length" class="small"><span class="muted">依据：</span><RichText :text="evidence(p)" :space="p.space" /></p>
      <ChangeBlocks :files="[file]" :sides="cmp.mode === 'append' || cmp.mode === 'add' ? ['现在没有', '提议加上'] : ['现在', '提议改成']" />
      <p v-if="p.status !== 'pending'" class="small muted">{{ p.status === "accepted" ? "已接受" : "已拒绝" }}{{ p.decidedAt ? ` · ${relTime(p.decidedAt)}` : "" }}{{ p.note ? `：${p.note}` : "" }}{{ p.commit ? ` · 提交 ${p.commit.slice(0, 8)}` : "" }}</p>
      <p v-if="errors[p.id]" class="small ud-err" role="alert">{{ errors[p.id] }}</p>
      <footer v-if="editor && p.status === 'pending'" class="row">
        <span class="spacer" />
        <button class="btn ghost sm danger" @click="decide(p, false)">拒绝</button>
        <button class="btn primary sm" @click="decide(p, true)">接受</button>
      </footer>
    </article>
  </section>
</template>

<style scoped>
.ud-props {
  display: grid;
  gap: 12px;
  min-width: 0;
}
.ud-prop {
  display: grid;
  gap: 8px;
  padding: 14px 16px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--panel);
  min-width: 0;
}
.ud-prop header {
  gap: 6px 8px;
}
.ud-what {
  min-width: 0;
  overflow-wrap: anywhere;
}
.ud-reason {
  margin: 0;
}
.ud-err {
  color: var(--danger);
  margin: 0;
}
</style>
