import { GATE_HANDSHAKE_FAILURE, type HandshakeStage } from "../../shared/bridge/bridge-hook.ts";
import { DIAGNOSTIC_READY } from "../../shared/diagnostics/diagnostic-console.ts";

/** document_start 的脚本先后不保证；缓冲晚到或按需安装时，补交最近一次握手失败。 */
export function createHandshakeDiagnostic() {
  let latest: string | undefined;
  const push = () => {
    if (latest) document.dispatchEvent(new CustomEvent(GATE_HANDSHAKE_FAILURE, { detail: latest }));
  };
  document.addEventListener(DIAGNOSTIC_READY, push);
  return (stage: HandshakeStage, error: unknown) => {
    latest = JSON.stringify({ stage, error: (error instanceof Error ? error.message : String(error)).slice(0, 2000) });
    push();
  };
}
