import { createApp } from "vue";
// popup 只用 shared/ui 的 token 和组件（设计说明第 2 节），不再引 DevTools 面板的 panel.css。
import "../shared/ui/base.css";
import "./popup.css";
import PopupApp from "./PopupApp.vue";

createApp(PopupApp).mount("#app");
