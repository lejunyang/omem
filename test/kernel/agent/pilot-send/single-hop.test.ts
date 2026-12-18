import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:https";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const hasOpenSsl = !spawnSync("openssl", ["version"], { encoding: "utf8" }).error;

it.skipIf(!hasOpenSsl)("native TLS pilot sends no second POST on redirect or HTTP 421", async () => {
  const home = mkdtempSync(join(tmpdir(), "pilot-tls-"));
  const conf = join(home, "openssl.cnf"), cert = join(home, "fixture.crt"), key = join(home, "fixture.key");
  writeFileSync(conf, "[req]\ndistinguished_name=dn\n[dn]\n");
  execFileSync("openssl", ["req", "-config", conf, "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "1",
    "-keyout", key, "-out", cert, "-subj", "/CN=fixture", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore", env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
  const requests: string[] = [];
  const server = createServer({ cert: readFileSync(cert), key: readFileSync(key) }, (req, res) => {
    req.resume();
    req.on("end", () => {
      requests.push(`${req.method} ${req.url}`);
      if (req.url === "/redirect") { res.writeHead(307, { location: "/unexpected" }); res.end("redirect"); }
      else if (req.url === "/misdirected" && requests.filter(r => r.endsWith("/misdirected")).length === 1)
        { res.writeHead(421); res.end("no replay"); }
      else res.end("unexpected replay");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const port = (server.address() as { port: number }).port;
    const source = `
      import { singleHopDecisionTransport } from ${JSON.stringify(new URL("../../../../src/kernel/asks/decision-transport.ts", import.meta.url).href)};
      const results = [];
      for (const path of ['redirect','misdirected']) {
        const response = await singleHopDecisionTransport('https://127.0.0.1:${port}/'+path,
          { method:'POST',body:'fixture-body',redirect:'error',signal:AbortSignal.timeout(4000) }, () => undefined);
        results.push([response.status,await response.text()]);
      }
      console.log(JSON.stringify(results));
    `;
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      ["PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "LD_LIBRARY_PATH"].includes(key.toUpperCase()),
    ));
    const result = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", source],
      { env: { ...env, NODE_EXTRA_CA_CERTS: cert }, timeout: 12000 });
    expect(JSON.parse(result.stdout.trim())).toEqual([[307, "redirect"], [421, "no replay"]]);
    expect(requests).toEqual(["POST /redirect", "POST /misdirected"]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
});
