import { DIAGNOSTIC_READY } from "../shared/diagnostics/diagnostic-console";

// 与 runtime-buffer 在同一条注册的 js 数组里按顺序运行，早于页面第一行脚本。
window.__omemRuntimeBuffer?.setConsoleEnabled(true);
document.dispatchEvent(new Event(DIAGNOSTIC_READY));
