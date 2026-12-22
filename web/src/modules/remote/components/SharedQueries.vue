<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { get, del, post } from "../../../api";
import { relTime, toast } from "../../../store";
import { confirmDialog } from "../../../lib/dialog";
import SideSheet from "../../../ui/SideSheet.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import VirtualList from "../../../ui/VirtualList.vue";
import QueryEditor from "./QueryEditor.vue";
import QueryShare from "./QueryShare.vue";
import { lookup, newShare, validShare, delivery, deliveryHint, type Catalog, type Grant, type Query } from "../lib/queries";

const route = useRoute(), router = useRouter();
const data = ref<Catalog>();
const error = ref("");
const pane = ref("list");
const creating = ref(false);
const recording = ref("");
const activeId = ref("");
const active = computed(() => data.value?.queries?.find(q => q.id === activeId.value));
const adding = ref(false);
const busy = ref(false);
const share = ref(newShare());
const sites = computed(() => {
  const groups = new Map<string,Query[]>();
  for (const q of data.value?.queries ?? []) {
    const list = groups.get(q.request.origin) || [];
    list.push(q);
    groups.set(q.request.origin, list);
  }
  return [...groups];
});
const status = (g: Grant) => data.value?.lending === "off" ? "已停用" : g.expires <= Date.now() ? "已到期" : g.paused ? "已暂停" : g.mode==="auto" && data.value?.lending==="auto" ? "直接查询" : "先问我";
const count = (q: Query) => q.grants.filter(g => !g.paused && g.expires>Date.now()).length;
const date = (at: number) => new Date(at).toLocaleDateString("zh-CN");
const group = (id:string) => lookup(data.value?.groups || [], id);
const person = (id:string) => lookup(data.value?.members || [], id);
async function load() {
  error.value = "";
  try { data.value = await get<Catalog>("/api/queries/list"); }
  catch (e) { error.value = (e as Error).message; }
}
onMounted(async () => {
  await load();
  if (data.value?.manage && typeof route.query.recording==="string") {
    recording.value = route.query.recording;
    creating.value = true;
    void router.replace({ query:{...route.query,recording:undefined} });
  }
});
async function change(action: "add" | "pause" | "resume" | "revoke" | "delete" | "mode" | "audience", grantId?:string) {
  const q = active.value;
  if (!q || busy.value) return;
  const grant = q.grants.find(g => g.id === grantId);
  const mode = grant?.mode === "confirm" ? "auto" : "confirm";
  const audience = grant?.audience === "private" ? "group" : "private";
  if (action === "mode" || action === "audience") {
    if (!grant) return;
    const label = action === "audience" ? delivery(audience) : mode === "auto" ? "直接查询" : "先问我";
    const scope = grant.members.map(person).join("、") + "在「" + group(grant.chat) + "」使用「" + q.name + "」";
    const message = action === "audience"
      ? scope + "。从下次提问起，" + deliveryHint(audience)
      : scope + (mode === "auto" ? "时，无需你逐次批准。" : "时，每次都需你批准。") + delivery(grant.audience) + "，原限额和到期时间不变。";
    if (!await confirmDialog("改为「" + label + "」？", { message, okText: "改为" + label })) return;
  }
  if (action==="delete" || action==="revoke" || action==="resume") {
    const msg = action==="delete" ? "删除查询并收回全部授权" : action==="revoke" ? "收回这条授权" : "恢复这条授权";
    if (!await confirmDialog(msg+"？",{ message:q.name, okText:msg, danger:action!=="resume" })) return;
  }
  busy.value = true;
  try {
    const url = "/api/queries/"+q.id;
    if (action==="delete") await del(url);
    else if (action === "audience") await post(url+"/grants", { action, grantId, since: grant?.since, audience });
    else if (action === "mode") await post(url+"/grants", { action, grantId, since: grant?.since, mode });
    else await post(url+"/grants",action==="add" ? {action,grant:share.value} : {action,grantId});
    adding.value = false;
    await load();
  } catch (e) { toast((e as Error).message,"error"); }
  finally { busy.value = false; }
}
</script>

<template>
  <section v-if="error || !data || data.manage || data.available.length || data.records.length" class="stack queries">
    <div class="row wrap">
      <h2 class="section-title grow">共享查询</h2>
      <button class="btn ghost sm" @click="load">刷新</button>
      <button v-if="data?.manage" class="btn sm" @click="recording=''; creating=true">＋ 新建查询</button>
    </div>
    <p v-if="error" role="alert" class="warn-text">{{ error }}</p>
    <Skeleton v-else-if="!data" variant="text" :rows="2" />
    <div v-else class="card pad stack">
      <UiSegmented v-model="pane" size="sm" aria-label="共享查询" :options="[{value:'list',label:data.manage?'我共享的':'我能用的'},{value:'log',label:'调用记录'}]" />
      <p v-if="data.lending==='off'" class="warn-text small">管理员关闭了凭据出借，所有共享查询暂停使用。</p>
      <template v-if="pane==='log'">
        <div v-if="!data.records.length" class="small muted">还没有调用记录。</div>
        <VirtualList v-else :items="data.records" :item-key="(_,i)=>i" v-slot="{item}">
          <div class="line row wrap">
            <div class="grow">{{ item.name }}
              <div class="small muted">{{ data.manage ? person(item.actor)+' · ' : '' }}{{ group(item.chat) }} · {{ relTime(item.at) }}</div>
            </div>
            <span class="small">{{ item.action==='queries.done'?'已完成':item.action==='queries.start'?'发起查询':'未完成' }}</span>
          </div>
        </VirtualList>
      </template>
      <template v-else-if="data.manage">
        <p class="small muted">把常用的只读查询开放给指定群里的成员。成员只能填你开放的参数，看你勾选的字段。</p>
        <div v-if="!sites.length" class="row wrap">
          <span class="grow small">{{ data.recordings.length ? '可以从已有录制里选一个接口试查。' : '还没有查询。可以录一次操作或手动填接口地址。' }}</span>
          <router-link to="/remote" class="btn ghost sm">去录制</router-link>
        </div>
        <div v-for="[site,queries] in sites" :key="site">
          <strong>{{ site }}</strong>
          <div v-for="q in queries" :key="q.id" class="line row wrap">
            <div class="grow">{{ q.name }}
              <div class="small muted">{{ q.identity.name }} · {{ q.identity.label }} · {{ count(q)?count(q)+' 条有效授权':'未共享' }}
                <span v-if="!data.browsers.some(b=>b.browserId===q.request.browserId)" class="warn-text"> · 浏览器离线</span>
              </div>
            </div>
            <button class="btn sm" @click="activeId=q.id; adding=false">管理</button>
          </div>
        </div>
      </template>
      <template v-else>
        <div v-for="q in data.available" :key="q.id+q.chat" class="line">
          {{ q.name }} · {{ delivery(q.audience) }}
          <p class="muted small">在「{{ group(q.chat) }}」提问 · 有效至 {{ date(q.expires) }}</p>
          <div class="small">{{ q.fields.join('、') }}</div>
        </div>
      </template>
    </div>
    <QueryEditor v-if="data?.manage && creating" :data="data" :recording="recording" @close="creating=false" @saved="creating=false; load()" />
    <SideSheet v-if="data?.manage && active" label="管理共享查询" :width="560" @close="activeId=''">
      <template #head><strong>管理共享查询</strong></template>
      <div class="stack queries">
        <strong>{{ active.name }}</strong>
        <div class="small muted">{{ active.identity.name }} · {{ active.identity.label }}</div>
        <code>GET　{{ active.request.origin }}{{ active.request.path }}</code>
        <div v-for="p in active.request.params" :key="p.name" class="small">{{ p.name }} · {{ p.mode==='fixed'?'固定为 '+p.value:p.mode==='integer'?'正整数':'标识符' }}</div>
        <div v-if="active.request.managed" class="small">核实账号　{{ active.request.managed.probe }} · {{ active.request.managed.field }}</div>
        <div v-if="active.request.filter" class="small">仅保留 {{ active.request.filter.array }} 中 {{ active.request.filter.key }} = {{ active.request.filter.equals }} 的记录</div>
        <div class="small">返回 {{ active.fields.map(f=>f.path).join('、') }}</div>
        <div v-for="g in active.grants" :key="g.id" class="line stack">
          <strong>{{ group(g.chat) }}</strong>
          <span>{{ g.members.map(person).join("、") }}</span>
          <div class="row wrap">
            <strong>{{ status(g) }}</strong>
            <button v-if="!g.paused && g.expires > Date.now() && data.lending === 'auto'" class="btn sm" :disabled="busy" @click="change('mode',g.id)">
              {{ g.mode === 'confirm' ? '改为直接查询' : '改为先问我' }}
            </button>
            <span v-else-if="!g.paused && g.expires > Date.now() && data.lending === 'confirm'" class="muted small">凭据出借设置要求每次先问你</span>
          </div>
          <div class="row wrap">
            <strong>{{ delivery(g.audience) }}</strong>
            <button v-if="!g.paused && g.expires > Date.now() && data.lending !== 'off'" class="btn sm" :disabled="busy" @click="change('audience',g.id)">
              {{ g.audience === 'private' ? '改为在原群分析回答' : '改为仅通知提问人' }}
            </button>
          </div>
          <div class="small muted">每人每 24 小时 {{ g.limit }} 次 · 至 {{ date(g.expires) }}</div>
          <div class="row wrap">
            <button v-if="g.expires>Date.now()" class="btn sm" :disabled="busy" @click="change(g.paused?'resume':'pause',g.id)">{{ g.paused?'恢复':'暂停' }}</button>
            <button class="btn sm danger" :disabled="busy" @click="change('revoke',g.id)">收回</button>
          </div>
        </div>
        <QueryShare v-if="adding" v-model="share" :data="data" />
      </div>
      <template #foot>
        <template v-if="adding">
          <button class="btn ghost" @click="adding=false">取消</button><span class="grow" />
          <button class="btn accent" :disabled="busy || !validShare(share)" @click="change('add')">确认共享</button>
        </template>
        <template v-else>
          <button class="btn danger" :disabled="busy" @click="change('delete')">删除查询</button><span class="grow" />
          <button class="btn accent" :disabled="busy || data.lending==='off'" @click="share=newShare(); adding=true">添加授权</button>
        </template>
      </template>
    </SideSheet>
  </section>
</template>

<style scoped>
.queries { overflow-wrap:anywhere; min-width:0; }
.grow { flex:1; min-width:0; }
.line { padding:12px 0; border-top:1px solid var(--line); margin-top:8px; }
.line:last-child { padding-bottom:0; }
h2 { margin:0; }
</style>
