/**
 * Whether a git command talks to a remote repository (needs a login or the network). "read" refers only
 * to the remote side. A fetch or clone may write locally. The sandbox's command
 * wrapper embeds this function's source (command-gate/wrapper.ts), so everything it uses is defined inside it.
 */
export function remoteGit(args: string[], access: "any" | "read" = "any") {
  // fetch, pull, push, clone and ls-remote from a path on this machine (or file://), with no network address
  // anywhere in the command, need no login or network: they run where the caller is, like any local command.
  // A remote name (`origin`) or no repository at all still counts as remote.
  const valueOptions = ["-c", "--config", "-o", "--origin", "-b", "--branch", "-u", "--upload-pack", "--receive-pack", "--exec",
    "--reference", "--reference-if-able", "--separate-git-dir", "--depth", "--shallow-since", "--shallow-exclude", "--deepen", "--template",
    "-j", "--jobs", "--filter", "--server-option", "--bundle-uri", "--negotiation-tip", "--refmap", "--push-option", "--sort"];
  // A URL with a scheme other than file://, or scp-like user@host:path, also inside option values
  // (--config=remote.x.url=https://…). A bare host:path cannot be told from a refspec; the repository
  // still has to look like a local path.
  const network = (arg = "") => arg.split("=").some(part => /^(?!file:)[a-z][a-z0-9+.-]*:\/\/|^[^/:@{}]+@[^/:]+:/i.test(part));
  const localRepository = (rest: string[]) => {
    const positional: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (network(arg)) return false;
      if (arg === "--") { positional.push(...rest.slice(i + 1)); break; }
      if (valueOptions.includes(arg)) { if (network(rest[i + 1])) return false; i++; continue; }
      if (!arg.startsWith("-")) positional.push(arg);
    }
    return !!positional[0] && /^(\/|\.\.?(\/|$)|file:\/\/)/.test(positional[0]) && !positional.some(a => network(a));
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(arg)) { i++; continue; }
    if (arg.startsWith("-")) continue;
    let next = i + 1;
    if (arg === "remote") {
      while (["-v", "--verbose"].includes(args[next])) next++;
      return args[next] === "update";
    }
    if (arg === "submodule") {
      while (["-q", "--quiet"].includes(args[next])) next++;
      if (args[next] !== "update") return false;
      for (let j = next + 1; j < args.length; j++) {
        const option = args[j];
        if (option === "--" || !option.startsWith("-")) break;
        if (option === "--remote") return true;
        if (["--reference", "--depth", "--jobs", "-j", "--filter"].includes(option)) j++;
      }
      return false;
    }
    // `git archive --remote=<repo>` reads from a remote (IDL download tools use it); without it, a local tree.
    if (arg === "archive") {
      for (let j = next; j < args.length && args[j] !== "--"; j++) if (args[j] === "--remote" || args[j]!.startsWith("--remote=")) return true;
      return false;
    }
    if (arg === "push") return access === "any" && !localRepository(args.slice(next));
    return ["fetch", "pull", "clone", "ls-remote"].includes(arg) && !localRepository(args.slice(next));
  }
  return false;
}

