<script setup lang="ts">
import { ref } from "vue";
import { state, toast } from "../../../store";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import SetCard from "../../settings/components/SetCard.vue";
import { saveSource } from "../lib/member-sources";
import { runtimeNames, runtimes, type MemberSource, type Runtime } from "../lib/member-source-options";
const props = defineProps<{ source: MemberSource }>();
const emit = defineEmits<{ saved: [] }>();
const busy = ref(false);
async function update(key: "enabled" | Runtime, checked: boolean) {
  if (busy.value || state.me?.role !== "owner") return;
  busy.value = true;
  try { await saveSource(props.source, key, checked); emit("saved"); }
  catch { toast("未能更新模型来源，请刷新后重试", "error"); }
  finally { busy.value = false; }
}
</script>

<template>
  <SetCard :title="source.name">
    <template #aside><span class="badge">{{ source.enabled ? "已启用" : "未启用" }}</span></template>
    <div class="set-pad stack" :aria-busy="busy">
      <p class="muted small">成员使用各自在<RouterLink :to="{ path: '/account', query: { credential: source.credentialKind } }">账号页</RouterLink>连接的凭据，只能选择自己有权使用的方案和模型。</p>
      <UiCheckbox switch :model-value="source.enabled" :disabled="busy || state.me?.role !== 'owner'" :aria-label="'启用 ' + source.name" @change="v => update('enabled', v)">启用模型来源</UiCheckbox>
      <div class="row wrap">
        <UiCheckbox v-for="runtime in runtimes" :key="runtime" switch :model-value="source.runtimes[runtime].enabled" :disabled="busy || !source.enabled || state.me?.role !== 'owner'" :aria-label="source.name + ' · ' + runtimeNames[runtime]" @change="v => update(runtime, v)">{{ runtimeNames[runtime] }}</UiCheckbox>
      </div>
      <span v-if="source.enabled && !runtimes.some(r => source.runtimes[r].enabled)" class="muted small">还没有开放运行方式，成员暂时不能使用。</span>
    </div>
  </SetCard>
</template>
