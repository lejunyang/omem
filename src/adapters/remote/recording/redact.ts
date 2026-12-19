// 录制入口保留原来的导出，扩展和诊断从内核直接引用同一组纯函数。
export { OPAQUE, REDACTED, redactBody, redactHeaders, redactJson, redactRecordedJwts, redactUrl, sensitiveKey } from "../../../kernel/base/network-redaction.ts";
