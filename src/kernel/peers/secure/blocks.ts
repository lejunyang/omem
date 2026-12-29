import { Aes256Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from "@hpke/core";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

// The recipient creates a fresh HPKE key pair for each pull. Only the encapsulation travels
// back on the authenticated link. Neither party needs to keep the HPKE private key afterwards.
const suite = new CipherSuite({ kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes256Gcm() });
const context = (id: string) => Buffer.from("omem/snapshot/v2/" + id, "ascii");
export const RECIPIENT = /^[\w-]{43}$/;
export const SNAPSHOT_ID = /^[a-f0-9]{32}$/;
export type Envelope = { id: string; encapsulation: string; wrapped: string };

function decode(value: string, size: number) {
  const b = Buffer.from(value, "base64url");
  if (b.length !== size || b.toString("base64url") !== value) throw new Error("快照密钥格式错误");
  return b;
}

export async function recipient() {
  const pair = await suite.kem.generateKeyPair();
  let privateKey: typeof pair.privateKey | undefined = pair.privateKey;
  return {
    publicKey: Buffer.from(await suite.kem.serializePublicKey(pair.publicKey)).toString("base64url"),
    async unwrap({ id, encapsulation, wrapped }: Envelope) {
      if (!privateKey) throw new Error("快照接收密钥已使用");
      const recipientKey = privateKey;
      privateKey = undefined;
      if (typeof id !== "string" || !SNAPSHOT_ID.test(id)) throw new Error("快照编号不合法");
      const clear = await suite.open({
        recipientKey, enc: decode(encapsulation, 32), info: context(id),
      }, decode(wrapped, 48));
      return Buffer.from(clear);
    },
  };
}

export async function newEnvelope(publicKey: string) {
  const recipientPublicKey = await suite.kem.deserializePublicKey(decode(publicKey, 32));
  const id = randomBytes(16).toString("hex");
  const key = randomBytes(32);
  try {
    const { enc, ct } = await suite.seal({ recipientPublicKey, info: context(id) }, key);
    const envelope = { id, encapsulation: Buffer.from(enc).toString("base64url"), wrapped: Buffer.from(ct).toString("base64url") };
    return { key, envelope };
  } catch (e) {
    key.fill(0);
    throw e;
  }
}

// One random AES key and one immutable sequence per snapshot. Retransmission always reuses
// the saved ciphertext, never the key+counter to encrypt new data. A short final block is
// mandatory (empty plaintext on an exact boundary); its tag also authenticates the total length.
export const BLOCK = 1024 * 1024;
const TAG = 16;
export const RECORD = BLOCK + TAG;
const nonce = (index: number) => {
  const iv = Buffer.alloc(12);
  iv.writeUInt32BE(index, 8);
  return iv;
};
const aad = (id: string, index: number, size: number) => Buffer.from("omem/snapshot/v2/" + id + "/" + index + "/" + size + (size < BLOCK ? "/final" : ""));

async function* split(stream: AsyncIterable<Uint8Array>, size: number) {
  // Both callers finish the cipher operation before pulling the next block.
  // Keep a single input buffer even for a multi-gigabyte transfer.
  const buf = Buffer.allocUnsafe(size);
  let used = 0;
  for await (const part of stream) {
    let at = 0;
    while (at < part.length) {
      const n = Math.min(part.length - at, size - used);
      buf.set(part.subarray(at, at + n), used);
      at += n;
      used += n;
      if (used === size) {
        yield buf;
        used = 0;
      }
    }
  }
  yield buf.subarray(0, used);
}

export async function* seal(stream: AsyncIterable<Uint8Array>, id: string, key: Buffer) {
  let index = 0;
  for await (const block of split(stream, BLOCK)) {
    const cipher = createCipheriv("aes-256-gcm", key, nonce(index));
    cipher.setAAD(aad(id, index, block.length));
    const data = cipher.update(block);
    cipher.final();
    block.fill(0);
    yield Buffer.concat([data, cipher.getAuthTag()]);
    index++;
  }
}

export async function* unseal(stream: AsyncIterable<Uint8Array>, id: string, key: Buffer) {
  let index = 0;
  for await (const chunk of split(stream, RECORD)) {
    if (chunk.length < TAG) throw new Error("加密快照不完整，缺少结束块");
    const n = chunk.length - TAG;
    const cipher = createDecipheriv("aes-256-gcm", key, nonce(index));
    cipher.setAAD(aad(id, index, n));
    cipher.setAuthTag(chunk.subarray(n));
    const clear = cipher.update(chunk.subarray(0, n));
    try {
      cipher.final();
    } catch {
      clear.fill(0);
      throw new Error("快照第 " + (index + 1) + " 块校验失败");
    }
    if (clear.length) yield clear;
    index++;
  }
}
