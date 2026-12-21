<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { get, post } from "../../../api";
import { toast } from "../../../store";
import UiSelect from "../../../ui/UiSelect.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import SideSheet from "../../../ui/SideSheet.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import VirtualList from "../../../ui/VirtualList.vue";
import QueryShare from "./QueryShare.vue";
import { newShare, validShare, type Catalog, type Endpoint, type Trial } from "../lib/queries";

const props = defineProps<{ data: Catalog; recording?: string }>();
const emit = defineEmits<{ close: []; saved: [] }>();
const source = ref((props.recording || props.data.recordings.length) ? "record" : "manual");
const recording = ref(props.recording || props.data.recordings[0]?.id || "");
const profiles = props.data.profiles ?? [];
const mode = ref(props.data.browsers.length ? "extension" : "managed");
const managed = computed(() => mode.value === "managed");
const browser = ref(props.data.browsers[0]?.browserId ?? "");
const profile = ref(profiles.length === 1 ? profiles[0] : "");
const probe = ref("");
const field = ref("");
const profileOptions = profiles.map(name => ({ value:name, label:name }));
const canTest = computed(() => managed.value ? profile.value && probe.value && field.value : browser.value);
const entries = ref<Endpoint[]>([]);
const loading = ref(false);
const search = ref("");
const chosen = ref<number[]>([]);
type Draft = { name:string; entry:Endpoint; fields:string[]; filter:{array:string; key:string; equals:string}; trial?:Trial };
const drafts = ref<Draft[]>([]);
const ready = computed(() => drafts.value.length > 0 && drafts.value.every(d=>d.name.trim() && d.trial && d.fields.length));
function pick(i:number) {
  const ids = chosen.value;
  if (ids.includes(i)) chosen.value = ids.filter(id=>id!==i);
  else if (ids.length < 5) chosen.value.push(i);
}
function blocked(i:number) {
  return !chosen.value.includes(i) && (chosen.value.length >= 5 ||
    !!chosen.value.length && entries.value[chosen.value[0]].origin !== entries.value[i].origin);
}
const manual = ref("");
const stage = ref(1);
const editor = ref<HTMLElement>();
watch(stage, () => editor.value?.parentElement?.scrollTo(0, 0), { flush: "post" });

const share = ref(newShare());
const busy = ref(false);
const error = ref("");
const records = computed(() => props.data.recordings.map(r => ({
  value:r.id, label:r.goal || r.skill || "未命名录制", hint:r.createdAt.slice(0,10) + " " + (r.skill || ""),
})));
const filtered = computed(() => entries.value.map((e,i) => ({ ...e, i })).filter(e =>
  [e.origin,e.path,...e.params.map(p=>p.name)].join(" ").toLowerCase().includes(search.value.toLowerCase().trim())));
function preview(d: Draft) {
  const selected = d.trial?.fields.filter(f=>d.fields.includes(f.path)) ?? [];
  return JSON.stringify(Object.fromEntries(selected.map(f=>[f.path, f.value])), null, 2);
}
const modes = [{value:"fixed",label:"固定值"},{value:"integer",label:"正整数"},{value:"identifier",label:"标识符"}];
const browsers = computed(() => props.data.browsers.map(b=>({ value:b.browserId, label:b.name, hint:b.sites.slice(0,4).join("、") })));
async function load() {
  if (!recording.value) return;
  const id = recording.value;
  loading.value = true;
  entries.value = [];
  error.value = "";
  chosen.value = [];
  try {
    const list = await get<Endpoint[]>("/api/queries/recordings/"+encodeURIComponent(id));
    if (id === recording.value) entries.value = list;
  } catch (e) { if (id === recording.value) error.value = (e as Error).message; }
  finally { if (id === recording.value) loading.value = false; }
}
onMounted(load);
watch(recording, load);
watch([browser, mode, profile, probe, field], () => drafts.value.forEach(reset));
function reset(d:Draft) {
  d.trial = undefined;
  d.fields = [];
}
function next() {
  error.value = "";
  let selected: Endpoint[];
  if (source.value === "manual") {
    const url = URL.parse(manual.value.trim());
    if (!url || url.protocol !== "https:" || url.username || url.password || url.hash)
      return void (error.value = "请填完整的 HTTPS 接口地址，去掉账号、密码和片段。");
    selected = [{ origin:url.origin, path:url.pathname, params:[...url.searchParams].map(([name,value]) => ({ name, value, mode:"fixed" })) }];
  } else selected = chosen.value.map(i=>entries.value[i]);
  drafts.value = selected.map(item=>({
    entry:{ ...item, params:item.params.map(p => ({...p})) },
    name:item.path.split("/").filter(Boolean).slice(-2).join(" / "), fields:[], filter:{array:"",key:"",equals:""},
  }));
  stage.value = 2;
}
const testing = ref(-1);
async function test(d:Draft, index:number) {
  const {origin,path,params} = d.entry;
  busy.value = true;
  testing.value = index;
  reset(d);
  error.value = "";
  try {
    d.trial = await post<Trial>("/api/queries/preview", {
      request:{
        ...(managed.value ? { browserId:"managed:"+profile.value, managed:{ profile:profile.value, probe:probe.value, field:field.value } } : { browserId:browser.value }),
        ...(Object.values(d.filter).some(Boolean) && { filter:d.filter }),
        origin, path, params:params.map(({name,mode,value})=>mode==="fixed"?{name,mode,value}:{name,mode}) },
      input:Object.fromEntries(params.filter(p=>p.mode!=="fixed").map(p=>[p.name,p.value])),
    });
  } catch (e) { error.value = (e as Error).message; }
  finally { busy.value = false; testing.value = -1; }
}
async function save(withGrant: boolean) {
  if (!ready.value) return;
  busy.value = true;
  error.value = "";
  try {
    const selections = drafts.value.map(d=>({token:d.trial!.token,fields:d.fields,name:d.name}));
    await post("/api/queries/create", { selections, ...(withGrant && {grant:share.value}) });
    toast(withGrant ? "已保存并共享查询" : "已保存，只有你能管理");
    emit("saved");
  } catch (e) { error.value = (e as Error).message; }
  finally { busy.value = false; }
}
</script>

<template>
  <SideSheet label="新建共享查询" :tag="stage+' / 3'" :width="590" @close="emit('close')">
    <template #head><strong>新建共享查询</strong></template>
    <div ref="editor" class="stack editor" :inert="busy">
      <template v-if="stage === 1">
        <h2>选择只读接口</h2>
        <UiSegmented v-model="source" aria-label="接口来源" :options="[{ value:'record',label:'从录制选择' },{ value:'manual',label:'手动填写' }]" />
        <template v-if="source==='record'">
          <UiSelect v-if="records.length" v-model="recording" width="100%" :options="records" aria-label="录制" />
          <p v-else class="muted small">还没有完成的录制。可以去<router-link to="/remote">远程</router-link>录一次，或手动填写。</p>
          <Skeleton v-if="loading" variant="text" :rows="4" />
          <template v-else-if="entries.length">
            <input v-model="search" type="search" class="input" placeholder="搜索网站、路径或参数" aria-label="搜索接口" />
            <div class="small muted">已选 {{ chosen.length }}/5 · 只列成功的 HTTPS GET。同一网站可选多项，保存后能单独收回。</div>
            <VirtualList :items="filtered" :item-key="item => item.i" :estimate="70" v-slot="{item}">
              <button class="endpoint" :disabled="blocked(item.i)" :class="{picked:chosen.includes(item.i)}" :aria-pressed="chosen.includes(item.i)" @click="pick(item.i)">
                <strong>{{ chosen.includes(item.i) ? "✓ " : "" }}GET　{{ item.path }}</strong>
                <span class="small muted">{{ item.origin }} {{ item.step ? ' · 第 '+item.step+' 步' : '' }} · {{ item.params.map(p=>p.name).join('、') || '无参数' }}</span>
              </button>
            </VirtualList>
            <div v-if="!filtered.length" class="muted">没有匹配的接口。</div>
          </template>
          <div v-else-if="recording && !error" class="muted">没有可用的只读请求。可以选择其他录制或手动填写。</div>
        </template>
        <label v-else class="field">接口地址
          <input v-model="manual" class="input" placeholder="https://shop.example.test/orders?id=123" />
          <small class="muted">包含示例参数，不要填令牌、签名或其他凭据。</small>
        </label>
      </template>
      <template v-else-if="stage === 2">
        <h2>试查并选择返回字段</h2>
        <UiSegmented v-if="profiles.length && data.browsers.length" v-model="mode" aria-label="登录来源"
          :options="[{value:'extension',label:'Chrome 扩展'},{value:'managed',label:'受管浏览器'}]" />
        <template v-if="managed && profiles.length">
          <div class="field">远程页的长期资料
            <UiSelect v-model="profile" aria-label="长期资料" :options="profileOptions" width="100%" placeholder="选择已登录的资料" />
            <small class="muted">查询时自动打开这份资料，成员只能使用你选定的接口。</small>
          </div>
          <label class="field">当前账号的只读接口
            <input v-model.trim="probe" class="input" placeholder="/api/me" />
            <small class="muted">只填 {{ drafts[0]?.entry.origin }} 下的路径，不带参数。</small>
          </label>
          <label class="field">账号唯一标识的字段路径
            <input v-model.trim="field" class="input" placeholder="$.data.id" />
            <small class="muted">每次查询前后都核对这个字段，账号变化时停止返回结果。</small>
          </label>
        </template>
        <div v-else class="field">使用哪台 Chrome
          <UiSelect v-model="browser" aria-label="浏览器" :options="browsers" width="100%" placeholder="没有在线的浏览器" />
          <small class="muted">请在扩展里允许这个网站，保留已登录的页面，启用一个带身份探针的档案。探针应读取唯一账号标识。</small>
          <small v-if="!profiles.length" class="muted">在 Linux 上也可以先到<router-link to="/remote">远程页</router-link>建立长期资料并登录。</small>
        </div>
        <div class="note small">请确认网站允许代查，所选接口只读。每次试查都会用你的登录发出一次真实请求。</div>
        <div v-for="(d,index) in drafts" :key="index" class="stack query">
          <div class="mono">{{ drafts.length>1 ? (index+1)+' / '+drafts.length+' · ' : '' }}GET　{{ d.entry.origin }}{{ d.entry.path }}</div>
          <label class="field">查询名称<input v-model="d.name" class="input" maxlength="80" placeholder="例如 查询订单状态" /></label>
          <template v-if="d.entry.params.length">
            <strong>查询参数</strong>
            <div class="small muted">固定值会保存。其他参数由助手传入，输入框里只填试查样例。标识符允许字母、数字、下划线和短横线。</div>
            <div v-for="(p,i) in d.entry.params" :key="i" class="param">
              <code>{{ p.name }}</code>
              <UiSelect v-model="p.mode" @change="reset(d)" :options="modes" :aria-label="p.name+' 的取值方式'" width="100%" />
              <input v-model="p.value" @input="reset(d)" class="input" :placeholder="p.mode==='fixed'?'固定值':'试查样例'" :aria-label="p.name+' 的值'" />
            </div>
          </template>
          <details>
            <summary>筛选返回列表（可选）{{ d.filter.array ? ' · '+d.filter.array : '' }}</summary>
            <div class="stack" @input="reset(d)">
              <small class="muted">只保留顶层列表中字段值相等的记录。筛选条件保存后，成员不能修改。</small>
              <label class="field">列表名称<input class="input" v-model.trim="d.filter.array" placeholder="例如 items" /></label>
              <label class="field">记录中的字段<input class="input" v-model.trim="d.filter.key" placeholder="例如 type" /></label>
              <label class="field">等于<input class="input" v-model="d.filter.equals" placeholder="例如 delivery" /></label>
            </div>
          </details>
          <div class="row wrap">
            <button class="btn" :disabled="!canTest || busy" @click="test(d,index)">{{ testing===index ? '正在试查…' : '试查' }}</button>
            <span v-if="d.trial" class="small">已核实 {{ d.trial.profile }} · {{ d.trial.label }}</span>
          </div>
          <template v-if="d.trial">
            <strong>允许返回的字段 · 已选 {{ d.fields.length }}/30</strong>
            <VirtualList :items="d.trial.fields" :item-key="f=>f.path" v-slot="{item}">
              <div class="leaf">
                <UiCheckbox v-model="d.fields" :value="item.path" :disabled="d.fields.length>=30 && !d.fields.includes(item.path)">{{ item.path }}</UiCheckbox>
                <span class="small muted">{{ JSON.stringify(item.value).slice(0,160) }}</span>
              </div>
            </VirtualList>
            <div v-if="d.fields.length" class="field">结果预览<pre>{{ preview(d) }}</pre></div>
          </template>
        </div>
      </template>
      <template v-else>
        <h2>共享 {{ drafts.length }} 项查询</h2>
        <div class="small muted">{{ drafts[0].entry.origin }} · {{ drafts[0].trial?.profile }} · {{ drafts[0].trial?.label }}</div>
        <details v-for="(d,i) in drafts" :key="i">
          <summary>{{ d.name }} · {{ d.fields.length }} 个字段</summary>
          <div class="small muted">GET {{ d.entry.path }}</div>
          <div v-if="d.filter.array" class="small muted">仅保留 {{ d.filter.array }} 中 {{ d.filter.key }} = {{ d.filter.equals }} 的记录</div>
          <pre>{{ preview(d) }}</pre>
        </details>
        <QueryShare v-model="share" :data="data" />
      </template>
    </div>
    <template #foot>
      <div v-if="error" role="alert" class="err">{{ error }}</div>
      <button v-if="stage>1" class="btn ghost" :disabled="busy" @click="stage--; error=''">上一步</button>
      <span class="grow" />
      <button v-if="stage===1" class="btn accent" :disabled="source==='record' ? !chosen.length : !manual.trim()" @click="next">下一步</button>
      <template v-else-if="stage===2">
        <button class="btn" :disabled="busy || !ready" @click="save(false)">仅保存</button>
        <button class="btn accent" :disabled="data.lending==='off' || busy || !ready" @click="stage=3">设置共享</button>
      </template>
      <button v-else class="btn accent" :disabled="busy || !validShare(share)" @click="save(true)">确认共享</button>
    </template>
  </SideSheet>
</template>

<style scoped>
.editor { overflow-wrap:anywhere; }
h2 { font-size:18px; margin:0; }
.grow { flex:1; }
.endpoint { display:grid; gap:4px; text-align:left; width:100%; color:var(--ink); border:1px solid transparent; background:transparent; padding:12px; border-radius:8px; overflow-wrap:anywhere; cursor:pointer; }
.query + .query { border-top:1px solid var(--line); padding-top:16px; }
.endpoint:disabled { color:var(--muted); cursor:default; }
.endpoint:hover:not(:disabled) { background:var(--hover); }
.endpoint.picked { background:var(--accent-soft); border-color:var(--accent); }
.param { display:grid; grid-template-columns:minmax(0,1fr) 114px minmax(0,1fr); align-items:center; gap:8px; }
.leaf { display:grid; gap:3px; padding:8px 0; border-bottom:1px solid var(--line); }
.leaf span { padding-left:24px; }
.note,pre { background:var(--sunken); padding:12px; border-radius:8px; white-space:pre-wrap; }
.err { width:100%; color:var(--danger); overflow-wrap:anywhere; }
@media (max-width:480px) { .param { grid-template-columns:110px minmax(0,1fr); } .param code { grid-column:1/-1; } }
</style>
