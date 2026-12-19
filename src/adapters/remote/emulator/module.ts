import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

declare module "../../../kernel/identity/capabilities.ts" {
  interface ModuleCapabilities {
    "emulator.network": true;
  }
}

export const emulatorModule: ModuleManifest = {
  id: "emulator", label: "Android 模拟器", description: "在自己的浏览器或服务端运行 WasmDroid，授权助手操作",
  capabilities: {
    "emulator.network": ["global", "模拟器联网", "允许这个人用自己的浏览器运行模拟器时，经服务端访问公网 HTTP 和 HTTPS 服务"],
  },
  toolGroups: [
    { id: "emulator", capability: "ask.send", label: "操作对话获准使用的 Android 模拟器", doc: "emulator", tools: ["emulator_status", "emulator_control"] },
  ],
  routes: {
    rules: {
      "GET /api/emulator/status": "self",
      "POST /api/emulator/phones": "self",
      "POST /api/emulator/phones/:id/access": "self",
      "POST /api/emulator/phones/:id/act": "self",
      "GET /api/emulator/phones/:id/frame": "owner",
      "DELETE /api/emulator/phones/:id": "self",
    },
    async register(server, app, who) {
      const { registerEmulator } = await import("./http.ts");
      registerEmulator(server, app, who);
    },
  },
};
