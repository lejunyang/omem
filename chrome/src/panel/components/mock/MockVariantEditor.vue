<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { MockInterface, MockJson, MockVariant } from "../../../shared/mock/mock-set";
import { fromLabel, nextId, patchPreview, scenesUsingVariant, shortTime, variantKind } from "../../../shared/mock/panel/mock-view";
import { confirmDialog } from "../../../shared/ui/dialog";
import UiButton from "../../../shared/ui/controls/UiButton.vue";
import UiCheckbox from "../../../shared/ui/controls/UiCheckbox.vue";
import UiDiff from "../../../shared/ui/UiDiff.vue";
import UiInput from "../../../shared/ui/controls/UiInput.vue";
import UiSegmented from "../../../shared/ui/controls/UiSegmented.vue";
import UiSelect from "../../../shared/ui/controls/UiSelect.vue";
import UiTextarea from "../../../shared/ui/controls/UiTextarea.vue";
import type { MockEditor, RealResponse } from "../../use-mock-editor";
import MockJsonField from "./MockJsonField.vue";
import MockPairs from "./MockPairs.vue";

// 变体编辑（稿子 panel-mock、panel-mock-patch）：名字、用在几个场景；分段“固定返回 / 透传后改 / 脚本”；
// 固定返回：状态码、延迟、断网、响应头、响应体 JSON（校验、格式化、用真实响应填）；
// 透传后改：左边写 JSON 合并补丁，右边对着最近一次真实响应看套上去的差异；脚本：沿用原来的写法（拿到 request、response，返回新的 response）。
// 改的都是草稿里的这个变体（editor.edit），保存时才成新版本。

const props = defineProps<{ editor: MockEditor; api: MockInterface; variant: MockVariant }>();
const emit = defineEmits<{ removed: [] }>();

type Kind = "fixed" | "patch" | "script";
const kind = computed<Kind>(() => {
  const value = variantKind(props.variant);
  return value === "fail" ? "fixed" : value;
});
const kinds = [
  { value: "fixed" as const, label: "固定返回" },
  { value: "patch" as const, label: "透传后改" },
  { value: "script" as const, label: "脚本" }
];
const STATUSES = [200, 201, 204, 301, 302, 304, 400, 401, 403, 404, 409, 422, 429, 500, 502, 503, 504];
const STATUS_TEXT: Record<number, string> = { 200: "OK", 201: "Created", 204: "No Content", 301: "Moved", 302: "Found", 304: "Not Modified", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 409: "Conflict", 422: "Unprocessable", 429: "Too Many", 500: "Server Error", 502: "Bad Gateway", 503: "Unavailable", 504: "Timeout" };
const statusOptions = computed(() => [
  ...(kind.value === "patch" ? [{ value: 0, label: "沿用真实" }] : []),
  ...STATUSES.map((code) => ({ value: code, label: `${code} ${STATUS_TEXT[code]}` })),
  ...(props.variant.status && !STATUSES.includes(props.variant.status) ? [{ value: props.variant.status, label: String(props.variant.status) }] : [])
]);
const SCRIPT_TEMPLATE = `// request: { method, url, headers, body }；response: 真实响应 { status, headers, body }
// 返回新的 response，例如改一个字段：
const data = JSON.parse(response.body || "{}");
return { ...response, body: JSON.stringify(data) };`;

const scenes = computed(() => scenesUsingVariant(props.editor.draft.value!.content, props.api.id, props.variant.id));
const jsonField = ref<InstanceType<typeof MockJsonField>>();

/** 改这个变体：回调里直接改 */
function update(change: (variant: MockVariant) => void): void {
  props.editor.edit(() => change(props.variant));
}

function setKind(next: Kind): void {
  update((variant) => {
    delete variant.fail;
    if (next === "fixed") {
      delete variant.passthrough;
      delete variant.patch;
      delete variant.script;
      variant.status ??= 200;
      if (variant.body === undefined) variant.body = {};
    } else if (next === "patch") {
      delete variant.body;
      delete variant.script;
      variant.passthrough = true;
      variant.patch ??= {};
    } else {
      delete variant.body;
      delete variant.patch;
      delete variant.passthrough;
      variant.script ||= SCRIPT_TEMPLATE;
    }
  });
}

/** 断网和响应体互斥（schema 要求）：开了断网先收起响应体和响应头，关掉时给一个空对象接着写 */
function setFail(on: boolean): void {
  update((variant) => {
    if (on) {
      variant.fail = true;
      delete variant.body;
      delete variant.headers;
    } else {
      delete variant.fail;
      variant.body ??= {};
    }
  });
}

function setNumber(key: "status" | "delayMs", raw: unknown): void {
  const value = Number(raw);
  update((variant) => {
    if (!Number.isFinite(value) || value <= 0) delete variant[key];
    else variant[key] = Math.round(value);
  });
}

// 最近一次真实响应：用真实响应填、透传后改的预览都对着它
const real = ref<RealResponse | null>(null);
const realLoading = ref(false);
async function loadReal(): Promise<void> {
  realLoading.value = true;
  try {
    real.value = await props.editor.realFor(props.api);
  } finally {
    realLoading.value = false;
  }
}
watch(() => [props.api.id, props.variant.id, kind.value] as const, () => void loadReal(), { immediate: true });

const fillError = ref("");
async function fillFromReal(): Promise<void> {
  fillError.value = "";
  await loadReal();
  const body = real.value?.body;
  if (body === undefined) {
    fillError.value = "还没有这个接口的真实响应：在页面上触发一次这个请求（网络页能看到它），再点一次。";
    return;
  }
  let value: MockJson;
  try {
    value = JSON.parse(body) as MockJson;
  } catch {
    value = body;
  }
  update((variant) => {
    variant.body = value;
    if (real.value?.status) variant.status = real.value.status;
  });
}

const preview = computed(() => (real.value?.body === undefined ? null : patchPreview(real.value.body, props.variant.patch)));

function duplicate(): void {
  props.editor.edit(() => {
    const id = nextId(props.api.variants, props.variant.id);
    props.api.variants.push({ ...JSON.parse(JSON.stringify(props.variant)), id, label: `${props.variant.label}（副本）`, from: { kind: "manual" } });
    props.editor.selectedVariant.value = id;
  });
}

async function remove(): Promise<void> {
  const used = scenes.value;
  const ok = await confirmDialog(`删掉变体「${props.variant.label}」？`, {
    message: used ? `有 ${used} 个场景用到它，删掉以后那些场景里这个接口回到默认变体。保存前都能放弃。` : "保存前都能放弃。",
    okText: "删掉",
    danger: true
  });
  if (!ok) return;
  props.editor.edit(() => {
    props.api.variants.splice(props.api.variants.indexOf(props.variant), 1);
  });
  emit("removed");
}
</script>

<template>
  <div class="mke-variant" data-testid="mock-variant-editor">
    <div class="mke-variant-head">
      <UiInput
        class="mke-variant-name"
        :model-value="variant.label"
        aria-label="变体的名字"
        data-testid="mock-variant-name"
        @update:model-value="(value) => update((item) => (item.label = value))"
      />
      <span class="ui-grow" />
      <span class="ui-muted mke-used">用在 {{ scenes }} 个场景</span>
      <UiButton size="sm" variant="ghost" icon="copy" label="复制一份" @click="duplicate" />
      <UiButton size="sm" variant="ghost" icon="trash" label="删掉这个变体" data-testid="mock-variant-delete" @click="remove" />
    </div>
    <p v-if="variant.from" class="mke-from">出处：{{ fromLabel(variant.from) }}</p>
    <UiSegmented :model-value="kind" :options="kinds" aria-label="这个变体怎么返回" block data-testid="mock-variant-kind" @change="(value) => setKind(value as Kind)" />

    <template v-if="kind === 'fixed'">
      <div class="mke-grid3">
        <label class="ui-field">
          <span class="ui-field-label">状态码</span>
          <UiSelect :model-value="variant.status ?? 200" :options="statusOptions" aria-label="状态码" data-testid="mock-variant-status" @change="(value) => setNumber('status', value)" />
        </label>
        <label class="ui-field">
          <span class="ui-field-label">延迟（毫秒）</span>
          <UiInput :model-value="String(variant.delayMs ?? 0)" type="number" min="0" aria-label="延迟毫秒" data-testid="mock-variant-delay" @update:model-value="(value) => setNumber('delayMs', value)" />
        </label>
        <div class="ui-field">
          <span class="ui-field-label">断网</span>
          <UiCheckbox switch :model-value="!!variant.fail" data-testid="mock-variant-fail" @change="setFail">请求发出后失败</UiCheckbox>
        </div>
      </div>
      <template v-if="!variant.fail">
        <div class="mke-sub">
          <h4>响应头</h4>
        </div>
        <MockPairs
          :model-value="variant.headers"
          key-label="响应头名"
          value-label="响应头的值"
          key-placeholder="content-type"
          value-placeholder="application/json"
          add-text="一行"
          testid="mock-variant-headers"
          @change="(value) => update((item) => (value ? (item.headers = value) : delete item.headers))"
        />
        <div class="mke-sub">
          <h4>响应体 · JSON</h4>
          <span class="ui-grow" />
          <button type="button" class="ui-link" @click="jsonField?.format()">格式化</button>
          <button type="button" class="ui-link" data-testid="mock-variant-fill" @click="fillFromReal">用真实响应填</button>
        </div>
        <p v-if="fillError" class="mke-hint is-warn">{{ fillError }}</p>
        <MockJsonField
          ref="jsonField"
          :model-value="variant.body"
          label="响应体"
          allow-text
          testid="mock-variant-body"
          @change="(value) => update((item) => (value === undefined ? delete item.body : (item.body = value)))"
        />
      </template>
      <p v-else class="mke-hint">页面会看到这个请求失败（和断网一样），延迟到了才失败。</p>
    </template>

    <template v-else-if="kind === 'patch'">
      <p class="mke-hint">先拿到真实响应，再套上下面的补丁（JSON 合并补丁）。只写要改的字段，其余照真实的来；值写 null 是删掉这个字段，数组整个替换。</p>
      <div class="mke-patch">
        <div class="mke-patch-left">
          <div class="mke-sub"><h4>补丁</h4></div>
          <MockJsonField
            :model-value="variant.patch"
            label="补丁"
            :rows="8"
            testid="mock-variant-patch"
            @change="(value) => update((item) => (value === undefined ? delete item.patch : (item.patch = value)))"
          />
          <div class="mke-grid2">
            <label class="ui-field">
              <span class="ui-field-label">状态码</span>
              <UiSelect :model-value="variant.status ?? 0" :options="statusOptions" aria-label="状态码" @change="(value) => setNumber('status', value)" />
            </label>
            <label class="ui-field">
              <span class="ui-field-label">延迟（毫秒）</span>
              <UiInput :model-value="String(variant.delayMs ?? 0)" type="number" min="0" aria-label="延迟毫秒" @update:model-value="(value) => setNumber('delayMs', value)" />
            </label>
          </div>
        </div>
        <div class="mke-patch-right" data-testid="mock-patch-preview">
          <div class="mke-sub">
            <h4>套上以后</h4>
            <span class="ui-grow" />
            <span v-if="real" class="ui-muted">对着 {{ shortTime(real.at) }} 的真实响应</span>
            <UiButton size="xs" variant="ghost" icon="refresh" label="再找一次真实响应" :busy="realLoading" @click="loadReal" />
          </div>
          <p v-if="!real" class="mke-hint">还没有这个接口的真实响应：在页面上触发一次这个请求（网络页能看到它），再点右上角刷新。</p>
          <p v-else-if="preview?.error" class="mke-hint is-warn">{{ preview.error }}</p>
          <UiDiff v-else-if="preview" :lines="preview.lines" :context="2" />
        </div>
      </div>
    </template>

    <template v-else>
      <p class="mke-hint">拿到 request（method、url、headers、body）和真实的 response（status、headers、body 都是字符串），返回新的 response。脚本在扩展的沙箱里跑，读不到页面。</p>
      <UiTextarea
        mono
        :rows="12"
        :model-value="variant.script ?? ''"
        aria-label="脚本"
        data-testid="mock-variant-script"
        @update:model-value="(value) => update((item) => (item.script = value))"
      />
    </template>
  </div>
</template>
