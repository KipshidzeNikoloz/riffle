"""Container entrypoint: prepare data-dir ownership and drop to unprivileged user."""

from __future__ import annotations

import os
import pwd
import sys


def _drop_privileges() -> None:
    if os.geteuid() != 0:
        return
    try:
        user = pwd.getpwnam("riffle")
    except KeyError:
        return
    data_dir = os.environ.get("RIFFLE_DATA_DIR", "/data")
    try:
        os.makedirs(data_dir, exist_ok=True)
        os.chown(data_dir, user.pw_uid, user.pw_gid)
        for root, dirs, files in os.walk(data_dir):
            for name in dirs:
                try:
                    os.chown(os.path.join(root, name), user.pw_uid, user.pw_gid)
                except OSError:
                    pass
            for name in files:
                try:
                    os.chown(os.path.join(root, name), user.pw_uid, user.pw_gid)
                except OSError:
                    pass
    except OSError:
        pass
    try:
        os.initgroups(user.pw_name, user.pw_gid)
    except OSError:
        pass
    os.setgid(user.pw_gid)
    os.setuid(user.pw_uid)


def main() -> None:
    _drop_privileges()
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
