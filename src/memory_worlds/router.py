"""Federated recall and explicit, durable publication across memory authorities."""

import asyncio
import hashlib
import json
from uuid import UUID

import httpx
from pydantic import ValidationError

from .errors import Forbidden, MemoryError, NotFound, Unavailable
from .models import EpisodeInput, Principal, Receipt, SourceHit, World, WorldKind
from .mounts import MountConfig, MountRole, MountView
from .outbox import PublicationOutbox, RoutedPublication, RouterSearch
from .persistence import LeaseLost
from .scopes import world_shared_scope_id
from .source_index import lexical_terms


class RemoteFailure(Exception):
    def __init__(self, code: str, retryable: bool = False):
        self.code, self.retryable = code, retryable


class WorldRouter:
    def __init__(self, store, config: MountConfig, *, transport=None, timeout: float = 10):
        self.store = store
        self.mounts = {mount.id: mount for mount in config.validated().mounts}
        self.outbox = PublicationOutbox(
            store.data_dir, store.authority_id, persistence=store.persistence
        )
        self.transport, self.timeout = transport, timeout
        self._worker_lock = asyncio.Lock()

    def mount(self, principal: Principal, mount_id: str, publish: bool = False):
        self.store.validate_principal(principal)
        mount = self.mounts.get(mount_id)
        if mount is None:
            raise NotFound("mount not found")
        mount.authorize(principal, publish)
        return mount

    def list_mounts(self, principal: Principal) -> list[MountView]:
        self.store.validate_principal(principal)
        return [
            MountView(
                id=m.id,
                name=m.name,
                url=m.url,
                authority_id=m.authority_id,
                world_ids=m.world_ids,
                can_publish=m.publish and m.role(principal) == MountRole.PUBLISHER,
            )
            for m in self.mounts.values()
            if m.role(principal) is not None
        ]

    def client(self, mount):
        return httpx.AsyncClient(
            base_url=mount.url,
            headers={"Authorization": "Bearer " + mount.token()},
            timeout=self.timeout,
            follow_redirects=False,
            trust_env=False,
            transport=self.transport,
        )

    @staticmethod
    async def request(client, method, path, **kwargs):
        async with client.stream(method, path, **kwargs) as response:
            if not response.is_success:
                status = response.status_code
                raise RemoteFailure(f"remote_http_{status}", status in {408, 429} or status >= 500)
            content = bytearray()
            async for chunk in response.aiter_bytes():
                if len(content) + len(chunk) > 4_194_304:
                    raise RemoteFailure("remote_response_too_large")
                content.extend(chunk)
        try:
            return json.loads(content)
        except (ValueError, RecursionError) as error:
            # A bounded byte count does not bound a JSON parser's nesting depth.
            # Malformed upstream data must not terminate the durable outbox worker.
            raise RemoteFailure("remote_protocol_error") from error

    async def worlds(self, client, mount, world_ids) -> dict[str, World]:
        data = await self.request(client, "GET", "/v1/worlds")
        if not isinstance(data, list):
            raise RemoteFailure("remote_protocol_error")
        parsed = [World.model_validate(item) for item in data]
        worlds = {world.id: world for world in parsed}
        if len(worlds) != len(parsed):
            raise RemoteFailure("remote_protocol_error")
        if any(wid not in worlds for wid in world_ids):
            raise RemoteFailure("remote_world_access_denied")
        if any(worlds[wid].authority_id != mount.authority_id for wid in world_ids):
            raise RemoteFailure("remote_authority_mismatch")
        if any(
            worlds[wid].kind in {WorldKind.PERSONAL, WorldKind.PRIVATE_WORK} for wid in world_ids
        ):
            raise RemoteFailure("remote_world_is_private")
        if any(
            str(worlds[wid].scope_id) != world_shared_scope_id(mount.authority_id, wid)
            for wid in world_ids
        ):
            raise RemoteFailure("remote_scope_mismatch")
        return {wid: worlds[wid] for wid in world_ids}

    async def search(self, principal: Principal, request: RouterSearch):
        # Resolve/authorize every mount before sending any remote request.
        selected = [self.mount(principal, mid) for mid in dict.fromkeys(request.mount_ids)]
        source_mode = request.mode == "source"
        if source_mode and not lexical_terms(request.query):
            return {"results": [], "failures": [], "complete": True, "state": "no_terms"}
        semaphore = asyncio.Semaphore(4)

        async def query(mount):
            try:
                async with semaphore, self.client(mount) as client:
                    await self.worlds(client, mount, mount.world_ids)
                    self.mount(principal, mount.id)
                    body = await self.request(
                        client,
                        "POST",
                        "/v1/search",
                        json={
                            "world_ids": mount.world_ids,
                            "query": request.query,
                            "mode": request.mode,
                            "limit": request.limit,
                        },
                    )
                self.mount(principal, mount.id)
                if (
                    not isinstance(body, dict)
                    or body.get("mode") != request.mode
                    or not isinstance(body.get("results"), list)
                ):
                    raise RemoteFailure("remote_protocol_error")
                state = body.get("state")
                if source_mode and state not in ("matched", "no_match", "no_terms", "partial"):
                    raise RemoteFailure("remote_protocol_error")
                if source_mode and state in ("no_match", "no_terms") and body["results"]:
                    raise RemoteFailure("remote_protocol_error")
                results = []
                for raw in body["results"][: request.limit]:
                    if request.mode == "source":
                        hit = SourceHit.model_validate(raw)
                        if hit.authority_id != mount.authority_id:
                            raise RemoteFailure("remote_authority_mismatch")
                        row = hit.model_dump(mode="json")
                    else:
                        if not isinstance(raw, dict) or not isinstance(raw.get("fact"), str):
                            raise RemoteFailure("remote_protocol_error")
                        row = dict(raw)
                        if row.get("authority_id") != mount.authority_id:
                            raise RemoteFailure("remote_authority_mismatch")
                    if row.get("world_id") not in mount.world_ids:
                        raise RemoteFailure("remote_scope_mismatch")
                    if row.get("scope_id") != world_shared_scope_id(
                        mount.authority_id, row["world_id"]
                    ):
                        raise RemoteFailure("remote_scope_mismatch")
                    row.update(mount_id=mount.id, authority_id=mount.authority_id)
                    results.append(row)
                if source_mode and state == "partial":
                    return results, {"mount_id": mount.id, "error": "remote_index_building"}
                return results, None
            except RemoteFailure as error:
                return [], {"mount_id": mount.id, "error": error.code}
            except (httpx.HTTPError, OSError):
                return [], {"mount_id": mount.id, "error": "remote_unavailable"}
            except (ValueError, ValidationError, TypeError, KeyError, MemoryError):
                return [], {"mount_id": mount.id, "error": "remote_protocol_error"}

        replies = await asyncio.gather(*(query(mount) for mount in selected))
        results = [result for rows, _ in replies for result in rows]
        failures = [error for _, error in replies if error is not None]
        response = {
            "results": results[: request.limit],
            "failures": failures,
            "complete": not failures,
        }
        if source_mode:
            if failures:
                partial = len(failures) < len(selected) or any(
                    row["error"] == "remote_index_building" for row in failures
                )
                response["state"] = "partial" if partial else "unavailable"
            else:
                response["state"] = "matched" if results else "no_match"
        return response

    def publish(self, principal: Principal, request: RoutedPublication):
        mount = self.mount(principal, request.destination_mount_id, publish=True)
        if request.world_id not in mount.world_ids:
            raise Forbidden("publication destination is outside the mounted worlds")
        return self.outbox.enqueue(principal, mount, request)

    async def _deliver_owned(self, row, assert_live):
        delivery_id = row["id"]
        lease = self.outbox.lease(row)
        try:
            assert_live()
            principal = Principal.model_validate_json(row["principal"])
            mount = self.mount(principal, row["mount_id"], publish=True)
            if (
                mount.url != row["endpoint"]
                or mount.authority_id != row["authority_id"]
                or row["world_id"] not in mount.world_ids
            ):
                raise RemoteFailure("destination_changed")
            async with self.client(mount) as client:
                await self.worlds(client, mount, [row["world_id"]])
                # Metadata IO may take time. Revocation before dispatch stops this POST.
                self.mount(principal, mount.id, publish=True)
                assert_live()
                payload = json.loads(row["payload"])
                data = await self.request(
                    client, "POST", f"/v1/worlds/{row['world_id']}/publications", json=payload
                )
                receipt = Receipt.model_validate(data)
                expected = EpisodeInput(
                    **payload,
                    source_type="publication",
                    scope_id=UUID(world_shared_scope_id(mount.authority_id, row["world_id"])),
                )
                actual = EpisodeInput.model_validate(
                    receipt.episode.model_dump(include=set(EpisodeInput.model_fields))
                )
                canonical_payload = expected.model_dump(mode="json")
                canonical = json.dumps(
                    canonical_payload,
                    sort_keys=True,
                    separators=(",", ":"),
                    allow_nan=False,
                )
                if (
                    receipt.episode.world_id != row["world_id"]
                    or actual != expected
                    or receipt.episode.digest != hashlib.sha256(canonical.encode()).hexdigest()
                ):
                    raise RemoteFailure("remote_receipt_mismatch")
            self.outbox.finish(delivery_id, "delivered", episode_id=receipt.episode.id, lease=lease)
        except LeaseLost:
            return
        except RemoteFailure as error:
            self.outbox.finish(
                delivery_id, "pending" if error.retryable else "blocked", error.code, lease=lease
            )
        except (httpx.HTTPError, OSError):
            self.outbox.finish(delivery_id, "pending", "remote_unavailable", lease=lease)
        except (ValueError, ValidationError, TypeError, KeyError):
            self.outbox.finish(delivery_id, "blocked", "remote_protocol_error", lease=lease)
        except MemoryError:
            self.outbox.finish(
                delivery_id, "blocked", "local_authorization_or_configuration_changed", lease=lease
            )

    async def _deliver(self, row):
        lease = self.outbox.lease(row)
        try:
            with self.store.persistence.operation_guard():
                async with self.store.persistence.maintain_lease(lease) as assert_live:
                    await self._deliver_owned(row, assert_live)
        except LeaseLost:
            # An exact immutable envelope may be retried by the current owner.
            # The previous owner cannot replace that worker's receipt.
            return
        finally:
            self.store.persistence.release_lease(lease)

    async def run_once(self):
        with self.store.persistence.operation_guard():
            async with self._worker_lock:
                jobs = []
                for _ in range(4):
                    row = self.outbox.claim()
                    if row is None:
                        break
                    jobs.append(row)
                semaphore = asyncio.Semaphore(4)

                async def deliver(row):
                    async with semaphore:
                        await self._deliver(row)

                await asyncio.gather(*(deliver(row) for row in jobs))
                return len(jobs)

    async def run(self):
        while True:
            try:
                await self.run_once()
            except Unavailable:
                pass
            await asyncio.sleep(1)

    def deliveries(self, principal):
        self.store.validate_principal(principal)
        if principal.restricted:
            raise Forbidden("Delegated scope credentials cannot inspect federation deliveries")
        return self.outbox.list(principal)

    def retry(self, principal, delivery_id):
        self.store.validate_principal(principal)
        if principal.restricted:
            raise Forbidden("Delegated scope credentials cannot retry federation deliveries")
        row = self.outbox.owned(principal, delivery_id)
        mount = self.mount(principal, row["mount_id"], publish=True)
        if (
            mount.url != row["endpoint"]
            or mount.authority_id != row["authority_id"]
            or row["world_id"] not in mount.world_ids
        ):
            raise Forbidden("publication destination has changed")
        return self.outbox.retry(principal, delivery_id)
