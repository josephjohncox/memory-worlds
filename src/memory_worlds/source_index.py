"""Rebuildable lexical index for explicit source recall.

SQLite keeps a contentless FTS5 index inside the leaf scope journal. The index
stores tokens, not a second copy of episode text. It is not an authoritative
table: authority backup and restore still copy only the registered source
tables, and the next explicit search of that scope reconstructs the index from
visible episodes. PostgreSQL uses ``simple`` text ranking on the authorized
rows and adds no index or other DDL.

The first explicit keyword search builds a selected scope's index in bounded
transactions. If the request budget expires first, a subsequent search resumes
from the last committed batch. Warm searches do not scan the journal. Triggers
keep indexed episodes and tombstones aligned within the source transaction.

SQLite 3.42 or newer is required for FTS5 secure deletion. Contentless FTS
uses its explicit delete command with the original indexed tokens, so deleting
an episode does not leave those tokens behind as segment tombstones.

Superseded episodes stay in that index. Ordinary search filters them with the
authoritative ``source_revisions`` table. Asking for history reports the
immediate replacement and does not change Graphiti relationships. Erasing a
replacement does not return the older episode to ordinary search, and an
erased or retracted episode itself never appears or opens.
"""

from __future__ import annotations

import json
import re
import time
import unicodedata
from collections import deque
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import datetime
from threading import BoundedSemaphore
from uuid import UUID

from sqlalchemy import cast, event, exists, func, literal_column, select
from sqlalchemy.dialects.postgresql import JSON
from sqlalchemy.exc import DBAPIError

from . import lifecycle
from .errors import (
    NotFound,
    SourceIndexBuilding,
    SourceRecallBusy,
    SourceRecallTimeout,
    Unavailable,
)
from .models import ScopeSelection, SearchRequest, SourceHit, SourceOpen, SourceSearchResponse

SNIPPET_LIMIT = 320
_MAX_TERMS = 32
_INDEX_BATCH = 16
_INDEX_SECONDS = 0.5
_MAX_BUILD_BATCHES = 128
_POSTGRES_RECALL_SECONDS = 2
_POSTGRES_RECALL_SLOTS = BoundedSemaphore(4)
_TOKEN = re.compile(r"[^\W_]+")
_STOPWORDS = frozenset(
    """
    a an the and or but if of to in on for with about what did i say is was were
    be been am are it that this my me we our you your do does how when where who
    why from by at as so not just than then them they their there here into over
    under again also very can could would should will shall may might must have
    has had having use current please
    """.split()
)
_CREATE_FTS = """
CREATE VIRTUAL TABLE episode_fts USING fts5(
    content,
    content='',
    tokenize='unicode61 remove_diacritics 2'
)
"""
_INDEXED = "(SELECT complete OR {row}.sequence <= through FROM episode_fts_progress)"
_VISIBLE = "NOT EXISTS (SELECT 1 FROM lifecycle_tombstones WHERE source_id = {row}.source_id)"
_CREATE_INSERT = f"""
CREATE TRIGGER episode_fts_insert AFTER INSERT ON episodes
WHEN {_INDEXED.format(row="new")} AND {_VISIBLE.format(row="new")}
BEGIN
    INSERT INTO episode_fts(rowid, content)
    VALUES (new.sequence, json_extract(new.payload, '$.content'));
END
"""
_CREATE_DELETE = f"""
CREATE TRIGGER episode_fts_delete AFTER DELETE ON episodes
WHEN {_INDEXED.format(row="old")} AND {_VISIBLE.format(row="old")}
BEGIN
    INSERT INTO episode_fts(episode_fts, rowid, content)
    VALUES ('delete', old.sequence, json_extract(old.payload, '$.content'));
END
"""
_CREATE_TOMBSTONE_INSERT = f"""
CREATE TRIGGER episode_fts_tombstone_insert AFTER INSERT ON lifecycle_tombstones
BEGIN
    INSERT INTO episode_fts(episode_fts, rowid, content)
    SELECT 'delete', e.sequence, json_extract(e.payload, '$.content')
    FROM episodes AS e WHERE e.source_id = new.source_id AND {_INDEXED.format(row="e")};
END
"""
_SQLITE_MATCH = """
SELECT e.id AS id, e.source_id AS source_id, e.payload AS payload,
       bm25(episode_fts) AS rank, r.replacement_id AS superseded_by
FROM episode_fts
JOIN episodes AS e ON e.sequence = episode_fts.rowid
LEFT JOIN source_revisions AS r ON r.old_episode_id = e.id
WHERE episode_fts MATCH :match
  AND NOT EXISTS (
      SELECT 1 FROM lifecycle_tombstones AS t
      WHERE t.source_id = e.source_id
  )
  AND (:include OR r.old_episode_id IS NULL)
ORDER BY rank ASC, e.received_at DESC, e.id ASC
LIMIT :limit
"""
_TRIGGERS = (
    "episode_fts_insert",
    "episode_fts_delete",
    "episode_fts_tombstone_insert",
)


@dataclass(frozen=True)
class _Scope:
    world_id: str
    scope_id: str
    world_name: str
    scope_name: str


@dataclass
class _Candidate:
    hit: SourceHit
    occurred_at: datetime
    reciprocal_rank: float
    coverage: int


_INCLUDE_SUPERSEDED: ContextVar[bool] = ContextVar(
    "memory_worlds_include_superseded", default=False
)
_CANONICAL_ID = re.compile(r"^[0-9a-f]{32}$")


def term_coverage(content: str, terms: list[str]) -> int:
    """How many substantive query terms occur as whole tokens."""
    wanted = set(terms)
    if not wanted:
        return 0
    found: set[str] = set()
    for raw in _TOKEN.findall(unicodedata.normalize("NFC", content)):
        term = raw.lower()
        if term in wanted:
            found.add(term)
            if len(found) == len(wanted):
                break
    return len(found)


def _revision_id(value) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or _CANONICAL_ID.fullmatch(value) is None:
        raise Unavailable("A source revision identifier is invalid")
    return value


def lexical_terms(query: str) -> list[str]:
    """Bounded alphanumeric OR terms. Stopwords and duplicates are dropped."""
    terms: list[str] = []
    for raw in _TOKEN.findall(unicodedata.normalize("NFC", query)):
        term = raw.lower()
        if len(term) > 128 or term in _STOPWORDS or term in terms:
            continue
        terms.append(term)
        if len(terms) == _MAX_TERMS:
            break
    return terms


def _fold_token(value: str) -> str:
    return "".join(
        c for c in unicodedata.normalize("NFD", value.lower()) if not unicodedata.combining(c)
    )


def _render_snippet(content: str, begin: int, limit: int) -> str:
    leading = begin > 0
    budget = limit - (1 if leading else 0)
    trailing = begin + budget < len(content)
    if trailing:
        budget -= 1
    body = content[begin : begin + max(budget, 0)]
    if leading:
        body = "\u2026" + body
    if trailing and len(body) < limit:
        body += "\u2026"
    return body[:limit]


def _snippet_budget(begin: int, length: int, limit: int) -> int:
    budget = limit - (1 if begin > 0 else 0)
    if begin + budget < length:
        budget -= 1
    return max(budget, 0)


def _snippet_covers(begin: int, span_start: int, span_end: int, length: int, limit: int) -> bool:
    return 0 <= begin <= span_start and begin + _snippet_budget(begin, length, limit) >= span_end


def _snippet_begin(span_start: int, span_end: int, length: int, limit: int) -> int | None:
    """Earliest slice that keeps the span, preferring 48 code points of context."""
    preferred = max(0, span_start - 48)
    for begin in range(preferred, span_start + 1):
        if _snippet_covers(begin, span_start, span_end, length, limit):
            return begin
    return None


def snippet(content: str, terms: list[str], limit: int = SNIPPET_LIMIT) -> str:
    """Exact code-point slice around the earliest richest query-term cluster.

    A single term, no match, or a note that already fits the limit keeps the
    window starting at most 48 code points before the earliest match. A longer
    note with several terms takes one pass over original token offsets and the
    earliest span that fits the most distinct terms. Ellipses mark a cut edge.
    """

    # Match on original character offsets, including after text such as “Straße”.
    wanted = {_fold_token(term) for term in terms}
    if len(wanted) <= 1 or len(content) <= limit:
        at = next(
            (
                word.start()
                for word in _TOKEN.finditer(content)
                if _fold_token(word.group()) in wanted
            ),
            0,
        )
        return _render_snippet(content, max(0, at - 48) if wanted else 0, limit)

    window: deque[tuple[int, int, str]] = deque()
    counts: dict[str, int] = {}
    distinct = 0
    best: tuple[tuple[int, int, int], int, int] | None = None
    length = len(content)
    target = len(wanted)
    for word in _TOKEN.finditer(content):
        term = _fold_token(word.group())
        if term not in wanted:
            continue
        window.append((word.start(), word.end(), term))
        counts[term] = counts.get(term, 0) + 1
        if counts[term] == 1:
            distinct += 1
        while len(window) > 1 and not _snippet_covers(
            window[0][0], window[0][0], window[-1][1], length, limit
        ):
            _start, _end, old = window.popleft()
            counts[old] -= 1
            if counts[old] == 0:
                distinct -= 1
                del counts[old]
        if not window:
            continue
        span_start, span_end = window[0][0], window[-1][1]
        candidate = (distinct, -span_start, -span_end)
        if best is None or candidate > best[0]:
            best = (candidate, span_start, span_end)
        if distinct == target:
            break
    if best is None:
        return _render_snippet(content, 0, limit)
    begin = _snippet_begin(best[1], best[2], length, limit)
    if begin is None:
        return _render_snippet(content, max(0, best[1] - 48), limit)
    return _render_snippet(content, begin, limit)


def _run(connection, statement: str, parameters: dict | None = None):
    return connection.exec_driver_sql(statement, parameters or {})


def _require_sqlite(connection) -> None:
    version = str(_run(connection, "SELECT sqlite_version()").scalar_one())
    parts = tuple(int(part) for part in version.split(".")[:3])
    if parts < (3, 42, 0):
        message = f"Source search requires SQLite 3.42 with FTS5 secure deletion; found {version}"
        raise Unavailable(message)
    options = {
        str(row[0]).split("=", 1)[0]
        for row in _run(connection, "PRAGMA compile_options").fetchall()
    }
    if "ENABLE_FTS5" not in options:
        raise Unavailable("Source search requires SQLite compiled with FTS5")
    probe = "SELECT json_extract(:payload, '$.content')"
    found = _run(connection, probe, {"payload": '{"content":"ok"}'}).scalar_one()
    if found != "ok":
        raise Unavailable("Source search requires SQLite JSON functions")
    if int(_run(connection, "PRAGMA secure_delete").scalar_one()) != 1:
        raise Unavailable("Source search requires SQLite secure_delete")


def _deadline_remaining(deadline: float) -> int:
    remaining_ms = int((deadline - time.monotonic()) * 1000)
    if remaining_ms <= 0:
        raise SourceRecallTimeout("Source recall exceeded the server time budget")
    return remaining_ms


@contextmanager
def _postgres_recall(store):
    """Reserve only a few server workers for recall, even if their clients leave."""
    if not store.persistence.is_postgres:
        yield
        return
    from psycopg.errors import QueryCanceled

    if not _POSTGRES_RECALL_SLOTS.acquire(blocking=False):
        raise SourceRecallBusy("Source recall capacity is busy")
    deadline = time.monotonic() + _POSTGRES_RECALL_SECONDS
    try:
        with store.persistence.control() as db:
            existing = int(
                db.exec_driver_sql(
                    "SELECT setting FROM pg_catalog.pg_settings WHERE name = 'statement_timeout'"
                ).scalar_one()
            )

            def set_remaining(connection, _cursor, _statement, _params, _context, _executemany):
                remaining = _deadline_remaining(deadline)
                if existing:
                    remaining = min(existing, remaining)
                # A separate ordinary cursor also works when the query itself
                # uses SQLAlchemy's server-side streaming cursor.
                with connection.connection.driver_connection.cursor() as control:
                    control.execute(
                        "SELECT pg_catalog.set_config('statement_timeout', %s, true)",
                        (f"{remaining}ms",),
                    )

            event.listen(db, "before_cursor_execute", set_remaining)
            try:
                yield
                _deadline_remaining(deadline)
            finally:
                event.remove(db, "before_cursor_execute", set_remaining)
    except QueryCanceled:
        raise SourceRecallTimeout("Source recall exceeded the server time budget") from None
    except (DBAPIError, Unavailable) as error:
        failure = error if isinstance(error, DBAPIError) else error.__cause__
        if isinstance(failure, DBAPIError) and getattr(failure.orig, "sqlstate", None) == "57014":
            raise SourceRecallTimeout("Source recall exceeded the server time budget") from None
        raise
    finally:
        _POSTGRES_RECALL_SLOTS.release()


def _index_progress(connection):
    rows = _run(
        connection,
        "SELECT name FROM sqlite_master WHERE name = 'episode_fts' OR name LIKE 'episode_fts_%'",
    )
    names = {row[0] for row in rows}
    if {"episode_fts", "episode_fts_progress", *_TRIGGERS} <= names:
        return _run(connection, "SELECT through, complete FROM episode_fts_progress").one_or_none()
    return None


def _start_index(connection) -> None:
    _require_sqlite(connection)
    for name in _TRIGGERS:
        _run(connection, f"DROP TRIGGER IF EXISTS {name}")
    for statement in (
        "DROP TABLE IF EXISTS episode_fts",
        "DROP TABLE IF EXISTS episode_fts_progress",
        _CREATE_FTS,
        "INSERT INTO episode_fts(episode_fts, rank) VALUES('secure-delete', 1)",
        "CREATE TABLE episode_fts_progress (through INTEGER NOT NULL, complete INTEGER NOT NULL)",
        "INSERT INTO episode_fts_progress VALUES (0, 0)",
        _CREATE_INSERT,
        _CREATE_DELETE,
        _CREATE_TOMBSTONE_INSERT,
    ):
        _run(connection, statement)


def _index_batch(connection, through: int) -> bool:
    rows = _run(
        connection,
        "SELECT sequence FROM episodes WHERE sequence > :after ORDER BY sequence LIMIT :batch",
        {"after": through, "batch": _INDEX_BATCH},
    ).fetchall()
    end = rows[-1][0] if rows else through
    _run(
        connection,
        f"""
        INSERT INTO episode_fts(rowid, content)
        SELECT e.sequence, json_extract(e.payload, '$.content') FROM episodes AS e
        WHERE e.sequence > :after AND e.sequence <= :end AND {_VISIBLE.format(row="e")}
        ORDER BY e.sequence
        """,
        {"after": through, "end": end},
    )
    complete = len(rows) < _INDEX_BATCH
    _run(
        connection,
        "UPDATE episode_fts_progress SET through = :end, complete = :complete",
        {"end": end, "complete": int(complete)},
    )
    return complete


@dataclass
class _BuildBudget:
    deadline: float
    remaining: int = _MAX_BUILD_BATCHES

    def consume(self) -> None:
        if self.remaining == 0 or time.monotonic() >= self.deadline:
            raise SourceIndexBuilding("Source index is still building; repeat the search")
        self.remaining -= 1


def _ensure_sqlite_index(store, scope: _Scope, budget: _BuildBudget) -> None:
    # Release the journal write lock after each small batch. Large existing journals
    # resume after the next explicit search instead of monopolizing a writer.
    while True:
        with store._world_db(scope.world_id, scope.scope_id) as connection:
            progress = _index_progress(connection)
            if progress is not None and progress[1]:
                return
            budget.consume()
            if progress is None:
                _start_index(connection)
            if _index_batch(connection, progress[0] if progress else 0):
                return


def _match_query(terms: list[str]) -> str:
    return " OR ".join(f'"{term}"' for term in terms)


def _rows_sqlite(connection, terms: list[str], limit: int):
    return _run(
        connection,
        _SQLITE_MATCH,
        {
            "match": _match_query(terms),
            "limit": limit,
            "include": int(_INCLUDE_SUPERSEDED.get()),
        },
    ).mappings()


def _rows_postgres(store, connection, terms: list[str], limit: int):
    episodes = store._table(connection, "episodes")
    revisions = store._table(connection, "source_revisions")
    # PostgreSQL text cannot contain NUL. Substitute actual JSON NUL escapes only
    # in the rank input; leave escaped literal backslashes and the original payload intact.
    payload = func.regexp_replace(episodes.c.payload, r"(?<!\\)((?:\\\\)*)\\u0000", r"\1 ", "g")
    content = func.json_extract_path_text(cast(payload, JSON), "content")
    simple = literal_column("'simple'")
    document = func.to_tsvector(simple, content)
    query = func.to_tsquery(simple, " | ".join(terms))
    rank = func.ts_rank(document, query).label("rank")
    superseded = exists(
        select(revisions.c.old_episode_id)
        .where(revisions.c.old_episode_id == episodes.c.id)
        .correlate(episodes)
    )
    replacement = (
        select(revisions.c.replacement_id)
        .where(revisions.c.old_episode_id == episodes.c.id)
        .correlate(episodes)
        .scalar_subquery()
        .label("superseded_by")
    )
    filters = [lifecycle.visible_clause(store, connection, episodes), document.bool_op("@@")(query)]
    if not _INCLUDE_SUPERSEDED.get():
        filters.append(~superseded)
    return connection.execute(
        select(episodes.c.id, episodes.c.source_id, episodes.c.payload, rank, replacement)
        .where(*filters)
        .order_by(rank.desc(), episodes.c.received_at.desc(), episodes.c.id)
        .limit(limit)
        .execution_options(yield_per=1)
    ).mappings()


def _candidates(store, scope: _Scope, terms: list[str], limit: int) -> list[_Candidate]:
    with store._world_db(scope.world_id, scope.scope_id) as db:
        rows = (
            _rows_postgres(store, db, terms, limit)
            if store.persistence.is_postgres
            else _rows_sqlite(db, terms, limit)
        )
        found = []
        for rank, row in enumerate(rows, start=1):
            try:
                payload = json.loads(row["payload"])
                occurred_at = datetime.fromisoformat(payload["occurred_at"])
                content = payload["content"]
                if not isinstance(content, str):
                    raise TypeError
            except (ValueError, KeyError, TypeError, RecursionError):
                raise Unavailable("A matched source record is unreadable") from None
            coverage = term_coverage(content, terms)
            found.append(
                _Candidate(
                    hit=SourceHit(
                        id=row["id"],
                        source_id=row["source_id"],
                        world_id=scope.world_id,
                        authority_id=store.authority_id,
                        scope_id=UUID(scope.scope_id),
                        occurred_at=occurred_at,
                        world_name=scope.world_name,
                        scope_name=scope.scope_name,
                        snippet=snippet(content, terms),
                        superseded_by=_revision_id(row["superseded_by"]),
                    ),
                    occurred_at=occurred_at,
                    reciprocal_rank=1.0 / (60 + rank),
                    coverage=coverage,
                )
            )
        return found


def _authorize(store, principal, world_ids, scope_id, scopes) -> list[_Scope]:
    pairs = [(world_id, scope_id) for world_id in world_ids]
    pairs.extend((item.world_id, item.scope_id) for item in scopes or [])
    chosen: list[_Scope] = []
    seen: set[tuple[str, str]] = set()
    # These read-only checks need no control write lock. The final check sees
    # revocations committed during ranking, and the authority guard fences erasure.
    with store.persistence.control() as db:
        store._principal(db, principal)
        for world_id, sid in pairs:
            scope = store._scope_authorized(db, principal, world_id, sid)
            world = store._authorized(db, principal, world_id)
            key = (world_id, scope["id"])
            if key in seen:
                continue
            seen.add(key)
            chosen.append(
                _Scope(
                    world_id=world_id,
                    scope_id=scope["id"],
                    world_name=world["name"],
                    scope_name=scope["name"],
                )
            )
    return chosen


def _recheck(store, principal, scopes: list[_Scope]) -> None:
    with store.persistence.control() as db:
        store._principal(db, principal)
        for scope in scopes:
            store._scope_authorized(db, principal, scope.world_id, scope.scope_id)


def search_sources(
    store, principal, world_ids, query: str, limit: int, scope_id, scopes, include_superseded=False
) -> list[SourceHit]:
    """Authorize every selection, then rank only those scopes."""
    with _postgres_recall(store):
        rows, building = _search_sources(
            store,
            principal,
            world_ids,
            lexical_terms(query),
            limit,
            scope_id,
            scopes,
            include_superseded,
        )
        if building:
            raise SourceIndexBuilding("Source index is still building; repeat the search")
        return rows


def source_search_response(store, principal, request: SearchRequest) -> SourceSearchResponse:
    terms = lexical_terms(request.query)
    pairs = [(world, request.scope_id) for world in request.world_ids]
    pairs.extend((item.world_id, item.scope_id) for item in request.scopes)
    with _postgres_recall(store):
        rows, building = _search_sources(
            store,
            principal,
            request.world_ids,
            terms,
            request.limit,
            request.scope_id,
            request.scopes,
            request.include_superseded,
        )
        worlds = [
            store.get_world(principal, world, scope_id=scope)
            for world, scope in dict.fromkeys(pairs)
        ]
        if building:
            return SourceSearchResponse(
                mode="source",
                state="partial",
                results=rows,
                worlds=worlds,
                building_scopes=building,
            )
        return SourceSearchResponse(
            mode="source",
            state="matched" if rows else "no_match" if terms else "no_terms",
            results=rows,
            worlds=worlds,
        )


def _search_sources(
    store,
    principal,
    world_ids,
    terms: list[str],
    limit: int,
    scope_id,
    scopes,
    include_superseded: bool = False,
):
    token = _INCLUDE_SUPERSEDED.set(bool(include_superseded))
    try:
        if not 1 <= limit <= 100:
            raise ValueError("Search limit must be between 1 and 100")
        selected = _authorize(store, principal, world_ids, scope_id, scopes)
        if not terms:
            return [], []
        building: list[ScopeSelection] = []
        if store.persistence.is_postgres:
            fused = _collect(store, selected, terms, limit)
            _recheck(store, principal, selected)
        else:
            budget = _BuildBudget(time.monotonic() + _INDEX_SECONDS, _MAX_BUILD_BATCHES)
            ready: list[_Scope] = []
            for scope in selected:
                try:
                    _ensure_sqlite_index(store, scope, budget)
                except SourceIndexBuilding:
                    building.append(
                        ScopeSelection(world_id=scope.world_id, scope_id=UUID(scope.scope_id))
                    )
                else:
                    ready.append(scope)
            # Partial builds release the writer between batches. Fence lifecycle only
            # across the final read, and check even the scopes still building.
            with store.persistence.operation_guard():
                fused = _collect(store, ready, terms, limit)
                _recheck(store, principal, selected)
            if building and not ready:
                raise SourceIndexBuilding("Source index is still building; repeat the search")
        # Equal per-scope ranks prefer substantive term coverage over recency.
        # Raw BM25 and ts_rank are not merged across journals.
        fused.sort(
            key=lambda item: (
                -item.reciprocal_rank,
                -item.coverage,
                -item.occurred_at.timestamp(),
                item.hit.id,
            )
        )
        return [item.hit for item in fused[:limit]], building
    finally:
        _INCLUDE_SUPERSEDED.reset(token)


def _collect(store, selected: list[_Scope], terms: list[str], limit: int):
    return [
        candidate for scope in selected for candidate in _candidates(store, scope, terms, limit)
    ]


def read_source(store, principal, episode_id: str, scopes: list[ScopeSelection]):
    """Open one episode in the explicitly submitted scopes, or fail generically."""
    guard = (
        _postgres_recall(store)
        if store.persistence.is_postgres
        else store.persistence.operation_guard()
    )
    with guard:
        return _read_source(store, principal, episode_id, scopes)


def _read_source(store, principal, episode_id: str, scopes: list[ScopeSelection]):
    try:
        selected = _authorize(store, principal, [], None, scopes)
    except NotFound:
        raise NotFound("Source not found") from None
    found = []
    for scope in selected:
        with store._world_db(scope.world_id, scope.scope_id) as db:
            table = store._table(db, "episodes")
            row = (
                db.execute(
                    select(table).where(
                        table.c.id == episode_id,
                        lifecycle.visible_clause(store, db, table),
                    )
                )
                .mappings()
                .fetchone()
            )
            if row is None:
                continue
            revisions = store._table(db, "source_revisions")
            link = db.execute(
                select(revisions.c.replacement_id).where(revisions.c.old_episode_id == episode_id)
            ).scalar()
            found.append((scope.world_id, row, _revision_id(link)))
    _recheck(store, principal, selected)
    if len(found) != 1:
        raise NotFound("Source not found")
    world_id, row, superseded_by = found[0]
    opened = store._episode(row, world_id)
    return SourceOpen(**opened.model_dump(), superseded_by=superseded_by)
