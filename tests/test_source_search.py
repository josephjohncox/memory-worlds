"""Explicit lexical source recall: ranked snippets, not full episodes."""

import asyncio
import os
import threading
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from memory_worlds import source_index
from memory_worlds.api import create_app
from memory_worlds.errors import Conflict, Forbidden, NotFound, Unauthorized, Unavailable
from memory_worlds.lifecycle import EpisodeLifecycle, LifecycleRequest
from memory_worlds.models import (
    CreateScope,
    CreateToken,
    CreateWorld,
    DelegateCredential,
    EpisodeInput,
    Role,
    ScopeKind,
    ScopeOperation,
    ScopeSelection,
    SearchRequest,
    SourceGetRequest,
    SourceSupersede,
    UpdateScopeGrant,
    WorldKind,
)
from memory_worlds.recovery import backup_authority, restore_authority
from memory_worlds.recovery_archive import generate_key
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
        assert body["mode"] == "source" and body["state"] == "matched"
        assert body["building_scopes"] == []
        for query, state in [("unrelated", "no_match"), ("what was it?", "no_terms")]:
            response = api.post(
                "/v1/search",
                json={"world_ids": [world.id], "query": query, "mode": "source"},
                headers=headers,
            )
            assert response.status_code == 200
            assert response.json()["state"] == state and response.json()["results"] == []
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
            "superseded_by",
        }
        assert hit["superseded_by"] is None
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


def test_http_distinguishes_a_cold_index_and_partial_results(tmp_path, monkeypatch):
    store = MemoryStore(tmp_path)
    world, token = store.bootstrap("alice")
    owner = store.authenticate(token)
    cold = store.create_scope(
        owner, world.id, CreateScope(kind=ScopeKind.AGENT_PERSISTENT, name="Cold")
    )
    warm = ScopeSelection(world_id=world.id, scope_id=world.scope_id)
    selected_cold = ScopeSelection(world_id=world.id, scope_id=cold.id)
    store.capture(owner, world.id, episode("warm", "warm canary", datetime.now(UTC)))
    assert store.search(owner, [world.id], "canary")
    store.capture(
        owner, world.id, episode("cold", "cold canary", datetime.now(UTC), scope_id=cold.id)
    )
    monkeypatch.setattr(source_index, "_MAX_BUILD_BATCHES", 0)
    with TestClient(create_app(tmp_path, store=store)) as api:

        def query(scopes):
            return api.post(
                "/v1/search",
                json={
                    "scopes": [item.model_dump(mode="json") for item in scopes],
                    "query": "canary",
                    "mode": "source",
                },
                headers={"Authorization": f"Bearer {token}"},
            )

        unavailable = query([selected_cold])
        assert unavailable.status_code == 503
        assert unavailable.headers["x-memory-worlds-recall"] == "source_index_building"
        partial = query([selected_cold, warm])
        assert partial.status_code == 200 and partial.json()["state"] == "partial"
        assert partial.json()["building_scopes"] == [selected_cold.model_dump(mode="json")]
        assert [hit["source_id"] for hit in partial.json()["results"]] == ["warm"]


def _postgres_store(tmp_path):
    filename = os.environ.get("MEMORY_WORLDS_TEST_POSTGRES_DSN_FILE")
    if not filename:
        pytest.skip("an isolated PostgreSQL test database was not configured")
    with Path(filename).open() as dsn:
        url = dsn.read().strip()
    return MemoryStore(tmp_path / "pg", url, authority_id=uuid4().hex)


def test_postgres_source_ranking_skips_without_harness(tmp_path):
    store = _postgres_store(tmp_path)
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


@pytest.mark.asyncio
async def test_postgres_recall_timeout_releases_abandoned_slot_without_starving_other_routes(
    tmp_path, monkeypatch
):
    store = _postgres_store(tmp_path)
    world, token = store.bootstrap("alice")
    headers = {"Authorization": f"Bearer {token}"}
    app = create_app(tmp_path, store=store)
    entered, finished = threading.Event(), threading.Event()
    original = source_index._rows_postgres
    monkeypatch.setattr(source_index, "_POSTGRES_RECALL_SLOTS", threading.BoundedSemaphore(1))
    monkeypatch.setattr(source_index, "_POSTGRES_RECALL_SECONDS", 0.9)

    def slow(store, db, query, limit):
        entered.set()
        try:
            db.exec_driver_sql("SELECT pg_sleep(10)")
            return original(store, db, query, limit)
        finally:
            finished.set()

    monkeypatch.setattr(source_index, "_rows_postgres", slow)
    body = {"world_ids": [world.id], "query": "needle", "mode": "source"}
    try:
        async with (
            app.router.lifespan_context(app),
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url="http://test",
            ) as api,
        ):
            abandoned = asyncio.create_task(api.post("/v1/search", json=body, headers=headers))
            assert await asyncio.to_thread(entered.wait, 3)
            abandoned.cancel()
            with pytest.raises(asyncio.CancelledError):
                await abandoned
            busy = await api.post("/v1/search", json=body, headers=headers)
            assert busy.status_code == 503 and busy.json()["error"] == "source_recall_busy"
            assert not finished.is_set(), "the server must hold admission while abandoned work runs"
            assert (await api.get("/v1/worlds", headers=headers)).status_code == 200
            assert (await api.get("/readyz")).status_code == 200
            completed = await asyncio.to_thread(finished.wait, 3)
            assert completed, "PostgreSQL did not cancel its statement"
            # The cancelled statement rolled back. Observe a timeout on a later
            # admitted request rather than relying on the cancelled client reply.
            for _ in range(20):
                response = await api.post("/v1/search", json=body, headers=headers)
                if response.json()["error"] != "source_recall_busy":
                    assert response.status_code == 503
                    assert response.json()["error"] == "source_recall_timeout"
                    break
                await asyncio.sleep(0.01)
            else:
                pytest.fail("The abandoned worker did not return its admission slot")
            monkeypatch.setattr(source_index, "_rows_postgres", original)
            recovered = await api.post("/v1/search", json=body, headers=headers)
            assert recovered.status_code == 200 and recovered.json()["state"] == "no_match"
        with store.persistence.control() as db:
            assert db.exec_driver_sql("SHOW statement_timeout").scalar_one() == "0"
    finally:
        store.persistence.close()


def _private_scope(store, owner, world):
    return store.create_scope(
        owner, world.id, CreateScope(kind=ScopeKind.AGENT_PERSISTENT, name="Private notes")
    )


def _capture(store, owner, world, scope, source_id, content, when):
    return store.capture(
        owner,
        world.id,
        episode(source_id, content, when, scope_id=scope.id, project=False),
    ).episode


def test_supersede_is_idempotent_and_hides_stale_sources_until_history_is_requested(tmp_path):
    store = MemoryStore(tmp_path)
    world, token = store.bootstrap("alice")
    owner = store.authenticate(token)
    scope = _private_scope(store, owner, world)
    older = _capture(
        store,
        owner,
        world,
        scope,
        "older",
        "ceramic bearing specification alloy uniqueoldterm",
        datetime(2020, 1, 1, tzinfo=UTC),
    )
    current = _capture(
        store,
        owner,
        world,
        scope,
        "current-note",
        "ceramic bearing brief uniqueoldterm",
        datetime(2026, 1, 1, tzinfo=UTC),
    )
    other = _capture(
        store,
        owner,
        world,
        scope,
        "other",
        "ceramic bearing spare uniqueoldterm",
        datetime(2024, 1, 1, tzinfo=UTC),
    )
    before = older.model_dump()
    link = SourceSupersede(old_id=older.id, replacement_id=current.id)
    first = store.supersede_source(owner, world.id, scope.id, link)
    assert first.replayed is False
    assert first.revision.old_id == older.id
    assert first.revision.replacement_id == current.id
    assert first.revision.actor_id == owner.user_id
    again = store.supersede_source(owner, world.id, scope.id, link)
    assert again.replayed is True
    assert again.revision == first.revision
    unchanged = store.get_episode(owner, world.id, older.id, scope_id=scope.id)
    assert unchanged.content == before["content"]
    assert unchanged.digest == before["digest"]
    assert unchanged.projection_state == "disabled"
    opened = store.get_source(
        owner, older.id, [ScopeSelection(world_id=world.id, scope_id=scope.id)]
    )
    assert opened.content == before["content"]
    assert opened.digest == before["digest"]
    assert opened.superseded_by == current.id
    ordinary = store.search(
        owner, [], "uniqueoldterm", scopes=[ScopeSelection(world_id=world.id, scope_id=scope.id)]
    )
    assert {hit.id for hit in ordinary} == {current.id, other.id}
    assert all(hit.superseded_by is None for hit in ordinary)
    history = store.search(
        owner,
        [],
        "uniqueoldterm",
        scopes=[ScopeSelection(world_id=world.id, scope_id=scope.id)],
        include_superseded=True,
    )
    by_id = {hit.id: hit for hit in history}
    assert older.id in by_id and by_id[older.id].superseded_by == current.id
    with pytest.raises(Conflict, match="different replacement"):
        store.supersede_source(
            owner,
            world.id,
            scope.id,
            SourceSupersede(old_id=older.id, replacement_id=other.id),
        )
    with pytest.raises(Conflict, match="cycle"):
        store.supersede_source(
            owner,
            world.id,
            scope.id,
            SourceSupersede(old_id=current.id, replacement_id=older.id),
        )
    with pytest.raises(Conflict, match="superseded episode cannot replace"):
        store.supersede_source(
            owner,
            world.id,
            scope.id,
            SourceSupersede(old_id=other.id, replacement_id=older.id),
        )
    with pytest.raises(Forbidden, match="agent-persistent or invocation-private"):
        store.supersede_source(owner, world.id, world.scope_id, link)
    with pytest.raises(NotFound, match="Source not found"):
        store.supersede_source(
            owner,
            world.id,
            scope.id,
            SourceSupersede(old_id=other.id, replacement_id="ab" * 16),
        )
    EpisodeLifecycle(store).apply(
        owner,
        world.id,
        scope.id,
        LifecycleRequest(operation_id=uuid4(), action="erase", episode_ids=[current.id]),
    )
    hidden = store.search(
        owner,
        [],
        "uniqueoldterm",
        scopes=[ScopeSelection(world_id=world.id, scope_id=scope.id)],
    )
    assert [hit.id for hit in hidden] == [other.id]
    revived = store.search(
        owner,
        [],
        "specification alloy",
        scopes=[ScopeSelection(world_id=world.id, scope_id=scope.id)],
        include_superseded=True,
    )
    assert [hit.id for hit in revived] == [older.id]
    assert revived[0].superseded_by == current.id
    with pytest.raises(NotFound, match="Source not found"):
        store.supersede_source(owner, world.id, scope.id, link)
    EpisodeLifecycle(store).apply(
        owner,
        world.id,
        scope.id,
        LifecycleRequest(operation_id=uuid4(), action="erase", episode_ids=[older.id]),
    )
    with pytest.raises(NotFound, match="Source not found"):
        store.get_source(owner, older.id, [ScopeSelection(world_id=world.id, scope_id=scope.id)])
    assert (
        store.search(
            owner,
            [],
            "specification alloy",
            scopes=[ScopeSelection(world_id=world.id, scope_id=scope.id)],
            include_superseded=True,
        )
        == []
    )


def test_supersede_requires_both_grants_same_user_and_serializes_writers(tmp_path):
    store = MemoryStore(tmp_path)
    world, token = store.bootstrap("alice")
    owner = store.authenticate(token)
    scope = _private_scope(store, owner, world)
    older = _capture(
        store, owner, world, scope, "old", "alpha bearing", datetime(2020, 1, 1, tzinfo=UTC)
    )
    left = _capture(
        store, owner, world, scope, "left", "alpha left", datetime(2021, 1, 1, tzinfo=UTC)
    )
    spare = _capture(
        store, owner, world, scope, "spare", "alpha spare", datetime(2023, 1, 1, tzinfo=UTC)
    )
    reader_token = store.issue_token(
        owner, CreateToken(user_id="alice", agent_id="reader", grants={world.id: Role.WRITER})
    )
    reader = store.authenticate(reader_token)
    store.set_scope_grant(
        owner,
        world.id,
        scope.id,
        UpdateScopeGrant(credential_id=reader.credential_id, operations=[ScopeOperation.READ]),
    )
    with pytest.raises(Forbidden):
        store.supersede_source(
            reader,
            world.id,
            scope.id,
            SourceSupersede(old_id=older.id, replacement_id=left.id),
        )
    store.set_scope_grant(
        owner,
        world.id,
        scope.id,
        UpdateScopeGrant(credential_id=reader.credential_id, operations=[ScopeOperation.WRITE]),
    )
    with pytest.raises(Forbidden):
        store.supersede_source(
            reader,
            world.id,
            scope.id,
            SourceSupersede(old_id=older.id, replacement_id=left.id),
        )
    impostor = owner.model_copy(update={"user_id": "bob"})
    with store._world_db(world.id, scope.id) as db, store._transaction(db):
        with pytest.raises(Forbidden, match="attributable"):
            store._link_revision(
                db,
                impostor,
                SourceSupersede(old_id=older.id, replacement_id=left.id),
            )
    child, private, _receipt = _delegate(store, owner, world)
    own = store.capture(
        child,
        world.id,
        episode(
            "child-old",
            "alpha child old",
            datetime(2020, 2, 1, tzinfo=UTC),
            scope_id=private.id,
        ),
    ).episode
    nxt = store.capture(
        child,
        world.id,
        episode(
            "child-new",
            "alpha child new",
            datetime(2026, 2, 1, tzinfo=UTC),
            scope_id=private.id,
        ),
    ).episode
    child_link = store.supersede_source(
        child, world.id, private.id, SourceSupersede(old_id=own.id, replacement_id=nxt.id)
    )
    assert child_link.replayed is False
    barrier = threading.Barrier(2)
    outcomes = []
    outcome_lock = threading.Lock()

    def attempt(replacement):
        try:
            barrier.wait(2)
            result = store.supersede_source(
                owner,
                world.id,
                scope.id,
                SourceSupersede(old_id=older.id, replacement_id=replacement),
            )
        except Exception as exc:
            result = exc
        with outcome_lock:
            outcomes.append(result)

    threads = [
        threading.Thread(target=attempt, args=(left.id,)),
        threading.Thread(target=attempt, args=(spare.id,)),
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert len(outcomes) == 2
    assert sum(getattr(item, "replayed", None) is False for item in outcomes) == 1
    assert sum(isinstance(item, Conflict) for item in outcomes) == 1


def test_supersede_replay_requires_original_actor_even_with_live_grants(tmp_path):
    store = MemoryStore(tmp_path)
    _, token = store.bootstrap("alice")
    owner = store.authenticate(token)
    # Unlike a personal world, a team world can authorize two ordinary users.
    world = store.create_world(owner, CreateWorld(name="Team", kind=WorldKind.TEAM))
    scope = _private_scope(store, owner, world)
    older = _capture(store, owner, world, scope, "old", "before", datetime.now(UTC))
    current = _capture(store, owner, world, scope, "new", "after", datetime.now(UTC))
    link = SourceSupersede(old_id=older.id, replacement_id=current.id)
    assert not store.supersede_source(owner, world.id, scope.id, link).replayed
    bob = store.authenticate(
        store.issue_token(
            owner, CreateToken(user_id="bob", agent_id="writer", grants={world.id: Role.WRITER})
        )
    )
    choice = ScopeSelection(world_id=world.id, scope_id=scope.id)
    store.set_scope_grant(
        owner,
        world.id,
        scope.id,
        UpdateScopeGrant(
            credential_id=bob.credential_id,
            operations=[ScopeOperation.READ, ScopeOperation.WRITE],
        ),
    )
    assert store.get_source(bob, older.id, [choice]).id == older.id
    with pytest.raises(Forbidden, match="attributable"):
        store.supersede_source(bob, world.id, scope.id, link)
    assert store.supersede_source(owner, world.id, scope.id, link).replayed


def test_keyword_honesty_drops_generic_words_and_prefers_term_coverage(tmp_path):
    store = MemoryStore(tmp_path)
    world, token = store.bootstrap("alice")
    owner = store.authenticate(token)
    stale = store.create_scope(
        owner, world.id, CreateScope(kind=ScopeKind.AGENT_PERSISTENT, name="Stale scope")
    )
    fresh = store.create_scope(
        owner, world.id, CreateScope(kind=ScopeKind.AGENT_PERSISTENT, name="Fresh scope")
    )
    _capture(
        store,
        owner,
        world,
        stale,
        "full",
        "ceramic bearing specification alloy",
        datetime(2020, 1, 1, tzinfo=UTC),
    )
    _capture(
        store,
        owner,
        world,
        fresh,
        "thin",
        "ceramic weather today",
        datetime(2026, 6, 1, tzinfo=UTC),
    )
    _capture(
        store,
        owner,
        world,
        fresh,
        "generic",
        "please use the current process",
        datetime(2026, 7, 1, tzinfo=UTC),
    )
    _capture(
        store,
        owner,
        world,
        fresh,
        "socket",
        "econnreset while opening the local socket",
        datetime(2026, 8, 1, tzinfo=UTC),
    )
    selected = [
        ScopeSelection(world_id=world.id, scope_id=stale.id),
        ScopeSelection(world_id=world.id, scope_id=fresh.id),
    ]
    assert store.search(owner, [], "use", scopes=selected) == []
    assert store.search(owner, [], "please use current", scopes=selected) == []
    ceramic = store.search(owner, [], "use ceramic bearing", scopes=selected)
    assert ceramic
    assert {hit.source_id for hit in ceramic} <= {"full", "thin"}
    ranked = store.search(owner, [], "ceramic bearing specification", scopes=selected)
    assert [hit.source_id for hit in ranked] == ["full", "thin"]
    tied = store.search(owner, [], "ceramic", scopes=selected)
    assert [hit.source_id for hit in tied] == ["thin", "full"]
    assert [hit.source_id for hit in store.search(owner, [], "ECONNRESET", scopes=selected)] == [
        "socket"
    ]
    with pytest.raises(ValueError, match="include_superseded is valid only for source search"):
        SearchRequest(world_ids=[world.id], query="ceramic", mode="graph", include_superseded=True)


def test_http_supersede_rejects_bad_ids_and_reports_history(tmp_path):
    store = MemoryStore(tmp_path)
    world, token = store.bootstrap("alice")
    owner = store.authenticate(token)
    scope = _private_scope(store, owner, world)
    older = _capture(
        store, owner, world, scope, "old", "spindle bearing", datetime(2020, 1, 1, tzinfo=UTC)
    )
    newer = _capture(
        store,
        owner,
        world,
        scope,
        "new",
        "spindle bearing update",
        datetime(2026, 1, 1, tzinfo=UTC),
    )
    headers = {"Authorization": f"Bearer {token}"}
    with TestClient(create_app(tmp_path, store=store)) as api:
        bad = api.post(
            f"/v1/worlds/{world.id}/scopes/{scope.id}/sources/supersede",
            json={"old_id": older.id, "replacement_id": older.id},
            headers=headers,
        )
        assert bad.status_code == 422
        upper = api.post(
            f"/v1/worlds/{world.id}/scopes/{scope.id}/sources/supersede",
            json={"old_id": older.id.upper(), "replacement_id": newer.id},
            headers=headers,
        )
        assert upper.status_code == 422
        made = api.post(
            f"/v1/worlds/{world.id}/scopes/{scope.id}/sources/supersede",
            json={"old_id": older.id, "replacement_id": newer.id},
            headers=headers,
        )
        assert made.status_code == 200, made.text
        assert made.json()["replayed"] is False
        assert made.json()["revision"]["replacement_id"] == newer.id
        graph = api.post(
            "/v1/search",
            json={
                "world_ids": [world.id],
                "query": "spindle",
                "mode": "graph",
                "include_superseded": True,
            },
            headers=headers,
        )
        assert graph.status_code == 422
        found = api.post(
            "/v1/search",
            json={
                "scopes": [{"world_id": world.id, "scope_id": str(scope.id)}],
                "query": "spindle bearing",
                "mode": "source",
                "include_superseded": True,
            },
            headers=headers,
        )
        assert found.status_code == 200, found.text
        hits = {hit["id"]: hit for hit in found.json()["results"]}
        assert hits[older.id]["superseded_by"] == newer.id
        opened = api.post(
            "/v1/sources/get",
            json={
                "id": older.id,
                "scopes": [{"world_id": world.id, "scope_id": str(scope.id)}],
            },
            headers=headers,
        )
        assert opened.status_code == 200
        assert opened.json()["superseded_by"] == newer.id
        assert opened.json()["content"] == older.content


def test_source_revision_survives_archive_and_erasure_hides_old_content(tmp_path):
    """The link is archived with the scope journal. Erasure still withholds the text.

    Supersede does not revise historical graph relationships; this fixture checks
    source recall and the registered SQL row only.
    """
    store = MemoryStore(tmp_path / "source")
    world, token = store.bootstrap("alice")
    owner = store.authenticate(token)
    scope = _private_scope(store, owner, world)
    older = _capture(
        store,
        owner,
        world,
        scope,
        "archived-old",
        "private ceramic specification should-not-return",
        datetime(2020, 1, 1, tzinfo=UTC),
    )
    newer = _capture(
        store,
        owner,
        world,
        scope,
        "archived-new",
        "private ceramic update",
        datetime(2026, 1, 1, tzinfo=UTC),
    )
    link = store.supersede_source(
        owner, world.id, scope.id, SourceSupersede(old_id=older.id, replacement_id=newer.id)
    )
    key, archive = tmp_path / "backup.key", tmp_path / "authority.mwauthority"
    generate_key(key)
    backup_authority(store, owner, archive, key)
    store.persistence.close()
    recovered = tmp_path / "recovered"
    restore_authority(archive, key, recovered)
    restored = MemoryStore(recovered)
    try:
        owner = restored.authenticate(token)
        selected = [ScopeSelection(world_id=world.id, scope_id=scope.id)]
        ordinary = restored.search(owner, [], "ceramic specification", scopes=selected)
        assert older.id not in {hit.id for hit in ordinary}
        opened = restored.get_source(owner, older.id, selected)
        assert opened.superseded_by == newer.id
        assert opened.content.startswith("private ceramic specification")
        with restored._world_db(world.id, scope.id) as db:
            table = restored._table(db, "source_revisions")
            row = db.execute(select(table)).mappings().one()
        assert row["old_episode_id"] == link.revision.old_id
        assert row["replacement_id"] == newer.id
        EpisodeLifecycle(restored).apply(
            owner,
            world.id,
            scope.id,
            LifecycleRequest(operation_id=uuid4(), action="erase", episode_ids=[older.id]),
        )
        with pytest.raises(NotFound, match="Source not found"):
            restored.get_source(owner, older.id, selected)
        history = restored.search(
            owner, [], "should-not-return", scopes=selected, include_superseded=True
        )
        assert history == []
        assert "should-not-return" not in "".join(hit.snippet for hit in history)
    finally:
        restored.persistence.close()


def test_postgres_supersede_excludes_stale_sources(tmp_path):
    store = _postgres_store(tmp_path)
    try:
        world, token = store.bootstrap("alice")
        owner = store.authenticate(token)
        scope = _private_scope(store, owner, world)
        older = _capture(
            store,
            owner,
            world,
            scope,
            "pg-old",
            "ceramic bearing specification pgstale",
            datetime(2020, 1, 1, tzinfo=UTC),
        )
        newer = _capture(
            store,
            owner,
            world,
            scope,
            "pg-new",
            "ceramic bearing pgstale",
            datetime(2026, 1, 1, tzinfo=UTC),
        )
        store.supersede_source(
            owner, world.id, scope.id, SourceSupersede(old_id=older.id, replacement_id=newer.id)
        )
        selected = [ScopeSelection(world_id=world.id, scope_id=scope.id)]
        assert [hit.id for hit in store.search(owner, [], "pgstale", scopes=selected)] == [newer.id]
        history = store.search(owner, [], "pgstale", scopes=selected, include_superseded=True)
        assert {hit.id: hit.superseded_by for hit in history}[older.id] == newer.id
        EpisodeLifecycle(store).apply(
            owner,
            world.id,
            scope.id,
            LifecycleRequest(operation_id=uuid4(), action="erase", episode_ids=[newer.id]),
        )
        assert older.id not in {
            hit.id for hit in store.search(owner, [], "specification", scopes=selected)
        }
        with pytest.raises(NotFound):
            store.get_source(owner, newer.id, selected)
    finally:
        store.persistence.close()


def _preview_body(value: str) -> str:
    body = value[1:] if value.startswith("\u2026") else value
    if body.endswith("\u2026"):
        body = body[:-1]
    return body


def test_keyword_preview_shows_late_term_clusters_without_leaking_controls(tmp_path):
    """Late distinct-term clauses stay visible; hidden notes stay hidden.

    The ordered ids and exact clauses are the current contract for this synthetic
    corpus. Seeing the clause in the ranked preview is a deterministic stand-in
    for opening that note, not a usability measurement.
    """
    store = MemoryStore(tmp_path)
    world, token = store.bootstrap("alice")
    owner = store.authenticate(token)
    padding = "pad " * 90
    notes = [
        (
            "late-nitride",
            f"nitride intro {padding}nitride spindle retains vacuum seal batch seventeen",
            datetime(2026, 1, 2, tzinfo=UTC),
        ),
        ("late-nitride-partial", "nitride weather note", datetime(2026, 5, 1, tzinfo=UTC)),
        ("late-nitride-other", "spindle spare stored nearby", datetime(2026, 5, 2, tzinfo=UTC)),
        (
            "late-cedar",
            f"cedar preface {padding}cedar loom accepts shuttle tension nine",
            datetime(2026, 1, 3, tzinfo=UTC),
        ),
        ("late-cedar-partial", "cedar scent only", datetime(2026, 5, 3, tzinfo=UTC)),
        ("late-cedar-other", "loom maintenance log", datetime(2026, 5, 4, tzinfo=UTC)),
        (
            "late-quartz",
            f"quartz aside {padding}quartz filament anneal dwells twelve minutes",
            datetime(2026, 1, 4, tzinfo=UTC),
        ),
        ("late-quartz-partial", "quartz sample unlabeled", datetime(2026, 5, 5, tzinfo=UTC)),
        ("late-quartz-other", "filament drawer count", datetime(2026, 5, 6, tzinfo=UTC)),
        (
            "late-kelp",
            f"kelp mention {padding}kelp iodine harvest landed at pier four",
            datetime(2026, 1, 5, tzinfo=UTC),
        ),
        ("late-kelp-partial", "kelp salad recipe", datetime(2026, 5, 7, tzinfo=UTC)),
        ("late-kelp-other", "harvest calendar blank", datetime(2026, 5, 8, tzinfo=UTC)),
        (
            "early-maple",
            "maple rivet torque holds at forty. "
            + padding
            + "maple rivet torque mentioned again without the holding value",
            datetime(2026, 2, 1, tzinfo=UTC),
        ),
        ("early-maple-partial", "maple leaf note", datetime(2026, 6, 1, tzinfo=UTC)),
        ("early-maple-other", "rivet inventory", datetime(2026, 6, 2, tzinfo=UTC)),
        (
            "early-birch",
            "prefix note. birch gasket solvent evaporates cleanly. "
            + padding
            + "birch gasket solvent appears late too",
            datetime(2026, 2, 2, tzinfo=UTC),
        ),
        ("early-birch-partial", "birch pollen count", datetime(2026, 6, 3, tzinfo=UTC)),
        ("early-birch-other", "gasket shelf empty", datetime(2026, 6, 4, tzinfo=UTC)),
        (
            "wrong-acme",
            "acme nitride spindle vacuum washer overlaps a different entity",
            datetime(2026, 3, 1, tzinfo=UTC),
        ),
        (
            "irrelevant-lunch",
            "office lunch plan remains on the whiteboard",
            datetime(2026, 3, 2, tzinfo=UTC),
        ),
        (
            "stable-open",
            "stable open contract keeps the full birch gasket sentence visible",
            datetime(2026, 3, 3, tzinfo=UTC),
        ),
    ]
    for source_id, content, when in notes:
        store.capture(owner, world.id, episode(source_id, content, when, project=False))
    scope = _private_scope(store, owner, world)
    older = _capture(
        store,
        owner,
        world,
        scope,
        "stale-old",
        "obsolete recipe STALEONLYMARKER9f3a",
        datetime(2020, 1, 1, tzinfo=UTC),
    )
    current = _capture(
        store,
        owner,
        world,
        scope,
        "stale-new",
        "current recipe without the retired marker",
        datetime(2026, 4, 1, tzinfo=UTC),
    )
    store.supersede_source(
        owner, world.id, scope.id, SourceSupersede(old_id=older.id, replacement_id=current.id)
    )
    private_scope = store.create_scope(
        owner, world.id, CreateScope(kind=ScopeKind.AGENT_PERSISTENT, name="Other notes")
    )
    _capture(
        store,
        owner,
        world,
        private_scope,
        "private-note",
        "separate recipe DENIEDONLYMARKER9f3a",
        datetime(2026, 4, 2, tzinfo=UTC),
    )

    expected = {
        "late-nitride": (
            ["wrong-acme", "late-nitride", "late-nitride-partial", "late-nitride-other"],
            "nitride spindle retains vacuum seal batch seventeen",
        ),
        "late-cedar": (
            ["late-cedar", "late-cedar-other", "late-cedar-partial"],
            "cedar loom accepts shuttle tension nine",
        ),
        "late-quartz": (
            ["late-quartz", "late-quartz-other", "late-quartz-partial"],
            "quartz filament anneal dwells twelve minutes",
        ),
        "late-kelp": (
            ["late-kelp", "late-kelp-other", "late-kelp-partial"],
            "kelp iodine harvest landed at pier four",
        ),
        "early-maple": (
            ["early-maple", "early-maple-other", "early-maple-partial"],
            "maple rivet torque holds at forty",
        ),
        "early-birch": (
            ["early-birch", "stable-open", "early-birch-other", "early-birch-partial"],
            "birch gasket solvent evaporates cleanly",
        ),
    }
    by_source = {source_id: content for source_id, content, _when in notes}
    queries = {
        "late-nitride": "nitride spindle vacuum",
        "late-cedar": "cedar loom shuttle",
        "late-quartz": "quartz filament anneal",
        "late-kelp": "kelp iodine harvest",
        "early-maple": "maple rivet torque",
        "early-birch": "birch gasket solvent",
    }
    for source_id, (order, gold) in expected.items():
        hits = store.search(owner, [world.id], queries[source_id], limit=10)
        assert [hit.source_id for hit in hits] == order
        ranked = hits[order.index(source_id)]
        assert ranked.source_id == source_id
        assert order.index(source_id) < 3
        assert gold in ranked.snippet
        assert _preview_body(ranked.snippet) in by_source[source_id]
        assert len(ranked.snippet) <= 320

    assert store.search(owner, [world.id], "xylophone zebrafish aquarium") == []
    wrong_gold = "globex nitride spindle vacuum contract signed"
    wrong = store.search(owner, [world.id], "globex nitride spindle vacuum")
    assert wrong and all(wrong_gold not in hit.snippet for hit in wrong)

    selected = [ScopeSelection(world_id=world.id, scope_id=scope.id)]
    ordinary = store.search(owner, [], "STALEONLYMARKER9f3a", scopes=selected)
    assert ordinary == []
    history = store.search(
        owner, [], "STALEONLYMARKER9f3a", scopes=selected, include_superseded=True
    )
    assert {hit.source_id: hit.superseded_by for hit in history} == {"stale-old": current.id}
    opened_old = store.get_source(owner, older.id, selected)
    assert opened_old.content == older.content and opened_old.superseded_by == current.id

    assert store.search(owner, [world.id], "DENIEDONLYMARKER9f3a") == []
    child, _private, _receipt = _delegate(store, owner, world)
    with pytest.raises(Forbidden) as denied:
        store.search(
            child,
            [],
            "DENIEDONLYMARKER9f3a",
            scopes=[ScopeSelection(world_id=world.id, scope_id=private_scope.id)],
        )
    assert "DENIEDONLYMARKER9f3a" not in str(denied.value)
    stable = store.get_source(
        owner,
        store.search(owner, [world.id], "stable open contract")[0].id,
        [ScopeSelection(world_id=world.id, scope_id=world.scope_id)],
    )
    assert stable.source_id == "stable-open"
    assert stable.content == by_source["stable-open"]


def test_keyword_preview_keeps_single_term_short_and_accent_slices():
    late = "café intro " + ("pad " * 90) + "café résumé approved together"
    clustered = source_index.snippet(late, ["café", "résumé"])
    assert "café résumé approved together" in clustered
    assert "café intro" not in clustered
    assert _preview_body(clustered) in late
    decomposed = source_index.snippet(late, ["cafe\u0301", "re\u0301sume\u0301"])
    assert decomposed == clustered

    short = "short birch gasket note"
    assert source_index.snippet(short, ["birch", "gasket"]) == short
    assert source_index.snippet("abcdef", ["zzz"]) == "abcdef"
    assert source_index.snippet("abcdef", []) == "abcdef"
    single = source_index.snippet(("xxxx " * 80) + "uniquephrase marker", ["uniquephrase"])
    assert single == "…xx xxxx xxxx xxxx xxxx xxxx xxxx xxxx xxxx xxxx uniquephrase marker"
    assert single.startswith("…") and "uniquephrase" in single
    early = (
        "maple rivet torque holds at forty. "
        + ("pad " * 90)
        + "maple rivet torque mentioned again without the holding value"
    )
    preview = source_index.snippet(early, ["maple", "rivet", "torque"])
    assert preview.startswith("maple rivet torque holds at forty.")
    assert "mentioned again" not in preview
