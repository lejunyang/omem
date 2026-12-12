// A development setup that does not take a base path (test/kernel/preview/preview-direct.test.ts): a main app and a
// sub app on two ports of their own, each writing the other's address as http://localhost:<port>/.
import { createServer } from "node:http";

const listen = (s) => new Promise((ok) => s.listen(0, "127.0.0.1", () => ok(s.address().port)));
const echo = (req, res) => {
  // Not a text type: what the dev server was sent comes back unrewritten.
  res.writeHead(200, { "content-type": "application/octet-stream" });
  res.end(JSON.stringify({ url: req.url, headers: req.headers }));
};
const socketEcho = (name) => (req, socket) => {
  socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n");
  socket.on("data", (d) => socket.write(`${name}:${d}:${req.url}:${req.headers.cookie ?? ""}:${req.headers.host}`));
};

const main = createServer();
const sub = createServer();
const MAIN = await listen(main);
const SUB = await listen(sub);

main.on("request", (req, res) => {
  const path = req.url.split("?")[0];
  if (path === "/") {
    const html = Buffer.from(`<!doctype html><html><head><title>主应用</title><script src="http://localhost:${MAIN}/assets/app.js"></script></head><body><div data-sub="http://localhost:${SUB}/entry.js" data-other="http://localhost:9/x"></div>退款</body></html>`);
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": String(html.length) });
    return void res.end(html);
  }
  if (path === "/assets/app.js") {
    res.writeHead(200, { "content-type": "text/javascript", etag: '"v1"' });
    return void res.end(`fetch("http://127.0.0.1:${SUB}/page");const self="[::1]:${MAIN}";const far="mylocalhost:${MAIN}";const longer="localhost:${MAIN}0";`);
  }
  if (path === "/config.json") {
    res.writeHead(200, { "content-type": "application/json" });
    return void res.end(`{"sub":"http:\\/\\/localhost:${SUB}\\/entry.js","api":"http:\\/\\/localhost:${MAIN}\\/api"}`);
  }
  if (path === "/split.js") {
    // The address cut between two writes (two chunks on the wire).
    res.writeHead(200, { "content-type": "application/javascript" });
    res.write(`const a = "http://localh`);
    return void setTimeout(() => res.end(`ost:${SUB}/chunk.js";`), 60);
  }
  if (path === "/logo.png") {
    res.writeHead(200, { "content-type": "image/png" });
    return void res.end(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from(`localhost:${MAIN}`), Buffer.from([0, 255])]));
  }
  if (path === "/go") return void (res.writeHead(302, { location: `http://localhost:${MAIN}/login` }), res.end());
  if (path === "/cookie") return void (res.writeHead(200, { "set-cookie": ["sid=1; Path=/; Domain=localhost", "omem_sid=forged; Path=/"] }), res.end("ok"));
  echo(req, res);
});
main.on("upgrade", socketEcho("main"));

sub.on("request", (req, res) => {
  const path = req.url.split("?")[0];
  const cors = { "access-control-allow-origin": "*" };
  if (path === "/") return void (res.writeHead(200, { "content-type": "application/json", ...cors }), res.end(`{"sub":true}`));
  if (path === "/entry.js") return void (res.writeHead(200, { "content-type": "text/javascript", ...cors }), res.end(`export const chunk = "http://localhost:${SUB}/chunk.js";`));
  if (path === "/go") return void (res.writeHead(302, { location: "/inner", ...cors }), res.end());
  echo(req, res);
});
sub.on("upgrade", socketEcho("sub"));

console.log(`main ${MAIN} sub ${SUB}`);
