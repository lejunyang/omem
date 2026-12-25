<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { get, put } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import { ownerCalled } from "../../../lib/owner-name";
import { state, toast } from "../../../store";
import MonoLine from "../../../ui/MonoLine.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";

type Settings = {
  url: string | null; enabled: boolean; problem: string | null; template: string; fields: Record<string, string>;
  rename: boolean; preview: string;
  /** 链接预览在机器人的飞书应用里登记：rule 是要填的地址（网页地址是 IP 时没有），seenAt 是飞书最近一次来取文案的日子。 */
  linkPreview: { rule: string | null; console: string; seenAt: string | null; manage: boolean } | null;
};
const path = "/api/lark/reception";
const data = ref<Settings>();
const template = ref("");
const rename = ref(true);
const preview = ref("");
const busy = ref(false);
const error = ref("");
const link = ref<HTMLInputElement>();
const input = ref<HTMLInputElement>();
const example = computed(() => template.value.trim().replace(/\{(姓名|日期|时间|序号)\}/g, (_, key) => data.value?.fields[key] ?? ""));
const invalid = computed(() => {
  if (/[{}]/.test(template.value.replace(/\{(姓名|日期|时间|序号)\}/g, ""))) return "请使用下方列出的群名变量";
  return !example.value || [...example.value].length > 60 ? "替换变量后的群名需要 1 到 60 个字" : "";
});
const dirty = computed(() => !!data.value && (template.value.trim() !== data.value.template || rename.value !== data.value.rename || preview.value.trim() !== data.value.preview));
async function load(enabled?: boolean) {
  if (enabled === false && !(await confirmDialog("停用签名建群链接？", { message: "原签名链接将失效。已创建的群和已发出的飞书入群链接不受影响。", danger: true, okText: "停用" }))) return;
  busy.value = true;
  error.value = "";
  try {
    data.value = enabled === undefined ? await get<Settings>(path) : await put<Settings>(path, { enabled, ...(enabled && { template: template.value.trim(), rename: rename.value, preview: preview.value.trim() || undefined }) });
    template.value = data.value.template;
    rename.value = data.value.rename;
    preview.value = data.value.preview;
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
const owner = ownerCalled(state.me);
onMounted(() => load());
</script>

<template>
  <h2 class="section-title">飞书签名建群</h2>
  <section class="card pad stack reception-link">
    <Skeleton v-if="busy && !data" variant="text" :rows="3" />
    <p v-if="error" role="alert" class="err">{{ error }}</p>
    <template v-if="data">
      <p class="small muted">把链接放在飞书个人签名里。拿到链接的人都能发起建群，你和机器人先入群，对方在飞书里自行加入。</p>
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
        <div class="opt">
          <div class="stack tight"><strong>聊起来后自动改群名</strong><span class="small muted">群里说清是什么事以后，按那件事改一次名；你手动改过名的群不动。</span></div>
          <UiCheckbox v-model="rename" switch :disabled="busy" aria-label="聊起来后自动改群名" />
        </div>
        <label class="stack tight">
          <strong>链接显示的文字</strong>
          <input class="input sm" v-model="preview" maxlength="60" :disabled="busy" />
          <span class="small muted">飞书里显示这句话，点开还是建群链接。这是飞书的“链接预览”，要先在机器人的应用里登记一次。</span>
        </label>
        <template v-if="data.linkPreview">
          <p v-if="!data.linkPreview.rule" class="small warn-text">现在还不能生效：omem 的网页地址是 IP，飞书只给域名做预览。<template v-if="data.linkPreview.manage">在 <router-link to="/settings?card=web-url">设置 → 设备</router-link> 里换成域名后再来登记。</template><template v-else>需要{{ owner }}换成域名。</template></p>
          <p v-else-if="data.linkPreview.seenAt" class="small done">已经生效，飞书最近一次来取这句话是 {{ data.linkPreview.seenAt }}。</p>
          <p v-else-if="!data.linkPreview.manage" class="small muted">飞书还没来取过这句话。如果签名里显示的一直是网址，请{{ owner }}在机器人的应用里登记链接预览。</p>
          <details v-if="data.linkPreview.rule && data.linkPreview.manage" class="small" :open="!data.linkPreview.seenAt">
            <summary>怎么登记</summary>
            <ol>
              <li>打开<a :href="data.linkPreview.console" target="_blank" rel="noopener noreferrer">机器人应用的开发者后台</a>，在“添加应用能力”里加上“链接预览”。</li>
              <li>URL 规则填 <MonoLine :text="data.linkPreview.rule" copy /></li>
              <li>在“事件与回调 → 回调配置”里用长连接接收，添加“拉取链接预览数据”（<span class="mono">url.preview.get</span>）。</li>
              <li>发布新版本。只有应用可用范围里的人看得到这句话，其他人看到的还是网址。</li>
            </ol>
          </details>
        </template>
      </template>
      <div v-if="!data.problem || data.enabled" class="row wrap">
        <button v-if="!data.problem" type="button" class="btn primary sm" :disabled="busy || !!invalid || (data.enabled && !dirty)" @click="load(true)">{{ data.enabled ? "保存" : "生成链接" }}</button>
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
.reception-link .done { color: var(--ok); }
.reception-link .tight { gap: 6px; min-width: 0; }
.reception-link .opt { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
.reception-link summary { width: fit-content; cursor: pointer; }
.reception-link ol { margin: 8px 0 0; padding-left: 20px; line-height: 1.8; }
.reception-link li { overflow-wrap: anywhere; }
.reception-link li :deep(.mono-line) { display: inline-flex; align-items: baseline; max-width: 100%; }
</style>
