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
    "emulator.browser": ["global", "在自己的浏览器运行模拟器", "在自己的浏览器里跑 Android，存档也留在这个浏览器里。"],
    "emulator.host": ["global", "在服务端运行模拟器", "用服务端的内存和磁盘跑自己的 Android，关掉网页也继续跑。ADB 调试只有主人能开。"],
    "emulator.network": ["global", "模拟器联网", "让自己的模拟器经服务端访问公网网站。还要有上面两种运行方式中的一种。"],
  },
  toolGroups: [
    { id: "emulator", capability: "ask.send", label: "操作对话获准使用的 Android 模拟器", doc: "emulator", tools: ["emulator_status", "emulator_control"], names: true },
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
