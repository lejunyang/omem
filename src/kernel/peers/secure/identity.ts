import { constants, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, webcrypto } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createSecureContext, type SecureContext, type TLSSocket } from "node:tls";
import { sha256 } from "../../../core/util.ts";

const file = (home: string) => join(home, "secrets", "device-ed25519.pem");
const day = 86_400_000;

function privateKey(home: string, create: boolean) {
  const path = file(home);
  try {
    return createPrivateKey(readFileSync(path));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    if (!create) throw new Error("设备身份文件丢失，请重新配对");
  }
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  const tmp = path + "." + randomUUID();
  const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
  writeFileSync(tmp, pem, { mode: 0o600, flag: "wx" });
  try {
    // CLI and service can both create the first identity. Never replace an existing key.
    linkSync(tmp, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally { unlinkSync(tmp); }
  return createPrivateKey(readFileSync(path));
}

export function identityPin(home: string) {
  return sha256(createPublicKey(privateKey(home, true)).export({ format: "der", type: "spki" }));
}

const contexts = new Map<string, { renew: number; context: Promise<SecureContext> }>();

export function deviceContext(home: string) {
  const key = privateKey(home, false);
  const pub = createPublicKey(key).export({ type: "spki", format: "der" });
  const pin = sha256(pub);
  const old = contexts.get(pin);
  if (old && old.renew > Date.now()) return old.context;
  const context = (async () => {
    await import("reflect-metadata");
    const { X509CertificateGenerator } = await import("@peculiar/x509");
    const provider = webcrypto as unknown as Crypto;
    const keys = {
      publicKey: await provider.subtle.importKey("spki", pub, "Ed25519", true, ["verify"]),
      privateKey: await provider.subtle.importKey("pkcs8", key.export({ type: "pkcs8", format: "der" }), "Ed25519", false, ["sign"]),
    };
    const cert = await X509CertificateGenerator.createSelfSigned({
      name: "CN=omem-device", keys, signingAlgorithm: { name: "Ed25519" },
      notBefore: new Date(Date.now() - day), notAfter: new Date(Date.now() + 31 * day),
    }, provider);
    return createSecureContext({
      key: key.export({ type: "pkcs8", format: "pem" }), cert: cert.toString("pem"),
      minVersion: "TLSv1.3", maxVersion: "TLSv1.3", secureOptions: constants.SSL_OP_NO_TICKET,
    });
  })();
  contexts.set(pin, { renew: Date.now() + 28 * day, context });
  context.catch(() => contexts.delete(pin));
  return context;
}

// Trust is in the pinned SPKI, independent of the network address and of certificate renewal.
// TLS CertificateVerify proves private-key possession. Never pass a socket up on missing identity.
export function certificatePin(socket: TLSSocket) {
  const cert = socket.getPeerX509Certificate();
  if (!cert || socket.getProtocol() !== "TLSv1.3" || socket.isSessionReused()
    || cert.publicKey.asymmetricKeyType !== "ed25519" || !cert.verify(cert.publicKey)
    || !(Date.parse(cert.validFrom) <= Date.now() && Date.now() < Date.parse(cert.validTo)))
    throw new Error("设备未提供有效的 TLS 1.3 身份证书");
  return sha256(cert.publicKey.export({ type: "spki", format: "der" }));
}
