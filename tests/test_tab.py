import asyncio
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "py_modules"))

from decky_discord.cdp import CdpError, CdpSession  # noqa: E402
from decky_discord.protocol import BINDING_NAME, DISCORD_APP_URL  # noqa: E402
from decky_discord.tab import ATTACHED, DETACHED, LOST, DiscordTab, TabError  # noqa: E402

MARKER = "data:text/plain,decky-discord-test"
BRIDGE = "/* bridge source */"


class FakeWebSocket:
    """Async-iterable websocket double fed from a queue."""

    def __init__(self):
        self.sent = []
        self.incoming = asyncio.Queue()

    async def send_str(self, data):
        self.sent.append(json.loads(data))

    def feed(self, message):
        self.incoming.put_nowait(message if isinstance(message, str) else json.dumps(message))

    def end(self):
        self.incoming.put_nowait(None)

    def __aiter__(self):
        return self

    async def __anext__(self):
        item = await self.incoming.get()
        if item is None:
            raise StopAsyncIteration
        return item


class CdpSessionTests(unittest.IsolatedAsyncioTestCase):
    async def test_routes_replies_by_id_even_out_of_order(self):
        ws = FakeWebSocket()
        session = CdpSession(ws)
        first = asyncio.ensure_future(session.send("A.one"))
        second = asyncio.ensure_future(session.send("B.two", {"x": 1}))
        await asyncio.sleep(0)
        self.assertEqual(ws.sent[1], {"id": 2, "method": "B.two", "params": {"x": 1}})
        ws.feed({"id": 2, "result": {"n": 2}})
        ws.feed({"id": 1, "result": {"n": 1}})
        self.assertEqual(await first, {"n": 1})
        self.assertEqual(await second, {"n": 2})
        await session.close()

    async def test_protocol_error_raises(self):
        ws = FakeWebSocket()
        session = CdpSession(ws)
        pending = asyncio.ensure_future(session.send("Nope.nope"))
        await asyncio.sleep(0)
        ws.feed({"id": 1, "error": {"code": -32601, "message": "'Nope.nope' wasn't found"}})
        with self.assertRaisesRegex(CdpError, "wasn't found"):
            await pending
        await session.close()

    async def test_events_go_to_the_callback_and_junk_is_ignored(self):
        ws = FakeWebSocket()
        events = []
        session = CdpSession(ws, lambda method, params: events.append((method, params)))
        ws.feed("not json")
        ws.feed([1, 2])
        ws.feed({"method": "Runtime.bindingCalled", "params": {"name": "n"}})
        pending = asyncio.ensure_future(session.send("Page.enable"))
        await asyncio.sleep(0)
        ws.feed({"id": 1, "result": {}})
        await pending
        self.assertEqual(events, [("Runtime.bindingCalled", {"name": "n"})])
        await session.close()

    async def test_connection_loss_fails_pending_and_later_commands(self):
        ws = FakeWebSocket()
        session = CdpSession(ws)
        pending = asyncio.ensure_future(session.send("Page.enable"))
        await asyncio.sleep(0)
        ws.end()
        with self.assertRaisesRegex(CdpError, "connection closed"):
            await pending
        self.assertTrue(session.closed)
        with self.assertRaisesRegex(CdpError, "session closed"):
            await session.send("Page.enable")

    async def test_unanswered_command_times_out(self):
        session = CdpSession(FakeWebSocket())
        with self.assertRaisesRegex(CdpError, "timed out"):
            await session.send("Page.enable", timeout=0.01)
        await session.close()

    async def test_close_does_not_wait_forever_for_a_peer_that_never_closes(self):
        closing = []

        async def closer():
            closing.append("started")
            await asyncio.Event().wait()

        session = CdpSession(FakeWebSocket(), closer=closer)
        await asyncio.wait_for(session.close(timeout=0.01), 1.0)
        self.assertEqual(closing, ["started"])
        self.assertTrue(session.closed)

    async def test_abort_gives_the_session_up_without_awaiting(self):
        closing = []

        async def closer():
            closing.append("started")

        session = CdpSession(FakeWebSocket(), closer=closer)
        pending = asyncio.ensure_future(session.send("Page.enable"))
        await asyncio.sleep(0)
        session.abort()  # synchronous: nothing may run in between
        self.assertTrue(session.closed)
        with self.assertRaisesRegex(CdpError, "connection closed"):
            await pending
        with self.assertRaisesRegex(CdpError, "session closed"):
            await session.send("Page.enable")
        await asyncio.sleep(0)
        self.assertTrue(session._reader.cancelled())
        self.assertEqual(closing, [])


class FakeSession:
    """CDP session double; ``page`` answers bridge calls like the real script."""

    def __init__(self, world, ws_url, on_event):
        self.world = world
        self.ws_url = ws_url
        self.on_event = on_event
        self.closed = False
        self.aborted = False
        self.commands = []

    def abort(self):
        self.closed = True
        self.aborted = True

    def _load(self):
        if self.on_event is not None:
            self.on_event("Page.loadEventFired", {})

    async def send(self, method, params=None, timeout=10.0):
        if self.closed:
            raise CdpError("session closed")
        params = params or {}
        self.commands.append((method, params))
        self.world.log.append((self.ws_url, method, params))
        if method in self.world.failing:
            raise CdpError(f"{method} failed: not supported")
        context = params.get("browserContextId")
        if context in self.world.unknown_contexts:
            raise CdpError(f"{method} failed: Failed to find browser context for id {context}")
        if method == "Page.addScriptToEvaluateOnNewDocument":
            return {"identifier": "bridge-script"}
        if method == "Runtime.evaluate":
            expression = params["expression"]
            if expression == BRIDGE:
                self.world.bridge_installed = True
                return {"result": {"type": "undefined"}}
            if "installedChunks" in expression:
                installed = self.world.bridge_installed
                return {
                    "result": {
                        "value": json.dumps(
                            {"finder": installed, "installedChunks": -1 if installed else None}
                        )
                    }
                }
            if not params.get("returnByValue"):
                return {"result": {"type": "undefined"}}
            if not self.world.bridge_installed:
                return {"result": {"value": json.dumps({"ok": False, "error": "bridge-missing"})}}
            call_args = expression.split("b.call(")[1]
            name = call_args.split(",")[0].strip('"')
            args_text = call_args.split(",", 1)[1]
            args = json.loads(args_text[: args_text.rindex("]") + 1])
            self.world.last_args = args
            return {"result": {"value": json.dumps(self.world.page(name))}}
        if method in ("Page.navigate", "Page.reload"):
            # The on-new-document script runs for the new document unless the
            # test simulates a lost registration.
            if self.world.hook_runs:
                self.world.bridge_installed = True
            self._load()
        if method == "Target.getTargetInfo":
            return {"targetInfo": {"targetId": params.get("targetId"), "browserContextId": "ctx-discord"}}
        return {}

    async def close(self):
        self.closed = True


class World:
    """The CEF debug port as the tab manager sees it."""

    def __init__(self):
        self.targets = [
            {"id": "shared", "title": "SharedJSContext", "url": "https://steamloopback.host/", "webSocketDebuggerUrl": "ws://shared"},
            {"id": "tab1", "title": "", "url": MARKER, "webSocketDebuggerUrl": "ws://tab1"},
        ]
        self.sessions = []
        self.log = []
        self.failing = set()
        self.unknown_contexts = set()
        self.bridge_installed = False
        self.hook_runs = True
        self.muted = False
        self.sleeps = []
        self.toggle_effect = "immediate"
        self.chat_replies = {}  # per-test overrides for chat bridge methods
        self.deaf = False
        self.volume = 100
        self.device = "dev-a"
        self.user_volumes = {}
        self.voice = {"noiseSuppression": True, "echoCancellation": True, "autoSensitivity": True, "sensitivity": -60.0}
        self.audio_effect = "immediate"  # or "late" (lands on the next sleep) or "ignored"
        self.audio_pending = []
        self.audio_polls_needed = 1  # store applies pending changes after this many sleeps
        self.audio_polls_seen = 0
        self.recorded = []
        self.last_args = []  # arguments of the most recent bridge call

    def _apply_audio(self, change):
        if self.audio_effect == "immediate":
            change()
        elif self.audio_effect == "late":
            self.audio_pending.append(change)

    async def connect(self, ws_url, on_event=None):
        session = FakeSession(self, ws_url, on_event)
        self.sessions.append(session)
        return session

    async def list_targets(self):
        return list(self.targets)

    async def browser_ws_url(self):
        return "ws://browser"

    async def sleep(self, seconds):
        self.sleeps.append(seconds)
        if self.toggle_effect == "pending":
            self.muted = not self.muted
            self.toggle_effect = "immediate"
        if self.audio_pending:
            self.audio_polls_seen += 1
            if self.audio_polls_seen >= self.audio_polls_needed:
                while self.audio_pending:
                    self.audio_pending.pop(0)()

    def page(self, name):
        if name in self.chat_replies:
            return self.chat_replies[name]
        args = self.last_args
        if name == "toggleDeafen":
            before = self.deaf
            self._apply_audio(lambda: setattr(self, "deaf", not before))
            return {"ok": True, "method": "flux", "before": before, "value": self.deaf, "matched": self.deaf != before}
        if name == "setOutputVolume":
            before, requested = self.volume, args[0]
            self._apply_audio(lambda: setattr(self, "volume", requested))
            return {"ok": True, "method": "flux", "before": before, "requested": requested,
                    "value": self.volume, "matched": self.volume == requested}
        if name == "setOutputDevice":
            before, requested = self.device, args[0]
            self._apply_audio(lambda: setattr(self, "device", requested))
            return {"ok": True, "method": "flux", "before": before, "requested": requested,
                    "value": self.device, "matched": self.device == requested}
        if name == "setUserVolume":
            user, requested = args
            before = self.user_volumes.get(user, 100)
            self._apply_audio(lambda: self.user_volumes.__setitem__(user, requested))
            value = self.user_volumes.get(user, 100)
            return {"ok": True, "method": "flux", "before": before, "requested": requested,
                    "value": value, "matched": value == requested}
        if name == "setVoiceSetting":
            key, requested = args
            before = self.voice[key]
            self._apply_audio(lambda: self.voice.__setitem__(key, requested))
            return {"ok": True, "method": "flux", "before": before, "requested": requested,
                    "value": self.voice[key], "matched": self.voice[key] == requested}
        if name == "readAudio":
            kind, arg, expected = args
            value = {
                "deaf": self.deaf,
                "outputVolume": self.volume,
                "outputDeviceId": self.device,
                "userVolume": self.user_volumes.get(arg, 100),
                **self.voice,
            }[kind]
            return {"ok": True, "value": value, "matched": value == expected}
        if name == "recordAudio":
            self.recorded.append(args[0])
            return {"ok": True, "recorded": args[0]}
        if name == "snapshot":
            return {
                "ok": True,
                "ready": True,
                "loggedIn": True,
                "path": "/channels/@me",
                "user": {"id": "1", "username": "me"},
                "friends": [{"id": "2", "username": "ada", "status": "online"}],
                "voice": {"mute": self.muted, "deaf": False, "source": "store"},
            }
        if name == "voice":
            return {"ok": True, "mute": self.muted, "deaf": False, "source": "store"}
        if name == "toggleMute":
            before = self.muted
            if self.toggle_effect == "immediate":
                self.muted = not self.muted
            return {"ok": True, "method": "flux", "before": before, "mute": self.muted}
        if name == "toggleMuteDom":
            before = self.muted
            self.muted = not self.muted
            return {"ok": True, "method": "dom", "before": before, "mute": self.muted}
        return {"ok": False, "error": "unknown-method"}

    def tab(self, events=None):
        return DiscordTab(
            BRIDGE,
            (events.append if events is not None else None),
            connect=self.connect,
            list_targets=self.list_targets,
            sleep=self.sleep,
        )


class DiscordTabTests(unittest.IsolatedAsyncioTestCase):
    async def test_attach_registers_bridge_before_navigating_to_discord(self):
        world = World()
        tab = world.tab()
        self.assertEqual(tab.state, DETACHED)
        await tab.attach(MARKER)
        self.assertEqual(tab.state, ATTACHED)
        self.assertEqual(tab.target_id, "tab1")
        methods = [method for method, _ in world.sessions[0].commands]
        self.assertEqual(
            methods[:5],
            ["Page.enable", "Runtime.enable", "Runtime.addBinding", "Page.addScriptToEvaluateOnNewDocument", "Page.navigate"],
        )
        self.assertIn("Runtime.evaluate", methods[5:])  # post-load bridge probe
        commands = dict(world.sessions[0].commands)
        self.assertEqual(commands["Runtime.addBinding"], {"name": BINDING_NAME})
        self.assertEqual(commands["Page.addScriptToEvaluateOnNewDocument"], {"source": BRIDGE})
        self.assertEqual(commands["Page.navigate"], {"url": DISCORD_APP_URL})
        self.assertEqual(world.sessions[0].ws_url, "ws://tab1")

    async def test_attach_waits_for_the_tab_to_show_up(self):
        world = World()
        tab_target = world.targets.pop()
        tab = world.tab()

        async def sleep(seconds):
            world.sleeps.append(seconds)
            if len(world.sleeps) == 2:
                world.targets.append(tab_target)

        tab._sleep = sleep
        await tab.attach(MARKER)
        self.assertEqual(tab.state, ATTACHED)
        self.assertEqual(tab.target_id, "tab1")
        self.assertEqual(len(world.sleeps), 2)

    async def test_attach_gives_up_when_the_tab_never_appears(self):
        world = World()
        world.targets.pop()
        tab = world.tab()
        with self.assertRaises(TabError):
            await tab.attach(MARKER, timeout=1.0)
        self.assertEqual(tab.state, DETACHED)
        self.assertEqual(world.sessions, [])

    async def test_failed_setup_closes_the_session(self):
        world = World()
        world.failing.add("Runtime.addBinding")
        tab = world.tab()
        with self.assertRaises(CdpError):
            await tab.attach(MARKER)
        self.assertTrue(world.sessions[0].closed)
        self.assertEqual(tab.state, DETACHED)

    async def test_snapshot_is_normalized(self):
        world = World()
        tab = world.tab()
        await tab.attach(MARKER)
        snapshot = await tab.snapshot()
        self.assertTrue(snapshot["loggedIn"])
        self.assertEqual(snapshot["friends"][0]["displayName"], "ada")
        self.assertEqual(snapshot["voice"]["mute"], False)
        self.assertEqual(snapshot["diag"]["errors"], [])

    async def test_calls_before_attach_fail_cleanly(self):
        tab = World().tab()
        with self.assertRaises(TabError):
            await tab.snapshot()

    async def test_reconnects_after_the_socket_drops_and_reinstalls_bridge(self):
        world = World()
        tab = world.tab()
        await tab.attach(MARKER)
        world.targets[1]["url"] = "https://discord.com/channels/@me"
        world.sessions[0].closed = True
        world.bridge_installed = False  # page loaded without our script

        snapshot = await tab.snapshot()
        self.assertTrue(snapshot["ready"])
        self.assertEqual(tab.state, ATTACHED)
        session = world.sessions[1]
        methods = [method for method, _ in session.commands]
        self.assertEqual(methods[:4], ["Page.enable", "Runtime.enable", "Runtime.addBinding", "Page.addScriptToEvaluateOnNewDocument"])
        self.assertNotIn("Page.navigate", methods)
        self.assertIn(("Runtime.evaluate", {"expression": BRIDGE}), session.commands)

    async def test_reload_destroys_the_view_for_recreate_instead_of_page_reload(self):
        # Page.reload in this hidden view stops mid-load (569 chunks vs 1340 on
        # a fresh attach), so reload tears down and the frontend recreates the
        # view through the first-attach path.
        world = World()
        tab = world.tab()
        await tab.attach(MARKER)
        discord_session = world.sessions[0]
        discord_session.commands.clear()

        result = await tab.reload()

        self.assertEqual(result, {"mode": "recreate"})
        self.assertEqual(tab.state, DETACHED)
        self.assertTrue(discord_session.closed)
        self.assertNotIn("Page.reload", [method for method, _ in discord_session.commands])
        shared = world.sessions[-1]
        self.assertEqual(shared.ws_url, "ws://shared")
        expressions = [params.get("expression", "") for _, params in shared.commands]
        self.assertTrue(any("__DECKY_DISCORD_VIEW__" in expr for expr in expressions))

    async def test_attach_after_reload_uses_the_fresh_attach_path(self):
        world = World()
        tab = world.tab()
        await tab.attach(MARKER)
        await tab.reload()
        world.targets[1]["url"] = "https://discord.com/channels/@me"
        second = "data:text/plain,decky-discord-second"
        world.targets.append({"id": "tab2", "title": "", "url": second, "webSocketDebuggerUrl": "ws://tab2"})
        await tab.attach(second)
        self.assertEqual(tab.state, ATTACHED)
        self.assertEqual(world.sessions[-1].ws_url, "ws://tab2")
        methods = [method for method, _ in world.sessions[-1].commands]
        self.assertIn("Page.addScriptToEvaluateOnNewDocument", methods)
        self.assertIn("Page.navigate", methods)

    async def test_vanished_tab_is_reported_lost(self):
        world = World()
        tab = world.tab()
        await tab.attach(MARKER)
        world.sessions[0].closed = True
        world.targets.pop()
        with self.assertRaises(TabError):
            await tab.snapshot()
        self.assertEqual(tab.state, LOST)

    async def test_reattach_closes_the_previous_tab(self):
        world = World()
        tab = world.tab()
        await tab.attach(MARKER)
        world.targets[1]["url"] = "https://discord.com/channels/@me"
        second = "data:text/plain,decky-discord-second"
        world.targets.append({"id": "tab2", "title": "", "url": second, "webSocketDebuggerUrl": "ws://tab2"})
        await tab.attach(second)
        self.assertTrue(world.sessions[0].closed)
        self.assertEqual(world.sessions[1].ws_url, "ws://tab2")
        self.assertIn(("Target.closeTarget", {"targetId": "tab1"}), world.sessions[1].commands)

    async def test_toggle_mute_reports_the_new_state(self):
        world = World()
        tab = world.tab()
        await tab.attach(MARKER)
        self.assertEqual(await tab.toggle_mute(), {"ok": True, "mute": True, "method": "flux", "error": None})
        self.assertEqual(world.sleeps, [])
        # Unmuting waits once to confirm Discord does not revert mute due to missing mic access.
        self.assertEqual(await tab.toggle_mute(), {"ok": True, "mute": False, "method": "flux", "error": None})
        self.assertEqual(world.sleeps, [1.0])

    async def test_toggle_mute_catches_unmute_revert_and_keeps_primary_method(self):
        world = World()
        world.muted = True
        tab = world.tab()
        await tab.attach(MARKER)

        def flaky_page(name):
            if name == "toggleMute":
                world.muted = False  # flips briefly then reverts
                return {"ok": True, "method": "flux", "before": True, "mute": False}
            if name == "voice":
                world.muted = True
                return {"ok": True, "mute": True, "deaf": False, "source": "store"}
            if name == "recordMute":
                return {"ok": True, "error": "no-mic-access"}
            return {"ok": False, "error": "unknown-method"}

        world.page = flaky_page
        result = await tab.toggle_mute()
        self.assertEqual(result, {"ok": False, "mute": True, "method": "flux", "error": "no-mic-access"})

    async def test_toggle_mute_waits_for_a_queued_dispatch_without_double_toggling(self):
        world = World()
        world.toggle_effect = "pending"
        tab = world.tab()
        await tab.attach(MARKER)
        result = await tab.toggle_mute()
        self.assertEqual(result, {"ok": True, "mute": True, "method": "flux", "error": None})
        self.assertTrue(world.muted)
        self.assertNotIn("toggleMuteDom", str(world.log))

    async def test_toggle_mute_falls_back_to_the_button_when_dispatch_does_nothing(self):
        world = World()
        world.toggle_effect = "never"
        tab = world.tab()
        await tab.attach(MARKER)
        result = await tab.toggle_mute()
        self.assertEqual(result, {"ok": True, "mute": True, "method": "flux+dom", "error": None})

    async def test_toggle_mute_failure_is_reported(self):
        world = World()
        tab = world.tab()
        await tab.attach(MARKER)
        world.page = lambda name: {"ok": False, "error": "no-mute-control"}
        result = await tab.toggle_mute()
        self.assertEqual(result, {"ok": False, "mute": None, "method": None, "error": "no-mute-control"})

    async def test_toggle_mute_unmutes_while_out_of_voice_with_idle_relay(self):
        world = World()
        world.muted = True
        tab = world.tab()
        await tab.attach(MARKER)

        def out_of_voice_page(name):
            if name == "toggleMute":
                world.muted = False
                return {"ok": True, "method": "flux", "before": True, "mute": False}
            if name == "voice":
                return {"ok": True, "mute": world.muted, "deaf": False, "inVoice": False, "source": "store", "relay": "idle"}
            if name == "recordMute":
                return {"ok": True, "error": None}
            return {"ok": False, "error": "unknown-method"}

        world.page = out_of_voice_page
        result = await tab.toggle_mute()
        self.assertEqual(result, {"ok": True, "mute": False, "method": "flux", "error": None})
        self.assertEqual(world.sleeps, [1.0])

    async def test_bridge_events_reach_the_callback(self):
        world = World()
        events = []
        tab = world.tab(events)
        await tab.attach(MARKER)
        on_event = world.sessions[0].on_event
        on_event("Runtime.bindingCalled", {"name": BINDING_NAME, "payload": '{"type": "voice", "mute": true}'})
        on_event("Runtime.bindingCalled", {"name": "someoneElse", "payload": '{"type": "voice"}'})
        on_event("Page.frameNavigated", {})
        self.assertEqual(events, [{"type": "voice", "mute": True}])

    async def test_toggle_mute_waits_for_the_mic_relay_handshake_before_judging_unmute(self):
        world = World()
        world.muted = True
        tab = world.tab()
        await tab.attach(MARKER)
        polls = []

        def page(name):
            if name == "toggleMute":
                return {"ok": True, "method": "flux", "before": True, "mute": True}
            if name == "voice":
                polls.append(len(world.sleeps))
                if len(polls) < 5:
                    return {"ok": True, "mute": True, "relay": "connecting"}
                world.muted = False  # relay delivered the stream, Discord unmutes
                return {"ok": True, "mute": False, "relay": "connected"}
            if name == "recordMute":
                return {"ok": True, "error": None}
            return {"ok": False, "error": "unknown-method"}

        world.page = page
        result = await tab.toggle_mute()
        self.assertEqual(result, {"ok": True, "mute": False, "method": "flux", "error": None})
        self.assertNotIn("toggleMuteDom", str(world.log))
        self.assertGreaterEqual(len(polls), 5)

    async def test_toggle_mute_does_not_click_the_button_after_a_failed_mic_relay(self):
        world = World()
        world.muted = True
        tab = world.tab()
        await tab.attach(MARKER)
        states = iter(["connecting", "connecting", "failed"])

        def page(name):
            if name == "toggleMute":
                return {"ok": True, "method": "flux", "before": True, "mute": True}
            if name == "voice":
                return {"ok": True, "mute": True, "relay": next(states, "failed")}
            if name == "recordMute":
                return {"ok": True, "error": "no-mic-access"}
            return {"ok": False, "error": "unknown-method"}

        world.page = page
        result = await tab.toggle_mute()
        self.assertEqual(result, {"ok": False, "mute": True, "method": "flux", "error": "no-mic-access"})
        self.assertNotIn("toggleMuteDom", str(world.log))

    async def test_toggle_mute_stops_waiting_for_a_relay_that_never_settles(self):
        world = World()
        world.muted = True
        tab = world.tab()
        await tab.attach(MARKER)

        def page(name):
            if name == "toggleMute":
                return {"ok": True, "method": "flux", "before": True, "mute": True}
            if name == "voice":
                return {"ok": True, "mute": True, "relay": "connecting"}
            if name == "recordMute":
                return {"ok": True, "error": None}
            return {"ok": False, "error": "unknown-method"}

        world.page = page
        result = await tab.toggle_mute()
        self.assertEqual(result, {"ok": False, "mute": True, "method": "flux", "error": "mute-unchanged"})
        self.assertLess(sum(world.sleeps), 10)
        self.assertNotIn("toggleMuteDom", str(world.log))

    async def test_relay_signals_are_delivered_while_toggle_mute_holds_the_lock(self):
        world = World()
        world.muted = True
        tab = world.tab()
        await tab.attach(MARKER)
        delivered = []
        release = asyncio.Event()

        async def sleep(seconds):
            world.sleeps.append(seconds)
            await release.wait()

        tab._sleep = sleep

        def page(name):
            if name == "toggleMute":
                return {"ok": True, "method": "flux", "before": True, "mute": True}
            if name == "micWebrtcAnswer":
                delivered.append(name)
                world.muted = False
                return {"ok": True}
            if name == "voice":
                return {"ok": True, "mute": world.muted, "relay": "connected" if delivered else "connecting"}
            if name == "recordMute":
                return {"ok": True, "error": None}
            return {"ok": False, "error": "unknown-method"}

        world.page = page
        toggle = asyncio.ensure_future(tab.toggle_mute())
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        self.assertFalse(toggle.done())  # parked in its first settle wait, lock held

        reply = await asyncio.wait_for(tab.call_nowait("micWebrtcAnswer", [{"type": "answer", "sdp": "v=0"}]), 1)
        self.assertEqual(reply, {"ok": True})
        release.set()
        self.assertEqual(await toggle, {"ok": True, "mute": False, "method": "flux", "error": None})

    async def test_call_nowait_falls_back_to_a_locked_call_without_an_open_session(self):
        world = World()
        tab = world.tab()
        await tab.attach(MARKER)
        world.targets[1]["url"] = "https://discord.com/channels/@me"
        world.sessions[0].closed = True
        reply = await tab.call_nowait("voice")
        self.assertTrue(reply["ok"])
        self.assertEqual(world.sessions[1].ws_url, "ws://tab1")

    async def test_close_drops_the_session_and_destroys_the_view(self):
        world = World()
        tab = world.tab()
        await tab.attach(MARKER)
        await tab.close(destroy_view=True)
        self.assertEqual(tab.state, DETACHED)
        self.assertTrue(world.sessions[0].closed)
        shared = world.sessions[1]
        self.assertEqual(shared.ws_url, "ws://shared")
        self.assertIn("__DECKY_DISCORD_VIEW__", shared.commands[0][1]["expression"])
        self.assertTrue(shared.closed)
        with self.assertRaises(TabError):
            await tab.snapshot()

    async def test_abandon_forgets_the_tab_without_awaiting_or_new_connections(self):
        world = World()
        tab = world.tab()
        await tab.attach(MARKER)
        tab.abandon()  # synchronous
        self.assertEqual(tab.state, DETACHED)
        self.assertIsNone(tab.target_id)
        self.assertTrue(world.sessions[0].aborted)
        self.assertEqual(len(world.sessions), 1)
        with self.assertRaises(TabError):
            await tab.snapshot()

    async def test_abandon_before_attach_is_a_no_op(self):
        tab = World().tab()
        tab.abandon()
        self.assertEqual(tab.state, DETACHED)

    async def test_destroy_view_runs_on_a_separate_event_loop(self):
        world = World()
        tab = world.tab()
        await tab.attach(MARKER)
        tab.abandon()
        # What plugin unload does: a private loop on a helper thread.
        await asyncio.to_thread(lambda: asyncio.run(tab.destroy_view()))
        shared = world.sessions[1]
        self.assertEqual(shared.ws_url, "ws://shared")
        self.assertIn("__DECKY_DISCORD_VIEW__", shared.commands[0][1]["expression"])
        self.assertTrue(shared.closed)


class ChatTabTests(unittest.IsolatedAsyncioTestCase):
    async def test_missing_channel_store_is_a_structured_read_error(self):
        world = World()
        world.chat_replies["recentMessages"] = {
            "ok": False,
            "error": "channel-store-missing",
            "channelId": None,
            "messages": [],
            "stores": {"channel": False, "guild": False, "messages": False, "actions": False},
        }
        tab = world.tab()
        await tab.attach(MARKER)
        reply = await tab.recent_messages(20)
        self.assertFalse(reply["ok"])
        self.assertEqual(reply["error"], "channel-store-missing")
        self.assertEqual(reply["messages"], [])
        self.assertEqual(reply["stores"]["channel"], False)

    async def test_send_reply_without_ok_is_a_failure_not_a_success(self):
        world = World()
        world.chat_replies["sendMessage"] = {"error": "boom"}
        tab = world.tab()
        await tab.attach(MARKER)
        self.assertEqual(await tab.send_message("hi"), {"ok": False, "error": "boom"})

    async def test_send_reply_with_a_non_boolean_ok_is_a_failure(self):
        world = World()
        world.chat_replies["sendMessage"] = {"ok": "yes"}
        tab = world.tab()
        await tab.attach(MARKER)
        self.assertEqual(await tab.send_message("hi"), {"ok": False, "error": None})

    async def test_unconfirmed_send_is_reported_not_confirmed(self):
        world = World()
        world.chat_replies["sendMessage"] = {"ok": False, "error": "not-confirmed"}
        tab = world.tab()
        await tab.attach(MARKER)
        self.assertEqual(await tab.send_message("hi"), {"ok": False, "error": "not-confirmed"})
class AudioTabTests(unittest.IsolatedAsyncioTestCase):
    async def _attached(self):
        world = World()
        tab = world.tab()
        await tab.attach(MARKER)
        return world, tab

    async def test_deafen_reports_the_readback_and_records_it(self):
        world, tab = await self._attached()
        result = await tab.toggle_deafen()
        self.assertEqual(
            result,
            {"ok": True, "action": "deafen", "method": "flux", "requested": None,
             "before": False, "value": True, "error": None, "detail": None},
        )
        self.assertTrue(world.deaf)
        self.assertEqual(world.sleeps, [])
        self.assertEqual(world.recorded[-1]["value"], True)

    async def test_deafen_is_not_confirmed_when_the_store_never_changes(self):
        world, tab = await self._attached()
        world.audio_effect = "ignored"
        result = await tab.toggle_deafen()
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"], "readback-mismatch")
        self.assertEqual(world.sleeps, [0.25, 0.5, 1.0])
        self.assertEqual(world.recorded[-1]["error"], "readback-mismatch")

    async def test_late_dispatch_is_confirmed_by_one_reread(self):
        world, tab = await self._attached()
        world.audio_effect = "late"
        result = await tab.set_output_volume(150)
        self.assertEqual(result["value"], 150)
        self.assertTrue(result["ok"])
        self.assertIsNone(result["error"])
        self.assertEqual(world.sleeps, [0.25])
        self.assertEqual(world.volume, 150)

    async def test_slow_store_update_is_confirmed_on_a_later_poll(self):
        world, tab = await self._attached()
        world.audio_effect = "late"
        world.audio_polls_needed = 2
        result = await tab.set_output_device("dev-b")
        self.assertTrue(result["ok"])
        self.assertIsNone(result["error"])
        self.assertEqual(world.sleeps, [0.25, 0.5])
        self.assertEqual(world.device, "dev-b")

    async def test_output_volume_is_set_and_read_back(self):
        world, tab = await self._attached()
        result = await tab.set_output_volume(150)
        self.assertEqual(
            result,
            {"ok": True, "action": "outputVolume", "method": "flux", "requested": 150,
             "before": 100, "value": 150, "error": None, "detail": None},
        )
        self.assertEqual(world.volume, 150)

    async def test_out_of_range_volume_never_reaches_the_page(self):
        world, tab = await self._attached()
        for bad in (-1, 201, "150", True, None):
            result = await tab.set_output_volume(bad)
            self.assertEqual(result["error"], "invalid-volume")
        self.assertEqual(world.volume, 100)
        self.assertEqual(world.recorded, [])

    async def test_output_device_is_set_and_bad_ids_are_refused(self):
        world, tab = await self._attached()
        result = await tab.set_output_device("dev-b")
        self.assertTrue(result["ok"])
        self.assertEqual(result["value"], "dev-b")
        self.assertEqual(world.device, "dev-b")
        self.assertEqual((await tab.set_output_device(""))["error"], "invalid-device")
        self.assertEqual(world.device, "dev-b")

    async def test_user_volume_is_set_for_one_user_and_read_back(self):
        world, tab = await self._attached()
        result = await tab.set_user_volume("42", 40)
        self.assertEqual(
            result,
            {"ok": True, "action": "userVolume", "method": "flux", "requested": 40,
             "before": 100, "value": 40, "error": None, "detail": None},
        )
        self.assertEqual(world.user_volumes, {"42": 40})
        # Numeric ids are accepted and sent as strings.
        self.assertTrue((await tab.set_user_volume(7, 80))["ok"])
        self.assertEqual(world.user_volumes["7"], 80)
        self.assertEqual((await tab.set_user_volume("bob", 40))["error"], "invalid-user")
        self.assertEqual((await tab.set_user_volume("42", 201))["error"], "invalid-volume")
        self.assertEqual(world.user_volumes, {"42": 40, "7": 80})

    async def test_voice_setting_is_set_and_read_back(self):
        world, tab = await self._attached()
        result = await tab.set_voice_setting("noiseSuppression", False)
        self.assertEqual(
            result,
            {"ok": True, "action": "noiseSuppression", "method": "flux", "requested": False,
             "before": True, "value": False, "error": None, "detail": None},
        )
        self.assertEqual(world.voice["noiseSuppression"], False)
        self.assertTrue((await tab.set_voice_setting("autoSensitivity", False))["ok"])
        result = await tab.set_voice_setting("sensitivity", -35)
        self.assertEqual((result["ok"], result["value"]), (True, -35.0))
        self.assertEqual(world.voice["sensitivity"], -35.0)
        self.assertEqual(world.recorded[-1]["action"], "sensitivity")

    async def test_bad_voice_settings_never_reach_the_page(self):
        world, tab = await self._attached()
        self.assertEqual((await tab.set_voice_setting("agc", True))["error"], "unknown-setting")
        self.assertEqual((await tab.set_voice_setting("noiseSuppression", "yes"))["error"], "invalid-value")
        self.assertEqual((await tab.set_voice_setting("sensitivity", 1))["error"], "invalid-value")
        self.assertEqual((await tab.set_voice_setting("sensitivity", True))["error"], "invalid-value")
        self.assertEqual(world.voice["sensitivity"], -60.0)
        self.assertEqual(world.voice["noiseSuppression"], True)
        self.assertEqual(world.recorded, [])


if __name__ == "__main__":
    unittest.main()
