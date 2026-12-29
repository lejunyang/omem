<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { del, get, patch, post, put } from "../../../api";
import Skeleton from "../../../ui/Skeleton.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import { fmtTime, toast } from "../../../store";
import { confirmDialog, promptDialog } from "../../../lib/dialog";

/**
 * Settings → 设备 (src/kernel/peers/peers.ts): other machines running omem. Pairing both ways, which
 * devices hold a token of this one, and which of a device's ACP agents to use here
 * (src/kernel/peers/peer-acp.ts: the agent runs there, its tools stay here).
 */
type Peer = {
  id: string;
  encrypted: boolean;
  url: string;
  urls: string[];
  via: string | null;
  addedAt: string;
  name: string | null;
  /** This machine keeps a connection open to it so it can call this one (src/kernel/peers/peer-back.ts). */
  serving: { state: "connected" | "connecting" | "waiting" | "off"; since: string | null; error: string | null } | null;
  /** It keeps a connection open to this machine. */
  incoming: { online: boolean; since: string } | null;
};
/** Reached only over the connection it keeps here. */
const backOnly = (p: Peer) => !!p.incoming && !p.url && !p.via;
const SERVING: Record<string, string> = { connected: "已连上", connecting: "正在连", waiting: "断开了，稍后重连", off: "等本机服务启动" };
type Paired = { state: "pending" | "paired" | "legacy"; id: string; label: string; createdAt: string; lastUsedAt: string | null };
type UsedAgent = { id: string; name: string; peer: string; agent: string };
type View = { node: string; urls: string[]; peers: Peer[]; paired: Paired[]; agents: UsedAgent[] };
type Status = { online: boolean; ms?: number; version?: string | null; error?: string; agents: { id: string; name: string }[] };

const view = ref<View | null>(null);
const status = reactive<Record<string, Status | "loading">>({});
const inviteForm = ref({ label: "", url: "" });
const code = ref("");
const addForm = ref({ code: "", via: "", url: "" });
const adding = ref(false);
const viaOptions = computed(() => [{ value: "", label: "直接连接" }, ...(view.value?.peers ?? []).filter((p) => !p.via && p.encrypted).map((p) => ({ value: p.id, label: `经 ${p.id} 转发` }))]);

const fail = (e: unknown) => toast((e as Error).message, "error");
// Copies of other devices' data kept here by themselves (src/kernel/peers/peer-backup.ts).
type Backup = { peer: string; to: string; everyHours: number; at?: string; parts: string[]; okAt?: string; summary?: string; triedAt?: string; problem?: string; away?: boolean; running: boolean; paired: boolean };
const backups = ref<Backup[]>([]);
const backupForm = reactive({ peer: "", to: "", everyHours: 12, at: "" });
const loadBackups = () => get<{ backups: Backup[] }>("/api/peer/backups").then((r) => (backups.value = r.backups)).catch(() => {});
async function saveBackup() {
  if (!backupForm.peer || !backupForm.to.trim()) return toast("选设备，填备份到哪个目录", "error");
  try {
    backups.value = (await put<{ backups: Backup[] }>("/api/peer/backups", { peer: backupForm.peer, to: backupForm.to.trim(), everyHours: Math.max(1, Math.round(Number(backupForm.everyHours) || 12)), at: backupForm.at.trim() || null })).backups;
    toast("已设置，连得上时自动拉取", "ok");
    Object.assign(backupForm, { peer: "", to: "", everyHours: 12, at: "" });
  } catch (e) {
    fail(e);
  }
}
async function runBackup(b: Backup) {
  await post(`/api/peer/backups/${encodeURIComponent(b.peer)}/run`).catch(fail);
  toast("开始拉取，过一会儿刷新看结果", "ok");
  setTimeout(loadBackups, 4000);
}
async function dropBackup(b: Backup) {
  if (!(await confirmDialog(`不再备份 ${b.peer}？`, { message: `${b.to} 里已有的数据留着，只是不再自动拉取。`, okText: "不再备份" }))) return;
  backups.value = (await del<{ backups: Backup[] }>(`/api/peer/backups/${encodeURIComponent(b.peer)}`).catch((e) => (fail(e), { backups: backups.value }))).backups;
}
async function load() {
  void loadBackups();
  view.value = await get<View>("/api/peers");
  for (const p of view.value.peers) if (!status[p.id]) void check(p.id);
}
async function check(id: string) {
  status[id] = "loading";
  status[id] = await get<Status>(`/api/peers/${encodeURIComponent(id)}/status`).catch((e: Error) => ({ online: false, error: e.message, agents: [] }));
}
const st = (id: string) => (typeof status[id] === "object" ? (status[id] as Status) : null);
const used = (peer: string, agent: string) => !!view.value?.agents.some((a) => a.peer === peer && a.agent === agent);

async function makeInvite() {
  try {
    const r = await post<{ code: string }>("/api/peer/invite", { label: inviteForm.value.label.trim() || undefined, url: inviteForm.value.url.trim() || undefined });
    code.value = r.code;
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
async function add() {
  adding.value = true;
  try {
    const r = await post<View & { id: string; online: boolean; error: string | null }>("/api/peer/add", { code: addForm.value.code.trim(), via: addForm.value.via || undefined, url: addForm.value.url.trim() || undefined });
    view.value = r;
    addForm.value = { code: "", via: "", url: "" };
    toast(r.online ? `已添加 ${r.id}，连接正常` : `已添加 ${r.id}，但现在连不上：${r.error}`, r.online ? "ok" : "error");
    void check(r.id);
  } catch (e) {
    fail(e);
  } finally {
    adding.value = false;
  }
}
async function changeUrl(p: Peer) {
  const url = await promptDialog(`${p.id} 的新地址`, { message: "它换了地址、已知的都连不上时用。改成直接连接。", value: p.url, placeholder: "http://192.168.1.20:4317" });
  if (!url) return;
  try {
    view.value = await patch<View>(`/api/peers/${encodeURIComponent(p.id)}`, { url: url.trim() });
    void check(p.id);
  } catch (e) {
    fail(e);
  }
}
async function remove(p: Peer) {
  const n = view.value?.agents.filter((a) => a.peer === p.id).length ?? 0;
  if (!(await confirmDialog(`移除设备 ${p.id}？`, { message: `本机将删除配对记录，并尝试通知对方撤销授权。${n ? `本机用它的 ${n} 个 Agent 一并删除，用到它们的角色改回默认。` : ""}之后要用得重新配对。`, okText: "移除", danger: true }))) return;
  try {
    const r = await del<View & { revoked: boolean }>(`/api/peers/${encodeURIComponent(p.id)}`);
    view.value = r;
    delete status[p.id];
    toast(r.revoked ? "已移除" : "已移除。对方没有确认撤销，请在那台机器的“设备”页核对授权。", r.revoked ? "ok" : "error");
  } catch (e) {
    fail(e);
  }
}
async function toggleAgent(peer: string, agent: { id: string; name: string }, use: boolean) {
  try {
    view.value = await post<View>("/api/peer/agents", { peer, agent: agent.id, name: agent.name, use });
    toast(use ? `已加入 Agent 列表：设置 → 后端与模型 和 Agent 页可以选它` : "已从 Agent 列表移除", "ok");
  } catch (e) {
    fail(e);
  }
}
async function toggleBack(p: Peer, on: boolean) {
  if (on && !(await confirmDialog(`让 ${p.id} 反过来连本机？`, { message: `本机会一直连着 ${p.id}，允许它以你的身份打开网页、执行远程命令、用本机的 Agent 和额度。关闭时会撤销这份授权。`, okText: "打开" }))) return;
  try {
    view.value = await post<View>(`/api/peers/${encodeURIComponent(p.id)}/back`, { on });
    toast(on ? "已打开：本机正在连它" : "已关掉，授权已撤销", "ok");
    if (on) setTimeout(() => load().catch(() => {}), 2000);
  } catch (e) {
    fail(e);
  }
}
async function revoke(t: Paired) {
  if (!(await confirmDialog(`撤销配对授权 ${t.label}？`, { message: t.state === "pending" ? "这份配对码将立即失效。" : "这台设备将无法再凭这份授权访问本机。要恢复得重新配对。", okText: "撤销", danger: true }))) return;
  try {
    view.value = await del<View>(`/api/peer/paired/${t.id}`);
    toast("已撤销", "ok");
  } catch (e) {
    fail(e);
  }
}
onMounted(() => load().catch(fail));
</script>

<template>
  <div class="stack">
    <p class="muted">设备是其他运行 omem 的机器：配对后可以看它的网页、拉它的数据、执行检查命令，也可以把它的 Agent 当成本机的来用（Agent 在它那里运行，用它的登录和额度；读写的始终是本机的库）。</p>
    <Skeleton v-if="!view" variant="text" :rows="5" />
    <template v-else>
      <div class="card pad stack">
        <div class="section-title">本机</div>
        <div class="small">名字 <span class="mono">{{ view.node }}</span><span class="muted"> · 地址 </span><span class="mono addr">{{ view.urls.join("  ") || "只监听本机，其他设备连不上" }}</span></div>
        <div class="row wrap">
          <input v-model="inviteForm.label" class="input" placeholder="对方的名字（撤销时认它）" aria-label="对方的名字" style="width: 220px" />
          <input v-model="inviteForm.url" class="input grow" placeholder="对方访问本机的地址（可选，默认用上面的全部）" aria-label="对方访问本机的地址" />
          <button class="btn sm" @click="makeInvite">生成配对码</button>
        </div>
        <div v-if="code" class="stack code-box">
          <div class="row"><span class="small grow">在另一台机器的“设备”页粘贴，或运行 <span class="mono">omem peer add &lt;配对码&gt;</span></span><button class="btn ghost sm" @click="copy(code)">复制</button></div>
          <div class="mono small code">{{ code }}</div>
          <div class="muted small">配对码十分钟内有效，只能用一次。配对后对方拥有你的全部权限，只交给自己的设备。</div>
        </div>
      </div>

      <div class="card pad stack">
        <div class="section-title">添加设备</div>
        <textarea v-model="addForm.code" class="textarea mono" rows="2" placeholder="对方生成的一次性配对码（omem2. 开头）" aria-label="配对码" />
        <div class="row wrap">
          <UiSelect v-model="addForm.via" size="sm" width="180px" aria-label="怎么连" :options="viaOptions" />
          <input v-if="!addForm.via" v-model="addForm.url" class="input grow" placeholder="用这个地址（可选，默认试配对码里的全部）" aria-label="对方的地址" />
          <span v-else class="muted small grow">本机连不到它时，由 {{ addForm.via }} 转发（{{ addForm.via }} 要先和它配对，名字相同）</span>
          <button class="btn sm primary" :disabled="adding || !addForm.code.trim()" @click="add">{{ adding ? "连接中…" : "添加" }}</button>
        </div>
      </div>

      <div class="row"><strong class="grow">已添加的设备</strong><button v-if="view.peers.length" class="btn ghost sm" @click="view.peers.forEach((p) => check(p.id))">全部检查</button></div>
      <div v-if="!view.peers.length" class="card pad muted">还没有。在另一台机器的“设备”页生成配对码，粘贴到上面。</div>
      <div v-for="p in view.peers" :key="p.id" class="card pad stack peer">
        <div class="row wrap head">
          <strong class="mono">{{ p.id }}</strong>
          <span v-if="p.encrypted" class="badge">端到端加密</span>
          <span v-else class="badge warn">旧配对</span>
          <span v-if="p.name" class="small">{{ p.name }}</span>
          <span class="muted small addr">{{ p.via ? `经 ${p.via}` : backOnly(p) ? "本机连不到它，只能经它连过来的连接访问" : p.url }}<template v-if="!p.via && p.urls.length > 1">（备用 {{ p.urls.length - 1 }} 个地址）</template></span>
          <span class="spacer" />
          <span v-if="status[p.id] === 'loading'" class="badge">检查中</span>
          <span v-else-if="st(p.id)?.online" class="badge ok">在线 · {{ st(p.id)!.ms }} ms</span>
          <span v-else-if="st(p.id)" class="badge danger">连不上</span>
          <button class="btn ghost sm" @click="check(p.id)">检查</button>
          <button v-if="!p.via && !backOnly(p)" class="btn ghost sm" @click="changeUrl(p)">改地址</button>
          <button class="btn ghost sm danger" @click="remove(p)">移除</button>
        </div>
        <p v-if="!p.encrypted" class="small">旧配对可能明文传输。请更新两端及中转设备，再用新配对码添加同名设备。</p>
        <div class="muted small meta">
          <span>{{ fmtTime(p.addedAt) }} 添加</span>
          <span v-if="st(p.id)?.version" class="addr">版本 {{ st(p.id)!.version }}</span>
          <span v-if="st(p.id) && !st(p.id)!.online" class="addr">{{ st(p.id)!.error }}</span>
          <span v-if="p.incoming">{{ p.incoming.online ? "它连着本机" : "它现在没连着本机" }}</span>
        </div>
        <div v-if="!backOnly(p)" class="row wrap back">
          <UiCheckbox :model-value="!!p.serving" switch size="sm" @change="(v) => toggleBack(p, v)">让它反过来连本机</UiCheckbox>
          <span v-if="p.serving" class="muted small addr">{{ SERVING[p.serving.state] ?? p.serving.state }}<template v-if="p.serving.error && p.serving.state !== 'connected'">：{{ p.serving.error }}</template></span>
          <span v-else class="muted small grow">它连不到本机时打开（本机在 NAT 后面、只能经别的设备转发）：本机一直连着它，它就能调用本机、用本机的 Agent</span>
        </div>
        <div v-if="st(p.id)?.agents.length" class="stack agents">
          <div class="small">它的 Agent：打开的会出现在本机的 Agent 列表里，可以分给角色、档案和规则</div>
          <UiCheckbox v-for="a in st(p.id)!.agents" :key="a.id" :model-value="used(p.id, a.id)" switch size="sm" @change="(v) => toggleAgent(p.id, a, v)">{{ a.name }}</UiCheckbox>
          <div class="muted small">它在那台机器的空目录里运行，看不到本机的文件：适合问答、调查、整理和写作，不要用来交办编码。那台机器（和中间转发的机器）要更新到支持远程 Agent 的版本。</div>
        </div>
        <template v-for="a in view.agents.filter((x) => x.peer === p.id && !st(p.id)?.agents.some((y) => y.id === x.agent))" :key="a.id">
          <UiCheckbox :model-value="true" switch size="sm" @change="() => toggleAgent(p.id, { id: a.agent, name: a.name }, false)">{{ a.name }}<span class="muted">（现在没看到它）</span></UiCheckbox>
        </template>
      </div>

      <div class="card pad stack">
        <strong>自动备份</strong>
        <p class="muted small">把一台设备的数据留一份在本机的一个目录里：每 20 分钟看一眼到期的备份，那台设备连得上（直连或经别的设备）就拉取并合并进去，连不上下次再看。目录是一份普通的数据目录，<span class="mono">omem --home &lt;目录&gt; serve --no-background</span> 可以打开来看。</p>
        <div v-for="b in backups" :key="b.peer" class="stack tight backup">
          <div class="row wrap">
            <strong>{{ b.peer }}</strong><span class="mono small">→ {{ b.to }}</span><span class="muted small">{{ b.at ? `每天 ${b.at}` : `每 ${b.everyHours} 小时` }}</span>
            <span v-if="b.running" class="badge warn">正在拉取</span>
            <span class="spacer" />
            <button class="btn ghost sm" :disabled="b.running" @click="runBackup(b)">现在拉一次</button>
            <button class="btn ghost sm danger" @click="dropBackup(b)">移除</button>
          </div>
          <div class="muted small">{{ b.okAt ? `上次成功 ${fmtTime(b.okAt)}：${b.summary}` : "还没有成功过" }}</div>
          <div v-if="b.problem" class="muted small">最近一次{{ b.away ? "没连上" : "出错" }}<template v-if="b.triedAt">（{{ fmtTime(b.triedAt) }}）</template>：{{ b.problem }}</div>
        </div>
        <div class="row wrap">
          <UiSelect v-model="backupForm.peer" size="sm" width="150px" placeholder="选设备…" aria-label="备份哪台设备" :options="view.peers.map((p) => ({ value: p.id, label: p.id }))" />
          <input v-model="backupForm.to" class="input sm grow mono" placeholder="备份到本机的哪个目录（不是本机自己的数据目录）" aria-label="备份目录" />
          <label class="row muted small">每<input v-model.number="backupForm.everyHours" class="input sm hours" type="number" inputmode="numeric" min="1" max="720" aria-label="隔多少小时" />小时</label>
          <label class="row muted small" title="填了就每天这个时间拉一次（到点连不上，之后连上了再补），不按间隔">或每天<input v-model="backupForm.at" class="input sm hours mono" placeholder="00:00" maxlength="5" aria-label="每天几点" /></label>
          <button class="btn sm" @click="saveBackup">设置</button>
        </div>
      </div>

      <div class="row"><strong class="grow">本机发出的配对授权</strong><button class="btn ghost sm" @click="load">刷新</button></div>
      <div v-if="!view.paired.length" class="card pad muted">还没有发出配对授权。</div>
      <div v-for="t in view.paired" :key="t.id" class="card pad row wrap">
        <span class="mono">{{ t.label }}</span>
        <span v-if="t.state === 'pending'" class="muted small">待配对 · {{ fmtTime(new Date(Date.parse(t.createdAt) + 600000).toISOString()) }} 到期</span>
        <span v-else class="muted small">{{ t.state === "paired" ? "已加密配对" : "旧令牌" }} · {{ t.lastUsedAt ? `最近使用 ${fmtTime(t.lastUsedAt)}` : fmtTime(t.createdAt) + " 生成" }}</span>
        <span class="spacer" />
        <button class="btn ghost sm danger" @click="revoke(t)">撤销</button>
      </div>
      <p class="muted small">新配对会核对双方的设备身份，即使地址以 http:// 开头，设备之间也会加密通信。长期离线后仍能自动重连。设备丢失或不再使用时，请撤销授权。</p>
    </template>
  </div>
</template>

<style scoped>
.backup {
  padding: 8px 0;
  border-top: 1px solid var(--line);
}
.hours {
  width: 64px;
  margin: 0 6px;
}
.head,
.meta {
  gap: 4px 12px;
  min-width: 0;
}
.meta {
  display: flex;
  flex-wrap: wrap;
}
.addr,
.code {
  overflow-wrap: anywhere;
  min-width: 0;
}
.code-box {
  border-top: 1px solid var(--border);
  padding-top: 8px;
}
.code {
  user-select: all;
}
.agents {
  gap: 6px;
}
</style>
