import { createApp } from "vue";
// token 由 shared/ui/base.css 提供；panel.css 里只剩模拟器还在用的旧控件样式（第 1 块）
import "../shared/ui/base.css";
import "../panel/panel.css";
import "./simulator.css";
import SimulatorApp from "./SimulatorApp.vue";
createApp(SimulatorApp).mount("#app");
