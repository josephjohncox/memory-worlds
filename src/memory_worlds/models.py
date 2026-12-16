import unicodedata
from datetime import datetime
from enum import StrEnum
from typing import Annotated, Any, Literal
from uuid import UUID

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, field_validator, model_validator

Identifier = Annotated[str, Field(pattern=r"^[a-zA-Z0-9_-]{1,100}$")]
Alias = Annotated[str, Field(pattern=r"^[a-z][a-z0-9_-]{0,63}$")]
MAX_IMPORT_BYTES = 32 * 1024 * 1024
MAX_IMPORT_EPISODES = 10_000


class Model(BaseModel):
    model_config = ConfigDict(extra="forbid")


class WorldKind(StrEnum):
    PERSONAL = "personal"
    PRIVATE_WORK = "private-work"
    TEAM = "team"
    COMPANY = "company"
    AD_HOC = "ad-hoc"


class Role(StrEnum):
    READER = "reader"
    WRITER = "writer"
    MANAGER = "manager"


class Principal(Model):
    credential_id: str
    user_id: str
    agent_id: str
    admin: bool = False
    restricted: bool = False
    agent_uuid: UUID | None = None
    invocation_id: UUID | None = None
    parent_invocation_id: UUID | None = None


class MembershipUpdate(Model):
    role: Role | None


class UserUpdate(Model):
    enabled: bool = Field(strict=True)


class World(Model):
    id: Identifier
    authority_id: str
    name: str
    alias: Alias | None = None
    kind: WorldKind
    owner_id: str
    created_at: datetime
    generation: str | None = None
    projection_state: Literal["disabled", "ready", "degraded"] = "disabled"
    scope_id: UUID


class CreateWorld(Model):
    name: str = Field(min_length=1, max_length=200)
    alias: Alias | None = None
    kind: WorldKind = WorldKind.PERSONAL
    owner_id: Identifier | None = None


class UpdateAlias(Model):
    alias: Alias | None


class CreateToken(Model):
    user_id: Identifier
    agent_id: Identifier
    grants: dict[Identifier, Role] = Field(default_factory=dict, max_length=100)
    admin: bool = False


class EpisodeFields(Model):
    context_id: UUID | None = None
    source_id: str = Field(min_length=1, max_length=500)
    content: str = Field(min_length=1, max_length=200_000)
    occurred_at: AwareDatetime
    source_type: Literal["text", "chatgpt", "claude", "pi", "publication"] = "text"
    session_id: str | None = Field(default=None, max_length=500)
    source_entry_id: str | None = Field(default=None, max_length=500)
    parent_entry_id: str | None = Field(default=None, max_length=500)
    role: str | None = Field(default=None, max_length=100)
    source_ref: str | None = Field(default=None, max_length=2000)
    metadata: dict[str, Any] = Field(default_factory=dict)
    project: bool = True

    @field_validator("content")
    @classmethod
    def not_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("content cannot be blank")
        return value


class EpisodeInput(EpisodeFields):
    scope_id: UUID | None = None


class ImportBatch(Model):
    episodes: list[EpisodeInput] = Field(min_length=1, max_length=MAX_IMPORT_EPISODES)


class Episode(EpisodeFields):
    """Stored episode. Scope is required; capture input may omit it."""

    scope_id: UUID
    id: str
    world_id: str
    sequence: int
    digest: str
    received_at: datetime
    actor_id: str
    agent_id: str
    agent_uuid: UUID | None = None
    invocation_id: UUID | None = None
    parent_invocation_id: UUID | None = None
    projection_state: Literal["disabled", "pending", "processing", "projected", "unknown"]


class SourceOpen(Episode):
    """Flat opened source. superseded_by is the immediate replacement, if any."""

    superseded_by: str | None = Field(default=None, pattern=r"^[0-9a-f]{32}$")


class Receipt(Model):
    episode: Episode
    replayed: bool = False


class SearchRequest(Model):
    world_ids: list[Identifier] = Field(default_factory=list, max_length=50)
    query: str = Field(min_length=1, max_length=2000)
    limit: int = Field(default=10, ge=1, le=100)
    mode: Literal["source", "graph"] = "graph"
    include_entities: bool = False
    include_superseded: bool = Field(default=False, strict=True)
    scope_id: UUID | None = None
    scopes: list["ScopeSelection"] = Field(default_factory=list, max_length=50)

    @model_validator(mode="after")
    def selected_scope(self):
        if not self.world_ids and not self.scopes:
            raise ValueError("Select at least one world or scope")
        if self.scope_id is not None and self.scopes:
            raise ValueError("Use scope_id or scopes, not both")
        if len(self.world_ids) + len(self.scopes) > 50:
            raise ValueError("Select at most 50 worlds and scopes in total")
        if self.include_superseded and self.mode != "source":
            raise ValueError("include_superseded is valid only for source search")
        return self


class SourceHit(Model):
    """Bounded lexical hit. The original episode stays behind an authorized read."""

    record_type: Literal["source"] = "source"
    id: str = Field(pattern=r"^[0-9a-f]{32}$")
    source_id: str = Field(min_length=1, max_length=500)
    world_id: Identifier
    authority_id: str = Field(pattern=r"^[0-9a-f]{32}$")
    scope_id: UUID
    occurred_at: AwareDatetime
    world_name: str = Field(min_length=1, max_length=200)
    scope_name: str = Field(min_length=1, max_length=200)
    snippet: str = Field(max_length=320)
    superseded_by: str | None = Field(default=None, pattern=r"^[0-9a-f]{32}$")


class SourceSearchResponse(Model):
    mode: Literal["source"]
    state: Literal["matched", "no_match", "no_terms", "partial"]
    results: list[SourceHit]
    worlds: list["World"]
    building_scopes: list["ScopeSelection"] = Field(default_factory=list, max_length=50)


class MeaningRequest(Model):
    """Explicit scopes only. Aliases and keyword fallback are not part of this request."""

    query: str = Field(min_length=1, max_length=1000)
    scopes: list["ScopeSelection"] = Field(min_length=1, max_length=8)

    @field_validator("query")
    @classmethod
    def nonblank_query(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("query must not be blank")
        if any(ord(char) < 32 and char not in "\t\n" or ord(char) == 127 for char in value):
            raise ValueError("query contains an unsupported character")
        if any(0x202A <= ord(char) <= 0x202E or 0x2066 <= ord(char) <= 0x2069 for char in value):
            raise ValueError("query contains an unsupported character")
        return value

    @model_validator(mode="after")
    def distinct_scopes(self):
        keys = [(item.world_id, item.scope_id) for item in self.scopes]
        if len(keys) != len(set(keys)):
            raise ValueError("scopes must be distinct")
        return self


def readable_meaning_quote(value: str) -> bool:
    return (
        1 <= len(value) <= 320
        and any(char.isalnum() for char in value)
        and all(
            char in "\t\n" or unicodedata.category(char) not in {"Cc", "Cf", "Cs"} for char in value
        )
    )


class MeaningResponse(Model):
    """One exact current span, or no support. Never a nearest suggestion."""

    state: Literal["supported", "no_support"]
    hit: SourceHit | None = None

    @model_validator(mode="after")
    def one_current_span(self):
        if (self.state == "supported") != (self.hit is not None):
            raise ValueError("supported meaning returns exactly one hit")
        if self.hit is not None and (
            self.hit.superseded_by is not None or not readable_meaning_quote(self.hit.snippet)
        ):
            raise ValueError("a meaning hit must be one current exact span")
        return self


class GraphSearchResponse(Model):
    mode: Literal["graph"]
    results: list[dict[str, Any]]
    worlds: list["World"]


class Publication(Model):
    context_id: UUID | None = None
    source_id: str = Field(min_length=1, max_length=500)
    content: str = Field(min_length=1, max_length=200_000)
    occurred_at: AwareDatetime
    project: bool = True


class ScopeKind(StrEnum):
    WORLD_SHARED = "world-shared"
    RUN_SHARED = "run-shared"
    AGENT_PERSISTENT = "agent-persistent"
    INVOCATION_PRIVATE = "invocation-private"


class ScopeOperation(StrEnum):
    READ = "read"
    WRITE = "write"
    PUBLISH = "publish"
    DELEGATE = "delegate"
    MANAGE = "manage"


class ScopeSelection(Model):
    world_id: Identifier
    scope_id: UUID


class SourceGetRequest(Model):
    """Open one local episode. Scopes are explicit; this request does not discover them."""

    id: str = Field(pattern=r"^[0-9a-f]{32}$")
    scopes: list[ScopeSelection] = Field(min_length=1, max_length=50)


class SourceSupersede(Model):
    """Canonical episode IDs. The older source stays unchanged; only the link is new."""

    old_id: str = Field(pattern=r"^[0-9a-f]{32}$")
    replacement_id: str = Field(pattern=r"^[0-9a-f]{32}$")

    @model_validator(mode="after")
    def distinct_ids(self):
        if self.old_id == self.replacement_id:
            raise ValueError("A source cannot supersede itself")
        return self


class SourceRevision(Model):
    old_id: str = Field(pattern=r"^[0-9a-f]{32}$")
    replacement_id: str = Field(pattern=r"^[0-9a-f]{32}$")
    actor_id: str = Field(min_length=1, max_length=100)
    superseded_at: AwareDatetime

    @model_validator(mode="after")
    def distinct_ids(self):
        if self.old_id == self.replacement_id:
            raise ValueError("A source cannot supersede itself")
        return self


class SourceSupersedeReceipt(Model):
    """Immutable link. An exact replay returns the original row and replayed=true."""

    revision: SourceRevision
    replayed: bool = False


class ScopeFlow(Model):
    read_scopes: list[ScopeSelection] = Field(default_factory=list, max_length=50)
    write_scope: ScopeSelection


class Scope(Model):
    id: UUID
    world_id: Identifier
    kind: ScopeKind
    name: str
    alias: Alias | None = None
    created_at: AwareDatetime
    creator_credential_id: str | None = None
    coordinator_credential_id: str | None = None
    run_id: UUID | None = None
    agent_id: UUID | None = None
    invocation_id: UUID | None = None
    parent_invocation_id: UUID | None = None
    generation: str | None = None
    projection_state: Literal["disabled", "ready", "degraded"] = "disabled"


class CreateScope(Model):
    kind: ScopeKind
    name: str = Field(min_length=1, max_length=200)
    alias: Alias | None = None
    run_id: UUID | None = None
    agent_id: UUID | None = None
    invocation_id: UUID | None = None


class ScopeGrant(ScopeSelection):
    operations: list[ScopeOperation] = Field(min_length=1, max_length=5)


class UpdateScopeGrant(Model):
    credential_id: str = Field(min_length=1, max_length=100)
    operations: list[ScopeOperation] = Field(default_factory=list, max_length=5)


class BindContext(Model):
    read_scopes: list[ScopeSelection] = Field(default_factory=list, max_length=50)
    write_scope: ScopeSelection | None = None
    agent_id: UUID | None = None
    run_id: UUID | None = None


class AgentContext(BindContext):
    id: UUID
    credential_id: str
    invocation_id: UUID
    parent_invocation_id: UUID | None = None
    created_at: AwareDatetime


class DelegateCredential(Model):
    grants: list[ScopeGrant] = Field(default_factory=list, max_length=50)
    private_world_id: Identifier | None = None
    agent_id: UUID | None = None
    run_id: UUID | None = None
    expires_at: AwareDatetime | None = None
    allow_delegation: bool = False
    parent_context_id: UUID | None = None
    coordinator_read: bool = False


class ScopedPublication(Publication):
    source_scope: ScopeSelection | None = None
    source_episode_id: str | None = Field(default=None, max_length=100)


SearchRequest.model_rebuild()
