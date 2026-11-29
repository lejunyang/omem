let sequence = 0;
/** 页面 HTTP 上没有 randomUUID；标识只用于关联消息，不用作凭据。 */
export function requestId(): string {
  return `${Date.now().toString(36)}-${(++sequence).toString(36)}-${Math.random().toString(36).slice(2)}`;
}
