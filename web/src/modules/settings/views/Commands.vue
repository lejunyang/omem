<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { get } from "../../../api";
import { modelLabel } from "../../agent/lib/model-names";
import { state, toast } from "../../../store";
import { confirmDialog } from "../../../lib/dialog";
import { settingsKey } from "../../../lib/caps";
import { useSettings, type Profile } from "../lib/ctx";
import SetCard from "../components/SetCard.vue";
import SetRow from "../components/SetRow.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSelect from "../../../ui/UiSelect.vue";

/**
 * 设置 → 系统 → 命令: every slash command in one place (`GET /api/commands`). The owner's own commands
 * (`commands.shortcuts`) and the backends' aliases are changed here; built-in commands, AI groups and the
 * private-chat commands are listed, with a link to where they are set. How loosely words are read
 * (`commands.match`) and which backend a shared word means (`commands.prefer`) are set here too.
 */
type Builtin = { group: string; commands: { name: string; usage: string; help: string }[] };
type Backend = { id: string; name: string; program: string; installed: boolean; models: string[]; modelNames?: Record<string, string>; names: string[]; aliases: string[]; configured: boolean; key?: { id: string; name: string } };
type Shortcut = { name: string; text: string; description?: string };
type Match = { bareModel: "off" | "exact" | "words" | "prefix"; typo: boolean };
type Conflict = { word: string; kind: "backend" | "model"; backends: { id: string; name: string }[]; current: string | null; preferred: string | null };
type Listing = { builtin: Builtin[]; backends: Backend[]; groups: { id: string; name: string; size: number }[]; shortcuts: Shortcut[]; match?: Match; prefer?: Record<string, string>; conflicts?: Conflict[]; privateChat?: { enabled: boolean; ai: string; group: string } };

const { config, profiles, saveConfig } = useSettings();
const owner = computed(() => !state.me || state.me.role === "owner");
const data = ref<Listing | null>(null);
const failed = ref("");
const filter = ref("");
async function load() {
  try { data.value = await get<Listing>("/api/commands"); failed.value = ""; } catch (e) { failed.value = (e as Error).message; }
}
onMounted(load);

const q = computed(() => filter.value.trim().toLowerCase().replace(/^\//, ""));
const hit = (...texts: (string | undefined)[]) => !q.value || texts.some((t) => t?.toLowerCase().includes(q.value));

/** Saves a part of `commands`; the server checks the names and backends again. */
async function saveCommands(patch: Record<string, unknown>, note: string) {
  const r = await saveConfig({ commands: { ...(config.value?.commands ?? {}), ...patch } }, note);
  if (r) await load();
  return !!r;
}

// ---- how loosely words are read, and which backend a shared word means
const match = computed<Match>(() => data.value?.match ?? config.value?.commands?.match ?? { bareModel: "prefix", typo: true });
const bareModelOptions = [
  { value: "off", label: "不当命令" },
  { value: "exact", label: "完整名字" },
  { value: "words", label: "名字里的词，顺序随意" },
  { value: "prefix", label: "词的开头也认（默认）" },
];
const bareModelHint: Record<Match["bareModel"], string> = {
  off: "只写模型名不算命令，要带后端：/agy gemini-4-neon。",
  exact: "要写完整的模型 id 或名字：/gemini-4-neon、/claude-opus-5-5。",
  words: "名字里的词都写上、顺序随意，字母和数字可以连写：/neon4、/4neon、/gemini-neon-4。只有一两个字母的词（g1 的 g）不算。",
  prefix: "再加上模型名里某个词的开头：/opus、/deepseek、/opus5.5。最省事，也最容易和别的写法撞上。",
};
const conflicts = computed(() => (data.value?.conflicts ?? []).filter((c) => hit(c.word, ...c.backends.map((b) => b.name))));
const prefer = computed<Record<string, string>>(() => data.value?.prefer ?? config.value?.commands?.prefer ?? {});
const backendName = (c: Conflict, id: string | null) => c.backends.find((b) => b.id === id)?.name ?? id ?? "没有可用的";
const preferOptions = (c: Conflict) => [{ value: "", label: "自动" }, ...c.backends.map((b) => ({ value: b.id, label: b.name === b.id ? b.id : `${b.name}（${b.id}）` }))];
function setPrefer(word: string, id: string) {
  const next = { ...prefer.value };
  if (id) next[word] = id; else delete next[word];
  void saveCommands({ prefer: next }, id ? `/${word} 以后用 ${id}` : `/${word} 恢复自动选择`);
}

// ---- the owner's own commands
const shortcuts = computed<Shortcut[]>(() => data.value?.shortcuts ?? config.value?.commands?.shortcuts ?? []);
const shownShortcuts = computed(() => shortcuts.value.map((s, i) => ({ ...s, i })).filter((s) => hit(s.name, s.text, s.description)));
const draft = reactive({ open: false, index: -1, name: "", text: "", description: "" });
function edit(i: number) {
  const s = shortcuts.value[i];
  Object.assign(draft, { open: true, index: i, name: s?.name ?? "", text: s?.text ?? "", description: s?.description ?? "" });
}
const saveShortcuts = (list: Shortcut[], note: string) => saveCommands({ shortcuts: list }, note);
async function saveDraft() {
  const name = draft.name.trim().replace(/^\/+/, "");
  const text = draft.text.trim();
  if (!name || /\s|\//.test(name)) return toast("命令名写一个词，不带斜杠和空格", "error");
  if (!text) return toast("写上这个命令代表什么", "error");
  if (shortcuts.value.some((s, i) => i !== draft.index && s.name.toLowerCase() === name.toLowerCase())) return toast(`已经有 /${name} 了`, "error");
  const item: Shortcut = { name, text, ...(draft.description.trim() ? { description: draft.description.trim() } : {}) };
  const list = [...shortcuts.value];
  if (draft.index >= 0) list[draft.index] = item; else list.push(item);
  if (await saveShortcuts(list, `/${name} 已保存`)) draft.open = false;
}
async function remove(i: number) {
  const s = shortcuts.value[i];
  if (!(await confirmDialog(`删除 /${s.name}？`, { message: `之后发 /${s.name} 不再代表“${s.text}”。`, okText: "删除", danger: true }))) return;
  await saveShortcuts(shortcuts.value.filter((_, j) => j !== i), `/${s.name} 已删除`);
}

// ---- switching AI: backend names and aliases
const backends = computed(() => (data.value?.backends ?? []).filter((b) => b.installed)
  .filter((b) => hit(b.id, b.name, ...b.names, ...b.aliases, ...b.models)));
const hiddenModels = (b: Backend) => b.models.length > 8 && !openModels.value.has(b.id);
const openModels = ref(new Set<string>());
/** The ID is what a command takes; its name beside it when it has one (model-names.ts). */
const idAndName = (b: Backend, m: string) => (modelLabel(m, b.id) !== m ? `${m}（${modelLabel(m, b.id)}）` : m);
/** Aliases are kept on the profile the settings list (an ACP agent and its CLI fallback: the first). */
const editable = (b: Backend) => profiles.value.some((p) => p.id === b.id);
const aliasEdit = reactive<Record<string, string>>({});
async function addAlias(b: Backend) {
  const words = (aliasEdit[b.id] ?? "").split(/[\s,，、/]+/).map((w) => w.trim()).filter(Boolean);
  aliasEdit[b.id] = "";
  const fresh = words.filter((w) => !b.names.includes(w.toLowerCase()) && !b.aliases.some((a) => a.toLowerCase() === w.toLowerCase()));
  if (!fresh.length) return words.length ? toast("这些名字本来就能用", "info") : undefined;
  await saveAliases(b, [...b.aliases, ...fresh]);
}
async function saveAliases(b: Backend, aliases: string[]) {
  const p = profiles.value.find((x) => x.id === b.id);
  if (!p) return;
  const strip = ({ installed, install, installable, networkReason, canProbe, probe, pluginBackend, ...rest }: Profile) => rest;
  const next = { ...strip(p), aliases: aliases.length ? aliases : undefined };
  const list = [...(config.value.agents.profiles as Profile[]).filter((x) => x.id !== p.id), next];
  const r = await saveConfig({ agents: { ...config.value.agents, profiles: list } }, `${b.name} 的命令别名已保存`);
  if (r) await load();
}

const groups = computed(() => (data.value?.groups ?? []).filter((g) => hit(g.id, g.name)));
const builtin = computed(() => (data.value?.builtin ?? []).map((g) => ({ ...g, commands: g.commands.filter((c) => hit(c.name, c.usage, c.help)) })).filter((g) => g.commands.length));
const canEdit = (keys: string[]) => owner.value || keys.every((k) => settingsKey(k).edit);
</script>

<template>
  <Skeleton v-if="!data && !failed" :rows="6" />
  <p v-else-if="failed" class="muted">命令清单没取到：{{ failed }}</p>
  <div v-else-if="data" class="stack">
    <div class="cmd-filter">
      <input v-model="filter" class="input" type="search" placeholder="找命令：名字、模型或说明" aria-label="找命令" />
    </div>

    <SetCard id="set-shortcuts" title="我的命令" :keys="['commands']">
      <template #help>自己起名字的命令：发 <code>/名字 后面的话</code>，等于发 <code>代表的内容 后面的话</code>。可以代表一条命令（<code>/neon</code> → <code>/agy gemini-4-neon</code>），也可以是一段常用的话。名字不能和下面已有的命令、后端名或组名重复。</template>
      <template v-if="canEdit(['commands'])" #aside><button class="btn sm" @click="edit(-1)">添加</button></template>
      <div class="set-pad">
        <ul v-if="shownShortcuts.length" class="cmd-list">
          <li v-for="s in shownShortcuts" :key="s.name" class="cmd-row">
            <code class="cmd-name">/{{ s.name }}</code>
            <div class="cmd-body">
              <div class="cmd-text mono">{{ s.text }}</div>
              <div v-if="s.description" class="small muted">{{ s.description }}</div>
            </div>
            <span class="cmd-actions">
              <button class="btn ghost sm" @click="edit(s.i)">改</button>
              <button class="btn ghost sm" :aria-label="`删除 /${s.name}`" @click="remove(s.i)">删除</button>
            </span>
          </li>
        </ul>
        <p v-else class="small muted">{{ shortcuts.length ? "没有匹配的命令。" : "还没有。比如加一个 /neon 代表 /agy gemini-4-neon，以后发 /neon 加任务就用这个模型做。" }}</p>
        <form v-if="draft.open" class="cmd-form" @submit.prevent="saveDraft">
          <label class="field"><span class="small muted">命令名</span>
            <span class="cmd-slash"><span aria-hidden="true">/</span><input v-model="draft.name" class="input" maxlength="40" placeholder="neon" aria-label="命令名" /></span>
          </label>
          <label class="field"><span class="small muted">代表的内容</span>
            <textarea v-model="draft.text" class="textarea mono" rows="2" maxlength="4000" placeholder="/agy gemini-4-neon high" aria-label="代表的内容" />
          </label>
          <label class="field"><span class="small muted">说明（可不填）</span>
            <input v-model="draft.description" class="input" maxlength="200" placeholder="用 Gemini 4 Neon 写长文档" aria-label="说明" />
          </label>
          <div class="row"><span class="spacer" /><button type="button" class="btn ghost sm" @click="draft.open = false">取消</button><button type="submit" class="btn primary sm">保存</button></div>
        </form>
      </div>
    </SetCard>

    <SetCard id="set-ai-commands" title="换 AI" :keys="['agents']">
      <template #help>发 <code>/后端名 [模型] [强度] [任务]</code> 换 AI，带任务时这一轮就用它做，之后的对话也接着用（<code>/ai off</code> 恢复）。模型可以写全名、名字的一段或换个顺序；也可以只发 <code>/模型名</code>。任务里的链接和中文不会被当成模型名。</template>
      <div class="set-pad">
        <p v-if="!backends.length" class="small muted">{{ q ? "没有匹配的后端。" : "还没有装好的后端。" }}</p>
        <div v-for="b in backends" :key="b.id" class="cmd-backend">
          <div class="cmd-backend-head"><strong>{{ b.name }}</strong><span v-if="b.name !== b.id" class="small muted mono">{{ b.id }}</span><span v-if="b.key" class="badge">{{ b.key.name }}</span></div>
          <div class="cmd-tags">
            <span v-for="n in b.names.filter((n) => !/\s/.test(n))" :key="`n-${n}`" class="cmd-tag auto" title="自动有的">/{{ n }}</span>
            <span v-for="(a, i) in b.aliases" :key="`a-${a}`" class="cmd-tag">/{{ a }}<button v-if="editable(b) && canEdit(['agents'])" type="button" class="tag-x" :aria-label="`去掉别名 ${a}`" @click="saveAliases(b, b.aliases.filter((_, j) => j !== i))">×</button></span>
            <input v-if="editable(b) && canEdit(['agents'])" v-model="aliasEdit[b.id]" class="cmd-tag-input" maxlength="120" :aria-label="`给 ${b.name} 加别名`" placeholder="加别名，回车" @keydown.enter.prevent="addAlias(b)" />
          </div>
          <div v-if="b.models.length" class="small cmd-models">
            <span class="muted">模型：</span>
            <code v-for="m in (hiddenModels(b) ? b.models.slice(0, 8) : b.models)" :key="m">{{ idAndName(b, m) }}</code>
            <button v-if="hiddenModels(b)" class="linkish small" @click="openModels.add(b.id)">还有 {{ b.models.length - 8 }} 个</button>
          </div>
          <div v-else class="small muted">还没检测过模型（后端与模型页点“检测模型”）。</div>
        </div>
        <p class="small muted">后端的启动方式、默认模型在 <RouterLink :to="{ path: '/settings', query: { tab: 'agents', card: 'backends' } }">AI → 后端与模型</RouterLink> 里改。</p>
      </div>
    </SetCard>

    <SetCard id="set-command-match" title="怎么认命令" :keys="['commands']">
      <template #help>发来的 <code>/词</code> 先看是不是内置命令和“我的命令”，再看是不是后端名或组名，最后看是不是模型名。这里调后两步认得多宽。</template>
      <SetRow label="只写模型名" :hint="bareModelHint[match.bareModel]">
        <UiSelect :model-value="match.bareModel" size="sm" width="180px" aria-label="只写模型名时怎么认" :options="bareModelOptions" @change="(v) => saveCommands({ match: { ...match, bareModel: v } }, '已保存')" />
      </SetRow>
      <SetRow label="后端名拼错一个字母时纠正" hint="例如 /claudee 按 /claude 理解，并在回复里说一声。只纠正五个字母以上、只有一个候选的。">
        <UiCheckbox :model-value="match.typo" switch aria-label="后端名拼错一个字母时纠正" @change="(v) => saveCommands({ match: { ...match, typo: v } }, '已保存')" />
      </SetRow>
    </SetCard>

    <SetCard v-if="conflicts.length || q === ''" id="set-command-conflicts" title="同一个词对着几个后端" :keys="['commands']">
      <template #help>几个后端都认的命令名（比如 gemini 既是 Gemini CLI，也是 Antigravity 的简称），和几个后端都有的模型。默认先用已登录的、再按设置里的顺序；这里可以指定用哪个。同一个程序的 ACP 和命令行版算一个，不列。</template>
      <div class="set-pad">
        <p v-if="!conflicts.length" class="small muted">现在没有重名的命令。</p>
        <ul v-else class="cmd-list">
          <li v-for="c in conflicts" :key="`${c.kind}-${c.word}`" class="cmd-row cmd-conflict">
            <code class="cmd-name">/{{ c.word }}</code>
            <div class="cmd-body small">
              <span class="muted">{{ c.kind === "model" ? "模型" : "命令名" }} · {{ c.backends.map((b) => b.name).join("、") }}</span>
              <div>现在用 <strong>{{ backendName(c, c.current) }}</strong></div>
            </div>
            <UiSelect :model-value="prefer[c.word] ?? ''" size="sm" width="220px" :aria-label="`/${c.word} 用哪个后端`" :options="preferOptions(c)" @change="(v) => setPrefer(c.word, String(v ?? ''))" />
          </li>
        </ul>
      </div>
    </SetCard>

    <SetCard v-if="groups.length" id="set-group-commands" title="AI 组" :keys="['agents']">
      <template #help>组名也能当命令：<code>/组名 [任务]</code> 从这一组里挑现在能用的一个。</template>
      <div class="set-pad">
        <div class="cmd-tags">
          <span v-for="g in groups" :key="g.id" class="cmd-tag auto">/{{ g.name }}<template v-if="g.name !== g.id"> · /{{ g.id }}</template><span class="muted">（{{ g.size }} 项）</span></span>
        </div>
        <p class="small muted">组在 <RouterLink :to="{ path: '/settings', query: { card: 'ai-groups' } }">AI → 后端与模型 → AI 组</RouterLink> 里改。</p>
      </div>
    </SetCard>

    <SetCard id="set-builtin-commands" title="内置命令">
      <template #help>不经过模型、直接由 omem 执行的命令。网页、飞书和其他渠道都能用；群里同事和访客只能用其中一部分。</template>
      <div v-for="g in builtin" :key="g.group" class="set-pad">
        <h4 class="cmd-group">{{ g.group }}</h4>
        <ul class="cmd-list">
          <li v-for="c in g.commands" :key="c.name" class="cmd-row">
            <code class="cmd-name">/{{ c.name }}</code>
            <div class="cmd-body">
              <div class="small mono muted">{{ c.usage }}</div>
              <div class="small">{{ c.help }}</div>
            </div>
          </li>
        </ul>
      </div>
      <p v-if="!builtin.length" class="set-pad small muted">没有匹配的命令。</p>
    </SetCard>

    <SetCard v-if="data.privateChat" id="set-private-commands" title="在别人的私聊里">
      <template #help>你在和别人的飞书私聊里打的指令，omem 每分钟读一次。</template>
      <div class="set-pad">
        <ul class="cmd-list">
          <li class="cmd-row"><code class="cmd-name">{{ data.privateChat.ai }}</code><div class="cmd-body small">助手处理后在这个私聊里替你回一条带署名的消息</div></li>
          <li class="cmd-row"><code class="cmd-name">{{ data.privateChat.group }}</code><div class="cmd-body small">建一个你、对方和机器人的群，机器人在群里接着做</div></li>
        </ul>
        <p class="small muted">{{ data.privateChat.enabled ? "已打开。" : "现在关着。" }}指令的写法和开关在 <RouterLink :to="{ path: '/settings', query: { card: 'commands' } }">助手 → 代你回复 → 私聊指令</RouterLink> 里改。</p>
      </div>
    </SetCard>
  </div>
</template>

<style scoped>
.cmd-filter { max-width: 420px; }
.cmd-filter .input { width: 100%; }
.cmd-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; }
.cmd-row { display: grid; grid-template-columns: minmax(96px, max-content) minmax(0, 1fr) auto; gap: 4px 14px; align-items: baseline; min-width: 0; }
.cmd-name { font-family: var(--mono); font-size: 13px; color: var(--ink); white-space: nowrap; }
.cmd-body { min-width: 0; overflow-wrap: anywhere; }
.cmd-text { font-size: 13px; white-space: pre-wrap; overflow-wrap: anywhere; }
.cmd-actions { display: inline-flex; gap: 4px; }
.cmd-group { margin: 0; font-size: 13px; font-weight: 600; color: var(--muted); }
.cmd-form { display: grid; gap: 10px; padding-top: 10px; border-top: 1px dashed var(--line); }
.cmd-form .field { display: grid; gap: 4px; min-width: 0; }
.cmd-slash { display: flex; align-items: center; gap: 4px; font-family: var(--mono); max-width: 260px; }
.cmd-slash .input { flex: 1; min-width: 0; }
.cmd-backend { display: grid; gap: 6px; padding-bottom: 10px; border-bottom: 1px solid var(--line); min-width: 0; }
.cmd-backend:last-of-type { border-bottom: 0; }
.cmd-backend-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; }
.cmd-tags { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
.cmd-tag {
  display: inline-flex; align-items: center; gap: 2px; height: 22px; padding: 0 2px 0 8px; border-radius: 999px;
  background: var(--accent-soft); color: var(--ink); font-family: var(--mono); font-size: 12px; white-space: nowrap; max-width: 100%;
}
.cmd-tag.auto { padding-right: 8px; background: var(--sunken); color: var(--muted); }
.tag-x { width: 18px; height: 18px; border: 0; border-radius: 50%; background: none; color: var(--muted); font: inherit; line-height: 1; cursor: pointer; }
.tag-x:hover { color: var(--ink); }
.cmd-tag-input { flex: 0 1 140px; min-width: 90px; height: 24px; padding: 0 8px; border: 1px dashed var(--line); border-radius: 999px; outline: 0; background: none; color: inherit; font: inherit; font-size: 12px; }
.cmd-tag-input:focus { border-color: var(--accent); }
.cmd-models { display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: baseline; min-width: 0; }
.cmd-models code { font-size: 12px; overflow-wrap: anywhere; }
.linkish { border: 0; padding: 0; background: none; color: var(--accent); cursor: pointer; font: inherit; }
@media (max-width: 640px) {
  .cmd-row { grid-template-columns: minmax(0, 1fr) auto; }
  .cmd-conflict { grid-template-columns: minmax(0, 1fr); }
  .cmd-conflict > :last-child { grid-column: 1; grid-row: 3; }
  .cmd-row .cmd-body { grid-column: 1 / -1; grid-row: 2; }
  .cmd-actions { grid-column: 2; grid-row: 1; }
}
</style>
