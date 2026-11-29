import { createApp } from "vue";
// token 和底子由 shared/ui/base.css 提供；控件都是 shared/ui 的组件，不再引 panel.css 的旧控件
import "../shared/ui/base.css";
import "./simulator.css";
import SimulatorApp from "./SimulatorApp.vue";
createApp(SimulatorApp).mount("#app");
