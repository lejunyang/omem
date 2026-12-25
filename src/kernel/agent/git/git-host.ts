import { git } from "../../../core/git.ts";

/** An address that names its host by itself: with a scheme, or `user@host:path`. A bare `host:path` could be a refspec. */
const NAMED = /^(?!file:)[a-z][a-z0-9+.-]*:\/\/|^[^/:@\s]+@[^/:\s]+:/i;

/** The host a Git address logs in to; null for a path on this machine, which takes no login. */
export function gitHost(address: string): string | null {
  if (/^file:/i.test(address)) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(address)) return new URL(address).hostname;
  // One letter before the colon is a Windows drive.
  return /^(?:[^/:@\s]+@)?([^/:\s\\]{2,}):/.exec(address)?.[1] ?? null;
}

/** Whether a call that names its remote by address reaches one of `hosts` (`git.example.com`, `*.example.com`); true when it names none. */
export function reachesHost(hosts: readonly string[], args: readonly string[]) {
  const address = args.find((arg) => NAMED.test(arg));
  const host = address && gitHost(address)?.toLowerCase();
  return !host || hostCovered(hosts, host);
}
export const hostCovered = (hosts: readonly string[], host: string) =>
  hosts.some((h) => h.startsWith("*.") ? host.toLowerCase().endsWith(h.slice(1).toLowerCase()) : host.toLowerCase() === h.toLowerCase());

/**
 * Where a repository's remote is, for a command run on somebody else's login: as the repository records it, before
 * this machine's own configuration rewrites it (`url.*.insteadOf` is part of how this machine logs in; the member's
 * login brings its own, which takes the address to the form it logs in with, HTTPS or SSH). What this machine's login
 * wrote into the address (`https://user:token@`) stays here. Null: no such remote.
 */
export function remoteAddress(dir: string, remote: string, push: boolean): string | null {
  const recorded = (key: string) => git(dir, ["config", "--get", `remote.${remote}.${key}`]).stdout.trim();
  let address = (push && recorded("pushurl")) || recorded("url");
  // An abbreviation only this machine's configuration knows (`gh:team/shop`).
  if (address && !NAMED.test(address)) address = git(dir, ["remote", "get-url", ...(push ? ["--push"] : []), remote]).stdout.trim();
  if (!address) return null;
  if (!address.includes("://") || !gitHost(address)) return address;
  const url = new URL(address);
  url.password = "";
  if (url.protocol !== "ssh:") url.username = "";
  return url.href;
}
