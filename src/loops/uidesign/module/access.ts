// The design module's capabilities.
import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

declare module "../../../kernel/identity/capabilities.ts" {
  interface ModuleCapabilities {
    "uidesign.spec.edit": true;
    "uidesign.proto": true;
    "uidesign.fix": true;
  }
}

export const access: Partial<ModuleManifest> = {
  capabilities: {
    "uidesign.spec.edit": ["global", "改设计规范", "决定对设计规范的提议，直接改规范文件和导入 token。只限他能看到的空间用的规范。"],
    "uidesign.proto": ["space", "发起原型", "在这个仓库空间发起原型、让助手接着改、确认版本。在沙箱里跑，只能改原型约定里列的目录。"],
    "uidesign.fix": ["space", "只改样式的交办", "在这个仓库的开发分支上交办只改样式和组件属性的活。在沙箱里跑，只能改设置里允许的路径，结果推到新分支。"],
  },
};
