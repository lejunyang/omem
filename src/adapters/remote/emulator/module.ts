import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

declare module "../../../kernel/identity/capabilities.ts" {
  interface ModuleCapabilities {
    "emulator.browser": true;
    "emulator.host": true;
    "emulator.network": true;
  }
}

export const emulatorModule: ModuleManifest = {
  id: "emulator", label: "Android 模拟器", description: "在自己的浏览器或服务端运行 WasmDroid，授权助手操作",
  capabilities: {
    "emulator.browser": ["global", "在自己的浏览器运行模拟器", "用当前浏览器运行 Android，存档保存在这个浏览器里"],
    "emulator.host": ["global", "在服务端运行模拟器", "使用服务端的内存和磁盘运行自己的 Android，关闭网页后仍会运行。仅实例本人能开 ADB 调试"],
    "emulator.network": ["global", "模拟器联网", "让自己的模拟器经服务端访问公网 HTTP 和 HTTPS 服务。还需要一种运行权限"],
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
      "GET /api/emulator/phones/:id/frame": "self",
      "DELETE /api/emulator/phones/:id": "self",
    },
    async register(server, app, who) {
      const { registerEmulator } = await import("./http.ts");
      registerEmulator(server, app, who);
    },
  },
};
