<script setup lang="ts">
import PluginPack from "./PluginPack.vue";
import PluginLoans from "./PluginLoans.vue";
import PluginSettings from "./PluginSettings.vue";
import LearnedTroubles from "../../improve/components/LearnedTroubles.vue";
import { useRoute } from "vue-router";
import HelpText from "../../../ui/HelpText.vue";
import { nextTick, onMounted, ref, watch } from "vue";
import { del, get, post, put } from "../../../api";
import { PLUGIN_ICONS } from "../../../lib/icons";
import { confirmDialog } from "../../../lib/dialog";
import { state, toast } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import MonoLine from "../../../ui/MonoLine.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import PluginTelemetry from "./PluginTelemetry.vue";
import PluginMaterial from "./PluginMaterial.vue";
import {
  type Service, type Plugin, permissionNotes, permissionLines, ANSWER_KIND, answerStatus, telemetryReadonly, setTelemetry, summary,
  hasDetail, sourceTag, SLOT_WORDS, RUN_MODE,
} from "../lib/plugin-details";
import { usePluginHooks } from "../lib/plugin-hooks";
import { usePluginInstall } from "../lib/plugin-install";

const route = useRoute();
const editing = ref<Plugin | null>(null);
const loans = ref<Plugin | null>(null);
const plugins = ref<Plugin[] | null>(null);
const services = ref<Record<string, Service[]>>({});
const {
  open, freshHook, deliveries, allDeliveries, openLog, needs, hookKey, hookName, hookUrl, loopback, hookHeader,
  when, secretState, deliveryStatus, deliveryNote, refusedWhy, loadDeliveries, copy, makeSecret, revokeSecret,
  setOpen,
} = usePluginHooks(load);
const picking = ref<string | null>(null);
const source = ref("");
const busy = ref(false);

const { warned, install, update, unlink, remove, setEnabled } = usePluginInstall(source, busy, load);

async function load() {
  plugins.value = await get<Plugin[]>("/api/plugins");
  for (const p of plugins.value) if (p.services.length) services.value[p.id] = await get<Service[]>(`/api/plugins/${p.id}/services`);
}

// ------------------------------------------------------------------ trust

/**
 * isolated: its own process that can read only its directory (no secrets, no programs), asking omem for
 * everything else; inprocess: inside omem with omem's rights, needed for content blocks and new connectors.
 */
async function trust(p: Plugin, mode: "isolated" | "inprocess" = "isolated") {
  const backends = p.backends?.length ? `带来 AI 后端，信任后才能选，启动时运行：\n${p.backends.map((b) => `${b.name}：${[b.command, ...b.args].join(" ")}`).join("\n")}` : "";
  const what = [...permissionLines(p), backends, p.installed ? `来源：${p.installed.source}` : "", `目录：${p.dir}`].filter(Boolean).join("\n");
  const how =
    mode === "isolated"
      ? "它的代码在单独的进程里运行：只能读它自己的目录、写它自己的数据目录，读不到 omem 的密钥和你的其他文件，也不能启动别的程序（信任后单独加入的命令 MCP 除外）；读平台、存材料都经过 omem，按调用它的人的权限。"
      : "它的代码在 omem 的进程里运行，能读写你能读写的所有文件、用 omem 的全部权限。只对你自己写的或逐行看过的插件这样做；内容块、新的连接器、鉴权方式和聊天渠道只能这样运行。";
  const ok = await confirmDialog(`信任插件“${p.name}”？`, {
    message: `${how}${p.linked && !p.permissions.credential ? "它是链接的开发目录，信任按这个目录记：之后改代码不用再确认，改了会自动重新加载。" : p.linked ? "它是链接的开发目录，又给成员登记凭据：代码每改一次都要在这里重新确认。" : "代码以后有改动，要在这里重新确认。"}\n\n${what}`,
    okText: mode === "isolated" ? "隔离运行" : "在 omem 里运行",
    danger: mode === "inprocess",
  });
  if (!ok) return;
  try {
    await post(`/api/plugins/${p.id}/trust`, { mode });
    toast(`已信任 ${p.name}`, "ok");
    await load();
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
/** Trust for good: later code, declaration and grant changes of this plugin load without asking again. */
async function setPermanent(p: Plugin, permanent: boolean) {
  if (permanent && !(await confirmDialog(`永久信任“${p.name}”？`, {
    message: `以后它的代码、声明和权限怎么更新，都直接按现在的方式（${p.runMode === "inprocess" ? "在 omem 里" : "隔离"}）运行，不再请你确认。只对你自己维护的插件这样做；随时可以在这里关掉。`,
    okText: "永久信任",
  }))) return;
  try {
    await post(`/api/plugins/${p.id}/trust`, { mode: p.runMode ?? "isolated", permanent });
    toast(permanent ? `${p.name} 以后更新不再确认` : `${p.name} 以后代码改了要重新确认`, "ok");
    await load();
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
async function untrust(p: Plugin) {
  if (!(await confirmDialog(`撤销对“${p.name}”的信任？`, { message: "它的工具马上不可用，服务会停止；档案、技能和页面还在。", okText: "撤销" }))) return;
  await del(`/api/plugins/${p.id}/trust`);
  toast(`已撤销 ${p.name}`, "ok");
  await load();
}
async function service(p: Plugin, name: string, action: "start" | "stop") {
  try {
    await post(`/api/plugins/${p.id}/services/${name}/${action}`);
  } catch (e) {
    toast((e as Error).message, "error");
  }
  services.value[p.id] = await get<Service[]>(`/api/plugins/${p.id}/services`);
}

/** The nav icon (empty: back to the plugin's own). */
async function setIcon(p: Plugin, icon: string) {
  try {
    const next = await put<Plugin>(`/api/plugins/${p.id}/icon`, { icon });
    Object.assign(p, { icon: next.icon, iconChosen: next.iconChosen });
    picking.value = null;
    state.pluginsChanged++;
  } catch (e) {
    toast((e as Error).message, "error");
  }
}

/** `?plugin=<id>` (links from elsewhere): scroll to that card with its 详情 open. */
async function locate() {
  const id = route.query.plugin;
  const p = typeof id === "string" ? plugins.value?.find((x) => x.id === id) : null;
  if (!p) return;
  setOpen(p, true);
  await nextTick();
  document.getElementById(`plugin-${p.id}`)?.scrollIntoView({ block: "start" });
}
watch(() => route.query.plugin, locate);
onMounted(() => void load().then(locate).catch((e) => toast((e as Error).message, "error")));
</script>

<template>
  <div class="stack">
    <HelpText lead>
      插件给 omem 加上页面、档案、技能、工具和外部平台的连接；带代码的要你看过它能做什么、确认后才运行。
      <a class="lnk" href="https://lejunyang.github.io/omem/features/plugin-dev" target="_blank" rel="noopener">怎么写插件</a>
    </HelpText>
    <div class="card pad stack">
      <strong>安装插件</strong>
      <div class="row wrap">
        <input v-model="source" class="input grow" placeholder="本地目录、npm:包名@版本 或 github:owner/repo#tag" aria-label="插件来源" @keydown.enter="install" />
        <button class="btn sm primary" :disabled="busy || !source.trim()" @click="install">{{ busy ? "安装中…" : "安装" }}</button>
      </div>
      <p class="muted small">不运行包里的安装脚本；GitHub 来源要写 tag 或提交，分支会在信任之后变。</p>
      <div v-if="warned" class="stack" role="status"><strong>{{ warned.id }} 装好了，有几处要留意</strong><p v-for="w in warned.warnings" :key="w" class="hint">{{ w }}</p></div>
    </div>
    <PluginPack />
    <PluginLoans v-if="loans" :key="loans.id" :plugin="loans.id" :title="loans.name" @close="loans = null" @saved="load" />
    <PluginSettings v-if="editing" :key="editing.id" :plugin="editing.id" :title="editing.name" @close="editing = null" @saved="load" />
    <Skeleton v-if="!plugins" variant="text" :rows="4" />
    <p v-else-if="!plugins.length" class="muted">还没有插件。</p>
    <article v-for="p in plugins ?? []" :key="p.id" :id="`plugin-${p.id}`" class="card pad plugin" :class="{ off: !p.enabled }">
      <div class="p-head">
        <button
          v-if="p.page"
          class="btn ghost sm icon p-icon"
          :title="`换菜单图标（${p.page.title}）`"
          :aria-label="`换菜单图标（${p.page.title}）`"
          :aria-expanded="picking === p.id"
          @click="picking = picking === p.id ? null : p.id"
        >
          <Icon :name="p.icon" :size="17" />
        </button>
        <span v-else class="p-icon plain" aria-hidden="true"><Icon :name="p.icon" :size="17" /></span>
        <div class="p-title">
          <div class="p-name">
            <strong>{{ p.name }}</strong>
            <span class="badge p-source" :class="sourceTag(p).tone" :title="sourceTag(p).title">{{ sourceTag(p).text }}</span>
          </div>
          <p v-if="p.description" class="p-desc">{{ p.description }}</p>
        </div>
        <div class="p-ctl">
          <button v-if="p.loanRules !== undefined && (p.permissions.credential || p.permissions.tools.some(t => !t.write) || p.loanRules)" class="btn ghost sm" @click="loans = p">借用权限{{ p.loanRules ? " · " + p.loanRules : "" }}</button>
          <button v-if="p.settings" class="btn ghost sm" @click="editing = p">设置</button>
          <UiCheckbox :model-value="p.enabled" switch size="sm" :aria-label="`启用${p.name}`" @change="(v) => setEnabled(p, v)">{{ p.enabled ? "已启用" : "已停用" }}</UiCheckbox>
        </div>
      </div>
      <div v-if="picking === p.id" class="icons">
        <div class="grid" role="radiogroup" :aria-label="`${p.page?.title} 的菜单图标`">
          <button
            v-for="i in PLUGIN_ICONS"
            :key="i.name"
            type="button"
            role="radio"
            class="btn ghost sm icon"
            :class="{ on: p.icon === i.name }"
            :aria-checked="p.icon === i.name"
            :title="i.label"
            :aria-label="i.label"
            @click="setIcon(p, i.name)"
          >
            <Icon :name="i.name" :size="17" />
          </button>
        </div>
        <button v-if="p.iconChosen" class="lnk small" @click="setIcon(p, '')">用插件自己的图标</button>
      </div>
      <div class="p-body">
      <ul v-if="needs(p).length" class="p-needs" :aria-label="`${p.name} 需要你处理`">
        <li v-for="n in needs(p)" :key="n.key" :class="n.tone">
          <span class="dot" aria-hidden="true" />
          <span class="need-text">
            {{ n.text }}<span v-if="n.detail" class="need-detail" :title="n.detail">：{{ n.detail }}</span>
          </span>
          <template v-if="n.key === 'trust'">
            <button class="btn sm primary" @click="trust(p)">信任并运行</button>
            <button class="btn ghost sm" @click="trust(p, 'inprocess')">在 omem 里运行…</button>
          </template>
          <button v-else-if="n.act" class="btn ghost sm" @click="n.act">{{ n.actText }}</button>
          <RouterLink v-else-if="n.to" class="btn ghost sm" :to="n.to">{{ n.actText }}</RouterLink>
        </li>
      </ul>
      <PluginTelemetry v-if="p.telemetry" :plugin="p" :telemetry="p.telemetry" :readonly="telemetryReadonly()" @changed="(t) => setTelemetry(p, t)" />
      <PluginMaterial v-if="p.permissions.material" :plugin="p" :readonly="telemetryReadonly()" />
      <div v-if="summary(p) || hasDetail(p)" class="p-sum">
        <span class="p-brings">{{ summary(p) }}</span>
        <button v-if="hasDetail(p)" class="lnk small p-more" :aria-expanded="!!open[p.id]" :aria-controls="`plugin-detail-${p.id}`" @click="setOpen(p, !open[p.id])">
          {{ open[p.id] ? "收起详情" : "详情" }}<Icon name="down" :size="13" :class="{ up: open[p.id] }" />
        </button>
      </div>

      <div v-if="open[p.id] && hasDetail(p)" :id="`plugin-detail-${p.id}`" class="p-detail">
        <dl class="facts">
          <template v-if="p.permissions.tools.length || p.permissions.writes">
            <dt>工具</dt>
            <dd>
              <ul v-if="p.permissions.tools.length" class="chips">
                <li v-for="t in p.permissions.tools" :key="t.name">
                  <code>{{ t.name }}</code><span v-if="t.write" class="badge warn">会写入</span><span v-if="t.approval" class="badge">每次问你</span>
                </li>
              </ul>
              <span v-else class="muted">声明了会写入的工具（代码还没运行，看不到具体是哪些）</span>
            </dd>
          </template>
          <template v-if="p.permissions.hostTools.length">
            <dt>还能用</dt>
            <dd>
              <span class="muted">它的 Agent 还能用 omem 的这些工具：</span>
              <ul class="chips"><li v-for="t in p.permissions.hostTools" :key="t"><code>{{ t }}</code></li></ul>
            </dd>
          </template>
          <template v-if="permissionNotes(p, true).length">
            <dt>权限</dt>
            <dd><ul class="notes"><li v-for="l in permissionNotes(p, true)" :key="l">{{ l }}</li></ul></dd>
          </template>
          <template v-if="p.page || p.slots?.length">
            <dt>页面</dt>
            <dd>
              <span v-if="p.page">侧栏里的“{{ p.page.title }}”</span>
              <span v-if="p.slots?.length" :title="p.slots.map((s) => s.block).join('、')">{{ p.page ? "；" : "" }}放在 {{ p.slots.map((s) => SLOT_WORDS[s.at] ?? s.at).join("、") }}</span>
            </dd>
          </template>
          <template v-if="p.agents.length">
            <dt>档案</dt>
            <dd><ul class="chips"><li v-for="a in p.agents" :key="a.name" :title="a.description || undefined"><code>{{ a.name }}</code></li></ul></dd>
          </template>
          <template v-if="p.skills.length">
            <dt>技能</dt>
            <dd><ul class="chips"><li v-for="s in p.skills" :key="s"><code>{{ s }}</code></li></ul></dd>
          </template>
          <template v-if="p.backends?.length">
            <dt>AI 后端</dt>
            <dd class="lines">
              <div v-for="b in p.backends" :key="b.id" class="backend-line">
                <RouterLink class="lnk" :to="{ path: '/settings', query: { tab: 'agents' } }">{{ b.name }}</RouterLink>
                <MonoLine :text="[b.command, ...b.args].join(' ')" copy />
              </div>
            </dd>
          </template>
          <template v-if="p.spaces.length">
            <dt>空间</dt>
            <dd class="lines"><span v-for="s in p.spaces" :key="s.id" :title="s.id">{{ s.name }} · {{ s.status }}</span></dd>
          </template>
          <template v-if="p.flows?.length">
            <dt>流程</dt>
            <dd class="lines">
              <span v-for="f in p.flows" :key="f.id">
                <RouterLink v-if="f.exists" class="lnk" to="/flows">{{ f.id }}</RouterLink><span v-else>{{ f.id }}</span>
                <span class="muted"> · {{ f.error ? `没有加入：${f.error}` : f.kept ? "已有同名流程，没有覆盖" : f.added ? f.exists ? "已加入" : "已删除，不再自动加入" : "尚未加入" }}</span>
              </span>
            </dd>
          </template>
          <template v-if="p.rules.length">
            <dt>规则</dt>
            <dd class="lines">
              <span v-for="r in p.rules" :key="r.file">
                <RouterLink v-if="r.id" class="lnk" :to="`/rules?id=${r.id}`">{{ r.name }}</RouterLink><span v-else>{{ r.name }}</span>
                <span class="muted"> · {{ r.id ? r.enabled ? "已启用" : "还没启用" : r.created ? "已删除，不再自动创建" : r.error ? `没有创建：${r.error}` : "尚未导入" }}</span>
              </span>
            </dd>
          </template>
          <template v-if="p.mcp.length">
            <dt>MCP</dt>
            <dd class="lines">
              <span v-for="m in p.mcp" :key="m.name">
                <RouterLink class="lnk" to="/agents?tab=mcp">{{ m.name }}</RouterLink>
                <span class="muted"> · {{ m.added ? "已加入" : "等待启用或信任" }}<template v-if="m.missing.length"> · 还要填：{{ m.missing.join("、") }}</template></span>
              </span>
            </dd>
          </template>
          <template v-if="p.answers.length">
            <dt>回答方式</dt>
            <dd class="lines">
              <span v-for="a in p.answers" :key="`${a.kind}/${a.id}`">
                <code>{{ a.id }}</code><span class="muted"> · {{ ANSWER_KIND[a.kind] }} · {{ answerStatus(a) }}</span>
              </span>
            </dd>
          </template>
          <template v-if="p.outlines.length">
            <dt>目录提纲</dt>
            <dd class="lines">
              <span v-for="o in p.outlines" :key="o.name">
                {{ o.name }}
                <span v-for="e in o.errors" :key="e" class="warn-text">{{ e }}</span>
              </span>
            </dd>
          </template>
          <template v-if="p.dir || p.installed">
            <dt>来源</dt>
            <dd class="lines">
              <span v-if="p.installed">{{ p.installed.source }}<span class="muted"> · {{ p.installed.version || p.version }} · 装于 {{ when(p.installed.installedAt) }}</span></span>
              <span v-else-if="p.version" class="muted">版本 {{ p.version }}</span>
              <MonoLine v-if="p.dir" :text="p.dir" copy />
            </dd>
          </template>
          <template v-if="p.trust === 'trusted' && p.runMode">
            <dt>运行</dt>
            <dd class="lines">
              <span :class="{ 'warn-text': p.runMode === 'inprocess' }">{{ RUN_MODE[p.runMode] }}</span>
              <div class="row wrap">
                <UiCheckbox v-if="p.source === 'data'" :model-value="!!p.permanentTrust" switch size="sm" :aria-label="`永久信任${p.name}`" @change="(v) => setPermanent(p, v)">以后更新不再确认</UiCheckbox>
                <button v-if="p.runMode === 'isolated'" class="btn ghost sm" @click="trust(p, 'inprocess')">改成在 omem 里运行…</button>
                <button class="btn ghost sm danger" @click="untrust(p)">撤销信任</button>
              </div>
            </dd>
          </template>
        </dl>

        <LearnedTroubles v-if="p.permissions.credential && p.source === 'data'" :plugin="p.id" />

        <section v-if="services[p.id]?.length" class="sub">
          <h4>服务</h4>
          <div v-for="s in services[p.id]" :key="s.name" class="block">
            <div class="row wrap small">
              <span class="dot" :class="{ on: s.running }" aria-hidden="true" />
              <strong class="mono">{{ s.name }}</strong>
              <span class="muted">{{ s.running ? `运行中${s.streams ? ` · ${s.streams} 个连接` : ""}` : "未运行" }}</span>
              <span class="spacer" />
              <button v-if="!s.running" class="btn ghost sm" :disabled="p.trust !== 'builtin' && p.trust !== 'trusted'" @click="service(p, s.name, 'start')">启动</button>
              <button v-else class="btn ghost sm" @click="service(p, s.name, 'stop')">停止</button>
              <button class="btn ghost sm" :aria-expanded="openLog === `${p.id}/${s.name}`" @click="openLog = openLog === `${p.id}/${s.name}` ? null : `${p.id}/${s.name}`">输出</button>
            </div>
            <p v-if="s.description" class="muted small">{{ s.description }}</p>
            <MonoLine :text="s.command" copy />
            <pre v-if="openLog === `${p.id}/${s.name}`" class="log">{{ s.log.join("\n") || "（还没有输出）" }}</pre>
          </div>
        </section>

        <section v-if="p.hooks?.length" class="sub">
          <h4>回调</h4>
          <div v-for="h in p.hooks" :key="h.name" :id="`hook-${p.id}-${h.name}`" class="block hook">
            <div class="row wrap hook-head">
              <span class="dot" :class="{ on: !!h.secret }" aria-hidden="true" />
              <strong :title="h.name">{{ hookName(h) }}</strong>
              <span class="muted small">{{ secretState(h) }}</span>
              <span class="spacer" />
              <button class="btn sm" :class="h.secret ? 'ghost' : 'primary'" :disabled="!p.enabled" @click="makeSecret(p, h)">{{ h.secret ? "重新生成" : "生成密钥" }}</button>
              <button v-if="h.secret" class="btn ghost sm" @click="revokeSecret(p, h)">撤销</button>
            </div>
            <div class="kv">
              <span class="k">地址</span>
              <div class="v">
                <div class="addr"><code>{{ hookUrl(h) }}</code><button class="btn ghost sm" @click="copy(hookUrl(h), '回调地址')">复制</button></div>
                <p v-if="loopback(hookUrl(h))" class="hint warn-text">
                  这个地址只有本机能访问，外部平台要用这台机器能被访问到的地址。<RouterLink :to="{ path: '/settings', query: { card: 'web-url' } }">填网页地址</RouterLink>
                </p>
              </div>
            </div>
            <div v-if="freshHook?.key === hookKey(p, h)" class="kv fresh">
              <span class="k">新密钥</span>
              <div class="v">
                <div class="addr"><code>{{ hookHeader(h) }}{{ freshHook.secret }}</code><button class="btn ghost sm" @click="copy(hookHeader(h) + freshHook.secret, '请求头')">复制</button></div>
                <p class="hint">放进请求头。只显示这一次，离开页面后就看不到了。</p>
                <details class="small">
                  <summary>外部平台不能加请求头？</summary>
                  <p class="muted">用带密钥的地址。密钥可能留在外部平台的投递日志里。</p>
                  <div class="addr"><code>{{ freshHook.legacyUrl }}</code><button class="btn ghost sm" @click="copy(freshHook.legacyUrl, '带密钥的地址')">复制</button></div>
                </details>
              </div>
            </div>
            <div class="deliveries">
              <div class="row small">
                <span class="k">最近投递</span>
                <span class="spacer" />
                <button class="btn ghost sm" :aria-label="`刷新“${hookName(h)}”的投递`" @click="loadDeliveries(p, h)"><Icon name="refresh" :size="13" />刷新</button>
              </div>
              <Skeleton v-if="deliveries[hookKey(p, h)] === null" variant="text" :rows="2" />
              <p v-else-if="!deliveries[hookKey(p, h)]?.length" class="muted small">还没有收到投递。在外部平台点一次测试发送，再点刷新。</p>
              <ul v-else class="d-list">
                <li v-for="d in (allDeliveries[hookKey(p, h)] ? deliveries[hookKey(p, h)] : deliveries[hookKey(p, h)]!.slice(0, 5))" :key="d.id">
                  <span class="d-time">{{ when(d.receivedAt) }}</span>
                  <span class="d-status" :class="deliveryStatus(d).tone"><span class="dot" aria-hidden="true" />{{ deliveryStatus(d).text }}</span>
                  <span class="d-note" :title="deliveryNote(d) || undefined">{{ deliveryNote(d) }}</span>
                </li>
              </ul>
              <p v-if="h.lastRefused" class="small warn-text">最近一次没收下：{{ when(h.lastRefused.at) }}，{{ refusedWhy(h.lastRefused.status) }}（{{ h.lastRefused.status }}）<template v-if="h.lastRefused.count > 1">，重启以来共 {{ h.lastRefused.count }} 次</template></p>
              <button v-if="(deliveries[hookKey(p, h)]?.length ?? 0) > 5" class="lnk small" @click="allDeliveries[hookKey(p, h)] = !allDeliveries[hookKey(p, h)]">
                {{ allDeliveries[hookKey(p, h)] ? "只看最近 5 条" : `看全部 ${deliveries[hookKey(p, h)]!.length} 条` }}
              </button>
            </div>
            <details class="how small">
              <summary>接入说明</summary>
              <ul class="notes">
                <li>外部平台用 POST 投递到上面的地址。</li>
                <li>密钥放请求头：<code>{{ hookHeader(h) }}&lt;密钥&gt;</code></li>
                <li>{{ h.ack === "first" ? "收下就应答，之后再处理；处理失败会自动重试两次。" : "处理完才应答，处理失败时回 400，不重试。" }}</li>
                <li>每分钟最多 {{ h.rateLimit.perMinute }} 次{{ h.rateLimit.burst ? `，可以一下子来 ${h.rateLimit.burst} 次` : "" }}；正文最多 1 MiB。</li>
              </ul>
            </details>
          </div>
        </section>

        <div v-if="p.installed || p.linked" class="row wrap p-foot">
          <button v-if="p.installed" class="btn ghost sm" :disabled="busy" @click="update(p)">更新</button>
          <button v-if="p.installed" class="btn ghost sm danger" @click="remove(p)">删除</button>
          <button v-if="p.linked" class="btn ghost sm" @click="unlink(p)">去掉链接</button>
        </div>
      </div>
      </div>
    </article>
  </div>
</template>

<style scoped>
.plugin {
  display: grid;
  gap: 10px;
  min-width: 0;
}
.p-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 8px 12px;
  min-width: 0;
}
.p-icon {
  flex: none;
  width: 30px;
  height: 30px;
}
.p-icon.plain {
  display: inline-grid;
  place-items: center;
  color: var(--ink-2);
}
.p-title {
  flex: 1 1 220px;
  min-width: 0;
  display: grid;
  gap: 2px;
}
.p-name {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  min-height: 30px;
}
.p-name strong {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.p-source {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.p-desc {
  margin: 0;
  font-size: 13px;
  color: var(--ink-2);
}
.p-ctl {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 30px;
  margin-left: auto;
}
.plugin.off .p-name strong,
.plugin.off .p-desc {
  color: var(--muted);
}
.p-needs {
  list-style: none;
  margin: 0;
  padding: 8px 12px;
  display: grid;
  gap: 6px;
  background: var(--warn-soft);
  border-radius: var(--radius-sm);
  font-size: 13px;
}
.p-needs li {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  min-width: 0;
}
.p-needs .dot {
  background: var(--warn);
}
.p-needs .danger .dot {
  background: var(--danger);
}
.need-text {
  flex: 1 1 240px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.need-detail {
  color: var(--ink-2);
}
/* Everything under the head lines up with the name and description, past the icon (30px + 12px gap). */
.p-body {
  display: grid;
  gap: 10px;
  min-width: 0;
  padding-left: 42px;
}
.p-body:empty {
  display: none;
}
@media (max-width: 640px) {
  .p-body {
    padding-left: 0;
  }
}
.p-sum {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 12px;
  font-size: 13px;
  color: var(--ink-2);
  min-width: 0;
}
.p-brings {
  min-width: 0;
}
.p-more {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  margin-left: auto;
}
.p-more .up {
  transform: rotate(180deg);
}
.p-detail {
  display: grid;
  gap: 14px;
  border-top: 1px solid var(--line);
  padding-top: 12px;
  min-width: 0;
}
.p-detail p {
  margin: 0;
}
.facts {
  display: grid;
  grid-template-columns: 72px minmax(0, 1fr);
  gap: 8px 12px;
  margin: 0;
  font-size: 13px;
}
.facts dt {
  color: var(--muted);
}
.facts dd {
  margin: 0;
  min-width: 0;
}
.lines {
  display: grid;
  gap: 4px;
}
.chips {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
}
.chips li {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}
.chips code,
.notes code {
  font-family: var(--mono);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.notes {
  margin: 0;
  padding-left: 1.2em;
  display: grid;
  gap: 2px;
}
.sub {
  display: grid;
  gap: 8px;
  min-width: 0;
}
.sub h4 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}
.block {
  display: grid;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  min-width: 0;
}
.dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--line-strong);
}
.dot.on {
  background: var(--ok);
}
.hook-head strong {
  font-size: 14px;
}
.kv {
  display: grid;
  grid-template-columns: 56px minmax(0, 1fr);
  gap: 8px;
  align-items: baseline;
  font-size: 13px;
}
.k {
  color: var(--muted);
  font-size: 12px;
}
.v {
  display: grid;
  gap: 4px;
  min-width: 0;
}
.addr {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  min-width: 0;
}
.addr code {
  flex: 0 1 auto;
  min-width: 0;
  font-family: var(--mono);
  font-size: 12px;
  overflow-wrap: anywhere;
  word-break: break-all;
  padding-top: 4px;
}
.addr .btn {
  flex: none;
}
.fresh {
  background: var(--sunken);
  border-radius: var(--radius-sm);
  padding: 8px;
}
.fresh details {
  display: grid;
  gap: 4px;
}
.deliveries {
  display: grid;
  gap: 4px;
  min-width: 0;
}
.deliveries .btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.d-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  font-size: 13px;
}
.d-list li {
  display: grid;
  grid-template-columns: 92px 76px minmax(0, 1fr);
  gap: 8px;
  align-items: center;
  padding: 3px 0;
  border-top: 1px solid var(--line);
}
.d-time {
  font-variant-numeric: tabular-nums;
  color: var(--ink-2);
  white-space: nowrap;
}
.d-status {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}
.d-status.ok .dot { background: var(--ok); }
.d-status.danger { color: var(--danger); }
.d-status.danger .dot { background: var(--danger); }
.d-status.accent .dot { background: var(--accent); }
.d-note {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--muted);
}
.how summary,
.fresh summary {
  cursor: pointer;
  color: var(--muted);
}
.how .notes {
  margin-top: 6px;
  color: var(--ink-2);
}
.p-foot {
  border-top: 1px solid var(--line);
  padding-top: 10px;
}
.log {
  max-height: 240px;
  overflow: auto;
  background: var(--sunken);
  border-radius: var(--radius-sm);
  padding: 8px 10px;
  font: 12px/1.5 var(--mono);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  margin: 0;
}
.icons {
  display: grid;
  gap: 6px;
  justify-items: start;
}
.icons .grid {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.icons .btn.on {
  background: var(--accent-soft);
  color: var(--accent);
}
.backend-line {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.grow {
  flex: 1 1 260px;
  min-width: 0;
}
@media (max-width: 560px) {
  .facts {
    grid-template-columns: minmax(0, 1fr);
    gap: 2px;
  }
  .facts dd {
    margin-bottom: 6px;
  }
  .d-list li {
    grid-template-columns: auto auto minmax(0, 1fr);
  }
}
</style>
