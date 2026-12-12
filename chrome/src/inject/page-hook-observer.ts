// DevTools 在未授权站点只记录调用栈，没有隔离桥，保留本人手动请求的原生流程。
import { installPageHook } from "./hook/hook-install.ts";
installPageHook("observer");
