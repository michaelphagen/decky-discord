"""Lifecycle of the CDP session to the hidden Discord tab.

The frontend creates the Steam BrowserView (it runs in SharedJSContext, where
that API lives) pointed at a unique marker URL. The backend finds that target
on the CEF debug port, registers the bridge script, navigates to Discord, and
from then on reads and drives the page through ``Runtime.evaluate``.

All page calls are synchronous on the page side: hidden tabs have throttled
timers, so anything that waits does so here, in Python.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any, Awaitable, Callable

from . import cdp
from .protocol import (
    BINDING_NAME,
    DISCORD_APP_URL,
    build_call_expression,
    NAV_KEYS,
    find_target,
    MAX_CHAT_MESSAGES,
    normalize_messages,
    normalize_send_result,
    normalize_snapshot,
    parse_binding_event,
    parse_evaluate_result,
    validate_device_id,
    VOICE_SETTINGS,
    validate_user_id,
    validate_voice_value,
    validate_volume,
)

DETACHED = "detached"  # no tab has been attached yet
ATTACHED = "attached"  # CDP session to the Discord tab is (or can be re-)open
LOST = "lost"  # the tab we attached to no longer exists

# The bridge gives the SharedJSContext mic relay 5 s; timers in the hidden tab
# run late, so the mute toggle waits a little longer than that for it to settle.
RELAY_POLL_STEP = 0.25
RELAY_SETTLE_TIMEOUT = 8.0

DESTROY_VIEW_JS = """(() => {
  const handle = window.__DECKY_DISCORD_VIEW__;
  if (!handle) return;
  if (handle.visible) {
    try { handle.view.m_browserView.SetVisible(false); } catch (e) {}
  }
  try { handle.view.Destroy(); } catch (e) {}
  delete window.__DECKY_DISCORD_VIEW__;
})()"""


class TabError(Exception):
    pass


# Waits after an audio dispatch before a readback mismatch is final (seconds).
AUDIO_READBACK_DELAYS = (0.25, 0.5, 1.0)


class DiscordTab:
    def __init__(
        self,
        bridge_source: str,
        on_event: Callable[[dict[str, Any]], None] | None = None,
        *,
        connect: Callable[..., Awaitable[Any]] = cdp.connect,
        list_targets: Callable[[], Awaitable[list[dict[str, Any]]]] = cdp.list_targets,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ) -> None:
        self._bridge_source = bridge_source
        self._on_event = on_event
        self._connect = connect
        self._list_targets = list_targets
        self._sleep = sleep
        self._lock = asyncio.Lock()
        self._session: Any = None
        self._target_id: str | None = None
        self._state = DETACHED
        self._bridge_script_id: str | None = None
        self._load_event: asyncio.Event | None = None
        self.last_bridge_probe: dict[str, Any] | None = None

    @property
    def state(self) -> str:
        return self._state

    @property
    def target_id(self) -> str | None:
        return self._target_id

    def _handle_cdp_event(self, method: str, params: dict[str, Any]) -> None:
        if method == "Page.loadEventFired":
            if self._load_event is not None:
                self._load_event.set()
            return
        if method != "Runtime.bindingCalled" or self._on_event is None:
            return
        event = parse_binding_event(params)
        if event is not None:
            self._on_event(event)

    async def _drop_session(self) -> None:
        session, self._session = self._session, None
        if session is not None:
            await session.close()

    async def _open_session(self, target: dict[str, Any]) -> None:
        session = await self._connect(target["webSocketDebuggerUrl"], self._handle_cdp_event)
        try:
            await session.send("Page.enable")
            await session.send("Runtime.enable")
            await session.send("Runtime.addBinding", {"name": BINDING_NAME})
            # Injected by the browser, so the page's CSP does not apply. The
            # registration dies with this session, hence redone on reconnect.
            self._bridge_script_id = None
            await self._register_bridge_script(session)
        except Exception:
            await session.close()
            raise
        self._session = session

    async def _register_bridge_script(self, session: Any | None = None) -> None:
        """(Re)register the new-document hook, replacing any stale registration."""
        session = session or self._session
        if self._bridge_script_id is not None:
            try:
                await session.send(
                    "Page.removeScriptToEvaluateOnNewDocument",
                    {"identifier": self._bridge_script_id},
                )
            except cdp.CdpError:
                pass
            self._bridge_script_id = None
        result = await session.send(
            "Page.addScriptToEvaluateOnNewDocument", {"source": self._bridge_source}
        )
        identifier = result.get("identifier")
        self._bridge_script_id = identifier if isinstance(identifier, str) else None

    async def attach(self, marker_url: str, timeout: float = 10.0) -> None:
        """Adopt the freshly created BrowserView showing ``marker_url``."""
        async with self._lock:
            await self._drop_session()
            previous_id, self._target_id = self._target_id, None
            self._state = DETACHED

            target = None
            waited = 0.0
            while target is None:
                targets = await self._list_targets()
                target = find_target(targets, url=marker_url)
                if target is None:
                    if waited >= timeout:
                        raise TabError("Discord tab not found on the CEF debug port")
                    await self._sleep(0.25)
                    waited += 0.25

            await self._open_session(target)
            self._target_id = target["id"]
            await self._navigate_and_verify()
            self._state = ATTACHED

            # A tab from a previous frontend instance (e.g. Steam UI reload)
            # would otherwise live on as a second logged-in client.
            stale = find_target(targets, target_id=previous_id) if previous_id else None
            if stale is not None and stale["id"] != target["id"]:
                try:
                    await self._session.send("Target.closeTarget", {"targetId": previous_id})
                except cdp.CdpError:
                    pass

    async def _ensure_session(self) -> None:
        if self._session is not None and not self._session.closed:
            return
        await self._drop_session()
        if self._target_id is None:
            raise TabError("Discord tab is not attached")
        target = find_target(await self._list_targets(), target_id=self._target_id)
        if target is None:
            # Cross-origin navigation from marker URL to Discord can briefly drop
            # the debugger URL; re-check once before declaring the tab lost.
            await self._sleep(0.25)
            target = find_target(await self._list_targets(), target_id=self._target_id)
        if target is None:
            self._state = LOST
            raise TabError("Discord tab is gone")
        await self._open_session(target)
        self._state = ATTACHED

    async def _evaluate(self, expression: str, session: Any = None) -> dict[str, Any]:
        result = await (session or self._session).send(
            "Runtime.evaluate",
            {"expression": expression, "returnByValue": True, "awaitPromise": True},
        )
        return parse_evaluate_result(result)

    async def _call_unlocked(self, method: str, args: list[Any] | None = None) -> dict[str, Any]:
        await self._ensure_session()
        expression = build_call_expression(method, args)
        reply = await self._evaluate(expression)
        if reply.get("error") == "bridge-missing":
            # Reconnected to a page that loaded before our script was registered.
            await self._session.send("Runtime.evaluate", {"expression": self._bridge_source})
            reply = await self._evaluate(expression)
        return reply

    async def call(self, method: str, args: list[Any] | None = None) -> dict[str, Any]:
        async with self._lock:
            return await self._call_unlocked(method, args)

    async def call_nowait(self, method: str, args: list[Any] | None = None) -> dict[str, Any]:
        """Call the bridge on the open session without queueing behind the lock.

        Mic relay signalling needs this: ``toggle_mute`` holds the lock while it
        waits for the very handshake these calls carry. CDP replies are routed
        by id, so a concurrent command on the same session is safe.
        """
        session = self._session
        if session is None or session.closed:
            return await self.call(method, args)
        return await self._evaluate(build_call_expression(method, args), session)

    async def press_key(self, name: str) -> dict[str, Any]:
        """Act out one NAV_KEYS key in the Discord page."""
        if name not in NAV_KEYS:
            return {"ok": False, "error": "unknown-key"}
        return await self.call("navKey", [name])

    async def snapshot(self) -> dict[str, Any]:
        reply = await self.call("snapshot")
        if not reply["ok"]:
            raise TabError(str(reply.get("error") or "snapshot failed"))
        return normalize_snapshot(reply)

    async def recent_messages(self, limit: int = 20) -> dict[str, Any]:
        """Last ``limit`` messages of the channel or DM open in Discord."""
        wanted = max(1, min(MAX_CHAT_MESSAGES, int(limit)))
        return normalize_messages(await self.call("recentMessages", [wanted]))

    async def send_message(self, text: str) -> dict[str, Any]:
        """Send ``text`` to the open channel or DM, as Discord's composer would."""
        return normalize_send_result(await self.call("sendMessage", [text]))

    async def _record_mute(
        self,
        *,
        ok: bool,
        method: str | None,
        before: Any,
        mute: Any,
        error: str | None,
    ) -> dict[str, Any]:
        result = {"ok": ok, "mute": mute, "method": method, "error": error}
        recorded = await self._call_unlocked(
            "recordMute",
            [{"ok": ok, "method": method, "before": before, "mute": mute, "error": error}],
        )
        if recorded.get("ok") and recorded.get("error"):
            result["error"] = recorded["error"]
        return result

    async def _poll_voice(self, mute: Any, relay: Any) -> tuple[Any, Any]:
        voice = await self._call_unlocked("voice")
        if not voice["ok"]:
            return mute, relay
        return voice.get("mute"), voice.get("relay")

    async def _wait_out_relay(self, mute: Any, relay: Any) -> tuple[Any, Any]:
        """Poll until the mic relay handshake is no longer in flight."""
        waited = 0.0
        while relay == "connecting" and waited < RELAY_SETTLE_TIMEOUT:
            await self._sleep(RELAY_POLL_STEP)
            waited += RELAY_POLL_STEP
            mute, relay = await self._poll_voice(mute, relay)
        return mute, relay

    async def toggle_mute(self) -> dict[str, Any]:
        """Flip Discord's self-mute and wait for the result to settle."""
        async with self._lock:
            reply = await self._call_unlocked("toggleMute")
            if not reply["ok"]:
                return {"ok": False, "mute": None, "method": None, "error": reply.get("error")}
            before, mute, method = reply.get("before"), reply.get("mute"), reply.get("method")
            relay: Any = None

            # Wait for async Flux dispatch / WebRTC mic handshake before considering DOM fallback.
            if mute == before:
                for delay in (0.25, 0.5):
                    await self._sleep(delay)
                    mute, relay = await self._poll_voice(mute, relay)
                    if mute != before or relay == "connecting":
                        break

            # Unmuting without native mic access starts the SharedJSContext
            # relay, and Discord only settles once that handshake is over.
            if relay == "connecting":
                mute, relay = await self._wait_out_relay(mute, relay)
                if mute == before and relay == "connected":
                    await self._sleep(RELAY_POLL_STEP)
                    mute, relay = await self._poll_voice(mute, relay)

            # A failed relay cannot be fixed by clicking; that would only start another one.
            if mute == before and method == "flux" and relay not in ("connecting", "failed"):
                dom = await self._call_unlocked("toggleMuteDom")
                if dom["ok"]:
                    await self._sleep(0.25)
                    dom_mute, relay = await self._poll_voice(dom.get("mute"), relay)
                    if relay == "connecting":
                        dom_mute, relay = await self._wait_out_relay(dom_mute, relay)
                    if isinstance(dom_mute, bool) and dom_mute != before:
                        mute = dom_mute
                        method = "flux+dom"

            # Discord can unmute briefly and revert 1-2s later if getUserMedia fails.
            if isinstance(mute, bool) and mute != before and before is True:
                await self._sleep(1.0)
                mute, relay = await self._poll_voice(mute, relay)
                if relay == "connecting":
                    mute, relay = await self._wait_out_relay(mute, relay)
                    await self._sleep(RELAY_POLL_STEP)
                    mute, relay = await self._poll_voice(mute, relay)

            if not isinstance(mute, bool) or mute == before:
                return await self._record_mute(
                    ok=False,
                    method=method,
                    before=before,
                    mute=mute,
                    error="mute-unchanged",
                )
            return await self._record_mute(
                ok=True,
                method=method,
                before=before,
                mute=mute,
                error=None,
            )

    async def _wait_for_load(self, timeout: float = 20.0) -> bool:
        if self._load_event is None:
            self._load_event = asyncio.Event()
        event = self._load_event
        try:
            await asyncio.wait_for(event.wait(), timeout)
            return True
        except asyncio.TimeoutError:
            return False
        finally:
            if self._load_event is event:
                self._load_event = None

    async def _probe_bridge(self) -> dict[str, Any]:
        """Ask the page whether the finder installed and whether it hooked early."""
        try:
            result = await self._session.send(
                "Runtime.evaluate",
                {
                    "expression": (
                        "JSON.stringify({"
                        "finder: !!window.__deckyDiscordStoreFinder,"
                        "installedChunks: (window.__deckyDiscordStoreFinder"
                        " ? window.__deckyDiscordStoreFinder.stats().installedChunks"
                        " : null)})"
                    ),
                    "returnByValue": True,
                },
            )
            value = (result.get("result") or {}).get("value")
            if isinstance(value, str):
                return json.loads(value)
        except Exception:
            pass
        return {"finder": False, "installedChunks": None}

    async def _navigate_and_verify(self) -> dict[str, Any]:
        """Navigate to Discord, wait for load, and make sure the hook ran.

        addScriptToEvaluateOnNewDocument only covers documents created after
        its registration; a session that reconnected mid-load misses the new
        document entirely. Verify the window marker after the load event and
        inject the bridge directly once if it is absent.
        """
        self._load_event = asyncio.Event()
        await self._session.send("Page.navigate", {"url": DISCORD_APP_URL})
        loaded = await self._wait_for_load()
        probe = await self._probe_bridge()
        healed = False
        if not probe.get("finder"):
            try:
                await self._session.send("Runtime.evaluate", {"expression": self._bridge_source})
                healed = True
            except cdp.CdpError:
                pass
            probe = await self._probe_bridge()
        self.last_bridge_probe = {
            "loaded": loaded,
            "finder": bool(probe.get("finder")),
            "installedChunks": probe.get("installedChunks"),
            "healed": healed,
        }
        return self.last_bridge_probe

    async def _destroy_view(self) -> None:
        shared = find_target(await self._list_targets(), title="SharedJSContext")
        if shared is None:
            return
        session = await self._connect(shared["webSocketDebuggerUrl"], None)
        try:
            await session.send("Runtime.evaluate", {"expression": DESTROY_VIEW_JS})
        finally:
            await session.close()

    async def _audio_action(
        self,
        action: str,
        method: str,
        args: list[Any],
        kind: str,
        arg: Any,
        requested: Any,
        *,
        flip: bool = False,
    ) -> dict[str, Any]:
        """Run one audio setting in the page, confirm it in the store, record it.

        ``flip`` means the store should show the opposite of the value read
        before the action (deafen). Otherwise it should show ``requested``.
        """
        async with self._lock:
            reply = await self._call_unlocked(method, args)
            if not reply.get("ok"):
                result = {
                    "ok": False,
                    "action": action,
                    "method": None,
                    "requested": requested,
                    "before": None,
                    "value": None,
                    "error": reply.get("error") or "action-failed",
                }
            else:
                before = reply.get("before")
                expected = (not before) if flip and isinstance(before, bool) else requested
                matched = bool(reply.get("matched"))
                value = reply.get("value")
                if not matched:
                    # The store can update after the dispatch returns (async voice engine),
                    # so poll with growing waits before calling it a mismatch.
                    for delay in AUDIO_READBACK_DELAYS:
                        await self._sleep(delay)
                        reread = await self._call_unlocked("readAudio", [kind, arg, expected])
                        if reread.get("ok"):
                            matched = bool(reread.get("matched"))
                            value = reread.get("value")
                        if matched:
                            break
                result = {
                    "ok": matched,
                    "action": action,
                    "method": reply.get("method"),
                    "requested": requested,
                    "before": before,
                    "value": value,
                    "error": None if matched else "readback-mismatch",
                    "detail": reply.get("detail"),
                }
            await self._call_unlocked("recordAudio", [result])
            return result

    @staticmethod
    def _audio_invalid(action: str, requested: Any, error: str) -> dict[str, Any]:
        return {
            "ok": False,
            "action": action,
            "method": None,
            "requested": requested,
            "before": None,
            "value": None,
            "error": error,
        }

    async def toggle_deafen(self) -> dict[str, Any]:
        return await self._audio_action(
            "deafen", "toggleDeafen", [], "deaf", None, None, flip=True
        )

    async def set_output_volume(self, volume: Any) -> dict[str, Any]:
        value = validate_volume(volume)
        if value is None:
            return self._audio_invalid("outputVolume", volume, "invalid-volume")
        return await self._audio_action(
            "outputVolume", "setOutputVolume", [value], "outputVolume", None, value
        )

    async def set_output_device(self, device_id: Any) -> dict[str, Any]:
        value = validate_device_id(device_id)
        if value is None:
            return self._audio_invalid("outputDevice", device_id, "invalid-device")
        return await self._audio_action(
            "outputDevice", "setOutputDevice", [value], "outputDeviceId", None, value
        )

    async def set_user_volume(self, user_id: Any, volume: Any) -> dict[str, Any]:
        uid = validate_user_id(user_id)
        if uid is None:
            return self._audio_invalid("userVolume", volume, "invalid-user")
        value = validate_volume(volume)
        if value is None:
            return self._audio_invalid("userVolume", volume, "invalid-volume")
        return await self._audio_action(
            "userVolume", "setUserVolume", [uid, value], "userVolume", uid, value
        )

    async def set_voice_setting(self, key: Any, value: Any) -> dict[str, Any]:
        if not isinstance(key, str) or key not in VOICE_SETTINGS:
            return self._audio_invalid("voiceSetting", key, "unknown-setting")
        checked = validate_voice_value(key, value)
        if checked is None:
            return self._audio_invalid(key, value, "invalid-value")
        return await self._audio_action(
            key, "setVoiceSetting", [key, checked], key, None, checked
        )
    async def destroy_view(self) -> None:
        """Destroy the BrowserView on connections of its own.

        Touches no state of this object and no existing session, so it can run
        on a different event loop than the rest of the tab (see ``abandon``).
        """
        await self._destroy_view()

    def abandon(self) -> None:
        """Forget the tab without awaiting anything.

        Plugin unload must not yield to the event loop, so it cannot use
        ``close()``: the session is given up as is and its socket goes away
        with the process. The lock is not taken; whatever holds it will find
        the session closed.
        """
        session, self._session = self._session, None
        if session is not None:
            session.abort()
        self._target_id = None
        self._state = DETACHED
        self._bridge_script_id = None
        self._load_event = None

    async def reload(self) -> dict[str, Any]:
        """Tear the tab down so the frontend recreates it via first attach.

        Page.reload in this hidden BrowserView consistently stops mid-load
        (569 chunks vs 1340 on a fresh attach), so a real reload is a destroy
        plus a new view — the same path first attach uses.
        """
        async with self._lock:
            await self._drop_session()
            self._target_id = None
            self._state = DETACHED
            self._bridge_script_id = None
            self._load_event = None
        await self._destroy_view()
        return {"mode": "recreate"}

    async def close(self, destroy_view: bool = False) -> None:
        """Drop the CDP session; optionally destroy the BrowserView as well.

        The frontend normally destroys the view on dismount. ``destroy_view``
        is the backstop for unloads where it did not get the chance.
        """
        async with self._lock:
            await self._drop_session()
            self._target_id = None
            self._state = DETACHED
        if destroy_view:
            await self._destroy_view()
