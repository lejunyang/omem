// The `ssh` a member's Git runs in their executor while they have no Git login of their own (owner-git.ts):
// it hands the connection to omem over a socket, and omem makes it with the owner's key, which never comes here.
// Mounted as a plain script, so no TypeScript syntax and nothing but Node's own modules.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { connect } from "node:net";

const argv = process.argv.slice(2);
/** For a host omem does not answer for, or options of ssh's own: the executor's ssh, as without this script. */
const ownSsh = async () => {
  const [code] = await once(spawn("ssh", argv, { stdio: "inherit" }), "exit");
  process.exit(code ?? 255);
};
let at = 0, plain = true;
while (argv[at]?.startsWith("-")) {
  if (argv[at] === "-o" && argv[at + 1] === "SendEnv=GIT_PROTOCOL") at += 2;
  else { plain = false; break; }
}
if (!plain || argv.length !== at + 2) await ownSsh();

const socket = connect({ path: "/tmp/.omem-git.sock", allowHalfOpen: true });
await once(socket, "connect");
socket.write(JSON.stringify({ target: argv[at], command: argv[at + 1], protocol: process.env.GIT_PROTOCOL }) + "\n");
let code = 255;
let rest = Buffer.alloc(0);
process.stdout.on("error", () => process.exit(255));
for await (const chunk of socket) {
  rest = rest.length ? Buffer.concat([rest, chunk]) : chunk;
  while (rest.length >= 5 && rest.length >= 5 + rest.readUInt32BE(1)) {
    const kind = rest[0], body = rest.subarray(5, 5 + rest.readUInt32BE(1));
    rest = rest.subarray(5 + body.length);
    // What git writes waits in its pipe until omem has said whose connection this is.
    if (kind === 5) process.stdin.pipe(socket);
    else if (kind === 4) await ownSsh();
    else if (kind === 3) code = body[0] ?? 255;
    else if (!(kind === 2 ? process.stderr : process.stdout).write(body)) await once(kind === 2 ? process.stderr : process.stdout, "drain");
  }
}
process.exit(code);
