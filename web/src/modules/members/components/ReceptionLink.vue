<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { get, put } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import { toast } from "../../../store";
import Skeleton from "../../../ui/Skeleton.vue";

type Settings = { url: string | null; enabled: boolean; problem: string | null; template: string; fields: Record<string, string> };
const path = "/api/lark/reception";
const data = ref<Settings>();
const template = ref("");
const busy = ref(false);
const error = ref("");
const link = ref<HTMLInputElement>();
const input = ref<HTMLInputElement>();
const example = computed(() => template.value.trim().replace(/\{(姓名|日期|时间|序号)\}/g, (_, key) => data.value?.fields[key] ?? ""));
const invalid = computed(() => {
  if (/[{}]/.test(template.value.replace(/\{(姓名|日期|时间|序号)\}/g, ""))) return "请使用下方列出的群名变量";
  return !example.value || [...example.value].length > 60 ? "替换变量后的群名需要 1 到 60 个字" : "";
});
async function load(enabled?: boolean) {
  if (enabled === false && !(await confirmDialog("停用签名建群链接？", { message: "原签名链接将失效。已创建的群和已发出的飞书入群链接不受影响。", danger: true, okText: "停用" }))) return;
  busy.value = true;
  error.value = "";
  try {
    data.value = enabled === undefined ? await get<Settings>(path) : await put<Settings>(path, { enabled, ...(enabled && { template: template.value.trim() }) });
    template.value = data.value.template;
    if (enabled !== undefined) toast(enabled ? "已保存签名建群链接" : "已停用签名建群链接", "ok");
  } catch (e) { error.value = (e as Error).message; }
  finally { busy.value = false; }
}
function insert(key: string) {
  const field = input.value;
  if (!field) return;
  if (field.value.length + key.length + 2 - ((field.selectionEnd ?? 0) - (field.selectionStart ?? 0)) > 120) return;
  field.setRangeText("{" + key + "}", field.selectionStart ?? 0, field.selectionEnd ?? 0, "end");
  template.value = field.value;
  field.focus();
}
async function copy() {
  if (!data.value?.url || !link.value) return;
  link.value.select();
  try {
    if (navigator.clipboard) await navigator.clipboard.writeText(data.value.url);
    else if (!document.execCommand("copy")) throw new Error();
    toast("链接已复制", "ok");
  } catch { toast("请手动复制选中的链接", "error"); }
}
onMounted(() => load());
</script>

<template>
  <h2 class="section-title">飞书签名建群</h2>
  <section class="card pad stack reception-link">
    <Skeleton v-if="busy && !data" variant="text" :rows="3" />
    <p v-if="error" role="alert" class="err">{{ error }}</p>
    <template v-if="data">
      <p class="small muted">把链接放在飞书签名里。拿到链接的人都能发起建群，你和机器人先入群，对方在飞书里自行加入。</p>
      <p v-if="data.problem" class="small muted">{{ data.problem }}</p>
      <template v-else>
        <div v-if="data.url" class="row">
          <input ref="link" class="input sm address" aria-label="签名建群链接" :value="data.url" readonly @focus="link?.select()" />
          <button type="button" class="btn sm" @click="copy">复制链接</button>
        </div>
        <label class="stack tight"><strong>群名模板</strong><input ref="input" class="input sm" v-model="template" maxlength="120" :disabled="busy" /></label>
        <div class="row wrap">
          <span class="small muted">插入变量</span>
          <button v-for="(_, key) in data.fields" :key="key" type="button" class="btn sm" :disabled="busy" @click="insert(String(key))">{{ key }}</button>
        </div>
        <p class="small sample" :class="{ err: invalid }" aria-live="polite">{{ invalid || '预览　' + example }}</p>
      </template>
      <div v-if="!data.problem || data.enabled" class="row wrap">
        <button v-if="!data.problem" type="button" class="btn primary sm" :disabled="busy || !!invalid || (data.enabled && template.trim() === data.template)" @click="load(true)">{{ data.enabled ? "保存模板" : "生成链接" }}</button>
        <button v-if="data.enabled" type="button" class="btn ghost sm danger" :disabled="busy" @click="load(false)">停用链接</button>
      </div>
    </template>
  </section>
</template>

<style scoped>
.reception-link .address { flex: 1; min-width: 0; }
.reception-link p { margin: 0; line-height: 1.7; overflow-wrap: anywhere; }
.reception-link .sample { color: var(--ink); }
.reception-link .sample.err { color: var(--danger); }
</style>
