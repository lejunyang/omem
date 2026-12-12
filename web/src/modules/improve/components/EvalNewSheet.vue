<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { get, post } from "../../../api";
import { modelLabel } from "../../agent/lib/model-names";
import { toast } from "../../../store";
import AiDefaults from "../../agent/components/AiDefaults.vue";
import SideSheet from "../../../ui/SideSheet.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";

/**
 * A new evaluation: which cases, and one to four configurations to answer them under. A
 * configuration left as it is means “the assistant as it runs today”; each field changes one thing
 * — the model, the version of the assistant's instructions, a skill given or left out, a note.
 */
const props = defineProps<{ active: number; tags: string[]; filtered: string[] | null }>();
const emit = defineEmits<{ close: []; started: [id: string] }>();

type Choice = { agent?: string; model?: string; effort?: string };
type Draft = { label: string; ai: Choice; role: string; add: string[]; off: string[]; note: string; more: boolean };
type ProfileOptions = { backends: { id: string; name: string; installed: boolean; transport?: string; model?: string; effort?: string }[]; defaultBackend: string };
type Options = { assistant: { profile: string; model?: string; effort?: string } | null; roleVersions: { hash: string; at: string; message: string }[]; skills: { name: string; status: string }[] };

const KEYS = ["A", "B", "C", "D"];
const blank = (): Draft => ({ label: "", ai: {}, role: "", add: [], off: [], note: "", more: false });
const which = ref<"default" | "tag" | "filtered">(props.filtered ? "filtered" : "default");
const tag = ref(props.tags[0] ?? "");
const title = ref("");
const configs = ref<Draft[]>([blank(), blank()]);
const profiles = ref<ProfileOptions | null>(null);
const options = ref<Options | null>(null);
const failed = ref("");
const starting = ref(false);

onMounted(async () => {
  try {
    [profiles.value, options.value] = await Promise.all([get<ProfileOptions>("/api/profile-options"), get<Options>("/api/evals/options")]);
  } catch (e) {
    failed.value = (e as Error).message;
  }
});

const setOptions = computed(() => [
  { value: "default" as const, label: `在用的 ${props.active} 题` },
  ...(props.tags.length ? [{ value: "tag" as const, label: "按标签" }] : []),
  ...(props.filtered ? [{ value: "filtered" as const, label: `列表里筛出的 ${props.filtered.length} 题` }] : []),
]);
const roleOptions = computed(() => [
  { value: "", label: "现在用的" },
  { value: "source", label: "随 omem 发布的原版" },
  ...(options.value?.roleVersions ?? []).map((v) => ({ value: v.hash, label: `${v.at.slice(0, 10)} 的版本`, hint: v.message })),
]);
const skillOptions = computed(() => (options.value?.skills ?? []).map((s) => ({ value: s.name, label: s.name, hint: s.status === "draft" ? "草稿" : s.status === "off" ? "已停用" : "" })));
const now = computed(() => {
  const a = options.value?.assistant;
  return a ? [a.profile, modelLabel(a.model), a.effort].filter(Boolean).join(" · ") : "";
});
/** What a configuration changes, in a few words; “现在的设置” when nothing. */
function summary(c: Draft) {
  const parts = [
    c.ai.agent ? [c.ai.agent, modelLabel(c.ai.model), c.ai.effort].filter(Boolean).join(" · ") : "",
    c.role === "source" ? "原版说明" : c.role ? "旧版说明" : "",
    ...c.add.map((s) => `多给技能 ${s}`),
    ...c.off.map((s) => `不带技能 ${s}`),
    c.note.trim() ? "补充说明" : "",
  ].filter(Boolean);
  return parts.join("，") || "现在的设置";
}
const same = computed(() => configs.value.length > 1 && new Set(configs.value.map((c) => JSON.stringify([c.ai, c.role, [...c.add].sort(), [...c.off].sort(), c.note.trim()]))).size < configs.value.length);

async function start() {
  starting.value = true;
  try {
    const body = {
      ...(which.value === "filtered" && props.filtered ? { caseIds: props.filtered.slice(0, 200) } : { set: which.value === "tag" ? `tag:${tag.value}` : "default" }),
      ...(title.value.trim() ? { title: title.value.trim() } : {}),
      configs: configs.value.map((c) => ({
        label: c.label.trim(),
        ...(c.ai.agent ? { ai: { profile: c.ai.agent, ...(c.ai.model ? { model: c.ai.model } : {}), ...(c.ai.effort ? { effort: c.ai.effort } : {}) } } : {}),
        ...(c.role === "source" ? { role: { source: true } } : c.role ? { role: { rev: c.role } } : {}),
        ...(c.add.length || c.off.length ? { skills: [...c.add.map((name) => ({ name, mode: "add" })), ...c.off.map((name) => ({ name, mode: "off" }))] } : {}),
        ...(c.note.trim() ? { note: c.note.trim() } : {}),
      })),
    };
    const r = await post<{ id: string; cases: number }>("/api/evals/runs", body);
    toast(`已开始：${r.cases} 题 × ${configs.value.length} 个配置`, "ok");
    emit("started", r.id);
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    starting.value = false;
  }
}
</script>

<template>
  <SideSheet label="新建一次评测" tag="新建评测" :width="600" @close="emit('close')">
    <div class="nf">
      <section>
        <h3>跑哪些题</h3>
        <div class="row wrap">
          <UiSegmented v-model="which" size="sm" aria-label="跑哪些题" :options="setOptions" />
          <UiSelect v-if="which === 'tag'" v-model="tag" size="sm" width="160px" aria-label="标签" :options="tags.map((t) => ({ value: t, label: t }))" />
        </div>
        <p class="muted small">开跑前每道题先体检一遍：证据被删又没有冻结到、外部查询没录全的题这次不计分。</p>
      </section>

      <section>
        <h3>用哪些配置 <span class="muted small">最多 4 个，同时并排跑</span></h3>
        <Skeleton v-if="!options && !failed" :rows="3" />
        <p v-else-if="failed" class="muted small">{{ failed }}</p>
        <template v-else>
          <div v-for="(c, i) in configs" :key="i" class="cfg">
            <div class="row">
              <strong>{{ KEYS[i] }}</strong>
              <span class="grow muted small">{{ c.label.trim() || summary(c) }}</span>
              <button v-if="configs.length > 1" type="button" class="btn ghost sm" :aria-label="`移除配置 ${KEYS[i]}`" @click="configs.splice(i, 1)">移除</button>
            </div>
            <div class="field">
              <span>模型 <span v-if="now" class="muted small">不选就是助手现在用的（{{ now }}）</span></span>
              <AiDefaults v-if="profiles" :model-value="c.ai" :backends="profiles.backends" :default-backend="profiles.defaultBackend" @update:model-value="(v) => (c.ai = v)" />
            </div>
            <button type="button" class="fold small" :aria-expanded="c.more" @click="c.more = !c.more">{{ c.more ? "收起" : "换助手说明、技能，或加一段补充说明" }}</button>
            <template v-if="c.more">
              <label class="field">
                <span>助手说明的版本</span>
                <UiSelect v-model="c.role" :options="roleOptions" aria-label="助手说明的版本" />
              </label>
              <label v-if="skillOptions.length" class="field">
                <span>随任务多给的技能 <span class="muted small">可以是还没启用的草稿</span></span>
                <UiSelect v-model="c.add" multiple placeholder="不多给" :options="skillOptions" aria-label="随任务多给的技能" />
              </label>
              <label v-if="skillOptions.length" class="field">
                <span>这次不带的技能</span>
                <UiSelect v-model="c.off" multiple placeholder="都带着" :options="skillOptions" aria-label="这次不带的技能" />
              </label>
              <label class="field">
                <span>补充说明 <span class="muted small">加在任务后面的几句话，用来试一条还没写进说明的做法</span></span>
                <textarea v-model="c.note" class="textarea" rows="3" />
              </label>
              <label class="field">
                <span>名字</span>
                <input v-model="c.label" class="input" :placeholder="summary(c)" />
              </label>
            </template>
          </div>
          <button v-if="configs.length < 4" type="button" class="btn sm add" @click="configs.push(blank())">加一个配置</button>
          <p v-if="same" class="warn small">有两个配置一模一样，比不出差别。</p>
        </template>
      </section>

      <label class="field">
        <span>这次评测的名字 <span class="muted small">可以不填</span></span>
        <input v-model="title" class="input" placeholder="例如：换新模型前后" />
      </label>
      <p class="muted small">结果只在这一次评测里互相比。要和以前的配置比，把它也加成一个配置一起跑，不要拿上次的分数来比：两次之间知识库已经变了。</p>
    </div>
    <template #foot>
      <span class="grow" />
      <button type="button" class="btn ghost sm" @click="emit('close')">取消</button>
      <button type="button" class="btn primary sm" :disabled="starting || !options || (which === 'tag' && !tag)" @click="start">{{ starting ? "正在开始…" : "开始评测" }}</button>
    </template>
  </SideSheet>
</template>

<style scoped>
.nf {
  display: grid;
  gap: 18px;
  min-width: 0;
}
.nf p {
  margin: 0;
}
section {
  display: grid;
  gap: 10px;
  min-width: 0;
}
h3 {
  margin: 0;
  font-size: 14px;
  font-weight: 650;
}
h3 .small {
  font-weight: 400;
  margin-left: 6px;
}
.cfg {
  display: grid;
  gap: 10px;
  min-width: 0;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
}
.grow {
  flex: 1 1 auto;
  min-width: 0;
  overflow-wrap: anywhere;
}
.fold {
  justify-self: start;
  padding: 0;
  border: 0;
  background: none;
  color: var(--accent);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
  text-align: left;
}
.add {
  justify-self: start;
}
.warn {
  color: var(--warn);
}
</style>
