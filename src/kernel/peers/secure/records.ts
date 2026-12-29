import type { Writable } from "node:stream";

// A length-delimited sequence inside the compressed, authenticated stream. The high bit
// distinguishes file bytes from metadata. No archive headers, path list or SQL on disk.
const MAX_RECORD = 256 * 1024 * 1024;
const RAW = 0x80000000;

export function recordWriter(target: Writable) {
  const write = async (value: Buffer, raw: boolean) => {
    if (!value.length || value.length > MAX_RECORD) throw new Error("单条同步记录过大或为空");
    const head = Buffer.allocUnsafe(4);
    head.writeUInt32BE(value.length + (raw ? RAW : 0));
    if (target.destroyed) throw target.errored ?? new Error("写入加密快照失败");
    target.write(head);
    // The file reader reuses its input buffer after this promise resolves.
    await new Promise<void>((resolve, reject) => {
      target.write(value, error => error ? reject(error) : resolve());
    });
  };
  return {
    record: (...args: unknown[]) => write(Buffer.from(JSON.stringify(args)), false),
    bytes: (data: Buffer) => write(data, true),
  };
}
export type RecordWriter = ReturnType<typeof recordWriter>;

export async function* records(source: AsyncIterable<Uint8Array>): AsyncGenerator<unknown[] | Buffer> {
  const head = Buffer.allocUnsafe(4);
  let part: Buffer = head, used = 0, binary = false;
  for await (const chunk of source) {
    for (let at = 0; at < chunk.length;) {
      const n = Math.min(part.length - used, chunk.length - at);
      part.set(chunk.subarray(at, at + n), used);
      used += n;
      at += n;
      if (used !== part.length) continue;
      used = 0;
      if (part === head) {
        const size = head.readUInt32BE();
        binary = size >= RAW;
        const length = size % RAW;
        if (!length || length > (binary ? 1024 * 1024 : MAX_RECORD)) throw new Error("同步记录长度不合法");
        part = Buffer.allocUnsafe(length);
      } else {
        if (binary) yield part;
        else {
          const item: unknown = JSON.parse(part.toString("utf8"));
          if (!Array.isArray(item)) throw new Error("同步记录格式不合法");
          yield item;
        }
        part = head;
      }
    }
  }
  if (used || part !== head) throw new Error("同步记录不完整");
}
