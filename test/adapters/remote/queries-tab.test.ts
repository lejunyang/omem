import { createServer } from "node:http";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { expect, it } from "vitest";
import { queryTab } from "../../../src/adapters/remote/queries/tab.ts";

const executablePath = process.env.CHROMIUM || chromium.executablePath();

it.skipIf(process.platform !== "linux" || !existsSync(executablePath))("uses a separate tab, checks the actual profile and never follows redirects or renders a response", async () => {
  const requests: string[] = [];
  const server = createServer((req,res) => {
    requests.push(req.method + " " + req.url);
    if (req.url === "/redirect") res.writeHead(302,{ location:"/other" }).end();
    else if (req.url === "/login") res.writeHead(200,{"content-type":"text/html"}).end('<img src="/other">');
    else res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({path:req.url}));
  });
  const dir = mkdtempSync(join(tmpdir(),"query-"));
  const context = await chromium.launchPersistentContext(dir, { executablePath, args:["--enable-automation","--remote-debugging-port=0"] });
  try {
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("缺少测试端口");
    const origin = "http://127.0.0.1:" + addr.port;
    const file = "DevToolsActivePort";
    const port = Number(readFileSync(join(dir,file),"utf8").split("\n")[0]);
    const other = join(dir,"different");
    mkdirSync(other);
    copyFileSync(join(dir,file),join(other,file));
    await expect(queryTab(other,port)).rejects.toThrow();
    const tab = await queryTab(dir,port);
    try {
      for (const path of ["/me","/order?id=42","/me"]) {
        expect(await tab.read(origin+path,()=>{})).toEqual({path});
      }
      await expect(tab.read(origin+"/redirect",()=>{})).rejects.toThrow();
    } finally { await tab.close(); }
    const login = await queryTab(dir,port);
    try { await expect(login.read(origin+"/login",()=>{})).rejects.toThrow(); }
    finally { await login.close(); }
    expect(requests).toEqual(["GET /me","GET /order?id=42","GET /me","GET /redirect","GET /login"]);
    await expect.poll(() => context.pages().map(p=>p.url())).toEqual(["about:blank"]);
  } finally {
    await context.close();
    server.close();
    rmSync(dir,{recursive:true,force:true});
  }
},30000);
