import { createApp } from "vue";
import "../shared/ui/base.css";
import "../sidepanel/sidepanel.css";
import GalleryApp from "./GalleryApp.vue";

// 组件一览：shared/ui 的每个组件各状态摆一遍，外加侧边栏六页导航和「这一页」的演示，供截图和溢出检查。
// ?theme=dark / ?theme=light 强制深浅色（不带时跟随系统）。
const theme = new URLSearchParams(location.search).get("theme");
if (theme === "dark" || theme === "light") document.documentElement.dataset.theme = theme;

createApp(GalleryApp).mount("#app");
