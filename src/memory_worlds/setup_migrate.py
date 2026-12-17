"""Explicit, backed-up local source-journal maintenance for a stopped setup.

The one supported change is additive: a local source journal that lacks the
current ``source_revisions`` table receives the table registered by
``lifecycle``. Every other missing table or column is unsupported. Nothing here
runs at daemon start, rewrites notes, restores, drops, rebuilds, or touches graph,
credential, PostgreSQL, or remote state.

Lock order matches the rest of setup: setup lock, stopped-daemon lock, then the
Persistence authority maintenance guard for inventory, backup, DDL and verification.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import stat
import tempfile
import time
from collections.abc import Callable
from contextlib import closing
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from uuid import UUID, uuid4

from sqlalchemy import create_engine
from sqlalchemy.pool import NullPool

from . import identity_names, lifecycle  # noqa: F401  (register every current table)
from . import setup_runtime as runtime
from .errors import Conflict
from .errors import MemoryError as InvalidRequest
from .models import ScopeKind
from .persistence import (
    CONTROL_METADATA,
    OUTBOX_METADATA,
    SOURCE_METADATA,
    Persistence,
    local_source_path,
)
from .scopes import world_shared_scope_id
from .setup_files import (
    _directory,
    _private_directory,
    check_path,
    ensure_private_dir,
    setup_lock,
    write_private,
)

_REGISTRIES = {"control": CONTROL_METADATA, "source": SOURCE_METADATA, "outbox": OUTBOX_METADATA}
_ADDITIVE_TABLE = "source_revisions"
_SCOPE_KINDS = {kind.value for kind in ScopeKind}
_ID = re.compile(r"^[a-zA-Z0-9_-]{1,100}$")
_MAX_JOURNALS = 2_000
_MAX_OBJECTS = 2_000
_MAX_TOTAL_BYTES = 32 * 1024**3
_FREE_SPACE_MARGIN = 64 * 1024 * 1024
_BACKUP_BUSY_RETRIES = 20
_BACKUP_SECONDS = 900
_DOCTOR_JOURNALS = 256
_DOCTOR_SECONDS = 5
_COPY_BLOCK = 1024 * 1024


class _Unsupported(Exception):
    """The journal differs from the current contract by more than the known additive table."""


class _NotChecked(Exception):
    """A bound or unstable observation prevents a certain schema answer."""


@dataclass(frozen=True)
class _Journal:
    kind: str
    world_id: str | None
    scope_id: str | None
    path: Path

    @property
    def backup_name(self) -> str:
        if self.kind != "source":
            return f"{self.kind}.sqlite3"
        digest = hashlib.sha256(f"{self.world_id}:{self.scope_id}".encode()).hexdigest()
        return f"source-{digest[:24]}.sqlite3"


def _connect_ro(path: Path) -> sqlite3.Connection:
    """Read without creating sidecars for a clean journal; recover normally if a WAL exists."""
    sidecars = any(os.path.lexists(f"{path}{suffix}") for suffix in ("-wal", "-shm"))
    suffix = "?mode=ro" if sidecars else "?mode=ro&immutable=1"
    return sqlite3.connect(path.as_uri() + suffix, uri=True, timeout=5)


def _gaps(db: sqlite3.Connection, kind: str) -> set[str]:
    """Return the known additive missing tables; anything else outside the contract raises."""
    objects = dict(db.execute("SELECT name, type FROM sqlite_master LIMIT ?", (_MAX_OBJECTS + 1,)))
    if len(objects) > _MAX_OBJECTS:
        raise _NotChecked
    missing = set()
    for table in _REGISTRIES[kind].tables.values():
        found = objects.get(table.name)
        if found is None:
            if kind != "source" or table.name != _ADDITIVE_TABLE:
                raise _Unsupported
            missing.add(table.name)
            continue
        if found != "table":
            raise _Unsupported
        columns = {
            name: (column_type.upper(), not_null, pk)
            for name, column_type, not_null, pk in db.execute(
                'SELECT name, type, "notnull", pk FROM pragma_table_info(?)', (table.name,)
            )
        }
        if not set(table.columns.keys()) <= columns.keys():
            raise _Unsupported
        if table.name == _ADDITIVE_TABLE:
            if columns != {
                column.name: ("TEXT", 1, 1 if column.primary_key else 0) for column in table.columns
            }:
                raise _Unsupported
            if db.execute(
                "SELECT 1 FROM source_revisions WHERE typeof(old_episode_id)<>'text' "
                "OR typeof(replacement_id)<>'text' OR typeof(actor_id)<>'text' "
                "OR typeof(superseded_at)<>'text' OR old_episode_id=replacement_id LIMIT 1"
            ).fetchone():
                raise _Unsupported
    return missing


def _episodes(db: sqlite3.Connection) -> tuple[int, str]:
    """Count and digest immutable episode identity, without copying note text."""
    digest, count = hashlib.sha256(), 0
    cursor = db.execute("SELECT sequence, id, source_id, digest FROM episodes ORDER BY sequence")
    while rows := cursor.fetchmany(1000):
        for row in rows:
            digest.update(json.dumps(row, separators=(",", ":")).encode() + b"\n")
            count += 1
    return count, digest.hexdigest()


def _scope_journals(
    db: sqlite3.Connection,
    authority_id: str,
    path_for: Callable[[str, str], Path],
    limit: int,
) -> list[_Journal]:
    """Derive every canonical source journal from control worlds and scopes."""
    authority = UUID(authority_id).hex
    worlds = db.execute("SELECT id, authority_id FROM worlds ORDER BY id LIMIT ?", (limit + 1,))
    scopes = db.execute(
        "SELECT id, world_id, kind FROM scopes ORDER BY world_id, id LIMIT ?", (limit + 1,)
    )
    worlds, scopes = worlds.fetchall(), scopes.fetchall()
    if len(worlds) > limit or len(scopes) > limit:
        raise _NotChecked
    known = set()
    for world_id, owner in worlds:
        if not isinstance(world_id, str) or not _ID.fullmatch(world_id) or owner != authority:
            raise _Unsupported
        known.add(world_id)
    shared, journals = set(), []
    for scope_id, world_id, kind in scopes:
        if (
            not isinstance(scope_id, str)
            or not isinstance(world_id, str)
            or world_id not in known
            or kind not in _SCOPE_KINDS
        ):
            raise _Unsupported
        try:
            if str(UUID(scope_id)) != scope_id:
                raise ValueError
        except ValueError:
            raise _Unsupported from None
        if (kind == "world-shared") != (scope_id == world_shared_scope_id(authority, world_id)):
            raise _Unsupported
        if kind == "world-shared":
            shared.add(world_id)
        journals.append(_Journal("source", world_id, scope_id, path_for(world_id, scope_id)))
    if shared != known:
        raise _Unsupported
    return journals


# --- doctor -----------------------------------------------------------------


def _snapshot(directory: Path, stem: str, root: Path, index: int, deadline: float, budget: list):
    target = root / str(index)
    target.mkdir(mode=0o700)
    status = runtime._journal_snapshot(directory, stem, target, deadline, limit=budget[0])
    if status in {"missing", "mismatch"}:
        raise _Unsupported
    if status is not None:
        raise _NotChecked
    budget[0] -= sum(item.stat().st_size for item in target.iterdir())
    return target / stem


def _doctor_schema(config, state: dict, root: Path, deadline: float) -> str:
    budget = [runtime._DOCTOR_AUTHORITY_MAXIMUM]
    needed = False

    authority = UUID(state["authority_id"]).hex

    def path_for(world_id: str, scope_id: str) -> Path:
        return local_source_path(config.data_dir, authority, world_id, scope_id)

    def inspect(directory: Path, stem: str, kind: str, index: int):
        path = _snapshot(directory, stem, root, index, deadline, budget)
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
            db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 1_048_576)
            db.set_progress_handler(lambda: int(time.monotonic() >= deadline), 1000)
            gaps = _gaps(db, kind)
            journals = (
                _scope_journals(db, authority, path_for, _DOCTOR_JOURNALS)
                if kind == "control"
                else []
            )
        return gaps, journals

    _, journals = inspect(config.data_dir, "control.sqlite3", "control", 0)
    inspect(config.data_dir, "router.sqlite3", "outbox", 1)
    for index, journal in enumerate(journals, start=2):
        gaps, _ = inspect(journal.path.parent, journal.path.name, "source", index)
        needed = needed or bool(gaps)
    return "migration_needed" if needed else "ready"


def schema_status(config, state: dict) -> str:
    """Report ready, migration_needed, unsupported or not_checked from bounded private copies.

    No live journal is opened, so a diagnosis never creates a sidecar. Large, busy,
    changing or unreadable inputs are conservatively ``not_checked``.
    """
    deadline = time.monotonic() + _DOCTOR_SECONDS
    try:
        with tempfile.TemporaryDirectory(prefix="memory-worlds-doctor-") as temporary:
            return _doctor_schema(config, state, Path(temporary), deadline)
    except _Unsupported:
        return "unsupported"
    except (_NotChecked, sqlite3.Error, InvalidRequest, OSError, ValueError, KeyError, TypeError):
        return "not_checked"


# --- migration --------------------------------------------------------------


def _prepared_persistence(config, state: dict) -> Persistence:
    """Refuse unsafe roots before the constructor could create or chmod anything."""
    for path in (config.data_dir, config.data_dir / "worlds"):
        try:
            info = path.lstat()
        except FileNotFoundError:
            raise Conflict("Setup authority storage is incomplete; run setup apply") from None
        if (
            not stat.S_ISDIR(info.st_mode)
            or info.st_uid != os.geteuid()
            or stat.S_IMODE(info.st_mode) & 0o077
        ):
            raise Conflict("Setup authority storage must use owned private directories")
    return Persistence(config.data_dir, authority_id=state["authority_id"])


def _journal_bytes(data_dir: Path, path: Path) -> int:
    """Prove a journal is an owned, unaliased local file; return its bounded size."""
    for component in (path.parent, *path.parent.parents):
        try:
            info = component.lstat()
        except FileNotFoundError:
            raise Conflict("An authority journal directory is missing") from None
        if (
            stat.S_ISLNK(info.st_mode)
            or not stat.S_ISDIR(info.st_mode)
            or info.st_uid != os.geteuid()
        ):
            raise Conflict("Authority journal directories must be owned real directories")
        if component == data_dir:
            break
    else:
        raise Conflict("An authority journal is outside its data directory")
    total = 0
    for suffix in ("", "-wal", "-shm", "-journal"):
        try:
            info = Path(f"{path}{suffix}").lstat()
        except FileNotFoundError:
            if not suffix:
                raise Conflict("An authority journal required by the control scopes is missing")
            continue
        if suffix == "-journal":
            raise Conflict("An authority journal has a rollback journal; recover it first")
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.geteuid():
            raise Conflict("Authority journals must be owned regular files with one hard link")
        if suffix != "-shm":
            total += info.st_size
    return total


def _inspect(journal: _Journal) -> tuple[set[str], tuple[int, str] | None]:
    try:
        with closing(_connect_ro(journal.path)) as db:
            return _gaps(db, journal.kind), _episodes(db) if journal.kind == "source" else None
    except sqlite3.Error:
        raise _Unsupported from None


def _inventory(config, state: dict, persistence: Persistence) -> list[_Journal]:
    data_dir = persistence.data_dir
    control = _Journal("control", None, None, data_dir / "control.sqlite3")
    outbox = _Journal("outbox", None, None, data_dir / "router.sqlite3")
    for journal in (control, outbox):
        _journal_bytes(data_dir, journal.path)
    try:
        with closing(_connect_ro(control.path)) as db:
            rows = dict(
                db.execute(
                    "SELECT key, value FROM metadata WHERE key IN (?, ?, ?)",
                    ("authority_id", "bootstrapped", f"setup:{config.instance}"),
                )
            )
            runtime._validate_authority_metadata(config, state, rows)
            scoped = _scope_journals(
                db, state["authority_id"], persistence.source_path, _MAX_JOURNALS
            )
    except (sqlite3.Error, ValueError, KeyError, TypeError):
        raise Conflict("Setup authority does not match its provisioned ownership") from None
    except _NotChecked:
        raise Conflict("The authority has more scopes than migration supports") from None
    except _Unsupported:
        raise Conflict("Authority worlds and scopes do not match the current contract") from None
    return [control, outbox, *scoped]


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while block := stream.read(_COPY_BLOCK):
            digest.update(block)
    return digest.hexdigest()


def _backup_one(journal: _Journal, directory: int, location: Path, expected) -> dict:
    name = journal.backup_name
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    os.close(os.open(name, flags, 0o600, dir_fd=directory))
    destination = location / name
    deadline, busy = time.monotonic() + _BACKUP_SECONDS, [0]

    def progress(status, _remaining, _total):
        if status in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
            busy[0] += 1
        if busy[0] > _BACKUP_BUSY_RETRIES or time.monotonic() >= deadline:
            raise sqlite3.OperationalError("source journal backup did not complete in bounds")

    with closing(_connect_ro(journal.path)) as source, closing(sqlite3.connect(destination)) as db:
        source.backup(db, pages=1024, progress=progress, sleep=0.05)
    # The backup copies the WAL header flag. Reopen to make one self-contained file.
    with closing(sqlite3.connect(destination)) as db:
        if db.execute("PRAGMA journal_mode=DELETE").fetchone() != ("delete",):
            raise InvalidRequest("A journal backup could not be made self-contained")
        if db.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
            raise InvalidRequest("A journal backup failed its SQLite integrity check")
        if journal.kind == "source" and _episodes(db) != expected:
            raise InvalidRequest("A journal backup differs from its source episodes")
    if any(os.path.lexists(f"{destination}{suffix}") for suffix in ("-wal", "-shm", "-journal")):
        raise InvalidRequest("A journal backup retained a SQLite sidecar")
    os.chmod(destination, 0o600)
    descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=directory)
    try:
        header = os.pread(descriptor, 20, 0)
        if header[18:20] != b"\x01\x01":
            raise InvalidRequest("A journal backup is not a self-contained SQLite file")
        os.fsync(descriptor)
        size = os.fstat(descriptor).st_size
    finally:
        os.close(descriptor)
    return {
        "kind": journal.kind,
        "world_id": journal.world_id,
        "scope_id": journal.scope_id,
        "file": name,
        "bytes": size,
        "sha256": _sha256(destination),
        "quick_check": "ok",
        "episodes": expected[0] if expected else None,
        "episodes_sha256": expected[1] if expected else None,
    }


def _remove_unpublished(directory: int, root: int, name: str) -> None:
    for entry in os.listdir(directory):
        os.unlink(entry, dir_fd=directory)
    os.rmdir(name, dir_fd=root)


def _backup(config, state, journals, preflight, total: int, explicit: Path | None) -> dict:
    """Write every source-of-truth journal privately; publish the manifest last."""
    if explicit is None:
        root = config.path("backups")
        ensure_private_dir(root)
    else:
        root = check_path(explicit)
        if root == config.data_dir or config.data_dir in root.parents:
            raise Conflict("A migration backup cannot be stored in the authority data directory")
    backup_id = str(uuid4())
    name = f"schema-{datetime.now(UTC).strftime('%Y%m%dT%H%M%SZ')}-{backup_id}"
    with _directory(root) as parent:
        _private_directory(parent)
        free = os.statvfs(parent)
        if free.f_bavail * free.f_frsize < total + _FREE_SPACE_MARGIN:
            raise Conflict("Not enough free space for a complete private journal backup")
        os.mkdir(name, 0o700, dir_fd=parent)
        child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
        try:
            _private_directory(child)
            location = root / name
            try:
                entries = [
                    _backup_one(item, child, location, preflight[item][1]) for item in journals
                ]
                manifest = json.dumps(
                    {
                        "backup_id": backup_id,
                        "instance": config.instance,
                        "authority_id": state["authority_id"],
                        "created_at": datetime.now(UTC).isoformat(),
                        "purpose": "local SQLite source journals before adding source_revisions",
                        "journals": entries,
                    },
                    indent=2,
                    sort_keys=True,
                ).encode()
                os.fsync(child)
                write_private(location / "manifest.json", manifest)
                try:
                    os.fsync(parent)
                except OSError:
                    raise InvalidRequest(
                        "Cannot sync the backup directory; no source tables were changed"
                    ) from None
            except BaseException:
                _remove_unpublished(child, parent, name)
                raise
        finally:
            os.close(child)
    return {
        "id": backup_id,
        "location": "state" if explicit is None else "explicit",
        "manifest_sha256": hashlib.sha256(manifest).hexdigest(),
        "files": len(entries) + 1,
        "bytes": sum(entry["bytes"] for entry in entries) + len(manifest),
    }


def _create_missing(journal: _Journal) -> None:
    """Create the one registered table in an existing journal; mode=rw never creates a file."""
    raw = sqlite3.connect(journal.path.as_uri() + "?mode=rw", uri=True, timeout=15)
    raw.isolation_level = None
    engine = create_engine("sqlite://", creator=lambda: raw, poolclass=NullPool)
    try:
        with engine.connect() as connection:
            raw.execute("PRAGMA synchronous=FULL")
            raw.execute("BEGIN IMMEDIATE")
            try:
                if _gaps(raw, "source") != {_ADDITIVE_TABLE}:
                    raise Conflict("A source journal changed after preflight")
                SOURCE_METADATA.tables[_ADDITIVE_TABLE].create(connection)
                raw.execute("COMMIT")
            except BaseException:
                if raw.in_transaction:
                    raw.execute("ROLLBACK")
                raise
    finally:
        engine.dispose()
        raw.close()


def _migrate_locked(config, state: dict, persistence: Persistence, explicit: Path | None) -> dict:
    journals = _inventory(config, state, persistence)
    data_dir = persistence.data_dir
    total = sum(_journal_bytes(data_dir, item.path) for item in journals)
    if total > _MAX_TOTAL_BYTES:
        raise Conflict("Authority journals exceed the supported migration size")
    try:
        preflight = {item: _inspect(item) for item in journals}
    except _Unsupported:
        raise Conflict(
            "A journal differs from the current schema beyond the supported source_revisions "
            "addition; no source tables were changed"
        ) from None
    except _NotChecked:
        raise Conflict("A journal schema exceeds inspection bounds") from None
    needed = [item for item in journals if preflight[item][0]]
    digest = hashlib.sha256(
        json.dumps(
            [[item.world_id, item.scope_id, preflight[item][1]] for item in journals],
            separators=(",", ":"),
        ).encode()
    ).hexdigest()
    counts = sum(episodes[0] for _, episodes in preflight.values() if episodes is not None)
    result = {
        "instance": config.instance,
        "status": "current" if not needed else "migrated",
        "schema": "ready",
        "journals": len(journals),
        "migrated": len(needed),
        "episodes": counts,
        "episodes_sha256": digest,
        "backup": None,
        "scope": "local SQLite journals only; graph, credentials and remote stores are unchanged",
    }
    if not needed:
        return result
    backup = _backup(config, state, journals, preflight, total, explicit)
    result["backup"] = backup
    done = 0
    try:
        for item in needed:
            _create_missing(item)
            done += 1
        for item in journals:
            gaps, episodes = _inspect(item)
            if gaps or episodes != preflight[item][1]:
                raise Conflict("A journal differs after migration")
            if item in needed:
                with closing(_connect_ro(item.path)) as db:
                    if db.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                        raise Conflict("A migrated journal failed its integrity check")
    except (sqlite3.Error, InvalidRequest, OSError, _Unsupported, _NotChecked) as error:
        raise Conflict(
            f"Schema migration stopped after {done} of {len(needed)} journals; backup "
            f"{backup['id']} is retained and nothing was restored. "
            f"Failure class: {type(error).__name__}. Fix the cause and rerun setup migrate."
        ) from None
    return result


def migrate_setup(config, *, backup_dir: Path | None = None) -> dict:
    """Add the current source_revisions table to stopped local journals after a private backup."""
    if not config.path("state.json").exists():
        raise Conflict("Setup has not been applied; run setup apply first")
    with setup_lock(config):
        state = runtime._state(config)
        with runtime._stopped(config):
            persistence = _prepared_persistence(config, state)
            try:
                with persistence.maintenance_guard():
                    return _migrate_locked(config, state, persistence, backup_dir)
            finally:
                persistence.close()
