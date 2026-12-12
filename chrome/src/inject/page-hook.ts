// 授权站点的 MAIN 入口与隔离桥成对注入，第一笔写请求也必须等待真实文档握手。
import { installPageHook } from "./hook/hook-install.ts";
installPageHook("bridge");
