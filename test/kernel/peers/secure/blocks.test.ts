import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { BLOCK, newEnvelope, recipient, seal, unseal } from "../../../../src/kernel/peers/secure/blocks.ts";

it("一轮只给当次接收方封装密钥，分块与网络边界无关，末块也要校验", async () => {
  const a = await recipient();
  const b = await recipient();
  const { key, envelope } = await newEnvelope(a.publicKey);
  const next = await recipient();
  const second = await newEnvelope(next.publicKey);
  expect(second.key.equals(key)).toBe(false);
  await expect(b.unwrap(envelope)).rejects.toThrow();
  await expect(next.unwrap({ ...second.envelope, id: envelope.id })).rejects.toThrow();
  second.key.fill(0);
  const opened = await a.unwrap(envelope);
  await expect(a.unwrap(envelope)).rejects.toThrow("已使用");
  expect(opened.equals(key)).toBe(true);
  const plain = Buffer.alloc(2 * BLOCK, 97);
  const bytes: Buffer[] = [];
  for await (const part of seal(Readable.from([plain.subarray(0, 27), plain.subarray(27)]), envelope.id, key)) bytes.push(part);
  key.fill(0);
  expect(bytes.map(b => b.length)).toEqual([BLOCK + 16, BLOCK + 16, 16]);
  expect(bytes[0].equals(bytes[1])).toBe(false);
  const read = async (parts: Buffer[], id = envelope.id) => {
    const data = [];
    for await (const part of unseal(Readable.from(parts), id, opened)) data.push(part);
    return Buffer.concat(data);
  };
  const [x, y, last] = bytes;
  expect((await read([x.subarray(0, 4), Buffer.concat([x.subarray(4), y, last])])).equals(plain)).toBe(true);
  for (const wrong of [[x, y], [y, x, last], [x, last], [x, x, last], [x, y, last, last], [x, y.subarray(0, 22)]])
    await expect(read(wrong)).rejects.toThrow(/快照/);
  await expect(read(bytes, second.envelope.id)).rejects.toThrow(/快照/);
  x[400] ^= 1;
  await expect(read(bytes)).rejects.toThrow("第 1 块");
  opened.fill(0);
});
