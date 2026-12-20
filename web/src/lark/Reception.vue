<script setup lang="ts">
import { onMounted, ref } from "vue";
import Icon from "../ui/Icon.vue";
import Skeleton from "../ui/Skeleton.vue";

const key = location.hash.slice("#/reception/".length);
const storageKey = "omem-reception-" + key;
const host = ref("");
const nonce = ref("");
const url = ref("");
const busy = ref(false);
const error = ref("");
const expired = ref(false);
const refresh = () => location.reload();

// The two public requests never send omem cookies or an API token.
async function request<T>(action: string, data: object): Promise<T> {
  const res = await fetch("/api/lark/reception/" + action, {
    method: "POST", credentials: "omit", headers: { "content-type": "application/json" }, body: JSON.stringify({ key, ...data }),
  });
  const result = await res.json();
  if (!res.ok) {
    expired.value = res.status === 410;
    if (res.status === 404) host.value = "";
    throw new Error(result.error || "暂时无法打开，请稍后重试");
  }
  return result;
}
onMounted(async () => {
  document.title = "飞书建群 · omem";
  if (!/^[a-f0-9]{48}$/.test(key)) { error.value = "建群链接不完整，请联系对方获取新链接"; return; }
  try {
    let resume: string | undefined;
    try { resume = sessionStorage.getItem(storageKey) || undefined; } catch {}
    const data = await request<{ host: string; nonce: string; url?: string }>("preview", { resume });
    host.value = data.host;
    nonce.value = data.nonce;
    url.value = data.url ?? "";
    try { sessionStorage.setItem(storageKey, data.nonce); } catch {}
  } catch (e) { error.value = (e as Error).message; }
});
async function create() {
  if (busy.value || url.value) return;
  busy.value = true;
  error.value = "";
  try { url.value = (await request<{ url: string }>("create", { nonce: nonce.value })).url; }
  catch (e) { error.value = (e as Error).message; }
  finally { busy.value = false; }
}
</script>

<template>
  <main class="reception">
    <div class="masthead"><span>omem</span>飞书群聊</div>
    <Skeleton v-if="!host && !error" variant="text" :rows="4" />
    <section v-else class="card pad stack">
      <div class="mark"><Icon :name="url ? 'check' : 'chat'" :size="23" /></div>
      <h1>{{ !host ? "无法打开链接" : url ? "群聊已创建" : "和" + host + "建群" }}</h1>
      <p v-if="error" role="alert" class="err">{{ error }}</p>
      <template v-if="host">
        <p v-if="url">{{ host }} 和机器人已在群里。打开飞书后，点「加入群聊」就可以开始讨论。</p>
        <p v-else-if="!error">机器人会新建一个飞书群，{{ host }} 是群主。建好后，你可以在飞书里加入。</p>
        <a v-if="url" class="btn primary" :href="url" rel="noreferrer">在飞书中加入群聊 <Icon name="external" :size="16" /></a>
        <button v-else-if="expired" type="button" class="btn primary" @click="refresh">重新打开</button>
        <button v-else type="button" class="btn primary" :class="{ busy }" :disabled="busy" @click="create">{{ busy ? "正在建群…" : error ? "重试" : "创建群聊" }}</button>
      </template>
    </section>
    <p v-if="host && !error" class="small muted note">{{ url ? "入群链接有效期为 7 天，请勿转发。" : "无需登录 omem，点击按钮后才会建群。" }}</p>
  </main>
</template>

<style scoped>
.reception { max-width: 488px; margin: 0 auto; padding: clamp(36px, 14vh, 160px) 20px 40px; }
.masthead { display: flex; align-items: baseline; gap: 12px; color: var(--muted); font-size: 13px; margin-bottom: 18px; }
.masthead span { font: 650 24px/1.2 var(--serif); color: var(--ink); letter-spacing: -.03em; }
.reception section { padding: clamp(20px, 5vw, 32px); gap: 14px; align-items: stretch; }
.mark { display: grid; place-items: center; width: 42px; height: 42px; border-radius: 12px; background: var(--accent-soft); color: var(--accent); }
.reception h1 { font: 650 24px/1.4 var(--serif); margin: 4px 0 0; overflow-wrap: anywhere; }
.reception p { margin: 0; line-height: 1.75; overflow-wrap: anywhere; }
.reception .btn { margin-top: 10px; min-height: 44px; justify-content: center; }
.reception .note { margin-top: 14px; text-align: center; }
</style>
