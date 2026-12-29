import { posix } from "node:path";

/** Only content-addressed attachment names are transferable. */
export const FILE_NAME = /^[a-f0-9]{16}\.[a-z0-9]+$/;

// Knowledge-base history and its rewrite markers travel with the pages. The other
// device's Git configuration, hooks, reflogs and object-store paths do not.
export function libraryMetadata(name: string) {
  const parts = name.split("/");
  if (parts[0] !== "library" || parts[1]?.toLowerCase() !== ".git") return true;
  if (parts[1] !== ".git") return false;
  if (parts.length === 2) return true;
  if (parts[2] === "objects") return parts[3] !== "info";
  if (parts[2] === "refs") return true;
  return parts.length === 3 && ["index", "HEAD", "packed-refs", "shallow", "omem-history"].includes(parts[2]);
}

/** Files are relocated on import. A relative link may stay inside its own tree,
 * including a dangling one, but must not point to other data on the new machine. */
export function portableLink(name: string, link: string) {
  if (!link || /[:\\\0]/.test(link) || posix.isAbsolute(link)) return false;
  const parts = name.split("/");
  const root = parts[0] === "repositories" ? 3 : parts[0] === "runs" ? 2 : 1;
  if (parts.length <= root || parts[0] === "repositories" && parts[2] !== "tree") return false;
  if (parts.some(p => p.toLowerCase() === ".git")) return false;
  let depth = parts.length - root - 1, child = false;
  for (const segment of link.split("/")) {
    if (segment === "..") {
      // Never walk back up through a component that could itself be a symlink.
      if (child || --depth < 0) return false;
    } else if (segment && segment !== ".") {
      if (segment.toLowerCase() === ".git") return false;
      child = true;
    }
  }
  return true;
}
