import { z } from "zod";

export const dns = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
// 匹配地址来自 URL.hostname。共享 schema 在扩展中也会运行，IPv6 校验使用标准 URL 解析器。
export const hostName = z.string().min(1).max(253).refine(host => dns.test(host) ||
  (/^\[[0-9a-f:.]+\]$/i.test(host) && URL.canParse("http://" + host)), "请输入主机名");
