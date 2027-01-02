"""Host-side overlay snapshots. All paths below the store are private to omem.

A folder keeps what one session wrote in HOME: a chat, a delegation, an item, or a single run, each for one person
(sandbox-tmp.ts keptFor). Its `identity` is the JSON list [person, kind, id]; folders from before it was kept by
session have a person's id alone. The folder goes with its session, or when nobody used it for a while (prune)."""
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import uuid


def discard(path):
    if path.is_symlink() or not path.is_dir():
        path.unlink(missing_ok=True)
    else:
        # overlayfs creates a mode-000 work/work directory.
        for folder, dirs, _ in os.walk(path, topdown=True):
            os.chmod(folder, 0o700)
            for child in dirs:
                candidate = Path(folder, child)
                if not candidate.is_symlink():
                    candidate.chmod(0o700)
        shutil.rmtree(path)


def merge(source, target):
    # Keep whiteout devices as hard links and opaque directories as opaque.
    # Never traverse a link from either a current generation or an incoming delta.
    for entry in source.iterdir():
        dest = target / entry.name
        mode = entry.lstat().st_mode
        # Sockets refer to running processes. They cannot become persistent state.
        if stat.S_ISSOCK(mode) or stat.S_ISFIFO(mode):
            continue
        directory = stat.S_ISDIR(mode)
        opaque = directory and "user.overlay.opaque" in os.listxattr(entry)
        if directory and dest.is_dir() and not dest.is_symlink() and not opaque:
            merge(entry, dest)
            shutil.copystat(entry, dest)
        else:
            discard(dest)
            if directory:
                dest.mkdir()
                merge(entry, dest)
                shutil.copystat(entry, dest)
            else:
                os.link(entry, dest, follow_symlinks=False)


def private(path):
    path.mkdir(mode=0o700, exist_ok=True)
    s = path.lstat()
    if not stat.S_ISDIR(s.st_mode) or s.st_uid != os.getuid() or s.st_mode & 0o077:
        raise ValueError("身份层目录需要由服务账号独占")


def publish(path, value):
    tmp = path.with_suffix(".new")
    tmp.write_text(value)
    os.replace(tmp, path)


def plain_dir(path):
    """A directory a lower layer can be merged into: no link, no whiteout, not opaque."""
    return path.is_dir() and not path.is_symlink() and "user.overlay.opaque" not in os.listxattr(path)


def same_attrs(path, source):
    s = source.stat()
    os.chmod(path, stat.S_IMODE(s.st_mode))
    os.utime(path, ns=(s.st_atime_ns, s.st_mtime_ns))


# Existing files of a split directory are copied into its stub layer up to this size (writable through the
# layer), bigger ones are bound read-only. The number of layers is capped for the length of bwrap's arguments.
COPY_LIMIT = 1 << 20
PART_LIMIT = 1500


def split_home(req, run, base):
    """
    A mount point below HOME is locked in the sandbox's user namespace: the kernel refuses a lower layer with
    one below it. Each directory with a mount point below gets a layer over a stub of its entries, every entry
    without one a layer of its own over the real one, and the mount point itself a read-only bind.
    """
    home = Path(req["home"])
    mounts = set(req["submounts"])
    covered = req.get("covered", [])
    hide_sockets = req.get("socketsHidden", False)
    mask = run / "mask"
    parts = []

    def inside(rel, roots):
        return any(rel == r or rel.startswith(r + "/") for r in roots)

    def layers(rel):
        return [str(d) for d in ((base / rel) if base else None, mask / rel) if d and plain_dir(d)]

    def upper(rel):
        if len(parts) >= PART_LIMIT:
            raise ValueError(f"HOME 下有挂载点时要分开挂的层超过 {PART_LIMIT} 个")
        folder = run / "parts" / str(len(parts))
        for name in ("upper", "work"):
            (folder / name).mkdir(parents=True)
        top = base / rel if base and plain_dir(base / rel) else home / rel
        same_attrs(folder / "upper", top)
        return dict(path=rel, upper=str(folder / "upper"), work=str(folder / "work"))

    def stub(entry, dest, content=False):
        """The entry's name and type; a small file's content too (False when it cannot be read)."""
        if entry.is_symlink():
            os.symlink(os.readlink(entry.path), dest)
        elif entry.is_dir(follow_symlinks=False):
            dest.mkdir()
            same_attrs(dest, Path(entry.path))
        else:
            dest.touch()
            if content:
                try:
                    shutil.copyfile(entry.path, dest, follow_symlinks=False)
                except OSError:
                    return False
                same_attrs(dest, Path(entry.path))
        return True

    def split(rel):
        # HOME's own layer keeps the run's upper and work directories (begin), over its stub.
        skel = run / "skel" / rel
        if rel:
            parts.append(dict(upper(rel), real=False, sources=[str(skel), *layers(rel)]))
        with os.scandir(home / rel) as entries:
            for entry in entries:
                # Conformance workspaces and executor fixtures live only for a probe.
                # The probe mounts its own paths explicitly. Other runs must not use
                # them as overlay sources: cleanup may precede bwrap's mount.
                if not rel and re.fullmatch(r"\.omem-conformance-(?:[a-zA-Z0-9]{6}|(?:state|other)-[a-f0-9]{8})", entry.name):
                    continue
                child = os.path.join(rel, entry.name) if rel else entry.name
                dest = skel / entry.name
                if inside(child, covered):
                    stub(entry, dest)
                    continue
                # The session already replaced it (a file, link, whiteout or opaque folder): nothing below shows.
                if base and os.path.lexists(base / child) and not plain_dir(base / child):
                    continue
                # Only the directory entry's own type: a mount point is not looked into.
                if child in mounts:
                    stub(entry, dest)
                    parts.append(dict(path=child, bind=True))
                elif entry.is_symlink():
                    stub(entry, dest)
                elif entry.is_dir(follow_symlinks=False):
                    if any(m.startswith(child + "/") for m in mounts):
                        dest.mkdir()
                        split(child)
                    else:
                        stub(entry, dest)
                        parts.append(dict(upper(child), real=True, sources=layers(child)))
                elif entry.is_file(follow_symlinks=False):
                    small = entry.stat(follow_symlinks=False).st_size <= COPY_LIMIT
                    if not stub(entry, dest, content=small) or not small:
                        parts.append(dict(path=child, bind=True))
                elif not hide_sockets and (stat.S_ISSOCK(mode := entry.stat(follow_symlinks=False).st_mode) or stat.S_ISFIFO(mode)):
                    stub(entry, dest)
                    parts.append(dict(path=child, bind=True))
        # After its entries: they change the time, and a read-only mode would refuse them.
        if rel:
            same_attrs(skel, home / rel)

    (run / "skel").mkdir()
    split("")
    (run / "parts.json").write_text(json.dumps([p for p in parts if "upper" in p]))
    return parts


def merge_parts(run, target):
    """A split run's layers, shallowest first, each into its place in the new generation."""
    parts = json.loads((run / "parts.json").read_text()) if (run / "parts.json").exists() else []
    by_path = {p["path"]: Path(p["upper"]) for p in parts}
    attrs = []
    for part in sorted(parts, key=lambda p: p["path"].count("/")):
        upper = Path(part["upper"])
        if not any(upper.iterdir()):
            continue
        dest, rel = target, ""
        for name in Path(part["path"]).parts:
            dest, rel = dest / name, os.path.join(rel, name)
            if dest.is_symlink() or not dest.is_dir():
                if os.path.lexists(dest):
                    discard(dest)
                dest.mkdir()
                if rel in by_path:
                    attrs.append((dest, by_path[rel]))
        merge(upper, dest)
        attrs.append((dest, upper))
    for dest, upper in sorted(attrs, key=lambda a: -len(a[0].parts)):
        same_attrs(dest, upper)


def changed(run):
    parts = json.loads((run / "parts.json").read_text()) if (run / "parts.json").exists() else []
    return any((run / "upper").iterdir()) or any(any(Path(p["upper"]).iterdir()) for p in parts)


def collect(folder, head):
    keep = {head.read_text()} if head.exists() else set()
    for run in folder.glob("run-*"):
        pid = run / "pid"
        if pid.exists() and Path("/proc", pid.read_text()).exists():
            keep.add((run / "base").read_text())
        else:
            discard(run)
    for gen in folder.glob("gen-*"):
        if gen.name not in keep:
            discard(gen)


# Renamed out of the way while locked, deleted once the answer is out: a large layer takes seconds.
doomed = []


def retire(folder):
    trash = folder.with_name("trash-" + uuid.uuid4().hex)
    folder.rename(trash)
    doomed.append(trash)


@contextlib.contextmanager
def locked(folder, wait=True):
    """The folder's lock. Whoever waited for it may find the folder gone, and starts over with a new one."""
    while True:
        private(folder)
        try:
            lock = (folder / "lock").open("a")
        except FileNotFoundError:
            continue
        with lock:
            fcntl.flock(lock, fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
            try:
                current = os.path.samestat(os.stat(folder / "lock"), os.fstat(lock.fileno()))
            except FileNotFoundError:
                current = False
            if current:
                yield
                return


def sessions(root):
    """Every kept folder with whom and what it is for."""
    for folder in root.iterdir():
        if not re.fullmatch(r"[0-9a-f]{64}", folder.name):
            continue
        try:
            identity = (folder / "identity").read_text()
        except FileNotFoundError:
            continue
        try:
            scope = json.loads(identity)
        except ValueError:
            scope = None
        yield folder, scope if isinstance(scope, list) else [identity]


def size(folder):
    """A generation never changes once it is there: measured once, without holding up who begins meanwhile."""
    try:
        head = (folder / "head").read_text()
        with contextlib.suppress(FileNotFoundError, ValueError):
            known, count = (folder / "size").read_text().split()
            if known == head:
                return int(count)
        count = int(subprocess.run(["/usr/bin/du", "-s", "-B1", "--", folder / head], check=True, capture_output=True).stdout.split()[0])
        publish(folder / "size", f"{head} {count}")
        return count
    except (FileNotFoundError, subprocess.CalledProcessError):
        return 0  # Nothing saved yet, or replaced by a run that ended meanwhile.


def prune(root, age, room):
    """Drops what nobody used for `age` seconds, then the least recently used beyond `room` bytes. Never one in use."""
    doomed.extend(root.glob("trash-*"))
    kept = []
    for folder, _ in sessions(root):
        with contextlib.suppress(BlockingIOError, FileNotFoundError), locked(folder, wait=False):
            used = (folder / "identity").stat().st_mtime
            collect(folder, folder / "head")
            live = any(folder.glob("run-*"))
            if not live and (time.time() - used > age or not (folder / "head").exists()):
                retire(folder)
            else:
                kept.append((live, used, folder))
    for live, used, folder in sorted(kept, key=lambda k: (not k[0], -k[1])):
        count = size(folder)
        if live or count <= room:
            room -= count
            continue
        with contextlib.suppress(BlockingIOError, FileNotFoundError), locked(folder, wait=False):
            if (folder / "identity").stat().st_mtime == used and not any(folder.glob("run-*")):
                retire(folder)


def main():
    req = json.load(sys.stdin)
    root = Path(req["root"])
    if root.parent.parent == Path("/var/tmp"):
        private(root.parent)
    private(root)
    action = req["action"]
    if action == "probe":
        with tempfile.TemporaryDirectory(dir=root) as tmp:
            path = Path(tmp)
            for name in ("lower", "upper", "work"):
                (path / name).mkdir()
            (path / "lower" / "sample").write_text("host")
            (path / "lower" / "prior").mkdir()
            (path / "lower" / "prior" / "original").touch()
            args = [req["bwrap"], "--unshare-user", "--unshare-pid", "--ro-bind", "/", "/", "--overlay-src", path / "lower"]
            shell = ["/mnt", "--", "/bin/sh", "-ec"]
            # Some tmpfs mounts support file writes but not the xattrs needed for opaque directories.
            rebuild = "/bin/rm /mnt/prior/original && /bin/rmdir /mnt/prior && /bin/mkdir /mnt/prior"
            result = subprocess.run([*args, "--overlay", path / "upper", path / "work", *shell,
                                     f"echo layer > /mnt/sample; if {rebuild}; then echo rebuilt; fi"],
                                    capture_output=True, timeout=5)
            if result.returncode or not (path / "upper" / "sample").exists():
                raise ValueError(result.stderr.decode(errors="replace").strip() or "挂载后未写入独立上层")
            if result.stdout.strip() != b"rebuilt":
                return {"privateWork": False}
            try:
                tmpfs = subprocess.run([*args, "--tmp-overlay", *shell, rebuild], capture_output=True, timeout=2)
                return {"privateWork": tmpfs.returncode != 0}
            except subprocess.TimeoutExpired:
                return {"privateWork": True}
    if action == "list":
        return [dict(scope=scope, bytes=size(folder)) for folder, scope in sessions(root) if (folder / "head").exists()]
    if action == "prune":
        prune(root, req["age"], req["room"])
        # Nothing is kept there: what an omem that was killed left behind.
        if (root / "throwaway").is_dir():
            prune(root / "throwaway", 0, 0)
        return True
    if action == "clear":
        # A person's sessions, or a session whoever took part. A run going on there writes nothing back (epoch).
        for folder, scope in sessions(root):
            if scope[0] == req["user"] if "user" in req else scope[1:] == req["session"]:
                with locked(folder):
                    publish(folder / "epoch", uuid.uuid4().hex)
                    (folder / "head").unlink(missing_ok=True)
                    collect(folder, folder / "head")
                    if not any(folder.glob("run-*")):
                        retire(folder)
        return True
    folder = root / hashlib.sha256(req["identity"].encode()).hexdigest()
    with locked(folder):
        # Its time is when the session was last used (prune).
        (folder / "identity").write_text(req["identity"])
        head = folder / "head"
        current = head.read_text() if head.exists() else ""
        epoch = folder / "epoch"
        if not epoch.exists():
            publish(epoch, uuid.uuid4().hex)
        if action == "begin":
            collect(folder, head)
            run = Path(tempfile.mkdtemp(prefix="run-", dir=folder))
            for name in ("upper", "work", "mask"):
                (run / name).mkdir()
            # These siblings of upper are never merged into a HOME generation, even on hosted recovery.
            if req.get("privateWork"):
                (run / "workspace-upper").mkdir(mode=0o700)
                (run / "workspace-work").mkdir(mode=0o700)
            (run / "epoch").write_text(epoch.read_text())
            (run / "base").write_text(current)
            # Said when it begins: whoever finishes it (a hosted run's own process) need not know.
            if req.get("discard"):
                (run / "discard").touch()
            if req.get("ownerDir"):
                owner = Path(req["ownerDir"])
                (run / "pid").symlink_to(owner / "pid")
                publish(owner / "layer.json", json.dumps(dict(root=str(root), identity=req["identity"], run=str(run))))
            else:
                (run / "pid").write_text(str(os.getppid()))
            # Above the real HOME and the immutable base. An opaque directory or
            # an empty file also covers a login first created after launch.
            mask = run / "mask"
            for rel in req["parents"]:
                (mask / rel).mkdir(parents=True, exist_ok=True)
            for rel, directory in req["masks"]:
                dest = mask / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                if directory:
                    dest.mkdir(exist_ok=True)
                    os.setxattr(dest, "user.overlay.opaque", b"y")
                else:
                    dest.touch()
            base = folder / current if current else None
            if req.get("home"):
                same_attrs(run / "upper", Path(req["home"]))
            split = bool(req.get("submounts"))
            parts = split_home(req, run, base) if split else []
            return dict(run=str(run), base=str(base) if base else None, split=split, parts=parts)
        elif action == "finish":
            run = Path(req["run"])
            if run.parent != folder or not run.name.startswith("run-"):
                raise ValueError("身份层运行目录不匹配")
            applied = not (req.get("discard") or (run / "discard").exists()) and (run / "epoch").read_text() == epoch.read_text() and changed(run)
            concurrent = applied and (run / "base").read_text() != current
            if applied:
                new = "gen-" + uuid.uuid4().hex
                target = folder / new
                if current:
                    subprocess.run(["/bin/cp", "-al", "--", folder / current, target], check=True)
                else:
                    target.mkdir()
                merge(run / "upper", target)
                merge_parts(run, target)
                publish(head, new)
            discard(run)
        collect(folder, head)
        # Most runs write nothing in HOME.
        if not head.exists() and not any(folder.glob("run-*")):
            retire(folder)
        return concurrent if action == "finish" else True


try:
    print(json.dumps(main()), flush=True)
    for path in doomed:
        # The answer stands. What is left of it goes with the next prune.
        with contextlib.suppress(OSError):
            discard(path)
except Exception as exc:
    print(str(exc), file=sys.stderr)
    sys.exit(1)
