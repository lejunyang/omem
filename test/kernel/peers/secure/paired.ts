import { connect, createServer, type AddressInfo } from "node:net";
import { expect } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { run } from "../../../../src/core/db.ts";
import { createApiToken, pairedTokens, revokePairedToken, userForToken } from "../../../../src/core/users.ts";
import { sha256 } from "../../../../src/core/util.ts";
import { addPeer, decodeInvite, findPeer, invite, peerJson, savePeers, setPeerUrl } from "../../../../src/kernel/peers/peers.ts";
import { testApp } from "../../../helpers.ts";

/** A TCP forwarder can see the HTTP upgrade, but no credentials, paths or response bodies. */
export async function exercisePairing(server: App) {
  const client = await testApp(), other = await testApp();
  const url = new URL(server.baseUrl!);
  const wire: Buffer[] = [];
  const proxy = createServer(socket => {
    const upstream = connect(Number(url.port), url.hostname);
    for (const stream of [socket, upstream]) {
      stream.on("data", p => wire.push(p));
      stream.on("error", () => { socket.destroy(); upstream.destroy(); });
    }
    socket.pipe(upstream).pipe(socket);
  });
  await new Promise<void>(ok => proxy.listen(0, "127.0.0.1", ok));
  const address = "http://127.0.0.1:" + (proxy.address() as AddressInfo).port;
  const pair = () => invite(server, { userId: "owner", label: "test-device", url: address });
  try {
    const ticket = await pair();
    expect(ticket.code).toMatch(/^omem2\./);
    const parsed = decodeInvite(ticket.code);
    if (!("pin" in parsed)) throw new Error("没有公钥指纹");
    expect(parsed).not.toHaveProperty("token");
    expect(await userForToken(server, parsed.secret)).toBeNull();
    const forged = { ...parsed, pin: "0".repeat(64) };
    await expect(addPeer(client, "omem2." + Buffer.from(JSON.stringify(forged)).toString("base64url"))).rejects.toThrow("公钥");
    expect(findPeer(client, parsed.id)).toBeNull();
    const granted = await addPeer(client, ticket.code);
    await expect(addPeer(other, ticket.code)).rejects.toThrow("已经使用");
    expect(await userForToken(server, granted.token)).toBeNull();
    savePeers(other, [granted]);
    await expect(peerJson(other, granted.id, "/api/diag")).rejects.toThrow("授权");
    expect(await peerJson(client, granted.id, "/api/diag")).toMatchObject({ node: parsed.id });
    const bytes = Buffer.concat(wire).toString("latin1");
    expect(bytes).toContain("/api/peer/secure");
    for (const value of [parsed.secret, granted.token, "/api/diag", "Bearer ", "memories"]) expect(bytes).not.toContain(value);

    const expiry = await pair();
    await run(server.db, "update api_tokens set created_at = ? where label = ?", "2020-01-01T00:00:00Z", "peer:test-device");
    await expect(addPeer(other, expiry.code)).rejects.toThrow("过期");
    setPeerUrl(client, granted.id, server.baseUrl!);
    expect(await peerJson(client, granted.id, "/api/diag")).toMatchObject({ node: parsed.id });
    expect((await addPeer(client, (await pair()).code)).token).toBe(granted.token);
    const record = (await pairedTokens(server)).find(p => p.id === sha256(granted.token).slice(0, 16));
    expect(record?.state).toBe("paired");
    await revokePairedToken(server, record!.id);
    await expect(peerJson(client, granted.id, "/api/diag")).rejects.toThrow("授权");

    // A legacy bearer stops working when upgraded, without changing the pairing's work permissions.
    const legacy = await createApiToken(server, "owner", "peer:old");
    savePeers(client, [{ ...granted, token: legacy, pin: undefined }]);
    const upgraded = await addPeer(client, (await pair()).code);
    expect(upgraded.token).toBe(legacy);
    expect(await userForToken(server, legacy)).toBeNull();
    expect(await peerJson(client, upgraded.id, "/api/diag")).toMatchObject({ node: parsed.id });
    const downgrade = "omem1." + Buffer.from(JSON.stringify({ id: granted.id, urls: [address], token: legacy })).toString("base64url");
    await expect(addPeer(client, downgrade)).rejects.toThrow("不能改用旧配对码");
  } finally {
    proxy.close();
    client.db.close();
    other.db.close();
  }
}
