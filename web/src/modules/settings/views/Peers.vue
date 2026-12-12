<script setup lang="ts">
import { onMounted, ref } from "vue";
import { get, post } from "../../../api";
import { toast } from "../../../store";
import { useSettings } from "../lib/ctx";
import AcceptWorkSettings from "../../peers/components/AcceptWorkSettings.vue";
import FederationSettings from "../../peers/components/FederationSettings.vue";
import MonoLine from "../../../ui/MonoLine.vue";
import NodeModeSettings from "../../peers/components/NodeModeSettings.vue";
import PeerSettings from "../../peers/components/PeerSettings.vue";
import SetCard from "../components/SetCard.vue";
import SetRow from "../components/SetRow.vue";

/**
 * 设置 → 渠道与协作 → 设备: this omem's web address, who else may open previews (docs/v2/loops/coding/preview.md
 * “给别人看”), paired devices, sharing with other omem servers, desktop and browser control.
 */
const { config, saveConfig } = useSettings();

/** `preview.port` / `preview.ports` / `preview.host`: an empty value takes it out (that way is off). */
async function savePreview(field: "port" | "ports" | "host", raw: string) {
  const v = raw.trim();
  if (field === "port" && v && !/^\d{1,5}$/.test(v)) return toast("预览端口要是一个端口号，如 4320", "error");
  if (field === "ports" && v && !/^\d{1,5}(\s*-\s*\d{1,5})?$/.test(v)) return toast("直通端口填一段端口，如 4400-4419", "error");
  const value = !v ? null : field === "port" ? Number(v) : v;
  const said = { port: v ? `预览端口 ${v}` : "已关掉预览端口", ports: v ? `直通端口 ${v}` : "已关掉直通端口", host: v ? `预览链接用主机名 ${v}` : "预览链接用打开 omem 时的主机名" }[field];
  await saveConfig({ preview: { ...(config.value.preview ?? {}), [field]: value } }, said);
}

// Desktop and browser control (ai-auto-desktop's aad): optional, installed through osdk.
type Desktop = { installed: boolean; version: string | null; via: "path" | "osdk" | null; spec: string };
const desktop = ref<Desktop | null>(null);
// Android devices in 远程 (ai-auto-android's aactl): same shape, its own endpoints.
const device = ref<Desktop | null>(null);
const installing = ref<"desktop" | "device" | null>(null);
onMounted(() => {
  void get<Desktop>("/api/desktop").then((d) => (desktop.value = d)).catch(() => {});
  void get<Desktop>("/api/device").then((d) => (device.value = d)).catch(() => {});
});
async function install(what: "desktop" | "device") {
  installing.value = what;
  try {
    const r = await post<Desktop>(`/api/${what}/install`, {});
    (what === "desktop" ? desktop : device).value = r;
    toast(`已安装 ${what === "desktop" ? "aad" : "aactl"} ${r.version ?? ""}`);
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    installing.value = null;
  }
}
</script>

<template>
  <div class="stack">
    <SetCard v-if="config" id="set-web-url" title="这台 omem 的网页地址">
      <template #help>从飞书、手机或其他设备打开 omem 用的地址；登录回调、邀请链接和分享链接也用它。填了以后，通知卡片里的“打开链接”和插件页的链接在飞书里能直接打开，回答里引用的代码、工作文件、记忆和 Wiki 变成只读分享链接；从其他设备打开还需要令牌（<span class="mono">omem link</span>）。</template>
      <SetRow label="网页地址" block>
        <input class="input mono" aria-label="网页地址" :value="config.webUrl ?? ''" placeholder="如 http://192.0.2.10:4317，或反向代理的地址" @change="saveConfig({ webUrl: ($event.target as HTMLInputElement).value.trim() }, '已保存网页地址')" />
      </SetRow>
    </SetCard>
    <SetCard v-if="config" id="set-preview-share" title="把预览给别人看" :keys="['preview.port', 'preview.ports', 'preview.host']">
      <template #help>交办和原型的预览默认只有你能看。开了下面的端口，成员登录后、没有账号的人用钥匙链接，就能在自己的浏览器里打开预览。两种端口可以只开一种，也可以都开；改了要重启服务。</template>
      <SetRow label="预览端口" hint="开发服务认基础路径（预览命令里用了 OMEM_PREVIEW_BASE）的项目，经这个端口的 /pv/ 地址打开">
        <input class="input mono port" aria-label="预览端口" inputmode="numeric" :value="config.preview?.port ?? ''" placeholder="如 4320" @change="savePreview('port', ($event.target as HTMLInputElement).value)" />
      </SetRow>
      <SetRow label="直通端口" hint="给不认基础路径的项目用（资源地址写死 localhost、微前端）：每个预览分一个端口。要在防火墙放开这段端口；不填就关着">
        <input class="input mono range" aria-label="直通端口范围" :value="config.preview?.ports ?? ''" placeholder="如 4400-4419" @change="savePreview('ports', ($event.target as HTMLInputElement).value)" />
      </SetRow>
      <SetRow label="链接里的主机名" hint="不填用打开 omem 网页时的主机名">
        <input class="input mono host" aria-label="预览链接里的主机名" :value="config.preview?.host ?? ''" placeholder="如 omem.example.com" @change="savePreview('host', ($event.target as HTMLInputElement).value)" />
      </SetRow>
    </SetCard>
    <NodeModeSettings />
    <PeerSettings />
    <AcceptWorkSettings />
    <FederationSettings />
    <SetCard v-if="desktop" id="set-desktop" title="桌面与浏览器控制">
      <template #aside>
        <span v-if="desktop.installed" class="badge ok">已安装{{ desktop.version ? ` ${desktop.version}` : "" }}</span>
        <span v-else class="badge">未安装</span>
      </template>
      <template #help>
        ai-auto-desktop（<span class="mono">aad</span>）让带命令行的 Agent 看和操作本机的桌面程序与浏览器：先读出界面结构，再对读到的元素动手。用法在内置技能 <span class="mono">desktop-control</span>：默认只看，动手前先问你，不输入密码。装好后导航里会出现“远程”：在网页上操作这台机器的浏览器页面或桌面，并把做一遍的过程录成技能。
        <template v-if="desktop.installed && desktop.via === 'osdk'">在 osdk 安装目录里，omem 启动 Agent 时会把它加进 PATH。</template>
      </template>
      <SetRow label="经 osdk 安装" hint="终端里 omem setup desktop 同样可用，并带环境检查">
        <MonoLine class="spec" :text="desktop.spec" />
        <button class="btn ghost sm" :disabled="!!installing" @click="install('desktop')">{{ installing === "desktop" ? "安装中…" : desktop.installed ? "更新到最新" : "安装" }}</button>
      </SetRow>
    </SetCard>
    <SetCard v-if="device" id="set-device" title="Android 设备">
      <template #aside>
        <span v-if="device.installed" class="badge ok">已安装{{ device.version ? ` ${device.version}` : "" }}</span>
        <span v-else class="badge">未安装</span>
      </template>
      <template #help>
        ai-auto-android（<span class="mono">aactl</span>）把连在这台机器上的 Android 手机的画面接进“远程”：新建会话时选“设备”，在网页上看和操作它。安装包自带 adb。现在只有你自己在远程页里用，Agent 还不会用它操作手机。
      </template>
      <SetRow label="经 osdk 安装" hint="终端里 omem setup device 同样可用">
        <MonoLine class="spec" :text="device.spec" />
        <button class="btn ghost sm" :disabled="!!installing" @click="install('device')">{{ installing === "device" ? "安装中…" : device.installed ? "更新到最新" : "安装" }}</button>
      </SetRow>
    </SetCard>
  </div>
</template>

<style scoped>
.spec {
  max-width: 220px;
}
.port {
  width: 96px;
}
.range {
  width: 140px;
}
.host {
  width: 200px;
  max-width: 100%;
}
</style>
