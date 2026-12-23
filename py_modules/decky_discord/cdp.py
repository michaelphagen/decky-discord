"""Minimal Chrome DevTools Protocol client for Steam's CEF debug port.

Decky Loader itself needs Steam's CEF remote debugging (127.0.0.1:8080), so the
endpoint is always there when this plugin runs. aiohttp ships with Decky's
Python runtime; it is imported lazily so the session logic stays unit-testable.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any, Awaitable, Callable

CEF_DEBUG_URL = "http://127.0.0.1:8080"
# Bounds on the two websocket steps that have no timeout of their own.
CONNECT_TIMEOUT = 5.0
CLOSE_TIMEOUT = 2.0

EventCallback = Callable[[str, dict[str, Any]], None]


class CdpError(Exception):
    pass


class CdpSession:
    """One websocket session to a CDP target, with id-based reply routing."""

    def __init__(
        self,
        ws: Any,
        on_event: EventCallback | None = None,
        closer: Callable[[], Awaitable[None]] | None = None,
    ) -> None:
        self._ws = ws
        self._on_event = on_event
        self._closer = closer
        self._next_id = 0
        self._pending: dict[int, asyncio.Future[dict[str, Any]]] = {}
        self._closed = False
        self._reader = asyncio.ensure_future(self._read_loop())

    @property
    def closed(self) -> bool:
        return self._closed

    async def send(
        self, method: str, params: dict[str, Any] | None = None, timeout: float = 10.0
    ) -> dict[str, Any]:
        if self._closed:
            raise CdpError("session closed")
        self._next_id += 1
        command_id = self._next_id
        future: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._pending[command_id] = future
        try:
            await self._ws.send_str(
                json.dumps({"id": command_id, "method": method, "params": params or {}})
            )
            message = await asyncio.wait_for(future, timeout)
        except asyncio.TimeoutError as exc:
            raise CdpError(f"{method} timed out") from exc
        finally:
            self._pending.pop(command_id, None)
        if "error" in message:
            error = message["error"]
            text = error.get("message") if isinstance(error, dict) else error
            raise CdpError(f"{method} failed: {text}")
        result = message.get("result")
        return result if isinstance(result, dict) else {}

    async def _read_loop(self) -> None:
        try:
            async for raw in self._ws:
                data = getattr(raw, "data", raw)
                if not isinstance(data, str):
                    continue
                try:
                    message = json.loads(data)
                except ValueError:
                    continue
                if not isinstance(message, dict):
                    continue
                if "id" in message:
                    future = self._pending.get(message["id"])
                    if future is not None and not future.done():
                        future.set_result(message)
                elif isinstance(message.get("method"), str) and self._on_event is not None:
                    params = message.get("params")
                    try:
                        self._on_event(message["method"], params if isinstance(params, dict) else {})
                    except Exception:  # a bad event must not kill the reader
                        pass
        finally:
            self._closed = True
            for future in self._pending.values():
                if not future.done():
                    future.set_exception(CdpError("connection closed"))

    def abort(self) -> None:
        """Give the session up without awaiting anything.

        For plugin unload, which must not yield to the event loop: the socket
        itself goes away with the process.
        """
        self._closed = True
        self._reader.cancel()
        for future in self._pending.values():
            if not future.done():
                future.set_exception(CdpError("connection closed"))

    async def close(self, timeout: float = CLOSE_TIMEOUT) -> None:
        self._closed = True
        self._reader.cancel()
        try:
            await self._reader
        except asyncio.CancelledError:
            pass
        except Exception:
            pass
        if self._closer is not None:
            try:
                # A peer that never answers the close handshake must not hold this up.
                await asyncio.wait_for(self._closer(), timeout)
            except Exception:
                pass


async def list_targets(base_url: str = CEF_DEBUG_URL) -> list[dict[str, Any]]:
    import aiohttp

    timeout = aiohttp.ClientTimeout(total=3)
    async with aiohttp.ClientSession(timeout=timeout) as http:
        async with http.get(f"{base_url}/json") as response:
            targets = await response.json(content_type=None)
    return targets if isinstance(targets, list) else []


async def browser_ws_url(base_url: str = CEF_DEBUG_URL) -> str | None:
    import aiohttp

    timeout = aiohttp.ClientTimeout(total=3)
    async with aiohttp.ClientSession(timeout=timeout) as http:
        async with http.get(f"{base_url}/json/version") as response:
            info = await response.json(content_type=None)
    url = info.get("webSocketDebuggerUrl") if isinstance(info, dict) else None
    return url if isinstance(url, str) else None


async def connect(ws_url: str, on_event: EventCallback | None = None) -> CdpSession:
    import aiohttp

    http = aiohttp.ClientSession()
    try:
        ws = await asyncio.wait_for(
            http.ws_connect(ws_url, max_msg_size=0, heartbeat=None), CONNECT_TIMEOUT
        )
    except asyncio.TimeoutError as exc:
        await http.close()
        raise CdpError("websocket connect timed out") from exc
    except Exception:
        await http.close()
        raise

    async def closer() -> None:
        await ws.close()
        await http.close()

    return CdpSession(ws, on_event, closer)
