<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { del, get, put } from "../../../../api";
import { toast } from "../../../../store";
import { confirmDialog } from "../../../../lib/dialog";
import { FULL_ACCESS, MODES, defaultLabel, fullAccessNote, grantLinks, hiddenLabel, kindOptions, layerRows, sandboxBody, splitDefaults, tilde, type FullAccessMode, type SandboxMode, type SandboxSettings, type SandboxStatus } from "../../lib/security/sandbox";
import { runKindLabel, state } from "../../../../store";
import { settingsContext } from "../../../settings/lib/ctx";
import Icon from "../../../../ui/Icon.vue";
import MonoLine from "../../../../ui/MonoLine.vue";
import ProtectedCommands from "./ProtectedCommands.vue";
import SandboxConformance from "./SandboxConformance.vue";
import SandboxGrants from "./SandboxGrants.vue";
import SandboxPaths from "./SandboxPaths.vue";
import SetCard from "../../../settings/components/SetCard.vue";
import SetRow from "../../../settings/components/SetRow.vue";
import Skeleton from "../../../../ui/Skeleton.vue";
import UiSegmented from "../../../../ui/UiSegmented.vue";
import UiSelect from "../../../../ui/UiSelect.vue";

/**
 * 设置 → 安全 → 运行的沙箱 and 完全访问 (src/kernel/agent/run/own-run.ts `sandboxStatus`, own-sandbox.ts `runAccess`,
 * docs/v2/kernel/agent-accounts.md “本人的运行进沙箱”): whether the owner's runs on this machine go into a
 * sandbox (the home directory copy-on-write per identity, or read-only where this machine cannot, login files
 * hidden, other writes only to the listed places, commands
 * that need a login run by the executor outside it), which kinds of run go in, which directories are added
 * or hidden, and the one switch for turning off the backends' own sandbox and approvals.
 * Only the owner; the whole setting is saved at once (`PUT /api/security/sandbox`).
 */
const KEYS = ["agents.ownSandbox", "agents.fullAccess"];
const status = ref<SandboxStatus | null>(null);
const error = ref("");
const showState = ref(false);
const showLogins = ref(false);
const ctx = settingsContext();
const backendName = (id: string) => ctx?.profiles.value.find((p) => p.id === id)?.name ?? id;
/** Members' names for their HOME layers; the list is optional (a layer is still shown by its id). */
const names = ref<Record<string, string>>({});
const clearing = ref("");

async function load() {
  error.value = "";
  try {
    status.value = await get<SandboxStatus>("/api/security/sandbox");
  } catch (e) {
    error.value = (e as Error).message;
  }
}
onMounted(() => {
  load();
  get<{ id: string; name: string }[]>("/api/users").then((u) => { names.value = Object.fromEntries(u.map((x) => [x.id, x.name])); }).catch(() => {});
});

/** Throws away what one person's sessions changed in HOME: their next turns start from the real home directory again. */
async function clearLayer(identity: string, name: string) {
  if (!(await confirmDialog(`清空${name === "你" ? "你" : ` ${name} `}的主目录改动？`, {
    message: "沙箱里运行写进主目录的东西（工具缓存、配置、下载的文件）都会丢掉，包括正在跑的运行写的；下一轮从真实的主目录重新开始。真实主目录不受影响。",
    okText: "清空", danger: true,
  }))) return;
  clearing.value = identity;
  try {
    await del(`/api/security/sandbox/layers/${encodeURIComponent(identity)}`);
    toast("已清空", "ok");
    await load();
  } catch (e) {
    toast(`没有清空：${(e as Error).message}`, "error");
  } finally {
    clearing.value = "";
  }
}

// A second click can precede the first PUT. Show pending selections immediately,
// but always build the next request from the last server-confirmed settings.
const pending = ref<Partial<SandboxSettings>[]>([]);
const selection = computed<Partial<SandboxSettings>>(() => Object.assign({}, status.value, ...pending.value));
let writing = Promise.resolve<string | null>(null);
function send(change: Partial<SandboxSettings>) {
  pending.value.push(change);
  writing = writing.then(() => write(change)).finally(() => { pending.value.shift(); });
  return writing;
}
async function write(change: Partial<SandboxSettings>): Promise<string | null> {
  if (!status.value) return "还没读到设置";
  try {
    status.value = await put<SandboxStatus>("/api/security/sandbox", sandboxBody(status.value, change));
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}
async function save(change: Partial<SandboxSettings>, note: string) {
  const refused = await send(change);
  if (refused) toast(`没有保存：${refused}`, "error");
  else if (!pending.value.length) toast(note, "ok");
}
const listSaver = (key: "writable" | "hidden") => async (next: string[]) => {
  const refused = await send({ [key]: next });
  if (!refused) toast(key === "writable" ? "可写目录已保存" : "藏起来的目录已保存", "ok");
  return refused;
};

async function setFullAccess(v: FullAccessMode) {
  if (v === "all" && !(await confirmDialog("完全访问全部开？", {
    message: "没进沙箱的运行也会关掉后端自己的沙箱和审批，命令不受任何限制；只读的角色和访客除外。omem 工具的授权和操作规则照常检查。",
    okText: "全部开", danger: true,
  }))) return;
  await save({ fullAccess: v }, `完全访问：${FULL_ACCESS.find((f) => f.value === v)?.label}`);
}

const home = computed(() => status.value?.home || null);
const grants = computed(() => grantLinks(status.value?.fullAccessGrants));
const data = computed(() => status.value?.defaults.hidden[0] ?? null);
const split = computed(() => (status.value ? splitDefaults(status.value) : { common: [], backends: [] }));
const off = computed(() => status.value?.mode === "off");
/** The login files and browser profiles hidden from runs: the owner's own list when set, else the built-in one. */
const logins = computed(() => status.value?.loginPaths ?? status.value?.defaults.loginPaths ?? []);
const kinds = computed(() => kindOptions(runKindLabel, [...(selection.value.includeKinds ?? []), ...(selection.value.excludeKinds ?? [])], status.value?.runKinds));
const kindNames = (list: string[]) => {
  const first = list.slice(0, 3).map(k => kinds.value.find(o => o.value === k)?.label ?? k).join("、");
  return list.length > 3 ? `${first}等 ${list.length} 种` : first;
};
const note = computed(() => (status.value ? fullAccessNote(status.value) : ""));
const layers = computed(() => layerRows(status.value?.layers, names.value));
const spaceNames = computed(() => Object.fromEntries(state.spaces.map((s) => [s.id, s.name])));
</script>

<template>
  <SetCard id="set-sandbox" title="运行的沙箱" :keys="KEYS">
    <template #help>这里管本机 Agent。omem 服务本身、云端和其他设备不在内。下面两张清单只筛选你自己的任务。访客和借你登录的成员另有隔离。你的规则脚本和预查只有在选中相应任务、模式为“不能用就不启动”时才进沙箱。主目录按人隔离，默认隐藏常用登录文件和浏览器资料。受保护命令交给执行器。</template>
    <template v-if="status" #aside>
      <span class="badge" :class="status.support.ok ? 'ok' : 'warn'" :title="status.support.version ? `bubblewrap ${status.support.version}` : status.support.reason ?? ''">{{ status.support.ok ? "这台能用" : "这台用不了" }}</span>
    </template>
    <Skeleton v-if="!status && !error" :rows="3" />
    <div v-else-if="error" class="set-pad sbx-retry" role="alert"><span class="small">读不到沙箱设置：{{ error }}</span><button class="btn ghost sm" @click="load">重试</button></div>
    <template v-else-if="status">
      <p v-if="!status.support.ok" class="set-pad small warn-text">{{ status.support.reason || "这台机器不能隔离运行" }}。{{ status.mode === "require" ? "需要沙箱的本机任务不会启动。" : "设置会保留，这台机器上暂时用不了沙箱。" }}</p>
      <SetRow label="进沙箱" :hint="MODES.find((m) => m.value === status!.mode)?.hint">
        <UiSegmented :model-value="status.mode" size="sm" aria-label="本人的运行进不进沙箱" :options="MODES.map((m) => ({ value: m.value, label: m.label, title: m.hint }))" @change="(v) => save({ mode: v as SandboxMode }, `沙箱：${MODES.find((m) => m.value === v)?.label}`)" />
      </SetRow>
      <SetRow label="只让这些运行进" hint="留空时，你在本机的 Agent 任务只按下方的排除清单筛选" block :off="off">
        <UiSelect :model-value="selection.includeKinds ?? []" multiple size="sm" width="100%" aria-label="只让这些运行进沙箱" placeholder="全部" :options="kinds" @change="(v) => save({ includeKinds: v as string[] }, (v as string[]).length ? `只让这些进：${kindNames(v as string[])}` : '已清空，按下方的排除清单执行')" />
      </SetRow>
      <SetRow label="这些不进" hint="选中的类型照常在沙箱外运行，两边都选时以这里为准" block :off="off">
        <UiSelect :model-value="selection.excludeKinds ?? []" multiple size="sm" width="100%" aria-label="这些运行不进沙箱" placeholder="没有" :options="kinds" @change="(v) => save({ excludeKinds: v as string[] }, (v as string[]).length ? `这些不进：${kindNames(v as string[])}` : '不再排除哪一类')" />
      </SetRow>
      <SetRow label="主目录的改动" :hint="status.overlay?.ok === false ? '这台机器做不了写时复制，主目录在沙箱里只读' : '每个会话、交办或事项各留一份，各轮接着用；会话删掉或七天没用过就清掉'" block :off="off">
        <p v-if="status.overlay?.ok === false" class="small warn-text">{{ status.overlay.reason }}</p>
        <ul v-else-if="layers.length" class="sbx-list" aria-label="主目录的改动">
          <li v-for="l in layers" :key="l.identity" class="sbx-line sbx-layer">
            <span class="sbx-named">{{ l.name }}</span>
            <span class="sbx-aside">{{ l.sessions }} · {{ l.size }}</span>
            <button type="button" class="btn ghost sm" :disabled="clearing === l.identity" @click="clearLayer(l.identity, l.name)">{{ clearing === l.identity ? "清空中…" : "清空" }}</button>
          </li>
        </ul>
        <span v-else class="small muted">还没有运行在沙箱里改过主目录。</span>
      </SetRow>
      <SetRow label="默认可写" hint="进了沙箱的运行只能写这些地方，主目录之外别处都只读" block :off="off">
        <ul class="sbx-list" aria-label="默认可写">
          <li v-for="p in split.common" :key="p" class="sbx-line">
            <template v-if="defaultLabel(p, data, home).path">
              <span class="sbx-named">{{ defaultLabel(p, data, home).text }}</span>
              <span class="sbx-aside" :title="p">{{ defaultLabel(p, data, home).path }}</span>
            </template>
            <MonoLine v-else :text="defaultLabel(p, data, home).text" />
          </li>
        </ul>
        <div v-if="split.backends.length" class="sbx-fold">
          <button type="button" class="lnk small" :aria-expanded="showState" aria-controls="sbx-state" @click="showState = !showState">
            <Icon :name="showState ? 'down' : 'right'" :size="13" />各后端的状态目录（{{ split.backends.length }} 个后端）
          </button>
          <div v-if="showState" id="sbx-state" class="sbx-state">
            <div v-for="b in split.backends" :key="b.id" class="sbx-backend">
              <span class="sbx-bname">{{ backendName(b.id) }}</span>
              <MonoLine v-for="p in b.state" :key="p" :text="tilde(p, home)" />
            </div>
          </div>
        </div>
      </SetRow>
      <SetRow label="默认藏起来" hint="沙箱里看到的是空目录；这一轮要用的部分会单独挂回去" block :off="off">
        <ul class="sbx-list" aria-label="默认藏起来">
          <li v-for="p in status.defaults.hidden" :key="p" class="sbx-line">
            <span class="sbx-named">{{ hiddenLabel(p, data) }}</span>
            <span class="sbx-aside mono" :title="p">{{ tilde(p, home) }}</span>
          </li>
        </ul>
        <div v-if="logins.length" class="sbx-fold">
          <button type="button" class="lnk small" :aria-expanded="showLogins" aria-controls="sbx-logins" @click="showLogins = !showLogins">
            <Icon :name="showLogins ? 'down' : 'right'" :size="13" />常用登录文件和浏览器资料（{{ logins.length }} 处{{ status.loginPaths ? "，按你配置的清单" : "" }}）
          </button>
          <div v-if="showLogins" id="sbx-logins" class="sbx-state">
            <MonoLine v-for="p in logins" :key="p" :text="tilde(p, home)" />
          </div>
        </div>
      </SetRow>
      <SetRow label="你登记的命令" hint="凭据插件没有声明的命令行工具：沙箱里遮住它的登录目录，调用经执行器用你的登录跑。新起的运行才生效" block :off="off">
        <ProtectedCommands />
      </SetRow>
      <SetRow label="你加的可写目录" hint="只让你自己的普通任务写回这些目录，例如构建输出或工具缓存。给成员的目录请单独授权。登录目录不用加" block :off="off">
        <SandboxPaths :items="status.writable" :home="home" label="你加的可写目录" placeholder="~/build-cache" :save="listSaver('writable')" />
      </SetRow>
      <SetRow label="要藏起来的目录" hint="你主目录里不想让运行读到的，比如 ~/.ssh" block :off="off">
        <SandboxPaths :items="status.hidden" :home="home" label="要藏起来的目录" placeholder="~/private" :save="listSaver('hidden')" />
      </SetRow>
      <SetRow id="set-sandbox-grants" label="挂载授权" hint="运行被挡在某个目录外时，你在卡片上同意开放的目录；从下一轮运行起挂进对应的沙箱，撤销后下一轮起不再挂" block :off="off">
        <SandboxGrants :home="home" :users="names" :spaces="spaceNames" />
      </SetRow>
      <SetRow id="set-sandbox-conformance" label="兼容矩阵" hint="omem 在真实的挂载计划里跑一组固定检查；升级、换后端版本或改沙箱设置后会自己重跑，没通过的会通知你" block>
        <SandboxConformance :report="status.conformance ?? null" @update="(r) => (status!.conformance = r)" />
      </SetRow>
    </template>
  </SetCard>

  <SetCard v-if="status" id="set-full-access" title="完全访问" :keys="KEYS">
    <template #help>完全访问让后端关掉它自己的沙箱和审批，命令直接跑。omem 工具的授权和操作规则不受影响。</template>
    <SetRow label="哪些运行开" :hint="FULL_ACCESS.find((f) => f.value === status!.fullAccess)?.hint">
      <UiSegmented :model-value="status.fullAccess" size="sm" aria-label="完全访问" :options="FULL_ACCESS.map((f) => ({ value: f.value, label: f.label, title: f.hint }))" @change="(v) => setFullAccess(v as FullAccessMode)" />
    </SetRow>
    <p v-if="note" class="set-pad small muted">{{ note }}</p>
    <p v-if="status.warning" class="set-pad small warn-text">{{ status.warning }}</p>
    <SetRow v-if="status.fullAccess === 'per-role' && status.fullAccessGrants" label="单独开着的" block>
      <ul v-if="grants.length" class="sbx-list" aria-label="单独开着完全访问的">
        <li v-for="g in grants" :key="`${g.kind}:${g.id}`" class="sbx-line">
          <span class="sbx-named">{{ g.kind }}</span>
          <RouterLink :to="g.to" class="sbx-aside sbx-grant" :class="{ mono: g.kind === '内置角色' }" :title="g.title">{{ g.name }}</RouterLink>
        </li>
      </ul>
      <span v-else class="small muted">现在没有单独开着完全访问的内置角色、Agent 档案或规则。</span>
    </SetRow>
    <div class="set-link">
      <span>访客的完全访问另在</span>
      <RouterLink to="/settings?card=guests">访客</RouterLink>
      <span>里设。</span>
    </div>
  </SetCard>
</template>
