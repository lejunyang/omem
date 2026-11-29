import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const loginHost = "app.accounts.localhost";
const parentDomain = "accounts.localhost";

function loginCookies(account: string, maxAge: number): string[] {
  const settings = `Max-Age=${maxAge}; SameSite=Lax`;
  const partitioned = `Max-Age=${maxAge}; Path=/; Secure; SameSite=None; Partitioned`;
  return [
    `__Host-session=${account}; ${settings}; Path=/; HttpOnly; Secure`,
    `variant=normal-${account}; ${settings}; Path=/`,
    `variant=path-${account}; ${settings}; Path=/scoped`,
    `shared=${account}; ${settings}; Path=/; Domain=${parentDomain}`,
    `variant=partition-${account}; ${partitioned}`,
    ...(account === "B" ? [
      `extra=B; ${settings}; Path=/`,
      `extraPartition=B; ${partitioned}`
    ] : [])
  ];
}

const page = `<!doctype html>
<meta charset="utf-8">
<title>示例登录站</title>
<button data-account="A">登录 A</button>
<button data-account="B">登录 B</button>
<button data-account="">退出</button>
<output id="account">加载中</output>
<iframe title="同站子页" src="/frame"></iframe>
<script>
  async function renderAccount() {
    const { account } = await fetch("/whoami").then(response => response.json());
    document.querySelector("#account").textContent = account ?? "未登录";
  }
  for (const button of document.querySelectorAll("button")) {
    button.addEventListener("click", async () => {
      const account = button.dataset.account;
      await fetch(account ? "/login/" + account : "/logout", { method: "POST" });
      localStorage.clear();
      sessionStorage.clear();
      if (account) {
        localStorage.setItem("token", "token-" + account);
        sessionStorage.setItem("marker", "marker-" + account);
      }
      if (account === "B") {
        localStorage.setItem("extra", "local-B");
        sessionStorage.setItem("extra", "session-B");
      }
      await renderAccount();
    });
  }
  renderAccount();
</script>`;

function serveLogin(request: IncomingMessage, response: ServerResponse): void {
  const path = request.url;
  const cookies = request.headers.cookie ?? "";
  response.setHeader("Cache-Control", "no-store");
  if (request.method === "POST" && (path === "/login/A" || path === "/login/B" || path === "/logout")) {
    const logout = path === "/logout";
    const account = logout ? "B" : path.at(-1)!;
    response.setHeader("Set-Cookie", loginCookies(account, logout ? 0 : 3600));
    response.writeHead(204).end();
  } else if (request.method === "POST" && path === "/keep-cookie") {
    response.setHeader("Set-Cookie", "keep=yes; Path=/; SameSite=Lax");
    response.writeHead(204).end();
  } else if (path === "/whoami" || path === "/scoped/cookies") {
    const account = /(?:^|; )__Host-session=([AB])(?:;|$)/.exec(cookies)?.[1] ?? null;
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(path === "/whoami" ? { account } : { cookies }));
  } else if (path === "/account" || path === "/frame" || path === "/partition") {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    if (path === "/partition") {
      response.setHeader("Set-Cookie", "variant=embedded; Path=/; Secure; SameSite=None; Partitioned");
    }
    response.end(path === "/account" ? page : '<!doctype html><output id="frame">同站子页</output>');
  } else {
    response.writeHead(404).end();
  }
}

/** 用不同主机名隔离两个站的 Cookie。浏览器的 Cookie 本身没有端口属性。 */
export async function startLoginSite(host: string) {
  const server = createServer(serveLogin);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://${host}:${port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    })
  };
}
