import { randomBytes } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { createWebSocketStream, type WebSocket } from "ws";
import { connectDevice, disconnectDevice } from "../devices/aactl.ts";

/** The owner may opt into a loopback ADB port on a hosted phone. No listener for a member's tab. */
export function loopbackAdb(control: WebSocket) {
  const pending = new Map<string, Socket>();
  const sockets = new Set<Socket>();
  let address: string | undefined, closed = false, connecting: Promise<unknown> | undefined;
  const listener = createServer({ pauseOnConnect: true }, socket => {
    if (control.readyState !== control.OPEN || sockets.size >= 12) return socket.destroy();
    const id = randomBytes(16).toString("hex");
    sockets.add(socket);
    pending.set(id, socket);
    socket.on("error", () => socket.destroy());
    socket.setTimeout(15000, () => socket.destroy());
    socket.once("close", () => {
      pending.delete(id);
      sockets.delete(socket);
    });
    control.send(JSON.stringify({ adb: id }));
  });
  listener.on("error", () => listener.close());
  listener.listen(0, "127.0.0.1", () => {
    const bound = listener.address();
    if (closed || !bound || typeof bound === "string") return;
    address = "127.0.0.1:" + bound.port;
    connecting = connectDevice(address).catch(() => { /* The direct port also works without aactl. */ });
  });
  return {
    get address() { return address; },
    attach(id: string, ws: WebSocket) {
      const socket = pending.get(id);
      if (!socket) return ws.terminate();
      pending.delete(id);
      socket.setTimeout(0);
      const stream = createWebSocketStream(ws);
      socket.once("close", () => stream.destroy());
      stream.on("error", () => socket.destroy());
      stream.once("close", () => socket.destroy());
      stream.pipe(socket).pipe(stream);
    },
    close() {
      closed = true;
      for (const socket of sockets) socket.destroy();
      listener.close();
      // The first connect can report "unauthorized" even when the phone is approved a moment later.
      if (address && connecting) void connecting.then(() => disconnectDevice(address!)).catch(() => {});
    },
  };
}
