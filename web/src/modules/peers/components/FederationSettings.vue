<script setup lang="ts">
import HelpText from "../../../ui/HelpText.vue";
import { computed, onMounted, ref } from "vue";
import { del, get, post, put } from "../../../api";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import { fmtTime, state, toast } from "../../../store";
import { confirmDialog } from "../../../lib/dialog";

/**
 * Settings → 设备, sharing with other people's omem servers (src/kernel/peers/federation.ts): what this one
 * shares (a service account per server, its spaces and what of them), and the other servers' spaces
 * this one follows — searched live, or mirrored here read-only on a schedule.
 */
type Mode = "query" | "cite" | "sync";
type Share = { space: string; name: string; mode: Mode; kinds: string[] };
type Grant = { kind: "agent" | "ai" | "card"; name: string; daily: number | null };
type Account = { id: string; name: string; createdAt: string; disabled: boolean; lastUsedAt: string | null; shares: Share[]; grants?: Grant[] };
/** What a paired node says about itself (src/kernel/peers/mesh.ts): its assistants, the Agents it lets this one ask, the spaces it shares. */
type Card = { peer: string; at: string; error?: string; card: { assistants?: { name: string; owner: string; description: string }[]; agents?: { name: string; description: string; daily: number | null }[]; spaces?: { id: string; name: string; description: string; mode: string }[]; ai?: { id: string }[] } | null };
type Sub = { id: string; peer: string; remoteSpace: string; remoteName: string; localSpace: string; mode: Mode; lastSeq: number; syncedAt: string | null; error: string | null };

const KINDS = [
  { value: "wiki", label: "Wiki" },
  { value: "memory", label: "记忆" },
  { value: "doc", label: "文档" },
  { value: "chat", label: "聊天" },
  { value: "web", label: "网页" },
  { value: "note", label: "笔记" },
  { value: "code", label: "代码" },
];
const MODES = [
  { value: "query", label: "只检索" },
  { value: "cite", label: "检索＋引用" },
  { value: "sync", label: "可同步" },
];
const modeLabel = (mode: Mode) => MODES.find(m => m.value === mode)?.label;
const editing = ref<Account | null>(null);
const shareForm = ref<HTMLElement>();
const accounts = ref<Account[]>([]);
const subs = ref<Sub[]>([]);
const peers = ref<{ id: string }[]>([]);
const form = ref({ label: "", url: "", shares: [] as { space: string; mode: Mode; kinds: string[] }[] });
const code = ref("");
const subForm = ref({ peer: "", space: "", sync: false });
const offers = ref<Share[] | null>(null);
const spaceOptions = computed(() => state.spaces.filter((s) => s.kind !== "personal" && s.kind !== "worktree" && !s.settings?.local && !s.settings?.mirror).map((s) => ({ value: s.id, label: s.name })));
const fail = (e: unknown) => toast((e as Error).message, "error");
// Writes into mirror spaces waiting for their home (src/kernel/peers/mesh-write.ts).
type Outgoing = { id: string; peer: string; space: string; tool: string; summary: string; createdAt: string; tries: number; status: "waiting" | "rejected"; error: string | null };
const outbox = ref<Outgoing[]>([]);
const loadOutbox = () => get<{ entries: Outgoing[] }>("/api/peer/outbox").then((r) => (outbox.value = r.entries)).catch(() => {});
async function flushOutbox() {
  try {
    const r = await post<{ sent: number; rejected: number; waiting: number }>("/api/peer/outbox/flush");
    toast(`补发 ${r.sent} 条${r.rejected ? `，被拒 ${r.rejected} 条` : ""}${r.waiting ? `，还有 ${r.waiting} 条等着` : ""}`, r.rejected ? "error" : "ok");
  } catch (e) {
    fail(e);
  }
  await loadOutbox();
}
async function dropOutgoing(o: Outgoing) {
  if (!(await confirmDialog("删掉这条没发出去的写入？", { message: `${o.tool}：${o.summary}`, okText: "删掉", danger: true }))) return;
  await del(`/api/peer/outbox/${encodeURIComponent(o.id)}`).catch(fail);
  await loadOutbox();
}
const cards = ref<Card[]>([]);
const refreshing = ref(false);
async function loadCards(refresh = false) {
  refreshing.value = refresh;
  try {
    cards.value = (await get<{ cards: Card[] }>(`/api/peer/cards${refresh ? "?refresh=1" : ""}`)).cards;
  } catch (e) {
    if (refresh) fail(e);
  } finally {
    refreshing.value = false;
  }
}
// Which of this node's Agents another server may ask, and how often a day.
const agentNames = ref<{ value: string; label: string; hint?: string }[]>([{ value: "assistant", label: "助理（只读，按共享的空间回答）" }]);
const askable = (a: Account) => (a.grants ?? []).filter((g) => g.kind === "agent").map((g) => g.name);
const askDaily = (a: Account) => (a.grants ?? []).find((g) => g.kind === "agent")?.daily ?? null;
const showsAssistants = (a: Account) => (a.grants ?? []).some((g) => g.kind === "card" && g.name === "assistants");
// Which of this node's AI backends another server may borrow (the model runs here, its tools stay there), and how often a day.
const lendable = ref<{ value: string; label: string }[]>([]);
const lent = (a: Account) => (a.grants ?? []).filter((g) => g.kind === "ai").map((g) => g.name);
const lentDaily = (a: Account) => (a.grants ?? []).find((g) => g.kind === "ai")?.daily ?? null;
async function saveGrants(a: Account, next: { agents?: string[]; daily?: number | null; assistants?: boolean; ai?: string[]; aiDaily?: number | null }) {
  const agents = next.agents ?? askable(a);
  const daily = next.daily === undefined ? askDaily(a) : next.daily;
  const grants: Grant[] = [
    ...agents.map((name) => ({ kind: "agent" as const, name, daily })),
    ...((next.assistants ?? showsAssistants(a)) ? [{ kind: "card" as const, name: "assistants", daily: null }] : []),
    ...(next.ai ?? lent(a)).map((name) => ({ kind: "ai" as const, name, daily: next.aiDaily === undefined ? lentDaily(a) : next.aiDaily })),
  ];
  try {
    await put(`/api/peer/grants/${encodeURIComponent(a.id)}`, { grants });
    toast("已保存", "ok");
    await load();
  } catch (e) {
    fail(e);
  }
}

async function load() {
  const [a, s, p] = await Promise.all([get<Account[]>("/api/peer/shares"), get<Sub[]>("/api/peer/subscriptions"), get<{ peers: { id: string }[] }>("/api/peers")]);
  accounts.value = a;
  subs.value = s;
  peers.value = p.peers;
  void loadCards();
  void loadOutbox();
  void get<{ agents?: { id: string; name?: string; transport: string; installed?: boolean; peer?: unknown }[] }>("/api/settings").then((s) => (lendable.value = (s.agents ?? []).filter((x) => x.transport === "acp" && x.installed && !x.peer).map((x) => ({ value: x.id, label: x.name ?? x.id })))).catch(() => {});
  void get<{ name: string; description?: string }[]>("/api/agents").then((list) => (agentNames.value = [agentNames.value[0], ...list.map((x) => ({ value: x.name, label: x.name, hint: x.description }))])).catch(() => {});
}
function editAccount(a: Account | null) {
  code.value = "";
  editing.value = a;
  form.value = { label: a?.name ?? "", url: "", shares: (a?.shares ?? []).map(s => ({ space: s.space, mode: s.mode, kinds: [...s.kinds] })) };
  shareForm.value?.scrollIntoView({ block: "center" });
}
async function makeShare() {
  if (!form.value.label.trim() || !form.value.shares.length) return toast("填对方的名字，至少选一个空间", "error");
  if (form.value.shares.some(s => !s.kinds.length)) return toast("每个空间至少选一种内容", "error");
  if (editing.value && !editing.value.disabled) {
    if (await saveShares(editing.value, form.value.shares)) editAccount(null);
    return;
  }
  if (!editing.value && accounts.value.some(a => a.name === form.value.label.trim())) return toast("已有同名共享，请在对应的共享里修改或恢复", "error");
  try {
    const r = await post<{ code: string }>("/api/peer/shares", { label: form.value.label.trim(), url: form.value.url.trim() || undefined, shares: form.value.shares });
    editing.value = null;
    code.value = r.code;
    form.value = { label: "", url: "", shares: [] };
    await load();
  } catch (e) {
    fail(e);
  }
}
async function saveShares(a: Account, shares: Pick<Share, "space" | "mode" | "kinds">[]) {
  try {
    await put(`/api/peer/shares/${a.id}`, { shares: shares.map((s) => ({ space: s.space, mode: s.mode, kinds: s.kinds })) });
    await load();
    return true;
  } catch (e) {
    fail(e);
    return false;
  }
}
async function revoke(a: Account) {
  if (!(await confirmDialog(`不再和 ${a.name} 共享？`, { message: "令牌立刻失效，在线引用无法再打开。对方已取回的副本仍保留。恢复共享时需重新配对。", okText: "停止共享", danger: true }))) return;
  try {
    await del(`/api/peer/shares/${a.id}`);
    if (editing.value?.id === a.id) editAccount(null);
    code.value = "";
    await load();
  } catch (e) {
    fail(e);
  }
}
async function pickPeer(peer: string) {
  subForm.value = { peer, space: "", sync: false };
  offers.value = null;
  if (!peer) return;
  try {
    offers.value = (await get<{ shares: Share[] }>(`/api/peer/offers/${encodeURIComponent(peer)}`)).shares;
  } catch (e) {
    offers.value = [];
    fail(e);
  }
}
async function subscribe() {
  try {
    await post("/api/peer/subscriptions", { peer: subForm.value.peer, remoteSpace: subForm.value.space, mode: chosen.value?.mode === "cite" ? "cite" : subForm.value.sync ? "sync" : "query" });
    subForm.value = { peer: "", space: "", sync: false };
    offers.value = null;
    await load();
    toast("已关注", "ok");
  } catch (e) {
    fail(e);
  }
}
async function syncNow(s: Sub) {
  try {
    const r = await post<{ applied: number }>(`/api/peer/subscriptions/${s.id}/sync`);
    toast(`同步了 ${r.applied} 项`, "ok");
    await load();
  } catch (e) {
    fail(e);
  }
}
async function unsubscribe(s: Sub) {
  if (!(await confirmDialog(`不再关注 ${s.peer} 的 ${s.remoteName}？`, { message: s.mode === "cite" ? "在线引用将无法打开。重新关注同一空间后可以恢复。" : "已经同步到本机的内容留着（不再更新）。", okText: "取消关注", danger: true }))) return;
  try {
    await del(`/api/peer/subscriptions/${s.id}`);
    await load();
  } catch (e) {
    fail(e);
  }
}
async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast("已复制", "ok");
  } catch {
    toast("浏览器不让复制，请手动选中", "error");
  }
}
const chosen = computed(() => offers.value?.find((o) => o.space === subForm.value.space) ?? null);
const kindLabel = (k: string) => KINDS.find((x) => x.value === k)?.label ?? (k === "source" ? "全部材料" : k);
onMounted(() => load().catch(fail));
</script>

<template>
  <div class="stack">
    <template v-if="cards.length">
      <div class="row"><h2 class="section-title grow">网络里的 omem</h2><button class="btn ghost sm" :disabled="refreshing" @click="loadCards(true)">{{ refreshing ? "在问…" : "重新问一遍" }}</button></div>
      <HelpText>配对的每台 omem 每十分钟告诉这台一次它有什么：可以请教的 Agent、那里的助手、共享给这台的空间。你的助手靠这些知道该去问谁；在对话里说“问问 某台 的 某个 Agent”也行。对方给什么由对方的授权决定。</HelpText>
      <div v-for="c in cards" :key="c.peer" class="card pad stack">
        <div class="row wrap"><strong>{{ c.peer }}</strong><span class="badge" :class="c.error ? 'warn' : 'ok'">{{ c.error ? "连不上" : "在线" }}</span><span class="muted small">{{ c.error ? `上次看到 ${fmtTime(c.at)}` : fmtTime(c.at) }}</span></div>
        <p v-if="!c.card" class="muted small">还没拿到过它的名片{{ c.error ? `：${c.error}` : "" }}</p>
        <template v-else>
          <div v-if="c.card.agents?.length" class="small"><span class="muted">可以请教：</span><span v-for="g in c.card.agents" :key="g.name" class="badge accent" :title="g.description">{{ g.name }}@{{ c.peer }}<template v-if="g.daily"> · 每天 {{ g.daily }} 次</template></span></div>
          <div v-if="c.card.assistants?.length" class="small"><span class="muted">那里的助手：</span>{{ c.card.assistants.map((x) => `${x.name}（${x.owner}的${x.description ? `，${x.description}` : ""}）`).join("、") }}</div>
          <div v-if="c.card.ai?.length" class="small"><span class="muted">可借的 AI：</span>{{ c.card.ai.map((x) => x.id).join("、") }}<span class="muted">（在上面“设备”里这台的 Agent 列表里勾选后，成为本机的一个后端）</span></div>
          <div v-if="c.card.spaces?.length" class="small"><span class="muted">共享的空间：</span>{{ c.card.spaces.slice(0, 20).map((x) => x.name).join("、") }}<template v-if="c.card.spaces.length > 20"> 等 {{ c.card.spaces.length }} 个</template></div>
          <p v-if="!c.card.agents?.length && !c.card.assistants?.length && !c.card.spaces?.length && !c.card.ai?.length" class="muted small">它没有向这台开放什么。</p>
        </template>
      </div>
    </template>

    <h2 id="set-peer-share" class="section-title">和别人的 omem 共享</h2>
    <HelpText>给别人的 omem 服务开放几个空间：对方只能检索、读这些空间里你选的内容，或者把它们同步过去。它用自己的服务账号，看不到别的空间和你的个人空间；随时可以停止。</HelpText>

    <div ref="shareForm" class="card pad stack">
      <div class="section-title">{{ editing ? (editing.disabled ? "恢复共享" : "修改共享") : "新的共享" }}</div>
      <div class="row wrap">
        <input v-model="form.label" :disabled="!!editing" class="input half" placeholder="对方的名字（如：项目 A 的服务器）" aria-label="对方的名字" />
        <input v-if="!editing || editing.disabled" v-model="form.url" class="input half" placeholder="对方访问本机的地址（可选）" aria-label="对方访问本机的地址" />
      </div>
      <UiSelect :model-value="''" size="sm" width="200px" placeholder="加一个空间…" aria-label="共享的空间" :options="spaceOptions.filter((o) => !form.shares.some((s) => s.space === o.value))" @change="(v) => form.shares.push({ space: v, mode: 'query', kinds: ['wiki', 'memory', 'doc'] })" />
      <div v-for="s in form.shares" :key="s.space" class="share-row stack">
        <div class="row wrap">
          <strong>{{ spaceOptions.find((o) => o.value === s.space)?.label ?? s.space }}</strong>
          <UiSegmented v-model="s.mode" size="sm" aria-label="模式" :options="MODES" />
          <span class="spacer" />
          <button class="btn ghost sm" @click="form.shares = form.shares.filter((x) => x.space !== s.space)">去掉</button>
        </div>
        <span class="muted small">{{ s.mode === "cite" ? "对方用问答和 Wiki 在线引用，不保存原文副本。每次打开都核对权限，撤销后已有回答和 Wiki 正文仍保留。" : s.mode === "query" ? "引用时对方会保存整份材料的副本，最多 40 万字。停止共享不会收回副本。" : "对方可定时同步所选内容。停止共享不会收回已有副本。" }}</span>
        <div class="row wrap kinds"><UiCheckbox v-for="k in KINDS" :key="k.value" v-model="s.kinds" :value="k.value" size="sm">{{ k.label }}</UiCheckbox></div>
      </div>
      <span v-if="editing" class="muted small">{{ editing.disabled ? "重新选择原空间和授权模式，生成新码交给对方重新配对，原有在线引用就能恢复。" : "改了共享模式，请对方重新关注这个空间。以前保存的副本不会被清除。" }}</span>
      <div class="row">
        <button class="btn sm primary" @click="makeShare">{{ editing && !editing.disabled ? "保存共享" : "生成配对码" }}</button>
        <button v-if="editing" class="btn sm ghost" @click="editAccount(null)">取消</button>
      </div>
      <div v-if="code" class="stack code-box">
        <div class="row"><span class="small grow">十分钟内在对方的“设备”页粘贴，再关注这些空间。配对码只能用一次。</span><button class="btn ghost sm" @click="copy(code)">复制</button></div>
        <div class="mono small code">{{ code }}</div>
      </div>
    </div>

    <div v-for="a in accounts" :key="a.id" class="card pad stack" :class="{ dead: a.disabled }">
      <div class="row wrap">
        <strong>{{ a.name }}</strong>
        <span class="muted small mono">{{ a.id }}</span>
        <span class="muted small">{{ a.disabled ? "已停止" : a.lastUsedAt ? `最近访问 ${fmtTime(a.lastUsedAt)}` : "还没访问过" }}</span>
        <span class="spacer" />
        <button class="btn ghost sm" @click="editAccount(a)">{{ a.disabled ? "恢复共享" : "修改共享" }}</button>
        <button v-if="!a.disabled" class="btn ghost sm danger" @click="revoke(a)">停止共享</button>
      </div>
      <div v-for="s in a.shares" :key="s.space" class="row wrap small">
        <span>{{ s.name }}</span>
        <span class="badge">{{ modeLabel(s.mode) }}</span>
        <span class="muted">{{ s.kinds.map(kindLabel).join("、") }}</span>
        <span class="spacer" />
        <button v-if="!a.disabled" class="btn ghost sm" @click="saveShares(a, a.shares.filter((x) => x.space !== s.space))">不共享这个空间</button>
      </div>
      <template v-if="!a.disabled">
        <div class="row wrap small grant">
          <span title="对方的助手可以用 ask_agent 向这里的 Agent 提问：它在这台上运行、用这台的 AI，只读共享给对方的空间（检索＋引用的空间不参与，其他共享空间不按上面的内容类型过滤），回答里带引用">可以请教的 Agent</span>
          <UiSelect multiple :model-value="askable(a)" size="sm" width="240px" placeholder="不开放" aria-label="可以请教的 Agent" :options="agentNames" @change="(v) => saveGrants(a, { agents: v as string[] })" />
          <label v-if="askable(a).length" class="row muted">每个每天最多<input class="input sm num" type="number" inputmode="numeric" min="1" :value="askDaily(a) ?? ''" placeholder="不限" aria-label="每个 Agent 每天最多被请教几次" @change="saveGrants(a, { daily: Number(($event.target as HTMLInputElement).value) > 0 ? Math.round(Number(($event.target as HTMLInputElement).value)) : null })" />次</label>
        </div>
        <div v-if="lendable.length" class="row wrap small grant">
          <span title="对方额度不够时可以把这台的 AI 当它的一个后端用：模型在这台上跑，工具和资料都在对方那边；经过这台的是它的提示和工具调用的内容">可以借用的 AI</span>
          <UiSelect multiple :model-value="lent(a)" size="sm" width="240px" placeholder="不借出" aria-label="可以借用的 AI" :options="lendable" @change="(v) => saveGrants(a, { ai: v as string[] })" />
          <label v-if="lent(a).length" class="row muted">每个每天最多<input class="input sm num" type="number" inputmode="numeric" min="1" :value="lentDaily(a) ?? ''" placeholder="不限" aria-label="每个后端每天最多借出几次" @change="saveGrants(a, { aiDaily: Number(($event.target as HTMLInputElement).value) > 0 ? Math.round(Number(($event.target as HTMLInputElement).value)) : null })" />次</label>
        </div>
        <UiCheckbox :model-value="showsAssistants(a)" size="sm" @change="(v) => saveGrants(a, { assistants: v })">让对方看到这台上有哪些助手（名字、是谁的、做什么）</UiCheckbox>
      </template>
    </div>

    <template v-if="outbox.length">
      <div class="row"><h2 class="section-title grow">发件箱</h2><button class="btn ghost sm" @click="flushOutbox">现在补发</button></div>
      <HelpText>在镜像空间里写的记忆、笔记和页面要写到它的主那台上。主连不上时先放在这里，每次同步时自动补发；主不接受的标为“被拒”，不再重试，可以删掉或到主那台上重做。</HelpText>
      <div class="card pad stack">
        <div v-for="o in outbox" :key="o.id" class="row wrap small">
          <span class="badge" :class="o.status === 'rejected' ? 'danger' : 'warn'">{{ o.status === "rejected" ? "被拒" : "等着" }}</span>
          <span class="mono">{{ o.tool }}</span><span class="grow">{{ o.summary }}</span>
          <span class="muted">→ {{ o.peer }} · {{ fmtTime(o.createdAt) }}<template v-if="o.tries"> · 试过 {{ o.tries }} 次</template></span>
          <button class="btn ghost sm danger" @click="dropOutgoing(o)">删掉</button>
          <span v-if="o.error" class="muted outbox-error">{{ o.error }}</span>
        </div>
      </div>
    </template>

    <h2 class="section-title">关注别人共享的空间</h2>
    <HelpText>先添加设备，再关注对方共享的空间。“检索＋引用”只保存引用地址。给成员开放这个空间，并在项目的“相关空间”里添加它，问答和 Wiki 写作就会在线检索。</HelpText>
    <div class="card pad stack">
      <div class="row wrap">
        <UiSelect :model-value="subForm.peer" size="sm" width="180px" placeholder="选设备…" aria-label="设备" :options="peers.map((p) => ({ value: p.id, label: p.id }))" @change="pickPeer" />
        <UiSelect v-if="offers?.length" v-model="subForm.space" size="sm" width="200px" placeholder="选它共享的空间…" aria-label="对方的空间" :options="offers.map((o) => ({ value: o.space, label: o.name, hint: modeLabel(o.mode) }))" />
        <span v-else-if="offers" class="muted small">它没有向这里共享空间</span>
        <UiCheckbox v-if="chosen?.mode === 'sync'" v-model="subForm.sync" size="sm">同步到本机</UiCheckbox>
        <button class="btn sm primary" :disabled="!subForm.space" @click="subscribe">关注</button>
      </div>
    </div>
    <div v-for="s in subs" :key="s.id" class="card pad row wrap">
      <div class="stack tight">
        <strong>{{ s.remoteName }} <span class="muted small">· {{ s.peer }}</span></strong>
        <span class="muted small">{{ s.mode === "sync" ? `同步到 ${s.localSpace}` : s.mode === "cite" ? `检索＋引用 · ${s.localSpace}` : "只检索" }}{{ s.syncedAt ? ` · 同步于 ${fmtTime(s.syncedAt)}` : "" }}</span>
        <span v-if="s.error" class="small warn-text">{{ s.error }}</span>
      </div>
      <span class="spacer" />
      <button v-if="s.mode === 'sync'" class="btn ghost sm" @click="syncNow(s)">立即同步</button>
      <button class="btn ghost sm danger" @click="unsubscribe(s)">取消关注</button>
    </div>
  </div>
</template>

<style scoped>
.outbox-error {
  flex-basis: 100%;
}
.grant {
  align-items: center;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--line);
}
.num {
  width: 72px;
  margin: 0 6px;
}
.half {
  flex: 1 1 280px;
  width: auto;
  min-width: 0;
}
.share-row {
  border-top: 1px solid var(--line);
  padding-top: 8px;
  gap: 6px;
}
.kinds {
  gap: 6px 14px;
}
.code-box {
  background: var(--sunken);
  border-radius: var(--radius-sm);
  padding: 10px;
  gap: 6px;
}
.code {
  overflow-wrap: anywhere;
}
.dead {
  opacity: 0.65;
}
.tight {
  gap: 2px;
  min-width: 0;
  overflow-wrap: anywhere;
}
</style>
