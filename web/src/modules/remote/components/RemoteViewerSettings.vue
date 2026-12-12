<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { get, post, put } from "../../../api";
import Skeleton from "../../../ui/Skeleton.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect, { type SelectOption } from "../../../ui/UiSelect.vue";
import { toast } from "../../../store";
import { deviceFormat, type RemoteKind } from "../lib/devices";

/**
 * How the picture is sent (aad assist's options, and the same ones turned into `aactl assist`'s for a
 * device), each user's own. Saving with a session open gives that session a new viewer at once.
 */
type Settings = { format: string; quality: number; fps: number; maxWidth: number; cursor: boolean; clipboard: boolean; clipboardMaxMb: number; browser: "" | "chrome" | "edge" | "brave" };
type VideoProbe = { at: string; ffmpeg: string | null; encoders: Record<string, string> };
type Session = { id: string; kind: RemoteKind };
const props = defineProps<{ active: Session | null; desktopAvailable: boolean; version: string | null }>();
const emit = defineEmits<{ close: []; applied: [session: Session] }>();

const settings = ref<Settings | null>(null);
const saved = ref("");
const video = ref<VideoProbe | null>(null);
const probing = ref(false);
const busy = ref(false);

onMounted(async () => {
  try {
    const r = await get<{ settings: Settings; video: VideoProbe | null; probing: boolean }>("/api/remote/settings");
    settings.value = r.settings;
    saved.value = JSON.stringify(r.settings);
    if (props.desktopAvailable) {
      video.value = r.video;
      if (!r.video) void probe();
    }
  } catch (e) {
    toast((e as Error).message, "error");
  }
});
async function probe() {
  probing.value = true;
  try {
    video.value = await post<VideoProbe>("/api/remote/settings/probe");
  } catch (e) {
    toast(`没能检测视频编码：${(e as Error).message}`, "error");
  } finally {
    probing.value = false;
  }
}
const VIDEO_NAMES: Record<string, string> = { h264: "H.264", vp9: "VP9", av1: "AV1" };
const format = computed({
  get() {
    const value = settings.value?.format ?? "auto";
    return props.desktopAvailable ? value : deviceFormat(value);
  },
  set(value: string) { if (settings.value) settings.value.format = value; },
});
const formatOptions = computed<SelectOption<string>[]>(() => !props.desktopAvailable ? [
  { value: "auto", label: "自动（推荐）", hint: "优先用 H.264，不能录屏时改用 JPEG" },
  { value: "jpeg", label: "整张图片 JPEG" },
] : [
  { value: "auto", label: "自动（推荐）", hint: video.value && Object.keys(video.value.encoders).length ? "只传变化的部分，大片变化时换成视频" : "只传变化的部分" },
  { value: "tiles", label: "只传变化的部分", hint: "清晰，不用视频" },
  ...Object.entries(VIDEO_NAMES).map(([value, name]) => {
    const encoder = video.value?.encoders[value];
    return { value, label: `视频 ${name}`, hint: encoder ?? (probing.value ? "检测中…" : video.value ? "这台机器不能用" : "未检测"), disabled: !encoder, group: "视频（流畅，画面会糊一点）" };
  }),
  { value: "webp", label: "整张图片 WebP", hint: "每次发整个画面", group: "整张图片" },
  { value: "jpeg", label: "整张图片 JPEG", hint: "编码最快，画面稍糊", group: "整张图片" },
]);
const videoNote = computed(() => {
  const found = Object.entries(video.value?.encoders ?? {});
  return {
    text: found.length ? found.map(([c]) => VIDEO_NAMES[c]).join("、") : video.value?.ffmpeg ? "没有" : "没有（没装 ffmpeg，只用图片）",
    title: found.map(([c, e]) => `${VIDEO_NAMES[c]}：${e}`).join("\n"),
  };
});
const qualityOptions = [
  { value: 40, label: "省流量" },
  { value: 70, label: "标准" },
  { value: 85, label: "清晰" },
  { value: 100, label: props.desktopAvailable ? "无损" : "最高", title: "只传变化的部分时无损；视频和整张图片按最高质量" },
];
const fpsOptions: SelectOption<number>[] = [{ value: 0, label: "自动", hint: props.desktopAvailable ? "整张图片 5、其余 30" : "使用设备默认帧率" }, ...[10, 15, 30, 60].map((n) => ({ value: n, label: `每秒 ${n} 帧` }))];
const widthOptions: SelectOption<number>[] = [1280, 1600, 1920, 2560].map((n) => ({ value: n, label: `${n} 像素`, hint: n === 1600 ? "默认" : undefined })).concat([{ value: 0, label: "不缩小", hint: undefined }]);
// aad 0.0.9 on: rich text, pictures and files through the clipboard both ways; before, copied text back.
const richClipboard = computed(() => {
  const v = /(\d+)\.(\d+)\.(\d+)/.exec(props.version ?? "");
  return !!v && (Number(v[1]) > 0 || Number(v[2]) > 0 || Number(v[3]) >= 9);
});
const fileLimitOptions: SelectOption<number>[] = [
  { value: 0, label: "不传文件", hint: "文字、富文本和图片照常" },
  ...[20, 100, 500, 2048].map((n) => ({ value: n, label: n >= 1024 ? `${n / 1024} GB` : `${n} MB`, hint: n === 100 ? "默认" : undefined })),
];
const browserOptions: SelectOption<string>[] = [{ value: "", label: "自动", hint: "按 Chrome、Edge、Brave 找第一个" }, { value: "chrome", label: "Chrome" }, { value: "edge", label: "Edge" }, { value: "brave", label: "Brave" }];
const settingsChanged = computed(() => !!settings.value && JSON.stringify(settings.value) !== saved.value);
async function saveSettings() {
  if (!settings.value) return;
  const s = props.active;
  busy.value = true;
  try {
    settings.value = await put<Settings>("/api/remote/settings", settings.value);
    saved.value = JSON.stringify(settings.value);
    if (s) {
      // The open session gets a new viewer with these settings; the page and a recording carry on.
      emit("applied", await post<Session>(`/api/remote/sessions/${s.id}/viewer`));
      toast("已保存，当前画面换成了新设置", "ok");
    } else toast("已保存，之后打开的画面按这个来", "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="settings card pad">
    <Skeleton v-if="!settings" :rows="3" />
    <template v-else>
      <div class="grid">
        <label class="field"><span>格式</span><UiSelect v-model="format" :options="formatOptions" aria-label="画面格式" /></label>
        <div class="field"><span>画质</span><UiSegmented v-model="settings.quality" :options="qualityOptions" size="sm" aria-label="画质" /></div>
        <label class="field"><span>最高帧率</span><UiSelect v-model="settings.fps" :options="fpsOptions" aria-label="最高帧率" /></label>
        <label class="field"><span>最大宽度</span><UiSelect v-model="settings.maxWidth" :options="widthOptions" aria-label="最大宽度" /></label>
        <label v-if="desktopAvailable" class="field"><span>新开浏览器用</span><UiSelect v-model="settings.browser" :options="browserOptions" aria-label="浏览器" /></label>
      </div>
      <div v-if="desktopAvailable" class="checks">
        <UiCheckbox v-model="settings.cursor" size="sm">桌面画面上显示远程的鼠标指针</UiCheckbox>
        <UiCheckbox v-if="richClipboard" v-model="settings.clipboard" size="sm">剪贴板互通（文字、富文本、图片和文件）</UiCheckbox>
        <UiCheckbox v-else v-model="settings.clipboard" size="sm">在画面里复制的文字带回这边的剪贴板</UiCheckbox>
      </div>
      <div v-if="desktopAvailable && richClipboard && settings.clipboard" class="field clip">
        <span>粘贴或带回的文件一次最多</span>
        <UiSelect v-model="settings.clipboardMaxMb" :options="fileLimitOptions" aria-label="传文件上限" width="180px" />
        <span class="hint">这边 Ctrl+V 粘贴的文件传到远程再粘贴；远程复制的文件在画面角上给下载。用 http + IP 打开时，带回的图片也只能下载（浏览器只让 https 或本机地址的网页写图片进剪贴板）。</span>
      </div>
      <p v-else-if="desktopAvailable && !richClipboard && settings.clipboard" class="muted small">aad 0.0.9 起，图片、富文本和文件也能两个方向复制粘贴：到 设置 → 设备 的“桌面与浏览器控制”点“更新到最新”。</p>
      <p v-if="!desktopAvailable" class="muted small">手机画面的最大宽度按长边计算。自动模式优先用 H.264，不能录屏时改用 JPEG。</p>
      <p v-else-if="active?.kind === 'device'" class="muted small">手机画面只按格式、画质、帧率和最大宽度来。浏览器、鼠标指针和剪贴板设置不影响手机。</p>
      <div class="row foot">
        <span class="muted small grow">
          <template v-if="probing">正在检测这台机器能用的视频编码（可能要半分钟）…</template>
          <template v-else-if="video"><span :title="videoNote.title">能用的视频编码：{{ videoNote.text }}</span> · <a href="#" class="nowrap" @click.prevent="probe">重新检测</a></template>
        </span>
        <button class="btn ghost sm" @click="emit('close')">收起</button>
        <button class="btn primary sm" :disabled="!settingsChanged || busy" @click="saveSettings">{{ busy ? "正在应用…" : active ? "保存并应用到当前画面" : "保存" }}</button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.settings {
  display: grid;
  gap: 12px;
}
.settings .grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  gap: 10px 14px;
}
.settings .checks {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 18px;
}
.settings .foot {
  gap: 8px;
  flex-wrap: wrap;
}
/* On a narrow screen the note takes its own line above the buttons. */
.settings .foot > .grow {
  flex: 1 1 240px;
}
.grow {
  flex: 1;
  min-width: 0;
}
.nowrap {
  white-space: nowrap;
}
</style>
