"""Synthetic coverage for explicit local source-journal maintenance."""

import hashlib
import json
import os
import sqlite3
import stat
from contextlib import closing
from datetime import UTC, datetime

import pytest

import memory_worlds.setup_migrate as migrate
from memory_worlds import setup_runtime as runtime
from memory_worlds.cli import parser, run
from memory_worlds.errors import Conflict, MemoryError
from memory_worlds.locking import DaemonLock
from memory_worlds.models import EpisodeInput
from memory_worlds.setup_config import EmbeddingSettings, ProviderSettings, SetupConfig, save_config
from memory_worlds.setup_files import private_read, read_json
from memory_worlds.setup_migrate import migrate_setup, schema_status
from memory_worlds.setup_provision import apply_setup
from memory_worlds.store import MemoryStore

CONTENT = "synthetic zebra note that migration must never rewrite"


def config_for(tmp_path):
    provider = ProviderSettings(
        provider="openai-compatible", model="local-model", base_url="http://127.0.0.1:9000/v1"
    )
    return SetupConfig(
        instance="test",
        owner="alice",
        data_dir=tmp_path / "data",
        state_dir=tmp_path / "state",
        port=18787,
        graph_port=18788,
        extraction=provider,
        embedding=EmbeddingSettings.model_validate(provider.model_dump()),
    )


def journals(config):
    return sorted(config.data_dir.glob("worlds/**/source.sqlite3"))


def episodes(path):
    with closing(sqlite3.connect(path)) as db:
        return db.execute("SELECT * FROM episodes ORDER BY sequence").fetchall()


def tables(path):
    with closing(sqlite3.connect(path)) as db:
        rows = db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
    return {row[0] for row in rows}


def revision_columns(path):
    with closing(sqlite3.connect(path)) as db:
        return [row[1] for row in db.execute("PRAGMA table_info(source_revisions)")]


def revision_count(path):
    with closing(sqlite3.connect(path)) as db:
        return db.execute("SELECT COUNT(*) FROM source_revisions").fetchone()[0]


def quick_check(path):
    with closing(sqlite3.connect(path)) as db:
        return db.execute("PRAGMA quick_check").fetchall()


def damage(path, kind):
    """Apply one literal synthetic divergence from the current contract."""
    with closing(sqlite3.connect(path)) as db:
        if kind == "revisions":
            db.execute("DROP TABLE source_revisions")
        elif kind == "table":
            db.execute("DROP TABLE lifecycle_tombstones")
        elif kind == "column":
            db.execute("ALTER TABLE episodes DROP COLUMN agent_uuid")
        elif kind == "narrow":
            db.execute("CREATE TABLE source_revisions (old_episode_id TEXT)")
        elif kind in {"self-revision", "bad-revision-schema"}:
            key = "NOT NULL PRIMARY KEY" if kind == "self-revision" else "NOT NULL"
            db.execute(
                f"CREATE TABLE source_revisions (old_episode_id TEXT {key}, "
                "replacement_id TEXT NOT NULL, actor_id TEXT NOT NULL, "
                "superseded_at TEXT NOT NULL)"
            )
            if kind == "self-revision":
                db.execute("INSERT INTO source_revisions VALUES ('same', 'same', 'actor', 'now')")
        else:
            raise AssertionError(kind)
        db.commit()


def tree(config):
    return {
        str(item.relative_to(config.data_dir)): item.read_bytes()
        for item in config.data_dir.rglob("*")
        if item.is_file() and item.name != "daemon.lock"
    }


@pytest.fixture
def legacy(tmp_path):
    """A real applied setup whose source journals predate source_revisions."""
    config = config_for(tmp_path)
    apply_setup(config)
    state = read_json(config.path("state.json"))
    personal = state["resources"]["personal"]
    store = MemoryStore(config.data_dir)
    agent = store.authenticate(private_read(config.path("personal.token")).decode().strip())
    captured = store.capture(
        agent,
        personal["world_id"],
        EpisodeInput(
            scope_id=personal["scope_id"],
            source_id="legacy-note",
            content=CONTENT,
            occurred_at=datetime.now(UTC),
            project=False,
        ),
    )
    store.persistence.close()
    paths = journals(config)
    assert len(paths) == 2
    for path in paths:
        damage(path, "revisions")
    return config, state, personal, captured.episode.id


def read_back(config, personal, episode_id):
    store = MemoryStore(config.data_dir)
    agent = store.authenticate(private_read(config.path("personal.token")).decode().strip())
    episode = store.get_episode(
        agent, personal["world_id"], episode_id, scope_id=personal["scope_id"]
    )
    store.persistence.close()
    return episode.content


def backups(config):
    root = config.path("backups")
    return sorted(root.iterdir()) if root.exists() else []


def test_migration_adds_only_the_table_after_a_verified_private_backup(legacy):
    config, _state, personal, episode_id = legacy
    before = {path: episodes(path) for path in journals(config)}
    assert any(before.values())
    assert schema_status(config, read_json(config.path("state.json"))) == "migration_needed"

    result = migrate_setup(config)

    assert result["status"] == "migrated" and result["migrated"] == 2 and result["journals"] == 4
    assert result["schema"] == "ready" and result["episodes"] == 1
    output = json.dumps(result)
    for private in (str(config.data_dir), str(config.state_dir), CONTENT, personal["world_id"]):
        assert private not in output
    assert result["backup"]["location"] == "state"
    (backup,) = backups(config)
    assert backup.name.endswith(result["backup"]["id"])
    assert stat.S_IMODE(backup.stat().st_mode) == 0o700
    manifest_bytes = (backup / "manifest.json").read_bytes()
    assert hashlib.sha256(manifest_bytes).hexdigest() == result["backup"]["manifest_sha256"]
    manifest = json.loads(manifest_bytes)
    assert {entry["kind"] for entry in manifest["journals"]} == {"control", "outbox", "source"}
    for entry in manifest["journals"]:
        copy = backup / entry["file"]
        assert stat.S_IMODE(copy.stat().st_mode) == 0o600
        assert hashlib.sha256(copy.read_bytes()).hexdigest() == entry["sha256"]
        assert copy.read_bytes()[18:20] == b"\x01\x01"
        assert quick_check(copy) == [("ok",)]
        assert not os.path.lexists(f"{copy}-wal") and not os.path.lexists(f"{copy}-shm")
        if entry["kind"] == "source":
            assert "source_revisions" not in tables(copy)  # Bytes from before mutation.
    assert stat.S_IMODE((backup / "manifest.json").stat().st_mode) == 0o600

    for path in journals(config):
        assert "source_revisions" in tables(path)
        assert revision_columns(path) == [
            "old_episode_id",
            "replacement_id",
            "actor_id",
            "superseded_at",
        ]
        assert episodes(path) == before[path]
        assert revision_count(path) == 0
    assert read_back(config, personal, episode_id) == CONTENT
    assert schema_status(config, read_json(config.path("state.json"))) == "ready"

    again = migrate_setup(config)
    assert again["status"] == "current" and again["migrated"] == 0 and again["backup"] is None
    assert again["episodes_sha256"] == result["episodes_sha256"]
    assert backups(config) == [backup]


def test_daemon_lock_refuses_before_any_backup_or_change(legacy):
    config, _state, *_ = legacy
    before = tree(config)
    with DaemonLock(config.data_dir), pytest.raises(Conflict, match="Stop the foreground daemon"):
        migrate_setup(config)
    assert tree(config) == before
    assert backups(config) == []


def test_backup_failure_leaves_no_ddl_and_no_published_manifest(legacy, monkeypatch):
    config, *_ = legacy
    before = tree(config)

    def broken(*_args):
        raise MemoryError("synthetic backup failure")

    monkeypatch.setattr(migrate, "_backup_one", broken)
    with pytest.raises(MemoryError, match="synthetic backup failure"):
        migrate_setup(config)
    assert tree(config) == before
    assert backups(config) == []


def test_backup_directory_must_be_durable_before_ddl(legacy, monkeypatch):
    config, *_ = legacy
    parent = config.path("backups")
    parent.mkdir(mode=0o700)
    identity = (parent.stat().st_dev, parent.stat().st_ino)
    fsync = os.fsync

    def fail_parent(fd):
        info = os.fstat(fd)
        if (info.st_dev, info.st_ino) == identity:
            raise OSError("synthetic backup directory sync failure")
        fsync(fd)

    monkeypatch.setattr(migrate.os, "fsync", fail_parent)
    before = tree(config)
    with pytest.raises(MemoryError, match="Cannot sync the backup directory"):
        migrate_setup(config)
    assert not backups(config) and tree(config) == before


def test_backup_captures_committed_wal_rows_without_requiring_a_checkpoint(legacy):
    config, _state, personal, _episode = legacy
    store = MemoryStore(config.data_dir)
    agent = store.authenticate(private_read(config.path("personal.token")).decode().strip())
    path = store.world_path(personal["world_id"], personal["scope_id"])
    try:
        with closing(sqlite3.connect(path)) as anchor:
            assert anchor.execute("PRAGMA journal_mode=WAL").fetchone() == ("wal",)
            anchor.execute("BEGIN")
            assert anchor.execute("SELECT count(*) FROM episodes").fetchone() == (1,)
            saved = store.capture(
                agent,
                personal["world_id"],
                EpisodeInput(
                    scope_id=personal["scope_id"],
                    source_id="wal-only-note",
                    content="synthetic WAL note",
                    occurred_at=datetime.now(UTC),
                    project=False,
                ),
            ).episode
            assert path.with_name(f"{path.name}-wal").stat().st_size > 32
            result = migrate_setup(config)
            assert result["episodes"] == 2 and result["migrated"] == 2
    finally:
        store.persistence.close()
    (backup,) = backups(config)
    manifest = json.loads((backup / "manifest.json").read_text())
    entry = next(row for row in manifest["journals"] if row["scope_id"] == personal["scope_id"])
    with closing(sqlite3.connect(backup / entry["file"])) as copy:
        assert copy.execute("SELECT digest FROM episodes WHERE id=?", (saved.id,)).fetchone() == (
            saved.digest,
        )
        assert copy.execute("PRAGMA journal_mode").fetchone() == ("delete",)


def test_interrupted_ddl_retains_backup_and_rerun_repairs_only_the_rest(legacy, monkeypatch):
    config, _state, personal, episode_id = legacy
    original, calls = migrate._create_missing, []

    def interrupted(journal):
        if calls:
            raise sqlite3.OperationalError("synthetic interruption")
        calls.append(journal)
        original(journal)

    monkeypatch.setattr(migrate, "_create_missing", interrupted)
    with pytest.raises(Conflict, match="stopped after 1 of 2.*nothing was restored"):
        migrate_setup(config)
    assert len(backups(config)) == 1
    present = ["source_revisions" in tables(path) for path in journals(config)]
    assert sorted(present) == [False, True]

    monkeypatch.setattr(migrate, "_create_missing", original)
    result = migrate_setup(config)
    assert result["status"] == "migrated" and result["migrated"] == 1
    assert len(backups(config)) == 2  # The first backup is never deleted or replaced.
    assert all("source_revisions" in tables(path) for path in journals(config))
    assert read_back(config, personal, episode_id) == CONTENT


@pytest.mark.parametrize("kind", ["table", "column", "narrow", "bad-revision-schema"])
def test_unknown_gaps_or_malformed_revisions_refuse_the_whole_inventory(legacy, kind):
    config, state, *_ = legacy
    damage(journals(config)[-1], kind)
    before = tree(config)
    with pytest.raises(Conflict, match="no source tables were changed"):
        migrate_setup(config)
    assert tree(config) == before  # The other journal was not migrated first.
    assert backups(config) == []
    assert schema_status(config, state) == "unsupported"


def test_malformed_existing_revision_row_is_refused(legacy):
    config, *_ = legacy
    first, second = journals(config)
    damage(first, "self-revision")
    with pytest.raises(Conflict, match="no source tables were changed"):
        migrate_setup(config)
    assert "source_revisions" not in tables(second)


@pytest.mark.parametrize("alias", ["symlink", "hardlink"])
def test_aliased_journals_are_refused_without_following_them(legacy, tmp_path, alias):
    config, *_ = legacy
    target = journals(config)[0]
    other = tmp_path / "alias.sqlite3"
    if alias == "symlink":
        target.rename(other)
        target.symlink_to(other)
    else:
        os.link(target, other)
    with pytest.raises(Conflict, match="regular files|one hard link"):
        migrate_setup(config)
    assert backups(config) == []
    assert all("source_revisions" not in tables(path) for path in (other, journals(config)[-1]))


def test_missing_scope_journal_is_never_created(legacy):
    config, *_ = legacy
    victim = journals(config)[-1]
    victim.unlink()
    with pytest.raises(Conflict, match="missing"):
        migrate_setup(config)
    assert not victim.exists()
    assert backups(config) == []


def test_rollback_sidecar_refused_before_any_backup_or_ddl(legacy):
    config, *_ = legacy
    blocked = journals(config)[-1]
    # Do not let SQLite open or replay an unclassified rollback file.
    sidecar = blocked.with_name(f"{blocked.name}-journal")
    sidecar.write_bytes(b"fixture sidecar")
    before = tree(config)
    with pytest.raises(Conflict, match="rollback journal"):
        migrate_setup(config)
    assert not backups(config) and tree(config) == before


def test_explicit_private_backup_destination(legacy, tmp_path):
    config, *_ = legacy
    destination = tmp_path / "explicit"
    destination.mkdir(mode=0o700)
    result = migrate_setup(config, backup_dir=destination)
    assert result["backup"]["location"] == "explicit"
    (child,) = list(destination.iterdir())
    assert child.name.endswith(result["backup"]["id"]) and (child / "manifest.json").is_file()
    assert backups(config) == []


def test_unsafe_explicit_backup_destinations_are_refused_before_ddl(legacy, tmp_path):
    config, *_ = legacy
    open_directory = tmp_path / "open"
    open_directory.mkdir(mode=0o755)
    open_directory.chmod(0o755)
    symlink = tmp_path / "link"
    symlink.symlink_to(open_directory, target_is_directory=True)
    for destination in (open_directory, config.data_dir / "worlds", tmp_path / "absent", symlink):
        with pytest.raises(MemoryError):
            migrate_setup(config, backup_dir=destination)
    assert all("source_revisions" not in tables(path) for path in journals(config))
    assert list(open_directory.iterdir()) == []


def test_schema_doctor_never_creates_sidecars_and_is_conservative(legacy, monkeypatch):
    config, state, *_ = legacy
    before = tree(config)
    names = {str(item) for item in config.data_dir.rglob("*")}
    with DaemonLock(config.data_dir):  # An ordinary live daemon's stable paths.
        assert schema_status(config, state) == "migration_needed"
    assert tree(config) == before
    assert {str(item) for item in config.data_dir.rglob("*")} == names
    monkeypatch.setattr(runtime, "_DOCTOR_AUTHORITY_MAXIMUM", 1)
    assert schema_status(config, state) == "not_checked"


def test_doctor_reports_schema_separately_from_api_and_graph(legacy, monkeypatch):
    config, *_ = legacy

    def unavailable(_environment):
        raise MemoryError("synthetic docker unavailable")

    monkeypatch.setattr(runtime, "_docker", unavailable)
    diagnosis = runtime.doctor_setup(config)
    assert diagnosis["authority"] == "valid" and diagnosis["schema"] == "migration_needed"
    assert diagnosis["api"] == "daemon_stopped" and diagnosis["graph"] == "unavailable_or_unowned"
    migrate_setup(config)
    assert runtime.doctor_setup(config)["schema"] == "ready"


def test_flagless_migrate_uses_the_default_setup_and_never_creates_it(
    legacy, tmp_path, monkeypatch, capsys
):
    config, _state, personal, episode_id = legacy
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "xdg"))
    default = tmp_path / "xdg/memory-worlds/setup.toml"
    with pytest.raises(MemoryError, match="run `mise run setup`.*--config FILE"):
        run(parser().parse_args(["setup", "migrate"]))
    assert not default.exists() and not (tmp_path / "home").exists()
    save_config(config, default)
    run(parser().parse_args(["setup", "migrate"]))
    assert json.loads(capsys.readouterr().out)["status"] == "migrated"
    assert read_back(config, personal, episode_id) == CONTENT


def test_cli_migrates_through_setup_config_and_prints_no_paths(legacy, tmp_path, capsys):
    config, _state, personal, episode_id = legacy
    saved = tmp_path / "setup.toml"
    save_config(config, saved)
    run(parser().parse_args(["setup", "migrate", "--config", str(saved)]))
    output = capsys.readouterr().out
    assert json.loads(output)["status"] == "migrated"
    assert str(tmp_path) not in output
    run(parser().parse_args(["setup", "--config", str(saved), "migrate"]))
    assert json.loads(capsys.readouterr().out)["status"] == "current"
    assert read_back(config, personal, episode_id) == CONTENT
