"""Transfer or release one hosted sandbox, outside the Agent's namespace."""
import errno
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys


def release(folder, orphan=False):
    messages = []
    layer = folder / "layer.json"
    if layer.exists():
        try:
            request = dict(json.loads(layer.read_text()), action="sweep" if orphan else "finish")
            result = subprocess.run([sys.executable, "-I", Path(__file__).with_name("sandbox-home.py")],
                                    input=json.dumps(request), text=True, capture_output=True)
            if result.returncode:
                raise RuntimeError(result.stderr.strip())
            if not orphan and json.loads(result.stdout):
                messages.append("同一身份有并发 HOME 修改，重叠路径采用后结束运行的改动。")
            layer.unlink()
        except Exception as exc:
            messages.append(f"保存 HOME 层失败：{exc}")
    for name in ("data-view", "home-view"):
        mount = folder / name
        try:
            try:
                mount.rmdir()
            except OSError as exc:
                if exc.errno != errno.EBUSY:
                    raise
                subprocess.run(["/bin/fusermount", "-uz", mount], check=True, capture_output=True)
                mount.rmdir()
        except FileNotFoundError:
            pass
        except OSError as exc:
            messages.append(f"卸下视图失败：{exc}")
        except subprocess.CalledProcessError as exc:
            messages.append(f"卸下视图失败：{exc.stderr.decode().strip()}")
    if set(folder.iterdir()) == {folder / "pid"}:
        (folder / "pid").unlink()
        folder.rmdir()
    for message in messages:
        print(message)


def main():
    action, path = sys.argv[1:3]
    folder = Path(path)
    lock = os.open(folder, os.O_DIRECTORY)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        pid = (folder / "pid").read_text()
        if action == "sweep":
            if not Path("/proc", pid).exists():
                release(folder, orphan=True)
        elif action == "adopt":
            tmp = folder / "pid.new"
            tmp.write_text(sys.argv[3])
            tmp.replace(folder / "pid")
        elif action == "finish" or action == "cancel" and pid == str(os.getppid()):
            release(folder)
    finally:
        os.close(lock)


if __name__ == "__main__":
    try:
        main()
    except FileNotFoundError:
        if sys.argv[1] not in ("cancel", "sweep"):
            raise
