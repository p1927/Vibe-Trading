"""Async message queue for decoupled channel-agent communication."""

import asyncio
import json
import logging
from pathlib import Path

from src.channels.bus.events import InboundMessage, OutboundMessage
from src.core.seen_ids import SeenIds

logger = logging.getLogger(__name__)

# The platform's id for one message or button press, most specific first. An adapter whose id
# has none of these names sets ``dedupe_id``.
_INBOUND_ID_KEYS = ("dedupe_id", "callback_query_id", "interaction_id", "event_id", "message_id")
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
        self._seen = SeenIds(seen_path, limit=_MAX_SEEN_INBOUND)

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

    def was_delivered(self, channel: str, chat_id: str, message_id: str) -> bool:
        """Whether this platform id already reached the agent (for adapters that batch messages)."""
        return json.dumps([channel, chat_id, str(message_id)]) in self._seen

    def delivered_before(self, channel: str, scope: str, message_id: str, *, record: bool = True) -> bool:
        """Whether this platform id was already taken; an adapter asks before its own side effects
        (downloads, reactions, acks, pairing codes). ``record=False`` only looks."""
        # "seen:" keeps an adapter's claim apart from publish_inbound's (channel, chat_id, id) of the same message.
        key = json.dumps([channel, f"seen:{scope}", str(message_id)])
        if key in self._seen:
            return True
        if record:
            self._seen.add(key)
        return False

    def _is_redelivery(self, msg: InboundMessage) -> bool:
        ids = msg.metadata.get("dedupe_ids")  # a batch: dropped only when every part was delivered
        if not ids:
            for name in _INBOUND_ID_KEYS:
                value = msg.metadata.get(name)
                if value is not None and value != "" and not isinstance(value, bool):
                    ids = [value]
                    break
            else:
                return False
        new = [value for value in ids if not self.was_delivered(msg.channel, msg.chat_id, value)]
        # Recorded before the agent runs: a turn cut short may already have sent its order.
        for value in new:
            self._seen.add(json.dumps([msg.channel, msg.chat_id, str(value)]))
        return not new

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
