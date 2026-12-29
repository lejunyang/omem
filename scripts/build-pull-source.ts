import { writeFileSync } from "node:fs";
import { sshSource } from "../src/kernel/peers/secure/ssh-build.ts";

writeFileSync(new URL("../dist/src/kernel/peers/secure/ssh-export.js", import.meta.url), await sshSource());
