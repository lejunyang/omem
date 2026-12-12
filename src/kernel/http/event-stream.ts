// EventSource reconnects and refreshes its view. Bound Node's existing write buffer rather than
// keeping a second queue, or silently skipping a change that the connected page would never see.
export const EVENT_BUFFER_BYTES = 256 * 1024;
export const EVENT_DRAIN_MS = 20_000;

type Response = {
  readonly writableLength: number;
  write(frame: string): boolean;
  destroy(): void;
  once(event: "close" | "drain", fn: () => void): void;
  off(event: "close" | "drain", fn: () => void): void;
};

export function eventStreamWriter(res: Response, unsubscribe: () => void) {
  let closed = false;
  let deadline: NodeJS.Timeout | undefined;
  const drained = () => {
    clearTimeout(deadline);
    deadline = undefined;
  };
  const close = () => {
    if (closed) return;
    closed = true;
    drained();
    res.off("drain", drained);
    res.off("close", close);
    unsubscribe();
  };
  const disconnect = (why: string) => {
    if (closed) return;
    console.warn(`[omem] 实时推送已断开：${why}，待发送 ${res.writableLength} 字节`);
    close();
    res.destroy(); // HTTP/2 destroys this stream, not its session.
  };
  res.once("close", close);
  return (frame: string) => {
    if (closed) return;
    if (res.writableLength + Buffer.byteLength(frame) > EVENT_BUFFER_BYTES) {
      disconnect("再写一条会超过缓冲上限");
      return;
    }
    if (!res.write(frame) && !deadline) {
      res.once("drain", drained);
      deadline = setTimeout(() => disconnect("发送缓冲持续未排空"), EVENT_DRAIN_MS).unref();
    }
  };
}
