import { z } from "zod";
import { portableScope, type PortableScope } from "./source-gate.ts";

export const PREPARE_PATH = "/api/peer/portable-v2/prepare";
export const DATABASE_PATH = "/api/peer/portable-v2/database";
export const PROOF_HEADER = "x-omem-portable-proof";
export const DB_CONTENT_TYPE = "application/vnd.omem.sqlite";
export const MAX_CONTROL_BYTES = 4096;

const id = z.string().regex(/^[a-z0-9-]{1,80}$/);
const fresh = z.string().regex(/^[0-9a-f]{48}$/);
const utc = z.string().max(40).datetime();
const databaseScope = z.strictObject({ parts: z.tuple([]), strip: z.boolean(), since: utc.nullable(), dryRun: z.boolean() });
export const prepareSchema = z.strictObject({ version: z.literal(2), node: id, nonce: fresh, scope: databaseScope });
export const offerSchema = prepareSchema.extend({ offer: fresh });
export const getSchema = z.strictObject({ nonce: fresh, offer: fresh });
export const packageMarkerSchema = z.strictObject({
  policy: z.literal("local-controls-excluded-v1"),
  scope: databaseScope,
  size: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export const proofSchema = offerSchema.extend({ takenAt: utc, marker: packageMarkerSchema });

export type PreparedOffer = z.infer<typeof offerSchema>;
export type PackageProof = z.infer<typeof proofSchema>;

export function sameDatabaseScope(got: PortableScope, expected: PortableScope) {
  return got.parts.length === 0 && expected.parts.length === 0 && got.strip === expected.strip
    && got.since === expected.since && got.dryRun === expected.dryRun;
}

export function canonicalDatabaseScope(got: PortableScope) {
  const scope = portableScope({ parts: got.parts, strip: got.strip, since: got.since ?? undefined }, got.dryRun);
  return !!scope && sameDatabaseScope(got, scope);
}

export function isOffered(got: PreparedOffer, expected: PreparedOffer) {
  return got.version === expected.version && got.node === expected.node && got.nonce === expected.nonce
    && got.offer === expected.offer && sameDatabaseScope(got.scope, expected.scope);
}
