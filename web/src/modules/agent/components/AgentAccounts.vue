<script setup lang="ts">
import { useRoute } from "vue-router";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { del, get, post, put } from "../../../api";
import { fmtTime, state, toast } from "../../../store";
import { confirmDialog, promptDialog } from "../../../lib/dialog";
import { credAnchor, suppliedBy, type Credential } from "../lib/security/credentials";
import CredentialList from "./security/CredentialList.vue";
import { stateLabel } from "../lib/security/credentials";
import { useSourceModels, useSources } from "../lib/member-sources";
import { findSource, runtimeNames, runtimes } from "../lib/member-source-options";
import Markdown from "../../../ui/Markdown.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import QuotaLoad from "./QuotaLoad.vue";
import type { QuotaView } from "../lib/quota-load";

/**
 * 我的 AI 账号 (docs/v2/kernel/agent-accounts.md): the backends a person can log in to with their own
 * account; their runs on them then use it. Each backend lists its own login and the login methods
 * plugins bring for it. Shown only where the machine can start the sandbox. Above them, the
 * credentials (components/CredentialList): a backend one of them supplies says so and is logged in
 * and out there, not here.
 */
type Policy = "owner" | "own" | "own-or-other";
type Quota = QuotaView & { readAt: string };
type Method = { id: string; label: string; plugin?: string };
type Backend = {
  id: string;
  name: string;
  policy: Policy;
  login: boolean;
  token: boolean;
  methods: Method[];
  state: "none" | "logged-in" | "expired" | "logging-in";
  method?: string;
  methodLabel?: string;
  user?: string;
  checkedAt?: string;
  expiresAt?: string;
  error?: string;
  /** The last check failed with a link to open first (e.g. verifying the account). */
  verifyUrl?: string;
  url?: string;
  code?: string;
  /** The login waits for the code the authorization page shows (Claude Code). */
  input?: boolean;
  qr?: string;
  quota?: Quota | null;
};
type AiSettings = { profile?: string; model?: string; guidance?: string };
type Mine = { supported: boolean; reason?: string; owner: boolean; backends: Backend[]; ai?: AiSettings; profiles?: { id: string; name: string; pluginBackend?: { memberModelSource?: string } }[] };

const mine = ref<Mine | null>(null);
const ai = ref<AiSettings | null>(null);
let accountLoad = 0;
const { sources: memberSources, loadSources } = useSources(true);
const selectedSource = computed(() => findSource(memberSources.value, ai.value?.profile) || mine.value?.profiles?.find(p => p.id === ai.value?.profile)?.pluginBackend?.memberModelSource);
const profileGone = computed(() => !!ai.value?.profile && !mine.value?.profiles?.some(p => p.id === ai.value?.profile));
const accountProfileOptions = computed(() => [{ value: "", label: "按任务选型" }, ...(profileGone.value ? [{ value: ai.value!.profile!, label: "已保存的后端（当前不可用）", disabled: true }] : []), ...(mine.value?.profiles ?? []).map(p => ({ value: p.id, label: p.name }))]);
const { list: memberModels, message: memberModelMessage, needsCredential, phase: cataloguePhase, binding: memberBinding, options: memberChoices, refresh: refreshMemberModels } = useSourceModels(() => ai.value?.profile);
const selectedModelValid = computed(() => memberModels.value.some(m => m.id === ai.value?.model));
const accountModelOptions = computed(() => memberChoices(ai.value?.model, "请选择方案和模型").map(o => o.value ? o : { ...o, disabled: true }));
const savingAi = ref(false);
const busy = ref<string | null>(null);
/** The login method picked per backend (the one that logged them in, else the first). */
const picked = ref<Record<string, string>>({});
let timer: ReturnType<typeof setTimeout> | undefined;

async function load() {
  const n = ++accountLoad;
  try {
    const view = await get<Mine>("/api/me/agent-accounts");
    if (n !== accountLoad) return;
    mine.value = view;
    if (!ai.value && mine.value.ai) ai.value = { ...mine.value.ai };
  } catch {
    if (n !== accountLoad) return;
    mine.value = null;
  }
  for (const b of mine.value?.backends ?? []) if (!picked.value[b.id] || !b.methods.some((m) => m.id === picked.value[b.id])) picked.value[b.id] = b.methods.find((m) => m.id === b.method)?.id ?? b.methods[0]?.id ?? "";
  clearTimeout(timer);
  // A login in progress ends on the provider's page: look again until it does.
  if (mine.value?.backends.some((b) => b.state === "logging-in")) timer = setTimeout(load, 3000);
}
watch(() => state.me?.id, id => {
  accountLoad++; clearTimeout(timer); mine.value = null; ai.value = null;
  creds.value = []; picked.value = {}; savingAi.value = false;
  if (id) void load();
}, { immediate: false, flush: "sync" });
onMounted(load);
onBeforeUnmount(() => { accountLoad++; clearTimeout(timer); });

async function saveAi() {
  if (!ai.value || profileGone.value || (selectedSource.value && !selectedModelValid.value)) return;
  savingAi.value = true;
  try {
    const { profile = "", model = "", guidance = "" } = ai.value;
    const member = state.me?.id;
    const saved = await put<AiSettings>("/api/me/agent-accounts/settings", {
      profile, model, guidance, ...(profile !== (mine.value?.ai?.profile ?? "") || model !== (mine.value?.ai?.model ?? "") ? { effort: "" } : {}),
    });
    if (member !== state.me?.id) return;
    ai.value = saved;
    if (mine.value) mine.value.ai = { ...saved };
    toast("已保存个人 AI 设置", "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  } finally { savingAi.value = false; }
}

const STATE: Record<Backend["state"], string> = { none: "没登录", "logged-in": "已登录", expired: "登录过期", "logging-in": "登录中" };
const POLICY: Record<Policy, string> = { owner: "允许借用 omem 主人的登录", own: "只能用自己的登录", "own-or-other": "没有自己的登录时可换后端" };

async function act(b: Backend, what: string, fn: () => Promise<unknown>) {
  busy.value = `${b.id}:${what}`;
  try {
    await fn();
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = null;
    await load();
  }
}
const login = (b: Backend) =>
  act(b, "login", async () => {
    const method = picked.value[b.id] || "native";
    const r = await post<{ url?: string; code?: string; done?: boolean }>(`/api/me/agent-accounts/${b.id}/login`, { method });
    if (r.url) window.open(r.url, "_blank", "noopener,noreferrer");
    else if (r.done) toast(`${b.name} 已登录`, "ok");
  });
const pasteToken = (b: Backend) =>
  act(b, "token", async () => {
    const token = await promptDialog(`粘贴 ${b.name} 的令牌`, { message: "在你自己的电脑上生成一个长期令牌（Claude Code 是 claude setup-token），粘贴到这里。令牌只存在运行 omem 的这台机器的密钥库里，不进配置文件，也不会显示出来。", placeholder: "令牌", okText: "保存" });
    if (!token?.trim()) return;
    const r = await post<{ state: string }>(`/api/me/agent-accounts/${b.id}/token`, { token: token.trim() });
    toast(r.state === "logged-in" ? `${b.name} 已登录` : `令牌已保存，但 ${b.name} 说还没登录`, r.state === "logged-in" ? "ok" : "error");
  });
/** The code the authorization page showed, written to the waiting login (one per backend). */
const pasted = ref<Record<string, string>>({});
const sendCode = (b: Backend) =>
  act(b, "input", async () => {
    const text = (pasted.value[b.id] ?? "").trim();
    if (!text) return;
    await post(`/api/me/agent-accounts/${b.id}/login/input`, { text });
    pasted.value = { ...pasted.value, [b.id]: "" };
    toast("已提交授权码，等它确认", "ok");
  });
const check = (b: Backend) => act(b, "check", () => post(`/api/me/agent-accounts/${b.id}/check`));
const readQuota = (b: Backend) => act(b, "quota", () => post(`/api/me/agent-accounts/${b.id}/quota`));
/** The server's answer when a credential supplies the backend after all (409): shown under it as it came. */
const conflict = ref<Record<string, string>>({});
const logout = async (b: Backend) => {
  const after = b.policy === "own" ? "用不了这个后端，直到你重新登录" : b.policy === "own-or-other" ? "换别的后端" : "借用 omem 主人的登录";
  if (!(await confirmDialog(`退出 ${b.name}`, { message: `退出后删除你在这台机器上的 ${b.name} 登录和它的文件（会话记录、设置）。之后你的运行${after}。`, okText: "退出并删除", danger: true }))) return;
  busy.value = `${b.id}:logout`;
  try {
    await del(`/api/me/agent-accounts/${b.id}`);
    delete conflict.value[b.id];
  } catch (e) {
    if ((e as { status?: number }).status === 409) conflict.value = { ...conflict.value, [b.id]: (e as Error).message };
    else toast((e as Error).message, "error");
  } finally {
    busy.value = null;
    await Promise.all([load(), credList.value?.reload()]);
  }
};
const copy = (text: string) => navigator.clipboard?.writeText(text).then(() => toast("已复制", "ok"), () => {});
const canLogin = (b: Backend) => b.methods.length > 0;

// ---- the credentials above (components/CredentialList) ------------------------------------------
const creds = ref<Credential[]>([]);
const credList = ref<InstanceType<typeof CredentialList> | null>(null);
const route = useRoute();
// Navigate to the existing row without initiating authorization on behalf of the reader.
watch(() => typeof route.query.credential === "string" && creds.value.some(c => c.kind === route.query.credential) ? route.query.credential : null, kind => { if (kind) reveal(kind); });
const names = computed(() => Object.fromEntries((mine.value?.backends ?? []).map((b) => [b.id, b.name])));
/** The credential that logs this backend in and out (lib/credentials.ts `suppliedBy`). */
const source = (b: Backend) => suppliedBy(b, creds.value);
/** To the credential's row above, focused, so the keyboard lands there too. */
function reveal(kind: string) {
  void nextTick(() => {
    const el = document.getElementById(credAnchor(kind));
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.focus({ preventScroll: true });
    el.classList.add("flash");
    window.setTimeout(() => el.classList.remove("flash"), 1600);
  });
}
</script>

<template>
  <CredentialList :key="state.me?.id" ref="credList" :backend-names="names" @loaded="(l) => (creds = l)" @changed="() => { void load(); void loadSources(true); }" />
  <div v-for="s in memberSources" :key="s.id" class="card pad stack">
    <strong>{{ s.name }}</strong>
    <span class="muted small">{{ !s.enabled ? "来源未启用" : runtimes.filter(r => s.runtimes[r].enabled).map(r => runtimeNames[r]).join(" · ") || "暂无可用运行方式" }}。仅使用你自己的凭据。</span>
    <button v-if="creds.some(c => c.kind === s.credentialKind)" class="btn ghost sm" @click="reveal(s.credentialKind)">管理我的凭据（{{ stateLabel(creds.find(c => c.kind === s.credentialKind)!) }}）</button>
    <span v-else class="muted small">此凭据暂不可用</span>
  </div>
  <!-- The account page puts the connected apps between the credentials and the AI accounts. -->
  <slot name="apps" />
  <template v-if="mine?.supported">
    <h2 class="section-title">我的 AI 账号</h2>
    <p v-if="mine.owner" class="muted small">普通后端用运行 omem 的这台机器上已有的登录，不用在这里登录。成员没登录时借不借用你的，在 <router-link to="/settings?card=agent-accounts">设置 → 成员 → 成员的 AI 账号</router-link> 里按后端设。</p>
    <template v-else>
      <p class="muted small">普通后端中，允许借用的会在 omem 主人的额度充足时优先使用他的登录。额度紧张时用你的登录。如果需要授权，飞书机器人会发登录卡片，授权后继续原来的运行。</p>
      <div class="list">
        <div v-for="b in mine.backends.filter(b => !findSource(memberSources, b.id))" :key="b.id" class="card pad stack acct">
          <div class="row wrap head">
            <strong>{{ b.name }}</strong>
            <span class="badge" :class="{ accent: b.state === 'logged-in', danger: b.state === 'expired', warn: b.state === 'logging-in' }">{{ STATE[b.state] }}</span>
            <span v-if="b.user" class="muted small ellipsis" :title="b.user">{{ b.user }}</span>
            <span v-if="source(b)" class="badge">由 {{ source(b)!.name }} 供给</span>
            <span class="spacer" />
            <template v-if="source(b)">
              <button v-if="b.state !== 'none'" class="btn ghost sm" :disabled="!!busy" @click="check(b)">{{ busy === `${b.id}:check` ? "检查中…" : "检查" }}</button>
              <button class="btn ghost sm" @click="reveal(source(b)!.kind)">去凭据里管理</button>
            </template>
            <template v-else-if="b.state !== 'logging-in'">
              <UiSelect v-if="b.methods.length > 1" :model-value="picked[b.id] ?? ''" size="sm" width="180px" :aria-label="`${b.name} 的登录方式`" :options="b.methods.map((m) => ({ value: m.id, label: m.label }))" @change="(v) => (picked[b.id] = v)" />
              <button v-if="canLogin(b)" class="btn sm" :class="{ primary: b.state !== 'logged-in' }" :disabled="!!busy" @click="login(b)">{{ busy === `${b.id}:login` ? "正在启动…" : b.state === "logged-in" ? "重新登录" : "登录" }}</button>
              <button v-if="b.token" class="btn sm" :class="{ primary: !canLogin(b) && b.state !== 'logged-in' }" :disabled="!!busy" @click="pasteToken(b)">粘贴令牌</button>
              <button v-if="b.state !== 'none' || b.verifyUrl" class="btn ghost sm" :disabled="!!busy" @click="check(b)">{{ busy === `${b.id}:check` ? "检查中…" : "检查" }}</button>
              <button v-if="b.state !== 'none'" class="btn ghost sm danger" :disabled="!!busy" @click="logout(b)">退出</button>
            </template>
            <button v-else class="btn ghost sm danger" :disabled="!!busy" @click="logout(b)">取消</button>
          </div>
          <div v-if="b.state === 'logging-in' && b.url" class="stack tight login">
            <span class="small">在打开的页面里完成登录{{ b.code ? "，验证码是" : "" }}<strong v-if="b.code" class="mono code">{{ b.code }}</strong>。{{ b.input ? "页面最后会给出一段授权码，粘贴到下面提交。" : "" }}完成后这里会自动变成“已登录”。</span>
            <span class="row wrap tight-row">
              <a :href="b.url" target="_blank" rel="noopener noreferrer" class="mono small ellipsis link" :title="b.url">{{ b.url }}</a>
              <button class="btn ghost sm" @click="copy(b.url!)">复制链接</button>
              <button v-if="b.code" class="btn ghost sm" @click="copy(b.code!)">复制验证码</button>
            </span>
            <form v-if="b.input" class="row wrap tight-row" @submit.prevent="sendCode(b)">
              <input v-model="pasted[b.id]" class="input sm mono grow" maxlength="4000" autocomplete="off" spellcheck="false" placeholder="授权页给出的授权码" :aria-label="`${b.name} 的授权码`" />
              <button class="btn sm primary" type="submit" :disabled="!!busy || !(pasted[b.id] ?? '').trim()">{{ busy === `${b.id}:input` ? "提交中…" : "提交" }}</button>
            </form>
          </div>
          <div v-if="b.state === 'logging-in' && b.qr" class="stack tight login">
            <span class="small">扫描官方二维码，完成后这里会显示“已登录”。</span>
            <img :src="b.qr" :alt="`${b.name} 的授权二维码`" width="180" height="180" />
          </div>
          <div v-if="b.state === 'logged-in' && b.quota" class="row wrap quota small">
            <span class="muted">{{ b.quota.loadOnly ? "不报额度" : `额度${b.quota.plan ? `（${b.quota.plan}）` : ""}` }}</span>
            <span v-for="w in b.quota.windows" :key="w.name" class="badge" :class="{ warn: w.used >= 80 }">{{ w.name }} 已用 {{ w.used }}%{{ w.resetsIn ? ` · ${w.resetsIn}后重置` : "" }}</span>
            <span v-if="!b.quota.windows.length && b.quota.error" class="muted ellipsis" :title="b.quota.error">读不到：{{ b.quota.error }}</span>
            <span class="spacer" />
            <button class="btn ghost sm" :disabled="!!busy" @click="readQuota(b)">{{ busy === `${b.id}:quota` ? "读取中…" : "重新读取" }}</button>
          </div>
          <QuotaLoad v-if="b.state === 'logged-in' && b.quota" :quota="b.quota" />
          <span class="muted small">{{ POLICY[b.policy] }}{{ b.methodLabel && b.state !== "none" && !source(b) ? ` · 用${b.methodLabel}登录` : "" }}{{ b.expiresAt && b.state === "logged-in" ? ` · ${fmtTime(b.expiresAt)} 到期，到期前自动续` : "" }}{{ b.checkedAt ? ` · 上次检查 ${fmtTime(b.checkedAt)}` : "" }}</span>
          <div v-if="b.verifyUrl && b.state !== 'logging-in'" class="stack tight login" role="alert">
            <span class="small"><strong>还要你打开一个链接处理。</strong>登录检查没通过，{{ b.name }} 给了这个链接（常见的是账号提供方要求先验证账号）。用登录时的同一个账号打开，处理完点“检查”。</span>
            <span v-if="b.error" class="small muted err">它说：{{ b.error }}</span>
            <span class="row wrap tight-row">
              <a :href="b.verifyUrl" target="_blank" rel="noopener noreferrer" class="mono small ellipsis link" :title="b.verifyUrl">{{ b.verifyUrl }}</a>
              <button class="btn ghost sm" @click="copy(b.verifyUrl!)">复制链接</button>
            </span>
          </div>
          <span v-else-if="b.error && b.state !== 'logging-in'" class="small warn-text err">{{ b.error }}</span>
          <div v-if="conflict[b.id]" class="conflict" role="alert">
            <Markdown :source="conflict[b.id]" compact breaks :linkify="false" />
            <button class="btn ghost sm" @click="delete conflict[b.id]">知道了</button>
          </div>
        </div>
      </div>
    </template>
  </template>
  <template v-if="ai && mine?.profiles">
    <h2 class="section-title">个人 AI 设置</h2>
    <form class="card pad stack" @submit.prevent="saveAi">
      <label class="stack tight">
        默认后端
        <UiSelect :model-value="ai.profile ?? ''" aria-label="默认后端" :options="accountProfileOptions" @change="(profile) => { if (ai) { ai.profile = profile; ai.model = ''; } }" />
      </label>
      <div class="stack tight">
        默认模型
        <span v-if="profileGone" class="muted small" role="status">已保存的后端当前不可用。不会自动换用其他后端或方案。</span>
        <template v-else-if="selectedSource">
          <UiSelect :model-value="ai.model ?? ''" :options="accountModelOptions" :disabled="!memberModels.length" aria-label="模型" @change="v => { if (ai) ai.model = v; }" />
          <span v-if="memberModelMessage || !memberBinding" class="small muted" role="status">{{ memberModelMessage || "模型来源暂不可用" }}</span>
          <div class="row wrap">
            <button v-if="memberBinding && needsCredential && creds.some(c => c.kind === memberBinding?.source.credentialKind)" type="button" class="btn ghost sm" @click="reveal(memberBinding.source.credentialKind)">去我的凭据连接</button>
            <button v-if="memberBinding?.source.enabled && memberBinding.source.runtimes[memberBinding.runtime].enabled" type="button" class="btn ghost sm" :disabled="cataloguePhase === 'loading'" @click="refreshMemberModels">刷新我的模型</button>
          </div>
        </template>
        <input v-else v-model="ai.model" class="input" maxlength="200" placeholder="留空时用后端默认模型" spellcheck="false" />
      </div>
      <label class="stack tight">
        选型偏好
        <textarea v-model="ai.guidance" class="textarea" maxlength="2000" rows="3" placeholder="例如，整理讨论记录时优先用响应快的模型" />
      </label>
      <p class="muted small">指定后端或模型后会优先使用该选择。启用任务选型时，偏好会和 omem 主人的说明一起交给决策模型。</p>
      <div><button class="btn primary" :disabled="savingAi || profileGone || (!!selectedSource && !selectedModelValid)">{{ savingAi ? "正在保存…" : "保存设置" }}</button></div>
    </form>
  </template>
</template>

<style scoped>
.list {
  display: grid;
  gap: 8px;
}
.acct {
  gap: 6px;
  min-width: 0;
}
.head {
  gap: 8px;
  min-width: 0;
}
.tight {
  gap: 4px;
}
.tight-row {
  gap: 6px;
  min-width: 0;
}
.login {
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--warn-soft);
  min-width: 0;
}
.code {
  margin-left: 6px;
  letter-spacing: 0.08em;
}
.link {
  max-width: 100%;
  min-width: 0;
  flex: 1 1 200px;
}
.quota {
  gap: 6px;
  min-width: 0;
}
.err {
  overflow-wrap: anywhere;
}
.conflict {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: start;
  gap: 8px;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  background: var(--warn-soft);
  min-width: 0;
  overflow-wrap: anywhere;
}
</style>
