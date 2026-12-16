"""Optional local meaning: one exact current span, or no support."""

import asyncio
import json
from collections.abc import Callable
from datetime import datetime
from threading import Event
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlalchemy import func, select

from memory_worlds.api import create_app
from memory_worlds.errors import (
    MemoryError,
    SemanticBusy,
    SemanticNonLocal,
    SemanticNotConfigured,
    SemanticTimeout,
)
from memory_worlds.lifecycle import EpisodeLifecycle, LifecycleRequest
from memory_worlds.models import (
    CreateScope,
    CreateToken,
    EpisodeInput,
    MeaningRequest,
    ScopeKind,
    ScopeSelection,
    SourceSupersede,
)
from memory_worlds.semantic import (
    EMBED_BATCH,
    MAX_NOTE_CHARS,
    MAX_NOTES,
    MAX_TOTAL_CHARS,
    SemanticSearch,
    SemanticSettings,
    condition_query,
    parse_verdict,
    rank_notes,
)
from memory_worlds.store import MemoryStore

SECRET = "SHOULD-NOT-LEAK-METADATA"
NOTE = "prefix ceramic bearing specification SECRETVALUE suffix"


def episode(source_id, content, when="2026-05-01T00:00:00+00:00"):
    return EpisodeInput(
        source_id=source_id,
        content=content,
        occurred_at=datetime.fromisoformat(when),
        metadata={"secret": SECRET},
    )


class Transport:
    def __init__(self, verdict=None):
        self.calls = []
        self.verdict = verdict or {"source_id": "none", "quote": ""}
        self.vectors = {}
        self.on_embed: Callable | None = None
        self.on_verify: Callable | None = None
        self.stop = False

    async def tags(self):
        self.calls.append("tags")
        return {"models": [{"name": "embed"}, {"name": "verify"}]}

    async def embed(self, model, texts):
        self.calls.append(("embed", model, list(texts)))
        if self.on_embed is not None:
            self.on_embed(list(texts))
        vectors = []
        for text in texts:
            if text.startswith("Instruct:"):
                vectors.append([1.0, 0.0])
            else:
                vectors.append(self.vectors.get(text, [1.0, 0.0]))
        return vectors

    async def verify(self, model, messages):
        self.calls.append(("verify", model, messages))
        if self.on_verify is not None:
            self.on_verify(messages)
        if isinstance(self.verdict, bytes):
            return self.verdict
        return json.dumps(self.verdict).encode()


def world(tmp_path, name="memory"):
    root = tmp_path / name
    store = MemoryStore(root)
    opened, token = store.bootstrap("alice")
    owner = store.authenticate(token)
    return store, opened, token, owner


def service(transport, enabled=True):
    settings = None
    if enabled:
        settings = SemanticSettings(embedding_model="embed", verifier_model="verify")
    return SemanticSearch(settings, transport=transport)


def app_for(_tmp_path, store, semantic):
    return create_app(store.persistence.data_dir, store=store, semantic=semantic)


def post(app, token, body, host="127.0.0.1"):
    with TestClient(app, client=(host, 50000)) as client:
        return client.post(
            "/v1/sources/meaning",
            headers={"Authorization": f"Bearer {token}"},
            json=body,
        )


def body(opened, query="bearing"):
    return {
        "query": query,
        "scopes": [{"world_id": opened.id, "scope_id": str(opened.scope_id)}],
    }


def capture(
    store,
    owner,
    opened,
    source_id,
    content,
    when="2026-05-01T00:00:00+00:00",
    scope_id=None,
):
    note = episode(source_id, content, when)
    if scope_id is not None:
        note = note.model_copy(update={"scope_id": scope_id})
    return store.capture(owner, opened.id, note).episode


def notes(store, owner, opened):
    return store.create_scope(
        owner,
        opened.id,
        CreateScope(kind=ScopeKind.AGENT_PERSISTENT, name="Notes"),
    )


def snapshot(store, opened, scope_id=None):
    selected = opened.scope_id if scope_id is None else scope_id
    with store._world_db(opened.id, selected) as db:
        episodes = store._table(db, "episodes")
        audit = store._table(db, "audit")
        rows = db.execute(select(episodes.c.id, episodes.c.digest).order_by(episodes.c.id)).all()
        count = db.execute(select(func.count()).select_from(audit)).scalar_one()
    return rows, count


def test_rank_is_stable_and_verdict_rejects_duplicate_or_ungrounded_shapes():
    assert MAX_NOTES == 64 and MAX_NOTE_CHARS == 2400 and MAX_TOTAL_CHARS == 32000
    assert EMBED_BATCH == 8
    assert condition_query("bearing").startswith("Instruct:")
    assert "bearing" in condition_query("bearing")
    notes = [
        type("N", (), {"id": "b"})(),
        type("N", (), {"id": "a"})(),
        type("N", (), {"id": "c"})(),
        type("N", (), {"id": "d"})(),
    ]
    ranked = rank_notes([1.0, 0.0], notes, [[0.0, 1.0], [1.0, 0.0], [1.0, 0.0], [0.0, 1.0]])
    assert [item.id for item in ranked] == ["a", "c", "b"]
    assert parse_verdict(b'{"source_id":"none","quote":""}', {"a"}) is None
    with pytest.raises(ValueError):
        parse_verdict(b'{"source_id":"none","quote":"ignored"}', {"a"})
    with pytest.raises(ValueError):
        parse_verdict(b'{"source_id":"none","source_id":"a","quote":""}', {"a"})
    with pytest.raises(ValueError):
        parse_verdict(b'{"source_id":"missing","quote":"x"}', {"a"})
    with pytest.raises(ValueError):
        parse_verdict(b'{"source_id":"a","quote":""}', {"a"})


def test_settings_stay_off_without_both_explicit_local_models():
    assert SemanticSearch.from_env({}).settings is None
    assert (
        SemanticSearch.from_env(
            {
                "MEMORY_WORLDS_LLM_MODEL": "extractor",
                "MEMORY_WORLDS_EMBEDDING_MODEL": "embedder",
            }
        ).settings
        is None
    )
    selected = SemanticSearch.from_env(
        {
            "MEMORY_WORLDS_SEMANTIC_EMBEDDING_MODEL": "embed",
            "MEMORY_WORLDS_SEMANTIC_VERIFIER_MODEL": "verify",
        }
    )
    assert selected.settings is not None
    assert selected.settings.origin == "http://127.0.0.1:11434"
    with pytest.raises(MemoryError):
        SemanticSearch.from_env({"MEMORY_WORLDS_SEMANTIC_EMBEDDING_MODEL": "embed"})
    with pytest.raises(ValidationError):
        SemanticSettings(embedding_model="embed", verifier_model="llama3:cloud")


def test_request_bounds_reject_blank_alias_and_too_many_scopes():
    with pytest.raises(ValidationError):
        MeaningRequest.model_validate({"query": "   ", "scopes": []})
    with pytest.raises(ValidationError):
        MeaningRequest.model_validate(
            {
                "query": "bearing",
                "scopes": [
                    {"world_id": "world", "scope_id": str(uuid4()), "alias": "notes"}
                    for _ in range(1)
                ],
            }
        )
    with pytest.raises(ValidationError):
        MeaningRequest.model_validate(
            {
                "query": "bearing",
                "scopes": [{"world_id": "world", "scope_id": str(uuid4())} for _ in range(9)],
            }
        )
    scopes = [ScopeSelection(world_id="world", scope_id=uuid4())]
    with pytest.raises(ValidationError):
        MeaningRequest(query="bearing", scopes=scopes + scopes)


def test_meaning_is_off_by_default_and_does_not_call_a_provider(tmp_path, capsys):
    store, opened, token, owner = world(tmp_path)
    capture(store, owner, opened, "note", NOTE)
    transport = Transport()
    app = app_for(tmp_path, store, service(transport, enabled=False))
    response = post(app, token, body(opened))
    assert response.status_code == 503
    assert response.json()["error"] == "semantic_not_configured"
    assert transport.calls == []
    assert SECRET not in response.text
    assert "SECRETVALUE" not in capsys.readouterr().out


def test_provider_is_not_called_before_authorization_limits_or_nonlocal_rejection(tmp_path):
    store, opened, token, owner = world(tmp_path)
    capture(store, owner, opened, "note", "x" * (MAX_NOTE_CHARS + 1))
    transport = Transport()
    semantic = service(transport)
    app = app_for(tmp_path, store, semantic)
    unknown = body(opened)
    unknown["scopes"] = [{"world_id": opened.id, "scope_id": str(uuid4())}]
    denied = post(app, token, unknown)
    assert denied.status_code == 404
    assert denied.json()["error"] == "not_found"
    limited = post(app, token, body(opened))
    assert limited.status_code == 400
    assert limited.json()["error"] == "semantic_over_limit"
    remote = post(app, token, body(opened, query="short"), host="203.0.113.5")
    assert remote.status_code == 403
    assert remote.json()["error"] == "semantic_nonlocal"
    store.persistence.is_postgres = True
    try:
        with pytest.raises(SemanticNonLocal):
            asyncio.run(
                semantic.answer(
                    store,
                    owner,
                    MeaningRequest(
                        query="short",
                        scopes=[ScopeSelection(world_id=opened.id, scope_id=opened.scope_id)],
                    ),
                    peer="127.0.0.1",
                )
            )
    finally:
        store.persistence.is_postgres = False
    assert transport.calls == []
    for response in (denied, limited, remote):
        assert SECRET not in response.text
        assert "SECRETVALUE" not in response.text


@pytest.mark.parametrize("limit, bound", [("MAX_NOTES", 1), ("MAX_TOTAL_CHARS", 10)])
def test_notes_over_each_limit_fail_before_the_provider(tmp_path, monkeypatch, limit, bound):
    monkeypatch.setattr(f"memory_worlds.semantic.{limit}", bound)
    store, opened, token, owner = world(tmp_path)
    capture(store, owner, opened, "one", "123456")
    capture(store, owner, opened, "two", "123456")
    transport = Transport()
    response = post(app_for(tmp_path, store, service(transport)), token, body(opened))
    assert response.status_code == 400
    assert response.json()["error"] == "semantic_over_limit"
    assert "keyword search" in response.json()["detail"]
    assert transport.calls == []


@pytest.mark.parametrize(
    "tags", [[], [{"name": "embed"}, {"name": "verify", "remote_host": "cloud"}]]
)
def test_models_must_be_installed_and_local_before_any_text_is_sent(tmp_path, tags):
    store, opened, token, owner = world(tmp_path)
    capture(store, owner, opened, "current", NOTE)

    class UnavailableModels(Transport):
        async def tags(self):
            self.calls.append("tags")
            return {"models": tags}

    transport = UnavailableModels()
    response = post(app_for(tmp_path, store, service(transport)), token, body(opened))
    assert response.status_code == 503 and response.json()["error"] == "semantic_unavailable"
    assert transport.calls == ["tags"]


def test_revoked_scope_is_not_embedded_after_a_slow_tags_check(tmp_path):
    store, opened, token, owner = world(tmp_path)
    capture(store, owner, opened, "current", NOTE)

    class Revoked(Transport):
        async def tags(self):
            store.revoke_token(owner, owner.credential_id)
            return await super().tags()

    transport = Revoked()
    response = post(app_for(tmp_path, store, service(transport)), token, body(opened))
    assert response.status_code in {401, 403}
    assert transport.calls == ["tags"]


def test_stale_retracted_and_unshared_notes_are_not_embedded(tmp_path):
    store, opened, token, owner = world(tmp_path)
    scope = notes(store, owner, opened)
    older = capture(
        store, owner, opened, "older", "stale ceramic bearing SECRETVALUE", scope_id=scope.id
    )
    current = capture(
        store,
        owner,
        opened,
        "current",
        NOTE,
        "2026-06-01T00:00:00+00:00",
        scope_id=scope.id,
    )
    hidden = capture(store, owner, opened, "hidden", "hidden ceramic bearing", scope_id=scope.id)
    store.supersede_source(
        owner,
        opened.id,
        scope.id,
        SourceSupersede(old_id=older.id, replacement_id=current.id),
    )
    EpisodeLifecycle(store).apply(
        owner,
        opened.id,
        scope.id,
        LifecycleRequest(operation_id=uuid4(), action="retract", episode_ids=[hidden.id]),
    )
    transport = Transport(verdict={"source_id": current.id, "quote": "ceramic bearing"})
    before = snapshot(store, opened, scope.id)
    selected = {
        "query": "bearing",
        "scopes": [{"world_id": opened.id, "scope_id": str(scope.id)}],
    }
    response = post(app_for(tmp_path, store, service(transport)), token, selected)
    assert response.status_code == 200
    payload = response.json()
    assert payload["state"] == "supported"
    assert payload["hit"]["id"] == current.id
    assert payload["hit"]["snippet"] == "ceramic bearing"
    assert payload["hit"]["superseded_by"] is None
    embedded = [
        text
        for call in transport.calls
        if isinstance(call, tuple) and call[0] == "embed"
        for text in call[2]
    ]
    assert NOTE in embedded
    assert not any(text.startswith("Instruct:") and "SECRETVALUE" in text for text in embedded)
    assert "stale ceramic bearing SECRETVALUE" not in embedded
    assert "hidden ceramic bearing" not in embedded
    assert condition_query("bearing") in embedded
    assert snapshot(store, opened, scope.id) == before
    assert SECRET not in response.text
    client_app = app_for(tmp_path, store, service(transport))
    with TestClient(client_app, client=("127.0.0.1", 50000)) as client:
        opened_source = client.post(
            "/v1/sources/get",
            headers={"Authorization": f"Bearer {token}"},
            json={"id": current.id, "scopes": selected["scopes"]},
        )
        keyword = client.post(
            "/v1/search",
            headers={"Authorization": f"Bearer {token}"},
            json={"query": "bearing", "scopes": selected["scopes"], "mode": "source"},
        )
        graph = client.post(
            "/v1/search",
            headers={"Authorization": f"Bearer {token}"},
            json={"query": "bearing", "world_ids": [opened.id], "mode": "graph"},
        )
    assert opened_source.status_code == 200
    assert opened_source.json()["content"] == NOTE
    assert keyword.status_code == 200
    assert keyword.json()["state"] == "matched"
    assert graph.status_code == 503


def test_unsupported_and_ungrounded_results_do_not_return_a_span(tmp_path):
    store, opened, token, owner = world(tmp_path)
    current = capture(store, owner, opened, "current", NOTE)
    app = app_for(tmp_path, store, service(Transport()))
    unsupported = post(app, token, body(opened))
    assert unsupported.status_code == 200
    assert unsupported.json() == {"state": "no_support", "hit": None}
    assert "ceramic" not in unsupported.text
    bad = Transport(verdict={"source_id": current.id, "quote": "not in the note"})
    ungrounded = post(app_for(tmp_path, store, service(bad)), token, body(opened))
    assert ungrounded.status_code == 503
    assert ungrounded.json()["error"] == "semantic_unavailable"
    assert "not in the note" not in ungrounded.text
    duplicate = Transport(
        verdict=b'{"source_id":"%s","source_id":"none","quote":"ceramic"}' % current.id.encode()
    )
    tampered = post(app_for(tmp_path, store, service(duplicate)), token, body(opened))
    assert tampered.status_code == 503
    assert tampered.json()["error"] == "semantic_unavailable"


@pytest.mark.parametrize("quote", [" ", "\n", ".", "\u202e", "\x1btext"])
def test_meaning_rejects_unreadable_or_empty_quotes_even_if_they_exist(tmp_path, quote):
    store, opened, token, owner = world(tmp_path)
    current = capture(store, owner, opened, "current", "A real note. \n " + quote)
    fake = Transport(verdict={"source_id": current.id, "quote": quote})
    response = post(app_for(tmp_path, store, service(fake)), token, body(opened))
    assert response.status_code == 503 and response.json()["error"] == "semantic_unavailable"
    assert "hit" not in response.json()


def test_verifier_sees_only_the_stable_top_three(tmp_path):
    store, opened, token, owner = world(tmp_path)
    notes = {
        "alpha": capture(store, owner, opened, "alpha", "alpha support"),
        "beta": capture(store, owner, opened, "beta", "beta support"),
        "gamma": capture(store, owner, opened, "gamma", "gamma support"),
        "delta": capture(store, owner, opened, "delta", "delta support"),
    }
    transport = Transport(verdict={"source_id": notes["alpha"].id, "quote": "alpha support"})
    transport.vectors = {
        "alpha support": [1.0, 0.0],
        "beta support": [0.8, 0.2],
        "gamma support": [0.2, 0.8],
        "delta support": [0.0, 1.0],
    }
    app = app_for(tmp_path, store, service(transport))
    response = post(app, token, body(opened, query="support"))
    assert response.status_code == 200
    assert response.json()["hit"]["snippet"] == "alpha support"
    verified = transport.calls[-1][2][1]["content"]
    assert "delta support" not in verified
    for name in ("alpha support", "beta support", "gamma support"):
        assert name in verified


def test_delayed_supersede_erase_and_revocation_fail_closed(tmp_path):
    store, opened, token, owner = world(tmp_path)
    scope = notes(store, owner, opened)
    current = capture(store, owner, opened, "current", NOTE, scope_id=scope.id)
    replacement = capture(
        store, owner, opened, "replacement", "replacement text", scope_id=scope.id
    )

    def supersede(texts):
        if texts and str(texts[0]).startswith("Instruct:"):
            return
        store.supersede_source(
            owner,
            opened.id,
            scope.id,
            SourceSupersede(old_id=current.id, replacement_id=replacement.id),
        )

    transport = Transport(verdict={"source_id": current.id, "quote": "ceramic bearing"})
    transport.on_embed = supersede
    selected = {
        "query": "bearing",
        "scopes": [{"world_id": opened.id, "scope_id": str(scope.id)}],
    }
    superseded = post(app_for(tmp_path, store, service(transport)), token, selected)
    assert superseded.status_code == 503
    assert superseded.json()["error"] == "semantic_unavailable"
    assert not any(call[0] == "verify" for call in transport.calls if isinstance(call, tuple))
    assert "ceramic bearing" not in superseded.text

    store, opened, token, owner = world(tmp_path, "erase")
    scope = notes(store, owner, opened)
    current = capture(store, owner, opened, "current", NOTE, scope_id=scope.id)

    def erase(texts):
        if texts and str(texts[0]).startswith("Instruct:"):
            return
        EpisodeLifecycle(store).apply(
            owner,
            opened.id,
            scope.id,
            LifecycleRequest(operation_id=uuid4(), action="erase", episode_ids=[current.id]),
        )

    transport = Transport(verdict={"source_id": current.id, "quote": "ceramic bearing"})
    transport.on_embed = erase
    erased = post(
        app_for(tmp_path, store, service(transport)),
        token,
        {"query": "bearing", "scopes": [{"world_id": opened.id, "scope_id": str(scope.id)}]},
    )
    assert erased.status_code == 503
    assert erased.json()["error"] == "semantic_unavailable"
    assert not any(call[0] == "verify" for call in transport.calls if isinstance(call, tuple))

    store, opened, token, owner = world(tmp_path, "revoke")
    current = capture(store, owner, opened, "current", NOTE)

    def revoke(_messages):
        store.revoke_token(owner, owner.credential_id)

    transport = Transport(verdict={"source_id": current.id, "quote": "ceramic bearing"})
    transport.on_verify = revoke
    revoked = post(app_for(tmp_path, store, service(transport)), token, body(opened))
    assert revoked.status_code in {401, 403, 503}
    assert revoked.json().get("state") != "supported"
    assert "ceramic bearing" not in revoked.text


def test_keyword_search_is_not_a_fallback_when_meaning_finds_no_support(tmp_path):
    store, opened, token, owner = world(tmp_path)
    capture(store, owner, opened, "current", NOTE)
    response = post(app_for(tmp_path, store, service(Transport())), token, body(opened))
    assert response.json()["state"] == "no_support"
    client_app = app_for(tmp_path, store, service(Transport()))
    with TestClient(client_app, client=("127.0.0.1", 50000)) as client:
        keyword = client.post(
            "/v1/search",
            headers={"Authorization": f"Bearer {token}"},
            json={"query": "bearing", "scopes": body(opened)["scopes"], "mode": "source"},
        )
    assert keyword.json()["state"] == "matched"


def test_ipv6_loopback_can_read_in_batches(tmp_path, monkeypatch):
    monkeypatch.setattr("memory_worlds.semantic.EMBED_BATCH", 1)
    store, opened, token, owner = world(tmp_path)
    first = capture(store, owner, opened, "one", "alpha support")
    capture(store, owner, opened, "two", "beta support")
    capture(store, owner, opened, "three", "gamma support")
    transport = Transport(verdict={"source_id": first.id, "quote": "alpha support"})
    allowed = post(
        app_for(tmp_path, store, service(transport)),
        token,
        body(opened, query="support"),
        host="::1",
    )
    assert allowed.status_code == 200
    batches = [
        call[2] for call in transport.calls if isinstance(call, tuple) and call[0] == "embed"
    ]
    assert len(batches) == 4 and all(len(batch) == 1 for batch in batches)


def test_one_request_fails_fast_while_a_model_call_is_in_flight(tmp_path):
    store, opened, _token, owner = world(tmp_path)
    capture(store, owner, opened, "current", NOTE)
    started = asyncio.Event()
    release = asyncio.Event()

    class Slow(Transport):
        async def embed(self, model, texts):
            started.set()
            await release.wait()
            return await super().embed(model, texts)

    semantic = service(Slow(verdict={"source_id": "none", "quote": ""}))
    request = MeaningRequest(
        query="bearing",
        scopes=[ScopeSelection(world_id=opened.id, scope_id=opened.scope_id)],
    )

    async def run():
        first = asyncio.create_task(semantic.answer(store, owner, request, peer="127.0.0.1"))
        await started.wait()
        with pytest.raises(SemanticBusy):
            await semantic.answer(store, owner, request, peer="127.0.0.1")
        release.set()
        assert (await first).state == "no_support"
        again = await semantic.answer(store, owner, request, peer="127.0.0.1")
        assert again.state == "no_support"

    asyncio.run(run())


def test_disconnect_cancels_an_in_flight_embedding_and_releases_admission(tmp_path):
    store, opened, token, owner = world(tmp_path)
    capture(store, owner, opened, "current", NOTE)
    request = MeaningRequest.model_validate(body(opened))

    async def run():
        entered, disconnected, cancelled = asyncio.Event(), asyncio.Event(), asyncio.Event()

        class Interruptible(Transport):
            async def embed(self, model, texts):
                if not entered.is_set():
                    entered.set()
                    try:
                        await asyncio.Future()
                    except asyncio.CancelledError:
                        cancelled.set()
                        raise
                return await super().embed(model, texts)

        transport = Interruptible()
        semantic = service(transport)
        app = app_for(tmp_path, store, semantic)
        messages = [{"type": "http.request", "body": request.model_dump_json().encode()}]

        async def receive():
            if messages:
                return messages.pop()
            await disconnected.wait()
            return {"type": "http.disconnect"}

        async def send(message):
            assert message.get("status", 499) == 499

        scope = {
            "type": "http",
            "method": "POST",
            "scheme": "http",
            "http_version": "1.1",
            "path": "/v1/sources/meaning",
            "query_string": b"",
            "root_path": "",
            "server": ("127.0.0.1", 8787),
            "client": ("127.0.0.1", 50000),
            "headers": [
                (b"content-type", b"application/json"),
                (b"authorization", f"Bearer {token}".encode()),
            ],
        }
        task = asyncio.create_task(app(scope, receive, send))
        await asyncio.wait_for(entered.wait(), 2)
        disconnected.set()
        await asyncio.wait_for(task, 2)
        assert cancelled.is_set()
        assert not any(isinstance(call, tuple) for call in transport.calls)
        recovered = await semantic.answer(store, owner, request, peer="127.0.0.1")
        assert recovered.state == "no_support"

    asyncio.run(run())


def test_deadline_includes_source_reads_and_bounds_orphaned_sqlite_work(tmp_path, monkeypatch):
    store, opened, _token, owner = world(tmp_path)
    capture(store, owner, opened, "current", NOTE)
    request = MeaningRequest.model_validate(body(opened))
    transport = Transport()
    semantic = service(transport)
    original = semantic._load
    release = Event()

    def load(*args):
        assert release.wait(3)
        return original(*args)

    async def run():
        monkeypatch.setattr(semantic, "_load", load)
        semantic.deadline = 0.15
        try:
            with pytest.raises(SemanticTimeout):
                await asyncio.wait_for(semantic.answer(store, owner, request, peer="127.0.0.1"), 2)
            with pytest.raises(SemanticBusy):
                await semantic.answer(store, owner, request, peer="127.0.0.1")
            assert transport.calls == []
            reader = semantic._reader
            assert reader is not None
        finally:
            release.set()
        await asyncio.wait_for(reader, 2)
        semantic.deadline = 2
        assert (await semantic.answer(store, owner, request, peer="127.0.0.1")).state == (
            "no_support"
        )

    asyncio.run(run())


def test_direct_closed_checks_do_not_require_a_provider(tmp_path):
    store, opened, _token, owner = world(tmp_path)
    semantic = service(Transport(), enabled=False)
    request = MeaningRequest(
        query="bearing",
        scopes=[ScopeSelection(world_id=opened.id, scope_id=opened.scope_id)],
    )
    with pytest.raises(SemanticNotConfigured):
        asyncio.run(semantic.answer(store, owner, request, peer="127.0.0.1"))
    transport = Transport()
    semantic = service(transport)
    with pytest.raises(SemanticNonLocal):
        asyncio.run(semantic.answer(store, owner, request, peer="testclient"))
    stranger = store.issue_token(owner, CreateToken(user_id="bob", agent_id="bob", grants={}))
    bob = store.authenticate(stranger)
    with pytest.raises(Exception) as caught:
        asyncio.run(semantic.answer(store, bob, request, peer="127.0.0.1"))
    assert caught.value.__class__.__name__ in {"NotFound", "Forbidden", "Unauthorized"}
    assert transport.calls == []
