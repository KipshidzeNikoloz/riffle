import os
from pathlib import Path

import pytest

import entrypoint


def test_chown_tree_skips_symlinks_and_never_follows(tmp_path, monkeypatch):
    data_dir = tmp_path / "data"
    sub = data_dir / "sub"
    sub.mkdir(parents=True)
    (sub / "file.txt").write_text("ok")
    target = tmp_path / "outside.txt"
    target.write_text("do not touch")
    link = data_dir / "link-out"
    link.symlink_to(target)
    dir_link = data_dir / "dir-link"
    dir_link.symlink_to(tmp_path)

    calls = []

    def fake_chown(path, uid, gid, *, follow_symlinks=True):
        calls.append((str(path), bool(follow_symlinks)))

    monkeypatch.setattr(entrypoint.os, "chown", fake_chown)
    entrypoint._chown_tree(str(data_dir), 1000, 1000)
    paths = [path for path, _ in calls]
    assert str(data_dir) in paths
    assert str(sub) in paths
    assert str(sub / "file.txt") in paths
    assert str(link) not in paths
    assert str(dir_link) not in paths
    assert str(target) not in paths
    assert all(follow is False for _, follow in calls)


def test_entrypoint_fails_closed_for_symlink_data_dir_and_missing_user(tmp_path, monkeypatch):
    link = tmp_path / "data-link"
    link.symlink_to(tmp_path)
    with pytest.raises(RuntimeError):
        entrypoint._chown_tree(str(link), 1000, 1000)

    monkeypatch.setattr(entrypoint.os, "geteuid", lambda: 0)

    def missing_user(name):
        raise KeyError(name)

    monkeypatch.setattr(entrypoint.pwd, "getpwnam", missing_user)
    with pytest.raises(RuntimeError):
        entrypoint._drop_privileges()

    # Non-root containers are left unchanged.
    monkeypatch.setattr(entrypoint.os, "geteuid", lambda: 1000)
    entrypoint._drop_privileges()
