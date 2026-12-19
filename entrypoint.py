"""Container entrypoint: prepare data-dir ownership and drop to unprivileged user."""

from __future__ import annotations

import os
import pwd
import sys


def _chown_tree(data_dir: str, uid: int, gid: int) -> None:
    if os.path.islink(data_dir):
        raise RuntimeError("Refusing to chown a symlinked data directory")
    os.chown(data_dir, uid, gid, follow_symlinks=False)
    for root, dirs, files in os.walk(data_dir, followlinks=False):
        dirs[:] = [
            name
            for name in dirs
            if not os.path.islink(os.path.join(root, name))
        ]
        for name in dirs:
            os.chown(os.path.join(root, name), uid, gid, follow_symlinks=False)
        for name in files:
            path = os.path.join(root, name)
            if os.path.islink(path):
                continue
            os.chown(path, uid, gid, follow_symlinks=False)


def _drop_privileges() -> None:
    if os.geteuid() != 0:
        return
    try:
        user = pwd.getpwnam("riffle")
    except KeyError as exc:
        raise RuntimeError("riffle runtime user is missing") from exc
    data_dir = os.environ.get("RIFFLE_DATA_DIR", "/data")
    os.makedirs(data_dir, exist_ok=True)
    _chown_tree(data_dir, user.pw_uid, user.pw_gid)
    os.initgroups(user.pw_name, user.pw_gid)
    os.setgid(user.pw_gid)
    os.setuid(user.pw_uid)


def main() -> None:
    try:
        _drop_privileges()
    except Exception as exc:
        print(f"entrypoint error: {exc}", file=sys.stderr)
        raise SystemExit(1) from exc
    os.execvp(
        sys.executable,
        [
            sys.executable,
            "-m",
            "uvicorn",
            "backend.app:app",
            "--host",
            "0.0.0.0",
            "--port",
            "8768",
        ],
    )


if __name__ == "__main__":
    main()
