import { createApp } from "vue";
// 管理页只用 shared/ui 的 token 和组件（和侧边栏一样，不引 DevTools 面板的 panel.css）。
import "../shared/ui/base.css";
import "../shared/ui/controls.css";
import "./options.css";
import OptionsApp from "./OptionsApp.vue";

createApp(OptionsApp).mount("#app");
