import { newEnvelope } from "./blocks.ts";
import { produce, type Contents } from "./produce.ts";

// The CLI sends this fixed, self-contained read-only exporter to Node on the SSH host.
// No omem service, npm dependencies or scratch directory needed on that machine.
const [home, publicKey, args] = process.argv.slice(2);
const contents: Contents = JSON.parse(Buffer.from(args, "base64url").toString("utf8"));
const { key, envelope } = await newEnvelope(publicKey);
process.stdout.write(JSON.stringify(envelope) + "\n");
await produce(home, process.stdout, envelope.id, key, contents);
