"""Explicit lexical source recall: ranked snippets, not full episodes."""

import os
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from memory_worlds import source_index
from memory_worlds.api import create_app
from memory_worlds.errors import Forbidden, NotFound, Unauthorized, Unavailable
from memory_worlds.lifecycle import EpisodeLifecycle, LifecycleRequest
from memory_worlds.models import (
    CreateScope,
    DelegateCredential,
    EpisodeInput,
    ScopeKind,
    ScopeSelection,
    SourceGetRequest,
)
from memory_worlds.store import MemoryStore


def episode(source_id, content, when, **kwargs):
    return EpisodeInput(
        source_id=source_id,
        content=content,
        occurred_at=when,
        metadata={"secret": "SHOULD-NOT-LEAK-METADATA"},
        **kwargs,
    )


def test_source_search_ranks_terms_ahead_of_recency_and_bounds_snippets(tmp_path):
    store = MemoryStore(tmp_path / "memory")
    world, token = store.bootstrap("alice")
    owner = store.authenticate(token)
    other = store.create_scope(
        owner, world.id, CreateScope(kind=ScopeKind.AGENT_PERSISTENT, name="Other notes")
    )
    store.capture(
        owner,
        world.id,
        episode(
            "other-scope",
            "ceramic bearing hidden in an unselected scope",
            datetime(2026, 5, 1, tzinfo=UTC),
            scope_id=other.id,
        ),
    )
    older = store.capture(
        owner,
        world.id,
        episode(
            "older",
            "ceramic bearing ceramic bearing ceramic bearing specification",
            datetime(2020, 1, 1, tzinfo=UTC),
        ),
    ).episode
    newer = store.capture(
        owner,
        world.id,
        episode(
            "newer",
            "ceramic note about the weather today",
            datetime(2026, 1, 1, tzinfo=UTC),
        ),
    ).episode
    distant = store.capture(
        owner,
        world.id,
        episode(
            "distant",
            ("xxxx " * 80) + "uniquephrase marker at the far end of the note",
            datetime(2024, 6, 1, tzinfo=UTC),
        ),
    ).episode
    conversational = store.search(owner, [world.id], "what did I say about ceramic bearings?")
    assert [hit.source_id for hit in conversational] == ["older", "newer"]
    assert conversational[0].id == older.id
    assert "specification" in conversational[0].snippet
    assert conversational[0].record_type == "source"
    assert conversational[0].world_name == world.name
    assert conversational[0].scope_name == "World shared"
    dumped = conversational[0].model_dump()
    assert "content" not in dumped and "metadata" not in dumped
    assert "SHOULD-NOT-LEAK-METADATA" not in conversational[0].model_dump_json()
    away = store.search(owner, [world.id], "uniquephrase")
    assert away[0].id == distant.id
    assert "uniquephrase" in away[0].snippet
    assert len(away[0].snippet) <= 320
    assert not away[0].snippet.startswith("xxxx")
    assert store.search(owner, [world.id], "xylophone") == []
    assert store.search(owner, [world.id], "what did I say") == []
    with store._world_db(world.id, other.id) as db:
        absent = db.exec_driver_sql(
            "SELECT 1 FROM sqlite_master WHERE name = 'episode_fts'"
        ).first()
    assert absent is None
    added = store.capture(
        owner,
        world.id,
        episode(
            "after-warm",
            "ceramic bearing added after the warm index",
            datetime(2026, 8, 1, tzinfo=UTC),
        ),
    ).episode
    warm = store.search(owner, [world.id], "added after the warm index")
    assert [hit.id for hit in warm] == [added.id]
    with store._world_db(world.id, world.scope_id) as db:
        count = db.exec_driver_sql("SELECT COUNT(*) FROM episode_fts").scalar_one()
        stored = db.exec_driver_sql("SELECT content FROM episode_fts LIMIT 1").scalar_one()
    assert count == 4 and stored is None
    lifecycle = EpisodeLifecycle(store)
    lifecycle.apply(
        owner,
        world.id,
        world.scope_id,
        LifecycleRequest(operation_id=uuid4(), action="retract", episode_ids=[older.id]),
    )
    assert older.id not in {hit.id for hit in store.search(owner, [world.id], "specification")}
    with store._world_db(world.id, world.scope_id) as db:
        hidden = db.exec_driver_sql(
            "SELECT rowid FROM episode_fts WHERE episode_fts MATCH :q",
            {"q": '"specification"'},
        ).fetchall()
    assert hidden == []
    lifecycle.apply(
        owner,
        world.id,
        world.scope_id,
        LifecycleRequest(operation_id=uuid4(), action="erase", episode_ids=[newer.id]),
    )
    assert newer.id not in {hit.id for hit in store.search(owner, [world.id], "weather")}
    opened = store.get_source(
        owner,
        distant.id,
        [
            ScopeSelection(world_id=world.id, scope_id=world.scope_id),
            ScopeSelection(world_id=world.id, scope_id=other.id),
        ],
    )
    assert opened.id == distant.id
    assert opened.content.startswith("xxxx")
    with pytest.raises(NotFound, match="Source not found"):
        store.get_source(owner, distant.id, [ScopeSelection(world_id=world.id, scope_id=other.id)])
    child, private, _ = _delegate(store, owner, world)
    with pytest.raises(Forbidden):
        store.search(
            child,
            [],
            "ceramic",
            scopes=[
                ScopeSelection(world_id=world.id, scope_id=private.id),
                ScopeSelection(world_id=world.id, scope_id=other.id),
            ],
        )
    with store._world_db(world.id, private.id) as db:
        private_index = db.exec_driver_sql(
            "SELECT 1 FROM sqlite_master WHERE name = 'episode_fts'"
        ).first()
    assert private_index is None
    store.revoke_token(owner, owner.credential_id)
    with pytest.raises(Unauthorized):
        store.search(owner, [world.id], "ceramic")


def test_erase_scrubs_tokens_from_the_projected_index(tmp_path):
    store = MemoryStore(tmp_path)
    world, token = store.bootstrap("alice")
    owner = store.authenticate(token)
    canary = "scrubme2026uniqueterm"
    buried = store.capture(owner, world.id, episode("needle", canary, datetime.now(UTC))).episode
    assert [hit.id for hit in store.search(owner, [world.id], canary)] == [buried.id]
    with store._world_db(world.id, world.scope_id) as db:
        assert canary.encode() in b"".join(
            row[0]
            for row in db.exec_driver_sql("SELECT block FROM episode_fts_data")
            if row[0] is not None
        )
    EpisodeLifecycle(store).apply(
        owner,
        world.id,
        world.scope_id,
        LifecycleRequest(
            operation_id=uuid4(),
            action="erase",
            episode_ids=[buried.id],
        ),
    )
    assert store.search(owner, [world.id], canary) == []
    path = store.world_path(world.id, world.scope_id)
    with store.persistence.maintenance_guard():
        store.persistence.checkpoint_source(world.id, world.scope_id)
        for file in (path, path.with_name(path.name + "-wal")):
            if file.is_file():
                assert canary.encode() not in file.read_bytes()


def test_cold_build_releases_writer_between_batches_and_resumes(tmp_path, monkeypatch):
    monkeypatch.setattr(source_index, "_INDEX_BATCH", 2)
    monkeypatch.setattr(source_index, "_MAX_BUILD_BATCHES", 1)
    store = MemoryStore(tmp_path)
    world, token = store.bootstrap("alice")
    owner = store.authenticate(token)

    def add(key):
        return store.capture(owner, world.id, episode(key, f"matrix {key}", datetime.now(UTC)))

    for key in ("first", "second", "third"):
        add(key)
    original = store._world_db
    wrote = False

    @contextmanager
    def between_transactions(*args):
        nonlocal wrote
        with original(*args) as db:
            yield db
        if not wrote:
            # Run a separate store that must be able to take the SQLite writer lock.
            wrote = True
            peer = MemoryStore(tmp_path)
            try:
                peer.capture(
                    owner, world.id, episode("between", "matrix between", datetime.now(UTC))
                )
            finally:
                peer.persistence.close()

    monkeypatch.setattr(store, "_world_db", between_transactions)
    for _ in range(2):
        with pytest.raises(Unavailable, match="still building"):
            store.search(owner, [world.id], "matrix")
    assert wrote
    assert {hit.source_id for hit in store.search(owner, [world.id], "matrix")} == {
        "first",
        "second",
        "third",
        "between",
    }
    assert len(store.search(owner, [world.id], "matrix")) == 4


def test_unicode_queries_and_snippet_offsets(tmp_path):
    store = MemoryStore(tmp_path)
    world, token = store.bootstrap("alice")
    owner = store.authenticate(token)
    store.capture(
        owner,
        world.id,
        episode(
            "multilingual",
            ("Straße " * 80) + "café 試験記録",
            datetime.now(UTC),
        ),
    )
    for query, match in [("café", "café"), ("cafe\u0301", "café"), ("試験記録", "試験記録")]:
        (hit,) = store.search(owner, [world.id], query)
        assert hit.snippet.startswith("…") and match in hit.snippet
    assert store.search(owner, [world.id], '" ) NOT café :')


RECALL_FIXTURE = [
    (
        "journal",
        "SQLite source journal: persisted capture receipts survive a daemon restart.",
        "why did we choose SQLite for capture receipts",
    ),
    (
        "graph",
        "Graph projection: rebuild FalkorDB relationships from stored source episodes.",
        "how do I rebuild FalkorDB relationships",
    ),
    (
        "curation",
        "Curation rules: suggestions need approval before a private note is written.",
        "when do curation suggestions need approval",
    ),
    (
        "startup",
        "Pi startup: connect lazily so a blackholed daemon cannot delay a normal prompt.",
        "does a blackholed daemon delay Pi startup",
    ),
    (
        "sharing",
        "Team sharing: protect salary and personnel details; explicit publication only.",
        "what about sharing salary details with the team",
    ),
    (
        "ownership",
        "User systemd service requires an owned unit and its managed definition receipt.",
        "where is the systemd service definition receipt",
    ),
    (
        "replay",
        "Lost acknowledgement: repeat the original source ID, timestamp and payload verbatim.",
        "what if the capture acknowledgement is lost",
    ),
    (
        "deletion",
        "An erasure tombstone permanently blocks repeated imports of that source identity.",
        "can repeated imports bypass a tombstone",
    ),
    (
        "retention",
        "Backup cuts preserve durable authority grants in an encrypted recovery archive.",
        "what grants are preserved in encrypted recovery",
    ),
    (
        "preflight",
        "Bind checks use SO_REUSEADDR to allow a restart after a TIME_WAIT socket.",
        "why was the port reported occupied in TIME_WAIT",
    ),
    (
        "build",
        "Run mise install --locked to use the pinned development toolchain.",
        "which command installs the locked mise toolchain",
    ),
    (
        "shrink",
        "Use the compact footer so memory status does not take space above the input.",
        "why is memory status in the compact footer",
    ),
    (
        "projection",
        "Source-only notes skip Graphiti extraction even if graph processing is available.",
        "does a source-only note skip extraction",
    ),
    (
        "workspace",
        "Project relevance binds a canonical project scope; it is not inferred from cwd.",
        "does cwd set the project relevance scope",
    ),
    (
        "alias",
        "World alias resolution produces canonical UUIDs and does not authorize access.",
        "does alias resolution grant access to the world",
    ),
    (
        "spool",
        "The disk spool pins private capture to its credential and scope before replay.",
        "how is the disk spool pinned for replay",
    ),
    (
        "branch",
        "Forks inherit exposure history rather than clearing private scope boundaries.",
        "what happens to exposure history on forks",
    ),
    (
        "correction",
        "A hedged suggestion defaults to review, never automatic memory capture.",
        "what does a hedged suggestion do",
    ),
    (
        "graph-recall",
        "Graph recall returns facts and entity relationships with source provenance.",
        "where are entity relationships and facts shown",
    ),
    (
        "storage",
        "Source SQLite journals stay on a local filesystem, outside cloud sync folders.",
        "can SQLite journals live in cloud sync folders",
    ),
]


def test_project_recall_relevance_top_three_and_no_match(tmp_path):
    store = MemoryStore(tmp_path)
    world, token = store.bootstrap("alice")
    owner = store.authenticate(token)
    for key, note, _ in RECALL_FIXTURE:
        store.capture(owner, world.id, episode(key, note, datetime.now(UTC), project=False))
    misses = [
        key
        for key, _, query in RECALL_FIXTURE
        if not any(hit.source_id == key for hit in store.search(owner, [world.id], query, limit=3))
    ]
    assert not misses, f"Expected answers outside the top three: {misses}"
    for query in ("about what", "xylophone zebrafish", "東京水族館"):
        assert store.search(owner, [world.id], query, limit=3) == []


def _delegate(store, principal, world):
    receipt = store.delegate_credential(principal, DelegateCredential(private_world_id=world.id))
    return store.authenticate(receipt["token"]), receipt["private_scope"], receipt


def test_http_source_hits_and_scoped_get_do_not_discover_scopes(tmp_path):
    store = MemoryStore(tmp_path)
    world, token = store.bootstrap("alice")
    headers = {"Authorization": f"Bearer {token}"}
    with TestClient(create_app(tmp_path, store=store)) as api:
        captured = api.post(
            f"/v1/worlds/{world.id}/episodes",
            json={
                "source_id": "note",
                "content": "The fixture spindle has a ceramic bearing " + ("pad " * 100),
                "occurred_at": "2026-10-20T00:00:00Z",
                "metadata": {"secret": "SHOULD-NOT-LEAK-METADATA"},
            },
            headers=headers,
        )
        assert captured.status_code == 200, captured.text
        episode_id = captured.json()["episode"]["id"]
        found = api.post(
            "/v1/search",
            json={
                "world_ids": [world.id],
                "query": "what about ceramic bearings",
                "mode": "source",
            },
            headers=headers,
        )
        assert found.status_code == 200, found.text
        body = found.json()
        assert body["mode"] == "source"
        hit = body["results"][0]
        assert set(hit) == {
            "record_type",
            "id",
            "source_id",
            "world_id",
            "authority_id",
            "scope_id",
            "occurred_at",
            "world_name",
            "scope_name",
            "snippet",
        }
        assert hit["id"] == episode_id
        assert "ceramic" in hit["snippet"]
        assert len(hit["snippet"]) <= 320
        assert "SHOULD-NOT-LEAK-METADATA" not in found.text
        opened = api.post(
            "/v1/sources/get",
            json={
                "id": episode_id,
                "scopes": [{"world_id": world.id, "scope_id": str(world.scope_id)}],
            },
            headers=headers,
        )
        assert opened.status_code == 200, opened.text
        assert opened.json()["content"].startswith("The fixture spindle")
        missing = api.post(
            "/v1/sources/get",
            json={
                "id": "0123456789abcdef0123456789abcdef",
                "scopes": [{"world_id": world.id, "scope_id": str(world.scope_id)}],
            },
            headers=headers,
        )
        assert missing.status_code == 404
        assert missing.json()["detail"] == "Source not found"
        assert world.id not in missing.json()["detail"]
        bad = api.post(
            "/v1/sources/get",
            json={
                "id": episode_id.upper(),
                "scopes": [{"world_id": world.id, "scope_id": str(world.scope_id)}],
            },
            headers=headers,
        )
        assert bad.status_code == 422
    SourceGetRequest(
        id=episode_id,
        scopes=[ScopeSelection(world_id=world.id, scope_id=world.scope_id)],
    )


def test_postgres_source_ranking_skips_without_harness(tmp_path):
    filename = os.environ.get("MEMORY_WORLDS_TEST_POSTGRES_DSN_FILE")
    if not filename:
        pytest.skip("an isolated PostgreSQL test database was not configured")
    with Path(filename).open() as dsn:
        url = dsn.read().strip()
    store = MemoryStore(tmp_path / "pg", url, authority_id=uuid4().hex)
    try:
        world, token = store.bootstrap("alice")
        owner = store.authenticate(token)
        store.capture(
            owner,
            world.id,
            episode(
                "pg",
                "ceramic\x00bearing \\u0000 café specification",
                datetime(2026, 1, 1, tzinfo=UTC),
            ),
        )
        hits = store.search(owner, [world.id], "what about ceramic bearings")
        assert hits and "ceramic" in hits[0].snippet
        assert "content" not in hits[0].model_dump()
        assert [hit.source_id for hit in store.search(owner, [world.id], "café")] == ["pg"]
        assert store.search(owner, [world.id], "unrelated") == []
    finally:
        store.persistence.close()
