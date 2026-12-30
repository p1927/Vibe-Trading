"""Async message queue for decoupled channel-agent communication."""

import asyncio
import json
import logging
from pathlib import Path

from src.channels.bus.events import InboundMessage, OutboundMessage
from src.core.atomic_write import write_json_atomic

logger = logging.getLogger(__name__)

# The platform's id for one message or button press, most specific first. An adapter whose id
# has none of these names sets ``dedupe_id``.
_INBOUND_ID_KEYS = ("dedupe_id", "callback_query_id", "interaction_id", "event_id", "message_id")
# ponytail: newest N ids, rewritten whole on each message; a platform replaying more than N
# messages at once would get the oldest through, then move to an append-only log.
_MAX_SEEN_INBOUND = 10000  # a message can take two: its adapter's claim and the publish


class MessageBus:
    """Async message bus that decouples chat channels from the agent core.

    Channels push messages to the inbound queue, and the agent processes
    them and pushes responses to the outbound queue.
    """

    def __init__(self, seen_path: Path | None = None) -> None:
        """Create the bus.

        Args:
            seen_path: Where delivered inbound ids are kept, so a platform replaying after a
                restart is still recognised. ``None`` keeps them in memory only.
        """
        self.inbound: asyncio.Queue[InboundMessage] = asyncio.Queue()
        self.outbound: asyncio.Queue[OutboundMessage] = asyncio.Queue()
        self._seen_path = seen_path
        self._seen: dict[str, None] = dict.fromkeys(self._load_seen())

    async def publish_inbound(self, msg: InboundMessage) -> None:
        """Publish a message from a channel to the agent, once per platform id.

        The agent can place orders, so a webhook retry, reconnect backfill or restart replay
        must not run a message again. A message with no platform id is always delivered, and
        nothing is compared by content or time.
        """
        if self._is_redelivery(msg):
            logger.info("Dropped a redelivered message from %s:%s", msg.channel, msg.chat_id)
            return
        await self.inbound.put(msg)

    def delivered_before(self, channel: str, scope: str, message_id: str, *, record: bool = True) -> bool:
        """Whether this platform id was already taken; an adapter asks before its own side effects
        (downloads, reactions, acks, pairing codes). ``record=False`` only looks."""
        # "seen:" keeps an adapter's claim apart from publish_inbound's (channel, chat_id, id) of the same message.
        return self._seen_key(json.dumps([channel, f"seen:{scope}", str(message_id)]), record)

    def _is_redelivery(self, msg: InboundMessage) -> bool:
        for name in _INBOUND_ID_KEYS:
            value = msg.metadata.get(name)
            if value is not None and value != "" and not isinstance(value, bool):
                break
        else:
            return False
        # Recorded before the agent runs: a turn cut short may already have sent its order.
        return self._seen_key(json.dumps([msg.channel, msg.chat_id, str(value)]), True)

    def _seen_key(self, key: str, record: bool) -> bool:
        if key in self._seen:
            return True
        if not record:
            return False
        self._seen[key] = None
        while len(self._seen) > _MAX_SEEN_INBOUND:
            del self._seen[next(iter(self._seen))]
        if self._seen_path is not None:
            try:
                write_json_atomic(self._seen_path, list(self._seen))
            except OSError:
                logger.warning("Could not save delivered message ids to %s", self._seen_path, exc_info=True)
        return False

    def _load_seen(self) -> list[str]:
        if self._seen_path is None:
            return []
        try:
            data = json.loads(self._seen_path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return []
        except (OSError, ValueError):
            logger.warning("Ignoring unreadable delivered-message ids at %s", self._seen_path)
            return []
        return [str(key) for key in data] if isinstance(data, list) else []

    async def consume_inbound(self) -> InboundMessage:
        """Consume the next inbound message (blocks until available)."""
        return await self.inbound.get()

    async def publish_outbound(self, msg: OutboundMessage) -> None:
        """Publish a response from the agent to channels."""
        await self.outbound.put(msg)

    async def consume_outbound(self) -> OutboundMessage:
        """Consume the next outbound message (blocks until available)."""
        return await self.outbound.get()

    @property
    def inbound_size(self) -> int:
        """Number of pending inbound messages."""
        return self.inbound.qsize()

    @property
    def outbound_size(self) -> int:
        """Number of pending outbound messages."""
        return self.outbound.qsize()
