<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { get } from "../../../api";
import { state, toast } from "../../../store";
import { confirmDialog } from "../../../lib/dialog";
import { aiPolicy } from "../../agent/lib/ai-policy";
import type { CloudStatus } from "../../agent/lib/security/cloud-tools";
import type { Profile } from "../../agent/components/AiBackend.vue";
import CloudLevelPanel from "../../agent/components/security/CloudLevelPanel.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";

/**
 * In a Doubao OpenAPI backend's block (设置 → 后端与模型): the owner's cloud level for it (the same
 * panel as 安全 → 云端后端调工具), which run classes it may take (`allowClasses`; unset, they widen
 * with the level), and whether the commands its probe found may serve read-only work (`cloudCommands`).
 * Both are fields of the profile, saved with the whole profile list like the block's other changes.
 */
type DoubaoProfile = Profile & { allowClasses?: string[]; cloudCommands?: boolean };
const props = defineProps<{ profile: DoubaoProfile; config: any }>();
const emit = defineEmits<{ save: [agents: Record<string, unknown>, note: string] }>();

const name = computed(() => props.profile.name ?? props.profile.id);
const policy = computed(() => aiPolicy.data?.backends.find((b) => b.id === props.profile.id));
const classes = computed(() => aiPolicy.data?.classes ?? {});
// Cloud permissions follow what the task does, even after the AI rule is renamed or moved.
const classInfo = (id: string) => classes.value[id]?.original ?? classes.value[id];
const className = (id: string) => classInfo(id)?.name ?? id;
const ownList = computed(() => props.profile.allowClasses);
/** What it may take now: its own list, else the server's level defaults (`allowClasses` in the rules' view). */
const effective = computed(() => ownList.value ?? policy.value?.allowClasses ?? []);
const mode = computed<"level" | "own">(() => (ownList.value ? "own" : "level"));
const classOptions = computed(() => Object.entries(classes.value).filter(([, c]) => c.builtin !== false).map(([id]) => ({ value: id, label: className(id), hint: classInfo(id).description })));

/** The profile as written in the configuration, with a change; an unset field is left out. */
function saveProfile(patch: Partial<Pick<DoubaoProfile, "allowClasses" | "cloudCommands">>, note: string) {
  const { installed, install, networkReason, ...fallback } = props.profile;
  const own = (props.config.agents.profiles as DoubaoProfile[]).find((x) => x.id === props.profile.id) ?? fallback;
  const next: Record<string, unknown> = { ...own, ...patch };
  for (const k of Object.keys(patch) as (keyof typeof patch)[]) if (patch[k] === undefined) delete next[k];
  emit("save", { profiles: [...(props.config.agents.profiles as DoubaoProfile[]).filter((x) => x.id !== props.profile.id), next] }, note);
}
function setMode(v: "level" | "own") {
  if (v === mode.value) return;
  if (v === "level") return saveProfile({ allowClasses: undefined }, `${name.value}的任务类别改回按级别默认`);
  if (!effective.value.length) return toast("还读不到现在的类别，稍后再试", "error");
  saveProfile({ allowClasses: [...effective.value] }, `${name.value}的任务类别改成自己选，先沿用现在的`);
}
function setClasses(v: string[]) {
  if (!v.length) return toast("至少留一类；不想让它接活就在上面停用它", "error");
  saveProfile({ allowClasses: v }, `已保存${name.value}能接的任务`);
}
async function setCommands(v: boolean) {
  if (v && !(await confirmDialog("让只读任务用云端的命令行？", {
    message: "探测到的命令行会加进只读巡检、分诊、取数这类任务的候选。命令在豆包云端执行，不经过 omem 的审批；要写的命令仍由本机审批。只有 L2 及以上生效。",
    okText: "打开",
  }))) return;
  saveProfile({ cloudCommands: v || undefined }, v ? `${name.value}的只读任务可以用云端命令行` : `${name.value}不再用云端命令行`);
}

// ---- the owner's level (GET /api/cloud-tools answers the owner signed in, not a page opened on the machine)
const local = computed(() => state.me?.via === "local");
const owner = computed(() => state.me?.role === "owner" || !state.me);
const cloud = ref<CloudStatus | null>(null);
const cloudError = ref("");
async function loadCloud() {
  if (local.value || !owner.value) return;
  try {
    cloud.value = await get<CloudStatus>("/api/cloud-tools");
    cloudError.value = "";
  } catch (e) {
    cloudError.value = (e as Error).message;
  }
}
onMounted(loadCloud);
const row = computed(() => cloud.value?.profiles.find((p) => p.backend === props.profile.id) ?? null);
</script>

<template>
  <section class="part">
    <h4>云端级别与任务</h4>
    <template v-if="owner">
      <p v-if="local" class="small muted">级别要用登录后的会话或令牌看：直接在运行 omem 的机器上打开的页面服务端不认。也可以在 <RouterLink :to="{ path: '/settings', query: { card: 'cloud-tools' } }">安全 → 云端后端调工具</RouterLink> 里看。</p>
      <p v-else-if="cloudError" class="small warn-text">读不到级别：{{ cloudError }}</p>
      <CloudLevelPanel v-else-if="row" :status="row" :name="name" :url="cloud?.url ?? null" :probe-blocked="cloud?.url ? null : '先配好 webUrl'" @changed="loadCloud" />
    </template>
    <div class="row wrap small">
      <span class="muted lbl">能接的任务</span>
      <UiSegmented :model-value="mode" size="sm" aria-label="能接的任务按什么定" :options="[{ value: 'level', label: '按级别默认' }, { value: 'own', label: '自己选' }]" @change="setMode" />
    </div>
    <p class="small muted">按任务本来的用途授权。在 AI 规则里改名或移动来源，不会改变这里的权限。</p>
    <p v-if="mode === 'level'" class="small muted">现在可接{{ effective.map(className).join("、") || "—" }}。L2 起加巡检与分诊、主动调查与交办，L3 再加编码、评审。</p>
    <UiSelect v-else :model-value="effective" multiple size="sm" width="100%" aria-label="能接的任务类别" :options="classOptions" @change="(v) => setClasses(v as string[])" />
    <div class="row small">
      <span class="grow">只读任务用云端的命令行<span class="muted">：L2 起，探测到的命令只给巡检、分诊、取数用，执行不经过 omem 审批</span></span>
      <UiCheckbox class="sw" :model-value="!!profile.cloudCommands" switch size="sm" aria-label="只读任务用云端的命令行" @change="setCommands" />
    </div>
  </section>
</template>

<style scoped>
.part { display: grid; gap: 8px; padding: 12px 0; border-top: 1px dashed var(--line); min-width: 0; }
.part h4 { margin: 0; font-size: 13px; font-weight: 600; }
.part p { margin: 0; }
.lbl { min-width: 5em; }
.grow { flex: 1 1 auto; min-width: 0; }
.sw { flex: none; }
</style>
