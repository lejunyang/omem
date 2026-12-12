import { watchMockChanges } from "../shared/mock/mock-connection.ts";
import { createApp } from "vue";
// 侧边栏只用 shared/ui 的 token 和组件，不再引 DevTools 面板的 panel.css（那里的别名和 omem 网页对不上）。
import "../shared/ui/base.css";
import "./sidepanel.css";
import "./recording/record-panel.css";
import "./mock/mock-panel.css";
import "./tabs/tabs-panel.css";
import SidepanelApp from "./SidepanelApp.vue";

createApp(SidepanelApp).mount("#app");
watchMockChanges();
