import asyncio
import re
import time
from contextlib import asynccontextmanager, nullcontext
from pathlib import Path
from typing import Annotated
from uuid import UUID

from fastapi import Depends, FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response, StreamingResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError

from . import __version__
from .auth import AuthConfig, OIDCAuthenticator
from .curation import CurationRequest, CurationResult, CurationService
from .errors import (
    MemoryError,
    SourceIndexBuilding,
    SourceRecallBusy,
    SourceRecallTimeout,
    Unauthorized,
    Unavailable,
)
from .identity_names import (
    CreateIdentity,
    IdentityKind,
    IdentityRegistry,
    NamedIdentity,
    UpdateIdentity,
)
from .lifecycle import EpisodeLifecycle, LifecycleRequest, RetentionEngine, RetentionRequest
from .locking import DaemonLock
from .metrics import Metrics
from .models import (
    MAX_IMPORT_BYTES,
    AgentContext,
    BindContext,
    CreateScope,
    CreateToken,
    CreateWorld,
    DelegateCredential,
    Episode,
    EpisodeInput,
    GraphSearchResponse,
    ImportBatch,
    MeaningRequest,
    MeaningResponse,
    MembershipUpdate,
    Principal,
    Publication,
    Receipt,
    Scope,
    ScopedPublication,
    ScopeFlow,
    SearchRequest,
    SourceGetRequest,
    SourceOpen,
    SourceSearchResponse,
    SourceSupersede,
    SourceSupersedeReceipt,
    UpdateAlias,
    UpdateScopeGrant,
    UserUpdate,
    World,
)
from .mounts import MountConfig, MountView
from .operations import BackupRequest, BackupService
from .outbox import Delivery, RoutedPublication, RouterSearch
from .router import WorldRouter
from .semantic import SemanticDisconnected, SemanticSearch
from .source_index import source_search_response
from .store import MemoryStore

bearer = HTTPBearer(auto_error=False)
_IMPORT_ROUTE = re.compile(
    r"/v1/worlds/[a-zA-Z0-9_-]{1,100}/scopes/"
    r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-"
    r"[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/imports"
)


def create_app(
    data_dir: Path,
    graph=None,
    *,
    router=None,
    auth=None,
    mount_config=None,
    store=None,
    backups=None,
    curation: CurationService | None = None,
    semantic: SemanticSearch | None = None,
) -> FastAPI:
    store = store or MemoryStore.from_env(data_dir)
    curation = CurationService.from_env() if curation is None else curation
    semantic = SemanticSearch.from_env() if semantic is None else semantic
    identities = IdentityRegistry(store)
    lifecycle, retention = EpisodeLifecycle(store), RetentionEngine(store)
    backups = backups or BackupService.from_env(store)
    metrics = Metrics()
    if auth is None:
        config = AuthConfig.from_env()
        auth = OIDCAuthenticator(store, config) if config else None
    router = router or WorldRouter(store, mount_config or MountConfig.from_env())

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        with nullcontext() if store.persistence.is_postgres else DaemonLock(data_dir):
            store.reconcile_oidc_issuer(auth.config.issuer if auth is not None else None)
            if auth is not None:
                auth.reconcile()
            tasks = []
            if graph is not None:
                tasks.append(asyncio.create_task(graph.run(), name="graph-projection"))
            if router.mounts:
                tasks.append(asyncio.create_task(router.run(), name="publication-outbox"))
            app.state.workers = tasks
            app.state.started = True
            try:
                yield
            finally:
                app.state.started = False
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
                if graph is not None:
                    await graph.close()

    app = FastAPI(title="Memory Worlds", version=__version__, lifespan=lifespan)
    app.state.store = store
    app.state.router = router
    app.state.started = False
    app.state.workers = []

    @app.middleware("http")
    async def measured_request(request: Request, call_next):
        started, status = time.perf_counter(), 500
        try:
            response = await call_next(request)
            status = response.status_code
            return response
        finally:
            metrics.observe(request.method, status, time.perf_counter() - started)

    @app.middleware("http")
    async def bounded_body(request: Request, call_next):
        chunks = []
        size = 0
        maximum = (
            MAX_IMPORT_BYTES
            if request.method == "POST" and _IMPORT_ROUTE.fullmatch(request.scope["path"])
            else 1_048_576
        )
        async for chunk in request.stream():
            size += len(chunk)
            if size > maximum:
                return JSONResponse(status_code=413, content={"error": "request_too_large"})
            chunks.append(chunk)
        request._body = b"".join(chunks)
        return await call_next(request)

    @app.exception_handler(MemoryError)
    async def memory_error(_request: Request, exc: MemoryError):
        headers = {"WWW-Authenticate": "Bearer"} if exc.status == 401 else {}
        if isinstance(exc, (SourceIndexBuilding, SourceRecallBusy, SourceRecallTimeout)):
            headers["X-Memory-Worlds-Recall"] = exc.code
            headers["Retry-After"] = "0" if isinstance(exc, SourceIndexBuilding) else "1"
        return JSONResponse(
            status_code=exc.status,
            content={"error": exc.code, "detail": str(exc)},
            headers=headers,
        )

    @app.exception_handler(RequestValidationError)
    async def validation_error(_request: Request, exc: RequestValidationError):
        # Avoid echoing transcripts or credentials in error bodies and logs.
        return JSONResponse(
            status_code=422,
            content={
                "error": "validation_error",
                "detail": [{"loc": e["loc"], "msg": e["msg"]} for e in exc.errors()],
            },
        )

    def principal(
        credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
    ) -> Principal:
        if credentials is None or credentials.scheme.lower() != "bearer":
            raise Unauthorized("a bearer credential is required")
        token = credentials.credentials
        if token.startswith("mw_"):
            return store.validate_principal(store.authenticate(token))
        if auth is not None:
            return auth.authenticate(token)
        raise Unauthorized("credential is invalid or revoked")

    authenticated = Depends(principal)

    def is_ready():
        if not app.state.started or any(task.done() for task in app.state.workers):
            return False
        try:
            with store._control() as db:
                return db.execute(select(1)).scalar_one() == 1
        except (MemoryError, SQLAlchemyError, OSError):
            return False

    @app.get("/metrics", include_in_schema=False)
    def prometheus(user: Principal = authenticated):
        with store._control() as db:
            store._admin(db, user)
        ready = is_ready()
        body = metrics.render(store, ready=ready, workers=len(app.state.workers))
        return Response(body, media_type="text/plain; version=0.0.4; charset=utf-8")

    @app.get("/v1/authority/backups")
    def authority_backups(user: Principal = authenticated):
        return backups.list(user)

    @app.post("/v1/authority/backups", status_code=201)
    def create_authority_backup(body: BackupRequest, user: Principal = authenticated):
        return backups.create(user, body)

    @app.get("/v1/authority/backups/{artifact_id}")
    def download_authority_backup(artifact_id: UUID, user: Principal = authenticated):
        source, size = backups.open(user, artifact_id)

        def chunks():
            with source:
                while chunk := source.read(65536):
                    yield chunk

        return StreamingResponse(
            chunks(),
            media_type="application/octet-stream",
            headers={
                "Content-Length": str(size),
                "Content-Disposition": f'attachment; filename="{artifact_id}.mwauthority"',
                "Cache-Control": "no-store",
            },
        )

    @app.post("/v1/worlds/{world_id}/scopes/{scope_id}/lifecycle/preview")
    def preview_lifecycle(
        world_id: str, scope_id: UUID, body: LifecycleRequest, user: Principal = authenticated
    ):
        return lifecycle.preview(user, world_id, scope_id, body)

    @app.post("/v1/worlds/{world_id}/scopes/{scope_id}/lifecycle")
    def apply_lifecycle(
        world_id: str, scope_id: UUID, body: LifecycleRequest, user: Principal = authenticated
    ):
        return lifecycle.apply(user, world_id, scope_id, body)

    @app.get("/v1/worlds/{world_id}/scopes/{scope_id}/lifecycle/{operation_id}")
    def lifecycle_receipt(
        world_id: str, scope_id: UUID, operation_id: UUID, user: Principal = authenticated
    ):
        return lifecycle.receipt(user, world_id, scope_id, operation_id)

    @app.post(
        "/v1/worlds/{world_id}/scopes/{scope_id}/sources/supersede",
        response_model=SourceSupersedeReceipt,
        summary="Supersede one private source with another",
        description=(
            "Creates an immutable source_revisions link. Episode text, graph "
            "extraction, and publication are unchanged. Ordinary keyword search "
            "omits the older episode; include_superseded reports its immediate "
            "replacement. Erasing the replacement does not restore the older "
            "episode to ordinary search. Erased or retracted episodes never "
            "appear or open. Historical graph relationships are not revised."
        ),
    )
    def supersede_source(
        world_id: str, scope_id: UUID, body: SourceSupersede, user: Principal = authenticated
    ):
        return store.supersede_source(user, world_id, scope_id, body)

    @app.post("/v1/retention/preview")
    def preview_retention(body: RetentionRequest, user: Principal = authenticated):
        return retention.preview(user, body)

    @app.post("/v1/retention")
    def apply_retention(body: RetentionRequest, user: Principal = authenticated):
        return retention.apply(user, body)

    @app.get("/v1/retention/{operation_id}")
    def retention_receipt(operation_id: UUID, user: Principal = authenticated):
        return retention.receipt(user, operation_id)

    @app.get("/healthz")
    def health():
        return {"status": "ok"}

    @app.get("/readyz")
    def ready():
        if not is_ready():
            raise Unavailable("service workers are not ready")
        return {"status": "ready"}

    @app.get("/v1/me")
    def me(user: Principal = authenticated):
        return {
            **user.model_dump(mode="json"),
            "authority_id": store.authority_id,
            "worlds": store.list_worlds(user),
        }

    @app.get("/v1/worlds", response_model=list[World])
    def worlds(user: Principal = authenticated):
        return store.list_worlds(user)

    @app.get("/v1/identities/{kind}", response_model=list[NamedIdentity])
    def named_identities(kind: IdentityKind, user: Principal = authenticated):
        return identities.list(user, kind)

    @app.post("/v1/identities/{kind}", response_model=NamedIdentity, status_code=201)
    def register_identity(
        kind: IdentityKind, body: CreateIdentity, user: Principal = authenticated
    ):
        return identities.create(user, kind, body)

    @app.get("/v1/identities/{kind}/resolve", response_model=NamedIdentity)
    def resolve_named_identity(kind: IdentityKind, reference: str, user: Principal = authenticated):
        return identities.resolve(user, kind, reference)

    @app.get("/v1/identities/{kind}/{identity_id}", response_model=NamedIdentity)
    def named_identity(kind: IdentityKind, identity_id: UUID, user: Principal = authenticated):
        return identities.get(user, kind, identity_id)

    @app.patch("/v1/identities/{kind}/{identity_id}", response_model=NamedIdentity)
    def rename_identity(
        kind: IdentityKind, identity_id: UUID, body: UpdateIdentity, user: Principal = authenticated
    ):
        return identities.update(user, kind, identity_id, body)

    @app.post("/v1/worlds", response_model=World, status_code=201)
    def create_world(body: CreateWorld, user: Principal = authenticated):
        return store.create_world(user, body)

    @app.put("/v1/worlds/{world_id}/alias", response_model=World)
    def world_alias(world_id: str, body: UpdateAlias, user: Principal = authenticated):
        return store.set_world_alias(user, world_id, body)

    @app.post("/v1/credentials", status_code=201)
    def credentials(body: CreateToken, user: Principal = authenticated):
        token = store.issue_token(user, body)
        return {"token": token, "credential_id": store.authenticate(token).credential_id}

    @app.delete("/v1/credentials/{credential_id}", status_code=204)
    def revoke(credential_id: str, user: Principal = authenticated):
        store.revoke_token(user, credential_id)

    @app.post("/v1/credentials/delegate", status_code=201)
    def delegate(body: DelegateCredential, user: Principal = authenticated):
        return store.delegate_credential(user, body)

    @app.post("/v1/contexts", response_model=AgentContext, status_code=201)
    def bind_context(body: BindContext, user: Principal = authenticated):
        return store.bind_context(user, body)

    @app.get("/v1/contexts/{context_id}", response_model=AgentContext)
    def context(context_id: UUID, user: Principal = authenticated):
        return store.get_context(user, context_id)

    @app.post("/v1/contexts/{context_id}/curation", response_model=CurationResult)
    async def curate_context(
        context_id: UUID, body: CurationRequest, user: Principal = authenticated
    ):
        return await curation.suggest(store, user, context_id, body)

    @app.get("/v1/worlds/{world_id}/scopes", response_model=list[Scope])
    def scopes(world_id: str, user: Principal = authenticated):
        return store.list_scopes(user, world_id)

    @app.post("/v1/scopes/flow")
    def scope_flow(body: ScopeFlow, user: Principal = authenticated):
        return {"allowed": store.scope_flow(user, body)}

    @app.post("/v1/worlds/{world_id}/scopes", response_model=Scope, status_code=201)
    def create_scope(world_id: str, body: CreateScope, user: Principal = authenticated):
        return store.create_scope(user, world_id, body)

    @app.get("/v1/worlds/{world_id}/scopes/{scope_id}", response_model=Scope)
    def scope(world_id: str, scope_id: UUID, user: Principal = authenticated):
        return store.get_scope(user, world_id, scope_id)

    @app.put("/v1/worlds/{world_id}/scopes/{scope_id}/alias", response_model=Scope)
    def scope_alias(
        world_id: str, scope_id: UUID, body: UpdateAlias, user: Principal = authenticated
    ):
        return store.set_scope_alias(user, world_id, scope_id, body)

    @app.put("/v1/worlds/{world_id}/scopes/{scope_id}/grants", status_code=204)
    def scope_grant(
        world_id: str, scope_id: UUID, body: UpdateScopeGrant, user: Principal = authenticated
    ):
        store.set_scope_grant(user, world_id, scope_id, body)

    @app.post("/v1/worlds/{world_id}/scopes/{scope_id}/episodes", response_model=Receipt)
    def scoped_capture(
        world_id: str, scope_id: UUID, body: EpisodeInput, user: Principal = authenticated
    ):
        if body.scope_id not in {None, scope_id}:
            from .errors import Forbidden

            raise Forbidden("Episode scope does not match its route")
        return store.capture(user, world_id, body.model_copy(update={"scope_id": scope_id}))

    @app.post("/v1/worlds/{world_id}/scopes/{scope_id}/imports", response_model=dict[str, int])
    def scoped_import(
        world_id: str, scope_id: UUID, body: ImportBatch, user: Principal = authenticated
    ):
        return store.import_episodes(user, world_id, scope_id, body.episodes)

    @app.get("/v1/worlds/{world_id}/scopes/{scope_id}/episodes", response_model=list[Episode])
    def scoped_episodes(
        world_id: str, scope_id: UUID, user: Principal = authenticated, limit: int = 100
    ):
        return store.list_episodes(user, world_id, scope_id=scope_id, limit=limit)

    @app.get(
        "/v1/worlds/{world_id}/scopes/{scope_id}/episodes/{episode_id}", response_model=Episode
    )
    def scoped_episode(
        world_id: str, scope_id: UUID, episode_id: str, user: Principal = authenticated
    ):
        return store.get_episode(user, world_id, episode_id, scope_id=scope_id)

    @app.post("/v1/worlds/{world_id}/scopes/{scope_id}/publications", response_model=Receipt)
    def scoped_publication(
        world_id: str, scope_id: UUID, body: ScopedPublication, user: Principal = authenticated
    ):
        return store.publish_scope(user, world_id, scope_id, body)

    @app.get("/v1/worlds/{world_id}/scopes/{scope_id}/snapshot")
    def scoped_snapshot(world_id: str, scope_id: UUID, user: Principal = authenticated):
        return store.snapshot(user, world_id, scope_id=scope_id)

    @app.get("/v1/worlds/{world_id}/scopes/{scope_id}/status")
    def scoped_status(world_id: str, scope_id: UUID, user: Principal = authenticated):
        return status(world_id, user, scope_id)

    @app.get("/v1/users")
    def users(user: Principal = authenticated):
        return store.list_users(user)

    @app.patch("/v1/users/{user_id}", status_code=204)
    def update_user(user_id: str, body: UserUpdate, user: Principal = authenticated):
        store.set_user_enabled(user, user_id, body.enabled)

    @app.get("/v1/worlds/{world_id}/memberships")
    def memberships(world_id: str, user: Principal = authenticated):
        return store.list_memberships(user, world_id)

    @app.put("/v1/worlds/{world_id}/memberships/{user_id}", status_code=204)
    def update_membership(
        world_id: str, user_id: str, body: MembershipUpdate, user: Principal = authenticated
    ):
        store.set_membership(user, world_id, user_id, body.role)

    @app.post("/v1/worlds/{world_id}/episodes", response_model=Receipt)
    def capture(world_id: str, body: EpisodeInput, user: Principal = authenticated):
        return store.capture(user, world_id, body)

    @app.get("/v1/worlds/{world_id}/episodes/{episode_id}", response_model=Episode)
    def episode(
        world_id: str,
        episode_id: str,
        user: Principal = authenticated,
        scope_id: UUID | None = None,
    ):
        return store.get_episode(user, world_id, episode_id, scope_id=scope_id)

    @app.get("/v1/worlds/{world_id}/episodes", response_model=list[Episode])
    def episodes(
        world_id: str,
        user: Principal = authenticated,
        scope_id: UUID | None = None,
        limit: int = 100,
    ):
        return store.list_episodes(user, world_id, scope_id=scope_id, limit=limit)

    @app.post("/v1/worlds/{world_id}/publications", response_model=Receipt)
    def publish(world_id: str, body: Publication, user: Principal = authenticated):
        # Intentionally narrow input: publication never dereferences private evidence.
        data = EpisodeInput(**body.model_dump(), source_type="publication")
        return store.capture(user, world_id, data, shared=True)

    @app.get("/v1/worlds/{world_id}/status")
    def status(world_id: str, user: Principal = authenticated, scope_id: UUID | None = None):
        world = store.get_world(user, world_id, scope_id=scope_id)
        episodes = store.list_episodes(user, world_id, scope_id=scope_id)
        counts: dict[str, int] = {}
        for item in episodes:
            counts[item.projection_state] = counts.get(item.projection_state, 0) + 1
        result = {"world": world, "episodes": len(episodes), "projection": counts}
        if scope_id is not None:
            result["scope"] = store.get_scope(user, world_id, scope_id)
        return result

    @app.post("/v1/search", response_model=SourceSearchResponse | GraphSearchResponse)
    async def search(body: SearchRequest, user: Principal = authenticated):
        # Authorize the entire selection before any backend is queried.
        selections = [(wid, body.scope_id) for wid in body.world_ids]
        selections.extend((s.world_id, s.scope_id) for s in body.scopes)

        if body.mode == "source":
            return await asyncio.to_thread(source_search_response, store, user, body)
        selected = [
            store.get_world(user, wid, scope_id=sid) for wid, sid in dict.fromkeys(selections)
        ]
        if graph is None:
            raise Unavailable("graph processing is not configured; source search is available")
        kwargs = {"include_entities": True} if body.include_entities else {}
        results = await graph.search(selected, body.query, body.limit, **kwargs)
        return {"mode": "graph", "results": results, "worlds": selected}

    @app.post("/v1/sources/get", response_model=SourceOpen)
    def source_get(body: SourceGetRequest, user: Principal = authenticated):
        return store.get_source(user, body.id, body.scopes)

    @app.post(
        "/v1/sources/meaning",
        response_model=MeaningResponse,
        summary="Find one exact span in selected local short notes",
        description=(
            "Optional read-only local meaning check. It is disabled unless both "
            "semantic model names are configured. The body selects 1 to 8 explicit "
            "scopes and does not accept aliases. A loopback client of a SQLite "
            "authority receives either one verified current span or no_support. "
            "There is no keyword fallback, remote mount, PostgreSQL read, vector "
            "cache, or retained query."
        ),
    )
    async def meaning(body: MeaningRequest, request: Request, user: Principal = authenticated):
        peer = request.client.host if request.client is not None else None

        async def wait_for_disconnect() -> None:
            # FastAPI has parsed the body. No other consumer is reading receive.
            while (await request.receive())["type"] != "http.disconnect":
                pass

        try:
            return await semantic.answer(
                store, user, body, peer=peer, wait_for_disconnect=wait_for_disconnect
            )
        except SemanticDisconnected:
            return Response(status_code=499)

    @app.get("/v1/mounts", response_model=list[MountView])
    def mounts(user: Principal = authenticated):
        return router.list_mounts(user)

    @app.post("/v1/router/search")
    async def routed_search(body: RouterSearch, user: Principal = authenticated):
        return await router.search(user, body)

    @app.post("/v1/router/publications", response_model=Delivery, status_code=202)
    def routed_publication(body: RoutedPublication, user: Principal = authenticated):
        return router.publish(user, body)

    @app.get("/v1/router/deliveries", response_model=list[Delivery])
    def deliveries(user: Principal = authenticated):
        return router.deliveries(user)

    @app.post("/v1/router/deliveries/{delivery_id}/retry", response_model=Delivery)
    def retry_delivery(delivery_id: str, user: Principal = authenticated):
        return router.retry(user, delivery_id)

    return app
