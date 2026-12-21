"""Pluggable pub/sub broker for multi-worker room and P2P signaling fanout."""

from __future__ import annotations

from abc import ABC, abstractmethod
import asyncio
from collections import defaultdict
from collections.abc import Awaitable, Callable
from inspect import isawaitable
import json
import logging
from typing import Any
from uuid import uuid4

from .config import realtime_redis_url

ROOM_CHANNEL = "rooms"
P2P_CHANNEL = "p2p"

BrokerHandler = Callable[[dict[str, Any]], Awaitable[None] | None]

_LOGGER = logging.getLogger(__name__)


class RealtimeBroker(ABC):
    """Minimal async pub/sub abstraction for relaying real-time state across workers."""

    is_shared: bool = False

    def __init__(self, *, worker_id: str | None = None):
        self.worker_id: str = worker_id or uuid4().hex
        self._subscribers: dict[str, list[BrokerHandler]] = defaultdict(list)
        self._pending_tasks: set[asyncio.Task[Any]] = set()
        self._loop: asyncio.AbstractEventLoop | None = None

    def subscribe(self, channel: str, handler: BrokerHandler) -> Callable[[], None]:
        """Register a handler for remote events on *channel* and return an unsubscribe callback."""
        handlers = self._subscribers[channel]
        handlers.append(handler)

        def unsubscribe() -> None:
            try:
                handlers.remove(handler)
            except ValueError:
                pass

        return unsubscribe

    @abstractmethod
    async def start(self) -> None:
        """Start any background transport listeners."""

    @abstractmethod
    async def close(self) -> None:
        """Flush pending publishes and release transport resources."""

    @abstractmethod
    async def publish(self, channel: str, event: dict[str, Any]) -> None:
        """Publish an event to peer workers on *channel*."""

    def publish_soon(self, channel: str, event: dict[str, Any]) -> asyncio.Task[Any] | None:
        """Schedule a publish on the active event loop without blocking synchronous callers."""
        if not self.is_shared:
            return None
        try:
            running_loop = asyncio.get_running_loop()
        except RuntimeError:
            running_loop = None

        if running_loop is not None:
            self._loop = running_loop
            task = running_loop.create_task(self._publish_safe(channel, event))
            self._pending_tasks.add(task)
            task.add_done_callback(self._pending_tasks.discard)
            return task

        if self._loop is not None and self._loop.is_running():
            asyncio.run_coroutine_threadsafe(self._publish_safe(channel, event), self._loop)
        return None

    async def flush(self) -> None:
        """Wait for all scheduled background publish tasks to complete."""
        while self._pending_tasks:
            pending = tuple(self._pending_tasks)
            await asyncio.gather(*pending, return_exceptions=True)

    async def _publish_safe(self, channel: str, event: dict[str, Any]) -> None:
        try:
            await self.publish(channel, event)
        except asyncio.CancelledError:
            raise
        except Exception:
            _LOGGER.exception("Failed to publish realtime event on channel %s", channel)

    async def _dispatch(self, channel: str, payload: dict[str, Any]) -> None:
        for handler in tuple(self._subscribers.get(channel, ())):
            try:
                result = handler(payload)
                if isawaitable(result):
                    await result
            except asyncio.CancelledError:
                raise
            except Exception:
                _LOGGER.exception("Realtime broker handler failed on channel %s", channel)


class InMemoryRealtimeBroker(RealtimeBroker):
    """Single-worker default broker with zero external dependencies."""

    is_shared: bool = False

    async def start(self) -> None:
        try:
            self._loop = asyncio.get_running_loop()
        except RuntimeError:
            self._loop = None

    async def close(self) -> None:
        await self.flush()
        self._loop = None

    async def publish(self, channel: str, event: dict[str, Any]) -> None:
        # Single-worker mode delivers everything directly in-process.
        return None


class RedisRealtimeBroker(RealtimeBroker):
    """Redis pub/sub broker that fans out room and P2P signaling events across workers."""

    is_shared: bool = True

    def __init__(
        self,
        *,
        redis_url: str | None = None,
        channel_prefix: str = "inkos:realtime",
        worker_id: str | None = None,
        redis_client: Any = None,
        channels: tuple[str, ...] = (ROOM_CHANNEL, P2P_CHANNEL),
    ):
        super().__init__(worker_id=worker_id)
        self.redis_url = redis_url
        self.channel_prefix = channel_prefix.rstrip(":")
        self._channels = channels
        self._client = redis_client
        self._owns_client = redis_client is None
        self._pubsub: Any = None
        self._listener_task: asyncio.Task[Any] | None = None
        self._started = False

    def _full_channel(self, channel: str) -> str:
        return f"{self.channel_prefix}:{channel}"

    def _logical_channel(self, full_channel: str) -> str:
        prefix = f"{self.channel_prefix}:"
        return full_channel[len(prefix):] if full_channel.startswith(prefix) else full_channel

    def _create_redis_client(self) -> Any:
        if not self.redis_url:
            raise RuntimeError("INKOS_REALTIME_REDIS_URL must be set to start RedisRealtimeBroker")
        try:
            import redis.asyncio as aioredis
        except ImportError as exc:
            raise RuntimeError(
                "INKOS_REALTIME_REDIS_URL is configured, but the optional 'redis' package is not installed. "
                "Install it with: pip install 'redis>=5'"
            ) from exc
        return aioredis.from_url(self.redis_url, decode_responses=True)

    async def start(self) -> None:
        if self._started:
            return
        self._loop = asyncio.get_running_loop()
        if self._client is None:
            self._client = self._create_redis_client()
            self._owns_client = True
        self._pubsub = self._client.pubsub()
        full_channels = [self._full_channel(channel) for channel in self._channels]
        await self._pubsub.subscribe(*full_channels)
        self._started = True
        self._listener_task = asyncio.create_task(self._listen())

    async def close(self) -> None:
        await self.flush()
        self._started = False
        if self._listener_task is not None:
            self._listener_task.cancel()
            try:
                await self._listener_task
            except asyncio.CancelledError:
                pass
            self._listener_task = None
        if self._pubsub is not None:
            try:
                await self._pubsub.unsubscribe()
            except Exception:
                _LOGGER.debug("Ignoring error while unsubscribing realtime pubsub", exc_info=True)
            close_pubsub = getattr(self._pubsub, "aclose", None) or getattr(self._pubsub, "close", None)
            if close_pubsub is not None:
                result = close_pubsub()
                if isawaitable(result):
                    await result
            self._pubsub = None
        if self._owns_client and self._client is not None:
            close_client = getattr(self._client, "aclose", None) or getattr(self._client, "close", None)
            if close_client is not None:
                result = close_client()
                if isawaitable(result):
                    await result
            self._client = None
        self._loop = None

    async def publish(self, channel: str, event: dict[str, Any]) -> None:
        if self._client is None:
            return
        envelope = json.dumps(
            {"origin": self.worker_id, "payload": event},
            separators=(",", ":"),
            ensure_ascii=False,
            allow_nan=False,
        )
        await self._client.publish(self._full_channel(channel), envelope)

    async def _listen(self) -> None:
        assert self._pubsub is not None
        try:
            async for raw in self._pubsub.listen():
                if not isinstance(raw, dict):
                    continue
                if raw.get("type") != "message":
                    continue
                channel = raw.get("channel")
                data = raw.get("data")
                if isinstance(channel, bytes):
                    channel = channel.decode("utf-8", errors="replace")
                if isinstance(data, bytes):
                    data = data.decode("utf-8", errors="replace")
                if not isinstance(channel, str) or not isinstance(data, str):
                    continue
                try:
                    envelope = json.loads(data)
                except ValueError:
                    _LOGGER.warning("Ignoring malformed realtime broker payload on channel %s", channel)
                    continue
                if not isinstance(envelope, dict):
                    continue
                if envelope.get("origin") == self.worker_id:
                    continue
                payload = envelope.get("payload")
                if isinstance(payload, dict):
                    await self._dispatch(self._logical_channel(channel), payload)
        except asyncio.CancelledError:
            raise
        except Exception:
            _LOGGER.exception("Realtime Redis pub/sub listener terminated unexpectedly")


def build_realtime_broker_from_env() -> RealtimeBroker:
    """Create the configured realtime broker (Redis if INKOS_REALTIME_REDIS_URL is set, else in-memory)."""
    url = realtime_redis_url()
    if url:
        return RedisRealtimeBroker(redis_url=url)
    return InMemoryRealtimeBroker()
