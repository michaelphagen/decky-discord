import asyncio
import os
import sys
import threading
from pathlib import Path

import decky

# Decky adds py_modules to sys.path itself; this keeps manual deploys working too.
_PY_MODULES = os.path.join(decky.DECKY_PLUGIN_DIR, "py_modules")
if _PY_MODULES not in sys.path:
    sys.path.insert(0, _PY_MODULES)

from decky_discord.backbuttons import BackButtons  # noqa: E402
from decky_discord.protocol import (  # noqa: E402
    ACTIVITY_NAME_MAX,
    OWN_STATUSES,
    STATE_EVENT,
    normalize_messages,
    notice_payload,
    normalize_outgoing_text,
    normalize_send_result,
    is_snowflake,
    voice_state_problem,
    webrtc_answer_problem,
    webrtc_offer_problem,
)
from decky_discord.settings import load_settings, save_settings  # noqa: E402
from decky_discord.tab import DiscordTab  # noqa: E402
from decky_discord.watchdog import LoopWatchdog  # noqa: E402

BRIDGE_DIR = Path(_PY_MODULES) / "decky_discord"
BRIDGE_SOURCE = "\n".join(
    (BRIDGE_DIR / name).read_text(encoding="utf-8")
    for name in ("stores.js", "discord_bridge.js")
)
BRIDGE_EVENT = "decky_discord_event"
BRIDGE_PATH = BRIDGE_DIR / "discord_bridge.js"
SETTINGS_PATH = Path(decky.DECKY_PLUGIN_SETTINGS_DIR) / "settings.json"
# Discord applies a voice join/leave asynchronously; the read-back polls for it.
VOICE_SETTLE_STEP = 0.25
VOICE_SETTLE_TIMEOUT = 5.0

# Unload budget. Current Decky Loader SIGKILLs a plugin 5 s after asking it to
# stop. Unload does not rely on that kill, and stays below it.
UNLOAD_TEARDOWN_TIMEOUT = 2.5  # the BrowserView destroy backstop
UNLOAD_JOIN_GRACE = 0.5  # on top of the above, for the helper thread to report
UNLOAD_DEADLINE = 4.0  # the watchdog ends the process this long after _unload starts
# State events wait here while the loader reads them; beyond this they are dropped.
MAX_PENDING_EMITS = 64
# Discord keeps voice workers and an AudioWorklet running after a call ends
# (about half a core, idle); a fresh tab drops them. The delay lets a
# channel switch (leave, then join) settle before the tab is rebuilt.
VOICE_REBUILD_DELAY_S = 5.0


def _run_in_helper_loop(make_coro, timeout: float) -> str | None:
    """Run a coroutine on a private event loop in a helper thread and wait for it.

    Blocks the caller, without yielding to the caller's event loop, for at most
    ``timeout + UNLOAD_JOIN_GRACE`` seconds. Returns None on success, else a
    short error text.
    """
    outcome: dict[str, str | None] = {}

    def runner() -> None:
        try:
            asyncio.run(asyncio.wait_for(make_coro(), timeout))
            outcome["error"] = None
        except asyncio.TimeoutError:
            outcome["error"] = "timed out"
        except Exception as exc:
            outcome["error"] = str(exc) or type(exc).__name__

    thread = threading.Thread(target=runner, name="decky-discord-unload", daemon=True)
    thread.start()
    thread.join(timeout + UNLOAD_JOIN_GRACE)
    if "error" not in outcome:
        return "timed out"  # still running; it is a daemon thread and dies with the process
    return outcome["error"]


class Plugin:
    def __init__(self) -> None:
        self.tab: DiscordTab | None = None
        self._finder_logged: tuple | None = None
        self._settings: dict | None = None
        self._emit_tasks: set[asyncio.Task] = set()
        self._emit_overflow = False
        self._unloading = False
        self._was_in_voice = False
        self._rebuild_task: asyncio.Task | None = None
        self._watchdog: LoopWatchdog | None = None
        self._back_buttons: BackButtons | None = None

    def _get_settings(self) -> dict:
        if self._settings is None:
            self._settings = load_settings(SETTINGS_PATH)
        return self._settings

    def _get_tab(self) -> DiscordTab:
        if self.tab is None:
            loop = asyncio.get_running_loop()

            async def _emit_state(state: dict) -> None:
                try:
                    await decky.emit(STATE_EVENT, state)
                    if isinstance(state.get("webrtc"), dict) and "offer" in state["webrtc"]:
                        decky.logger.info("Emitted %s to frontend: webrtc.offer", STATE_EVENT)
                except Exception as exc:
                    decky.logger.warning("Failed to emit %s: %s", STATE_EVENT, exc)

            def forward(event: dict) -> None:
                # Called from the CDP reader; forward Deckcord-style state payloads to the frontend.
                if self._unloading:
                    return
                if len(self._emit_tasks) >= MAX_PENDING_EMITS:
                    # The loader is not reading; holding on to more would only grow memory.
                    if not self._emit_overflow:
                        self._emit_overflow = True
                        decky.logger.warning(
                            "Dropping state events: %s emits are still pending", len(self._emit_tasks)
                        )
                    return
                self._emit_overflow = False
                event_type = event.get("type")
                if event_type == "state" and isinstance(event.get("state"), dict):
                    state = event["state"]
                    if "webrtc" in state:
                        problem = webrtc_offer_problem(state)
                        if problem:
                            decky.logger.warning("webrtc.offer breaks the relay contract: %s", problem)
                        else:
                            decky.logger.info(
                                "CDP bridge webrtc.offer received (sdpLength=%s)",
                                len(state["webrtc"]["offer"]["sdp"]),
                            )
                elif event_type == "voice":
                    # Mute/deafen/voice-channel changes gate the mic relay:
                    # forward the state itself instead of a bare refresh so the frontend
                    # can release the SharedJSContext mic while muted or out of voice.
                    state = {
                        "voice": {
                            key: value
                            for key, value in (
                                ("mute", event.get("mute")),
                                ("deaf", event.get("deaf")),
                                ("inVoice", event.get("inVoice")),
                            )
                            if value is not None
                        }
                    }
                    problem = voice_state_problem(state)
                    if problem:
                        decky.logger.warning("voice event breaks the relay contract: %s", problem)
                        state = {"refresh": "voice"}
                    else:
                        decky.logger.info(
                            "CDP bridge voice event received (mute=%s, deaf=%s, inVoice=%s)",
                            state["voice"].get("mute"),
                            state["voice"].get("deaf"),
                            state["voice"].get("inVoice"),
                        )
                        self._voice_seen(state["voice"].get("inVoice"))
                elif event_type == "input-focus":
                    state = {"inputFocus": True}
                elif event_type in ("notification", "call"):
                    state = {event_type: notice_payload(event)}
                else:
                    state = {"refresh": event_type}
                task = loop.create_task(_emit_state(state))
                self._emit_tasks.add(task)
                task.add_done_callback(self._emit_tasks.discard)

            self.tab = DiscordTab(BRIDGE_SOURCE, forward)
        return self.tab

    def _voice_seen(self, in_voice) -> None:
        if in_voice is True:
            self._was_in_voice = True
            if self._rebuild_task is not None:
                self._rebuild_task.cancel()
                self._rebuild_task = None
        elif in_voice is False and self._was_in_voice:
            self._was_in_voice = False
            self._rebuild_task = asyncio.get_running_loop().create_task(self._rebuild_after_voice())

    async def _rebuild_after_voice(self) -> None:
        await asyncio.sleep(VOICE_REBUILD_DELAY_S)
        self._rebuild_task = None
        if self._unloading or self._was_in_voice:
            return
        decky.logger.info("Rebuilding the Discord tab after leaving voice")
        await self.reload_tab()

    def _log_finder(self, snapshot: dict) -> None:
        """Log the store finder's scan counts whenever they change."""
        diag = snapshot.get("diag") if isinstance(snapshot, dict) else None
        modules = diag.get("modules") if isinstance(diag, dict) else None
        if not isinstance(modules, dict):
            return
        stores = diag.get("stores")
        fields = ("runtimes", "factories", "cached", "examined", "matched", "captured", "failed")
        key = tuple(modules.get(name) for name in fields) + (repr(stores),)
        if key == self._finder_logged:
            return
        self._finder_logged = key
        decky.logger.info(
            "Store finder: %s stores=%s matchedIds=%s",
            " ".join(f"{name}={modules.get(name)}" for name in fields),
            stores,
            modules.get("matchedIds"),
        )

    async def get_state(self) -> dict:
        """Tab lifecycle state plus, when reachable, a snapshot of Discord."""
        tab = self._get_tab()
        snapshot = None
        error = None
        if tab.state != "detached":
            try:
                snapshot = await tab.snapshot()
                self._log_finder(snapshot)
            except Exception as exc:
                error = str(exc) or type(exc).__name__
        return {"tab": tab.state, "snapshot": snapshot, "error": error, "settings": self._get_settings()}

    async def set_settings(self, settings: dict) -> dict:
        """Persist the QAM toggles (enabled / autoStart) and return them with the tab state.

        Disabling tears the Discord tab down; enabling never attaches it.
        """
        self._settings = save_settings(SETTINGS_PATH, settings)
        decky.logger.info("Settings updated: %s", self._settings)
        tab_state = "detached"
        if not self._settings["enabled"]:
            tab_state = await self._close_tab_on_disable()
        elif self.tab is not None:
            tab_state = self.tab.state
        return {**self._settings, "tab": tab_state}

    async def _close_tab_on_disable(self) -> str:
        """Close the tab if one is attached; a no-op when there is none. Never raises."""
        tab = self.tab
        if tab is None or tab.state == "detached":
            return "detached"
        try:
            await tab.close(destroy_view=True)
        except Exception as exc:
            decky.logger.warning("Discord tab teardown on disable failed: %s", exc)
        decky.logger.info("Discord tab closed on disable (state=%s)", tab.state)
        return tab.state

    async def close_tab(self) -> dict:
        """Fully close the Discord tab: CDP session, BrowserView, and relay."""
        tab = self.tab
        if tab is not None:
            try:
                await tab.close(destroy_view=True)
            except Exception as exc:
                decky.logger.warning("Discord tab teardown failed: %s", exc)
        state = tab.state if tab is not None else "detached"
        decky.logger.info("Discord tab closed (state=%s)", state)
        return {"tab": state, "snapshot": None, "error": None, "settings": self._get_settings()}

    async def attach_tab(self, marker_url: str) -> dict:
        """Adopt the BrowserView the frontend just created and load Discord in it."""
        tab = self._get_tab()
        decky.logger.info(
            "attach_tab requested (prev_state=%s, prev_target=%s, marker=%s)",
            tab.state,
            tab.target_id,
            marker_url,
        )
        try:
            await tab.attach(marker_url)
        except Exception as exc:
            decky.logger.warning("Attaching the Discord tab failed: %s", exc)
            return {"tab": tab.state, "snapshot": None, "error": str(exc) or type(exc).__name__, "settings": self._get_settings()}
        decky.logger.info("Discord tab attached (target=%s, bridge=%s)", tab.target_id, tab.last_bridge_probe)
        return {"tab": tab.state, "snapshot": None, "error": None, "settings": self._get_settings()}

    async def toggle_mute(self) -> dict:
        try:
            result = await self._get_tab().toggle_mute()
        except Exception as exc:
            result = {"ok": False, "mute": None, "method": None, "error": str(exc) or type(exc).__name__}
        decky.logger.info("Mute toggle: %s", result)
        return result

    async def mic_webrtc_answer(self, answer: dict) -> dict:
        problem = webrtc_answer_problem(answer)
        if problem:
            decky.logger.warning("mic_webrtc_answer breaks the relay contract: %s", problem)
            return {"ok": False, "error": f"invalid-answer: {problem}"}
        decky.logger.info("mic_webrtc_answer from frontend (sdpLength=%s)", len(answer["sdp"]))
        try:
            # Not tab.call(): toggle_mute holds the tab lock while it waits for this handshake.
            result = await self._get_tab().call_nowait("micWebrtcAnswer", [answer])
            reply = {"ok": bool(result.get("ok")), "error": result.get("error")}
        except Exception as exc:
            reply = {"ok": False, "error": str(exc) or type(exc).__name__}
        if not reply["ok"]:
            decky.logger.warning("mic_webrtc_answer not delivered to the Discord tab: %s", reply["error"])
        return reply

    async def request_mic_relay(self) -> dict:
        """Ask the tab to re-open the SharedJSContext mic relay after an unmute.

        Discord does not always re-send its webrtc.offer on unmute (the tab-side
        relay stream can still look alive), so the frontend re-solicits the
        handshake through the bridge's own mic request path.
        """
        try:
            # Not tab.call(): the mic gate can fire while toggle_mute holds the
            # tab lock (same reason mic_webrtc_answer uses call_nowait).
            reply = await self._get_tab().call_nowait("requestMicRelay", [])
        except Exception as exc:
            reply = {"ok": False, "error": str(exc) or type(exc).__name__}
        result = {"ok": bool(reply.get("ok")), "error": reply.get("error")}
        decky.logger.info("request_mic_relay: %s", result)
        return result

    async def log_frontend(self, message: str) -> None:
        """Mirror a frontend (SharedJSContext) log line into the backend log."""
        decky.logger.info("[frontend] %s", str(message)[:600])

    async def reload_tab(self) -> dict:
        try:
            result = await self._get_tab().reload()
        except Exception as exc:
            return {"ok": False, "error": str(exc) or type(exc).__name__}
        decky.logger.info("Discord tab reload: %s", result)
        return {"ok": True, "error": None, "recreated": True}

    async def open_channel(self, guild_id: str, channel_id: str | None = None) -> dict:
        """Open a server (no channel_id) or a channel in the Discord tab."""
        try:
            reply = await self._get_tab().call("openChannel", [guild_id, channel_id])
        except Exception as exc:
            return {"ok": False, "error": str(exc) or type(exc).__name__}
        decky.logger.info("Open channel guild=%s channel=%s: %s", guild_id, channel_id, reply)
        return {"ok": bool(reply.get("ok")), "error": reply.get("error")}

    async def press_key(self, name: str) -> dict:
        try:
            return await self._get_tab().press_key(name)
        except Exception as exc:
            return {"ok": False, "error": str(exc) or type(exc).__name__}

    async def back_buttons(self, on: bool) -> bool:
        """Read the back grips Steam does not report; True when a controller was found."""
        if not on:
            if self._back_buttons:
                self._back_buttons.stop()
            return False
        if self._back_buttons is None:
            loop = asyncio.get_running_loop()

            def emit(button: int, pressed: bool) -> None:
                loop.call_soon_threadsafe(lambda: loop.create_task(decky.emit("back_button", button, pressed)))

            self._back_buttons = BackButtons(emit)
        return self._back_buttons.start()

    async def answer_call(self, channel_id: str) -> dict:
        return await self._passthrough("answerCall", channel_id)

    async def decline_call(self, channel_id: str) -> dict:
        return await self._passthrough("declineCall", channel_id)

    async def set_status(self, status: str) -> dict:
        if status not in OWN_STATUSES:
            return {"ok": False, "error": "invalid-status"}
        return await self._passthrough("setStatus", status)

    async def set_activity(self, name: str | None) -> dict:
        """Show "Playing <name>" in Discord; None or "" clears it."""
        return await self._passthrough("setActivity", name[:ACTIVITY_NAME_MAX] if isinstance(name, str) else None)

    async def _passthrough(self, method: str, *args) -> dict:
        try:
            reply = await self._get_tab().call(method, list(args))
        except Exception as exc:
            return {"ok": False, "error": str(exc) or type(exc).__name__}
        decky.logger.info("%s %s: %s", method, args, reply)
        return {"ok": reply.get("ok") is True, "error": reply.get("error")}

    async def open_dm(self, user_id: str) -> dict:
        """Open the DM channel with a user in the Discord tab."""
        try:
            reply = await self._get_tab().call("openDm", [user_id])
        except Exception as exc:
            return {"ok": False, "error": str(exc) or type(exc).__name__}
        decky.logger.info("Open DM user=%s: %s", user_id, reply)
        return {"ok": reply.get("ok") is True, "error": reply.get("error")}

    async def get_recent_messages(self, limit: int = 20) -> dict:
        try:
            return await self._get_tab().recent_messages(limit)
        except Exception as exc:
            return normalize_messages({"ok": False, "error": str(exc) or type(exc).__name__})

    async def send_chat_message(self, text: str) -> dict:
        try:
            outgoing = normalize_outgoing_text(text)
            result = normalize_send_result(await self._get_tab().send_message(outgoing))
        except Exception as exc:
            result = normalize_send_result({"ok": False, "error": str(exc) or type(exc).__name__})
        # Log the outcome only; the message text stays out of the logs.
        decky.logger.info("Chat send: ok=%s error=%s", result["ok"], result["error"])
        return result
    async def toggle_deafen(self) -> dict:
        return await self._audio_call("toggle_deafen")

    async def set_output_volume(self, volume: float) -> dict:
        return await self._audio_call("set_output_volume", volume)

    async def set_output_device(self, device_id: str) -> dict:
        return await self._audio_call("set_output_device", device_id)

    async def set_user_volume(self, user_id: str, volume: float) -> dict:
        return await self._audio_call("set_user_volume", user_id, volume)

    async def set_voice_setting(self, key: str, value: bool | float) -> dict:
        return await self._audio_call("set_voice_setting", key, value)

    async def _audio_call(self, name: str, *args) -> dict:
        try:
            result = await getattr(self._get_tab(), name)(*args)
        except Exception as exc:
            result = {"ok": False, "action": name, "error": str(exc) or type(exc).__name__}
        decky.logger.info("Audio %s: %s", name, result)
        return result
    async def _select_voice(self, guild_id: str | None, channel_id: str | None) -> str | None:
        """Dispatch a join (or a leave, with None ids) and read the channel back.

        Returns None once the bridge reports the target channel, else the error.
        """
        tab = self._get_tab()
        reply = await tab.call("selectVoiceChannel", [guild_id, channel_id])
        if not reply.get("ok"):
            return reply.get("error") or "select-failed"
        current = await tab.call("voiceChannel")
        waited = 0.0
        while current.get("ok") and current.get("id") != channel_id and waited < VOICE_SETTLE_TIMEOUT:
            await asyncio.sleep(VOICE_SETTLE_STEP)
            waited += VOICE_SETTLE_STEP
            current = await tab.call("voiceChannel")
        if not current.get("ok"):
            return current.get("error") or "voice-read-failed"
        return None if current.get("id") == channel_id else "readback-mismatch"

    async def _finish_voice(self, action: str, channel_id: str | None, error: str | None) -> dict:
        """Record the verdict in the bridge diagnostics and return it to the frontend."""
        try:
            await self._get_tab().call(
                "recordVoiceAction",
                [{"ok": error is None, "action": action, "channelId": channel_id, "error": error}],
            )
        except Exception as exc:
            decky.logger.warning("Recording the voice %s failed: %s", action, exc)
        decky.logger.info("Voice %s channel=%s: %s", action, channel_id, error or "ok")
        return {"ok": error is None, "error": error}

    async def join_voice(self, guild_id: str, channel_id: str) -> dict:
        """Join a voice channel. Joining while in another one switches: leave, then join."""
        if not is_snowflake(guild_id) or not is_snowflake(channel_id):
            return {"ok": False, "error": "invalid-voice-target"}
        try:
            tab = self._get_tab()
            # Validate the target before leaving anything: a bad target must not cost the current call.
            check = await tab.call("checkVoiceTarget", [guild_id, channel_id])
            if not check.get("ok"):
                return await self._finish_voice("join", channel_id, check.get("error") or "invalid-voice-target")
            current = await tab.call("voiceChannel")
            if not current.get("ok"):
                return await self._finish_voice("join", channel_id, current.get("error") or "voice-read-failed")
            if current.get("id") == channel_id:
                return {"ok": True, "error": None}
            if current.get("id") is not None:
                left = await self._select_voice(None, None)
                if left is not None:
                    return await self._finish_voice("leave", current.get("id"), left)
            return await self._finish_voice("join", channel_id, await self._select_voice(guild_id, channel_id))
        except Exception as exc:
            return await self._finish_voice("join", channel_id, str(exc) or type(exc).__name__)

    async def leave_voice(self) -> dict:
        """Leave the current voice channel. Not being in one is a no-op."""
        try:
            current = await self._get_tab().call("voiceChannel")
            if not current.get("ok"):
                return await self._finish_voice("leave", None, current.get("error") or "voice-read-failed")
            if current.get("id") is None:
                return {"ok": True, "error": None}
            return await self._finish_voice("leave", current.get("id"), await self._select_voice(None, None))
        except Exception as exc:
            return await self._finish_voice("leave", None, str(exc) or type(exc).__name__)

    # Asyncio-compatible long-running code, executed in a task when the plugin is loaded
    async def _main(self):
        decky.logger.info("Decky Discord backend initialized (dir=%s)", decky.DECKY_PLUGIN_DIR)
        if self._watchdog is None:
            self._watchdog = LoopWatchdog(log=decky.logger.error)
            self._watchdog.start(asyncio.get_running_loop())

    # Function called first during the unload process
    async def _unload(self):
        """Tear down without ever yielding to the event loop.

        The loader closes its end of the plugin socket right after asking the
        plugin to stop, and its listener in this process then reads EOF in a
        loop that never yields. An ``await`` that really suspends here would
        hand the loop to that listener and never get it back: the process
        would stay alive, growing by one task per pass. So this coroutine has
        no suspension point. The only slow step, destroying the BrowserView,
        runs on a helper thread while this one blocks for a bounded time.
        """
        decky.logger.info("Decky Discord backend unloading")
        self._unloading = True
        if self._back_buttons:
            self._back_buttons.stop()
        if self._watchdog is not None:
            # Covers everything after this line, including a loop that is already starved.
            self._watchdog.arm_deadline(UNLOAD_DEADLINE)
        for task in list(self._emit_tasks):
            task.cancel()
        self._emit_tasks.clear()
        if self._rebuild_task is not None:
            self._rebuild_task.cancel()
        tab, self.tab = self.tab, None
        if tab is None:
            return
        try:
            tab.abandon()
            error = _run_in_helper_loop(tab.destroy_view, UNLOAD_TEARDOWN_TIMEOUT)
        except Exception as exc:
            error = str(exc) or type(exc).__name__
        if error:
            decky.logger.warning("Discord tab teardown failed: %s", error)
        else:
            decky.logger.info("Discord tab torn down")

    # Function called after `_unload` during uninstall
    async def _uninstall(self):
        decky.logger.info("Decky Discord backend uninstalling")

    # Migrations that should be performed before entering `_main()`
    async def _migration(self):
        decky.logger.info(
            "Decky Discord migration check (settings=%s, runtime=%s)",
            os.path.join(decky.DECKY_PLUGIN_SETTINGS_DIR),
            os.path.join(decky.DECKY_PLUGIN_RUNTIME_DIR),
        )
