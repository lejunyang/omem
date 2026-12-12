<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { del, get, patch } from "../../../api";
import Icon from "../../../ui/Icon.vue";
import SideSheet from "../../../ui/SideSheet.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSelect, { type SelectOption } from "../../../ui/UiSelect.vue";
import { confirmDialog, promptDialog } from "../../../lib/dialog";
import { relTime, toast } from "../../../store";

/**
 * One's long-lived browser profiles on the 远程 page (src/adapters/remote/profiles.ts): what each takes, when it was
 * last used, whether a browser has it open; delete, rename (the old name keeps working), keep for a while
 * or for good. A temporary profile is deleted once past its date and not in use.
 */
type Profile = { name: string; size: number; lastUsed: string | null; createdAt: string | null; expiresAt: string | null; open: boolean; aliases: string[] };
type Mentions = { files: string[]; memories: { id: string; subject: string }[] };

const emit = defineEmits<{ close: []; changed: [names: string[]] }>();
const list = ref<Profile[] | null>(null);
const busy = ref("");
/** After a rename: where the old name still appears. */
const notes = ref<Record<string, string>>({});

async function load() {
  try {
    list.value = await get<Profile[]>("/api/remote/profiles");
    emit("changed", list.value.map((p) => p.name));
  } catch (e) {
    list.value = [];
    toast((e as Error).message, "error");
  }
}
onMounted(load);

const sorted = computed(() => [...(list.value ?? [])].sort((a, b) => (b.lastUsed ?? "").localeCompare(a.lastUsed ?? "")));
const total = computed(() => (list.value ?? []).reduce((n, p) => n + p.size, 0));
const temporary = computed(() => (list.value ?? []).filter((p) => p.expiresAt).length);

function size(bytes: number) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 ** 3) return `${Math.round(bytes / 1024 / 1024)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}
function day(iso: string) {
  const d = new Date(iso);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

const KEEP: SelectOption<string>[] = [
  { value: "keep", label: "长期保留" },
  { value: "1", label: "再留 1 天", hint: "到期没人用就删" },
  { value: "7", label: "再留 7 天", hint: "到期没人用就删" },
  { value: "30", label: "再留 30 天", hint: "到期没人用就删" },
];
const keepOptions = (p: Profile): SelectOption<string>[] => p.expiresAt ? [{ value: "temp", label: `临时 · 到 ${day(p.expiresAt)}` }, ...KEEP] : KEEP;

async function keep(p: Profile, v: string) {
  if (v === "temp" || (v === "keep" && !p.expiresAt)) return;
  busy.value = p.name;
  try {
    await patch(`/api/remote/profiles/${encodeURIComponent(p.name)}`, { keepDays: v === "keep" ? null : Number(v) });
    await load();
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = "";
  }
}

async function rename(p: Profile) {
  const to = (await promptDialog(`给 ${p.name} 改名`, { message: "旧名字会留作别名：技能、记忆和助手里还写着旧名字的，照样打开这份资料。", value: p.name, okText: "改名" }))?.trim();
  if (!to || to === p.name) return;
  busy.value = p.name;
  try {
    const r = await patch<{ name: string; mentions?: Mentions }>(`/api/remote/profiles/${encodeURIComponent(p.name)}`, { name: to });
    const m = r.mentions;
    const where = [...(m?.files ?? []).map((f) => `技能或档案 ${f}`), ...(m?.memories ?? []).map((x) => `记忆「${x.subject || x.id}」`)];
    notes.value = { ...notes.value, [r.name]: where.length ? `这些地方还写着 ${p.name}（照样能打开）：${where.join("、")}` : "" };
    toast(`已改名为 ${r.name}`);
    await load();
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = "";
  }
}

async function remove(p: Profile) {
  const ok = await confirmDialog(`删除 ${p.name}？`, { message: `这份资料里的登录、缓存和网站数据（${size(p.size)}）会一起删掉，不能恢复。下次用这个名字会从空白开始。`, okText: "删除", danger: true });
  if (!ok) return;
  busy.value = p.name;
  try {
    await del(`/api/remote/profiles/${encodeURIComponent(p.name)}`);
    toast(`已删除 ${p.name}`);
    await load();
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = "";
  }
}
</script>

<template>
  <SideSheet label="浏览器资料" tag="浏览器资料" :width="600" @close="emit('close')">
    <template #head><strong>管理浏览器资料</strong></template>
    <div class="stack profiles">
      <p class="muted small">
        <template v-if="list">{{ list.length }} 份，共 {{ size(total) }}<template v-if="temporary">，其中 {{ temporary }} 份是临时的</template>。</template>
        临时资料到期、又没有浏览器开着它时自动删除。开着的资料要先在远程页关掉，或等助手的运行结束，才能删除和改名。
      </p>
      <Skeleton v-if="!list" :rows="5" />
      <p v-else-if="!list.length" class="empty muted">还没有长期资料。在“打开远程画面”里新建一份，登录过的网站会留在里面。</p>
      <ul v-else class="rows">
        <li v-for="p in sorted" :key="p.name" class="row-item">
          <div class="main">
            <div class="title">
              <span class="name ellipsis" :title="p.name">{{ p.name }}</span>
              <span v-if="p.open" class="badge accent">开着</span>
              <span v-if="p.expiresAt" class="badge warn" :title="`到 ${day(p.expiresAt)} 删除`">临时</span>
            </div>
            <div class="meta muted small">
              {{ size(p.size) }}<template v-if="p.lastUsed"> · {{ relTime(p.lastUsed) }}用过</template>
              <template v-if="p.aliases.length"> · 旧名 {{ p.aliases.join("、") }}</template>
            </div>
            <p v-if="notes[p.name]" class="note small">{{ notes[p.name] }}</p>
          </div>
          <div class="acts">
            <UiSelect variant="inline" :model-value="p.expiresAt ? 'temp' : 'keep'" :options="keepOptions(p)" :aria-label="`${p.name} 保留多久`" :disabled="busy === p.name" @update:model-value="keep(p, $event)" />
            <button class="btn ghost sm" :disabled="p.open || busy === p.name" :title="p.open ? '开着的资料不能改名' : undefined" @click="rename(p)">改名</button>
            <button class="btn danger sm icon" :disabled="p.open || busy === p.name" :aria-label="`删除 ${p.name}`" :title="p.open ? '开着的资料不能删除' : '删除'" @click="remove(p)"><Icon name="trash" :size="14" /></button>
          </div>
        </li>
      </ul>
    </div>
  </SideSheet>
</template>

<style scoped>
.profiles { gap: 12px; }
.rows { list-style: none; margin: 0; padding: 0; }
.row-item { display: flex; gap: 12px; align-items: center; padding: 10px 0; border-bottom: 1px solid var(--line); }
.row-item:last-child { border-bottom: 0; }
.main { flex: 1; min-width: 0; display: grid; gap: 2px; }
.title { display: flex; align-items: center; gap: 6px; min-width: 0; }
.name { font-weight: 600; min-width: 0; }
.acts { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.note { color: var(--muted); }
.empty { padding: 16px 0; }
@media (max-width: 520px) {
  .row-item { flex-wrap: wrap; }
  .acts { width: 100%; justify-content: flex-end; }
}
</style>
