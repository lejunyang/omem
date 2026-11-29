import { watchMockChanges } from "../shared/mock-connection.ts";
import { createApp } from "vue";
import "../panel/panel.css";
import "./sidepanel.css";
import "./record-panel.css";
import "./demo-bar.css";
import SidepanelApp from "./SidepanelApp.vue";

createApp(SidepanelApp).mount("#app");
watchMockChanges();
