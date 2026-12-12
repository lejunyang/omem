// DevTools 面板：先引 shared/ui 的 token 和底子，再引面板自己的版式（panel-pages.css）和还没搬完的旧样式（panel.css，资源搜索和请求表在用）。
import "../shared/ui/base.css";
import "./panel-pages.css";
import "./panel.css";
import "./mock-editor.css";
import { watchMockChanges } from "../shared/mock/mock-connection.ts";
import { createApp } from "vue";
import App from "./App.vue";

const root = document.querySelector<HTMLDivElement>("#app");
if (!root) {
  throw new Error("Missing #app root.");
}

createApp(App).mount(root);
watchMockChanges();
