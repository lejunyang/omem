<script setup lang="ts">
import { computed, ref } from "vue";
import { del, post, type Space } from "../api";
import { loadSpaces, state, toast } from "../store";
import UiSelect from "./UiSelect.vue";
import Icon from "./Icon.vue";

type Binding = { host: string; pathPrefix?: string; environment?: string; repo?: string };
const props = defineProps<{ space: Space }>();
const sites = computed<Binding[]>(() => props.space.settings.browserSites ?? []);
const host = ref("");
const path = ref("");
const environment = ref("");
const repo = ref("");
const busy = ref(false);
const environments = [{ value: "", label: "不区分环境" }, { value: "dev", label: "开发" }, { value: "staging", label: "预发" }, { value: "prod", label: "线上" }];
const repos = computed(() => [{ value: "", label: "仅绑定空间" }, ...state.spaces
  .filter(s => s.kind === "repo" && s.parentId === props.space.id).map(s => ({ value: s.id, label: s.name }))]);
async function change(remove?: Binding) {
  if (busy.value) return;
  const url = `/api/spaces/${encodeURIComponent(props.space.id)}/sites`;
  busy.value = true;
  try {
    if (remove) {
      const query = new URLSearchParams({ host: remove.host });
      if (remove.pathPrefix) query.set("pathPrefix", remove.pathPrefix);
      await del(`${url}?${query}`);
    } else {
      await post(url, { host: host.value.trim(), pathPrefix: path.value.trim() || undefined,
        environment: environment.value || undefined, repo: repo.value || undefined });
      host.value = "";
      path.value = "";
    }
    await loadSpaces();
    toast(remove ? "已移除站点" : "已绑定站点", "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section aria-label="浏览器站点">
    <h4>浏览器站点</h4>
    <span class="hint">打开匹配的页面时，Mock 助手会使用这个空间。主机可以写成 *.example.com。</span>
    <ul v-if="sites.length" class="sites">
      <li v-for="site in sites" :key="site.host + (site.pathPrefix || '/')">
        <div class="site-detail">
          <code>{{ site.host }}{{ site.pathPrefix }}</code>
          <span class="hint">{{ [environments.find(e => e.value === site.environment)?.label, state.spaces.find(s => s.id === site.repo)?.name].filter(Boolean).join(" · ") }}</span>
        </div>
        <button class="btn ghost sm icon" :aria-label="`移除站点 ${site.host}${site.pathPrefix || ''}`" :disabled="busy" @click="change(site)"><Icon name="x" :size="14" /></button>
      </li>
    </ul>
    <form class="site-fields" @submit.prevent="change()">
      <input v-model="host" class="input sm" aria-label="站点主机" placeholder="主机，如 app.example.com" required />
      <input v-model="path" class="input sm" aria-label="站点路径前缀" placeholder="路径前缀（可选）" />
      <UiSelect v-model="environment" size="sm" aria-label="站点环境" :options="environments" />
      <UiSelect v-if="repos.length > 1" v-model="repo" size="sm" aria-label="对应仓库" :options="repos" />
      <button class="btn sm" type="submit" :disabled="!host.trim() || busy">绑定站点</button>
    </form>
  </section>
</template>

<style scoped>
h4 { margin: 0; font-size: 13px; font-weight: 600; color: var(--ink-2); }
.sites { list-style: none; padding: 0; margin: 0; }
.sites li { display: flex; align-items: center; gap: 8px; padding: 6px 0; border-top: 1px solid var(--line); }
.site-detail { display: grid; flex: 1; min-width: 0; overflow-wrap: anywhere; }
.site-fields { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.site-fields input { flex: 1 1 150px; min-width: 0; }
</style>
