import { createWriteStream } from "node:fs";
import type { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { seal } from "./blocks.ts";
import { exportDatabase } from "../pull-snapshot.ts";
import { attachmentList, exportAttachments, exportFiles } from "./files.ts";
import { recordWriter } from "./records.ts";
import type { PullSelection } from "../pull-transfer.ts";
import type { Offer } from "../assets/delta.ts";

export type Contents = { selection: PullSelection; offer?: Offer } | { files: string[] };

/** Produce locally even when the receiver has disconnected. Only complete AEAD records
 * can be read while building; the short last record is published after a clean close. */
export async function produce(home: string, file: string | Writable, id: string, key: Buffer, contents: Contents) {
  const gzip = createGzip({ level: 1 });
  const output = pipeline(gzip, input => seal(input, id, key), typeof file === "string" ? createWriteStream(file, { flags: "wx", mode: 0o600 }) : file);
  // Observe a disk error even while the producer is busy reading a repository.
  void output.catch(() => {});
  try {
    const out = recordWriter(gzip);
    if ("files" in contents) {
      await out.record("attachments");
      await exportAttachments(home, contents.files, out);
    } else {
      const opts = contents.selection;
      const { repos, takenAt, since } = await exportDatabase(home, opts, out);
      const repositories = opts.preview ? [] : await exportFiles(home, opts, out, repos, contents.offer);
      if (contents.offer && opts.parts.includes("files")) await attachmentList(home, out);
      await out.record("manifest", { version: 1, home, parts: opts.parts, repositories, takenAt, since: since ?? null, own: !!opts.own });
    }
    await out.record("end");
    gzip.end();
    await output;
  } finally {
    gzip.destroy();
    await output.catch(() => {});
    key.fill(0);
  }
}
