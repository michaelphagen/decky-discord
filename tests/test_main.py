"""Backend entrypoint against a fake ``decky`` module: what reaches the frontend and the log."""

import asyncio
import importlib
import json
import sys
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
CONTRACT = json.loads((ROOT / "tests" / "fixtures" / "webrtc_contract.json").read_text(encoding="utf-8"))


class FakeLogger:
    def __init__(self):
        self.lines = []

    def _log(self, message, *args):
        self.lines.append(message % args if args else message)

    info = warning = debug = error = _log


class FakeTab:
    state = "attached"
    target_id = "tab1"
    last_bridge_probe = None

    def __init__(self):
        self.answers = []
        self.attached = []

    async def attach(self, marker_url):
        self.attached.append(marker_url)

    async def call_nowait(self, method, args=None):
        self.answers.append((method, args))
        return {"ok": True}


class UnloadTab:
    """Tab double for unload: ``destroy`` is awaited on the helper thread's loop."""

    def __init__(self, destroy=None):
        self.calls = []
        self._destroy = destroy

    def abandon(self):
        self.calls.append("abandon")

    async def destroy_view(self):
        self.calls.append("destroy_view")
        if self._destroy is not None:
            await self._destroy()


class FakeWatchdog:
    instances = []

    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.started_on = None
        self.deadlines = []
        FakeWatchdog.instances.append(self)

    def start(self, loop):
        self.started_on = loop

    def arm_deadline(self, seconds):
        self.deadlines.append(seconds)


def run_without_suspending(coro):
    """Drive a coroutine one step; it must finish without yielding to an event loop."""
    try:
        coro.send(None)
    except StopIteration as stop:
        return stop.value
    coro.close()
    raise AssertionError("coroutine suspended instead of finishing in one step")


def load_main():
    """Import a fresh ``main`` with ``decky`` replaced; returns (module, fake decky)."""
    fake = types.ModuleType("decky")
    fake.DECKY_PLUGIN_DIR = str(ROOT)
    fake.DECKY_PLUGIN_SETTINGS_DIR = str(ROOT / "test-settings")
    fake.logger = FakeLogger()
    fake.emitted = []

    async def emit(event, *args):
        fake.emitted.append((event, args))

    fake.emit = emit
    sys.modules["decky"] = fake
    sys.path.insert(0, str(ROOT))
    try:
        sys.modules.pop("main", None)
        module = importlib.import_module("main")
    finally:
        sys.path.remove(str(ROOT))
        sys.modules.pop("main", None)
    return module, fake


class EmitContractTests(unittest.IsolatedAsyncioTestCase):
    async def test_state_events_are_emitted_under_deckcord_state_event(self):
        main, decky = load_main()
        plugin = main.Plugin()
        tab = plugin._get_tab()
        offer_state = CONTRACT["tabToFrontend"]["valid"][0]
        tab._on_event({"type": "state", "state": offer_state})
        tab._on_event({"type": "input-focus"})
        # Voice/mute changes are forwarded as voice state so the
        # frontend can release the SharedJSContext mic while muted.
        tab._on_event({"type": "voice", "mute": True})
        tab._on_event({"type": "voice", "mute": True, "deaf": False})
        await asyncio.gather(*list(plugin._emit_tasks))

        self.assertEqual(
            decky.emitted,
            [
                (CONTRACT["event"], (offer_state,)),
                (CONTRACT["event"], ({"inputFocus": True},)),
                (CONTRACT["event"], ({"voice": {"mute": True}},)),
                (CONTRACT["event"], ({"voice": {"mute": True, "deaf": False}},)),
            ],
        )
        self.assertEqual(main.STATE_EVENT, CONTRACT["event"])
        self.assertFalse(any("breaks the relay contract" in line for line in decky.logger.lines))

    async def test_invalid_voice_events_fall_back_to_a_bare_refresh(self):
        main, decky = load_main()
        plugin = main.Plugin()
        tab = plugin._get_tab()
        tab._on_event({"type": "voice", "mute": "yes"})
        await asyncio.gather(*list(plugin._emit_tasks))

        self.assertEqual(decky.emitted, [(CONTRACT["event"], ({"refresh": "voice"},))])
        self.assertTrue(any("breaks the relay contract" in line for line in decky.logger.lines))

    async def test_request_mic_relay_reaches_the_tab(self):
        main, decky = load_main()
        plugin = main.Plugin()
        plugin.tab = FakeTab()
        self.assertEqual(await plugin.request_mic_relay(), {"ok": True, "error": None})
        self.assertEqual(plugin.tab.answers, [("requestMicRelay", [])])
        self.assertTrue(any("request_mic_relay" in line for line in decky.logger.lines))

    async def test_malformed_webrtc_offers_are_flagged_in_the_log(self):
        main, decky = load_main()
        plugin = main.Plugin()
        plugin._get_tab()._on_event({"type": "state", "state": {"webrtc": {"offer": {"type": "answer", "sdp": "v=0"}}}})
        await asyncio.gather(*list(plugin._emit_tasks))
        self.assertTrue(any("breaks the relay contract" in line for line in decky.logger.lines))


class VoiceSettingCallableTests(unittest.IsolatedAsyncioTestCase):
    async def test_set_voice_setting_forwards_to_the_tab(self):
        main, _ = load_main()
        plugin = main.Plugin()
        calls = []

        class Tab:
            async def set_voice_setting(self, key, value):
                calls.append((key, value))
                return {"ok": True, "action": key, "error": None}

        plugin.tab = Tab()
        result = await plugin.set_voice_setting("sensitivity", -40)
        self.assertEqual(result, {"ok": True, "action": "sensitivity", "error": None})
        self.assertEqual(calls, [("sensitivity", -40)])


class MicWebrtcAnswerTests(unittest.IsolatedAsyncioTestCase):
    async def test_valid_answers_reach_the_tab_without_the_lock(self):
        main, _ = load_main()
        plugin = main.Plugin()
        plugin.tab = FakeTab()
        for answer in CONTRACT["frontendToTab"]["valid"]:
            self.assertEqual(await plugin.mic_webrtc_answer(answer), {"ok": True, "error": None})
        self.assertEqual(
            plugin.tab.answers,
            [("micWebrtcAnswer", [answer]) for answer in CONTRACT["frontendToTab"]["valid"]],
        )

    async def test_malformed_answers_are_refused_and_logged(self):
        main, decky = load_main()
        plugin = main.Plugin()
        plugin.tab = FakeTab()
        for answer in CONTRACT["frontendToTab"]["invalid"]:
            reply = await plugin.mic_webrtc_answer(answer)
            self.assertFalse(reply["ok"])
            self.assertTrue(reply["error"].startswith("invalid-answer: "), reply)
        self.assertEqual(plugin.tab.answers, [])
        self.assertTrue(any("mic_webrtc_answer breaks the relay contract" in line for line in decky.logger.lines))

    async def test_attach_tab_does_not_run_cdp_mic_grant_or_reload(self):
        main, _ = load_main()
        plugin = main.Plugin()
        plugin.tab = FakeTab()
        state = await plugin.attach_tab("data:text/plain,marker")
        self.assertEqual(
            state,
            {
                "tab": "attached",
                "snapshot": None,
                "error": None,
                "settings": {"enabled": True, "autoStart": True, "showGameActivity": True},
            },
        )
        self.assertEqual(plugin.tab.attached, ["data:text/plain,marker"])
        self.assertFalse(hasattr(plugin, "grant_microphone"))

    async def test_frontend_log_lines_are_mirrored(self):
        main, decky = load_main()
        await main.Plugin().log_frontend('Decky Discord [mic] offer-received {"sdpLength":9}')
        self.assertIn('[frontend] Decky Discord [mic] offer-received {"sdpLength":9}', decky.logger.lines)

    async def test_finder_counts_are_logged_once_per_change(self):
        main, decky = load_main()
        plugin = main.Plugin()
        modules = {
            "runtimes": 4,
            "factories": 14553,
            "cached": 5100,
            "examined": 14553,
            "matched": 11,
            "captured": 0,
            "failed": 0,
            "matchedIds": [{"id": "123", "named": ["UserStore"], "shaped": []}],
        }
        snapshot = {"diag": {"stores": ["UserStore"], "modules": modules}}

        class SnapshotTab(FakeTab):
            async def snapshot(self):
                return snapshot

        plugin.tab = SnapshotTab()
        await plugin.get_state()
        await plugin.get_state()
        finder = [line for line in decky.logger.lines if line.startswith("Store finder:")]
        self.assertEqual(len(finder), 1)
        self.assertIn("runtimes=4 factories=14553 cached=5100 examined=14553 matched=11 captured=0 failed=0", finder[0])
        self.assertIn("'named': ['UserStore']", finder[0])

        modules["cached"] = 5200
        await plugin.get_state()
        finder = [line for line in decky.logger.lines if line.startswith("Store finder:")]
        self.assertEqual(len(finder), 2)

        # A snapshot without finder diag is not an error.
        snapshot.pop("diag")
        self.assertIsNone((await plugin.get_state())["error"])

    async def test_emit_tasks_are_isolated_per_plugin_instance(self):
        main, _ = load_main()
        first = main.Plugin()
        second = main.Plugin()
        self.assertIsNot(first._emit_tasks, second._emit_tasks)


class UnloadTests(unittest.TestCase):
    """``_unload`` must finish in one step: a suspension hands the loop to the loader's EOF spin."""

    def test_unload_finishes_without_suspending_and_tears_the_tab_down(self):
        main, decky = load_main()
        plugin = main.Plugin()
        tab = plugin.tab = UnloadTab()
        run_without_suspending(plugin._unload())
        self.assertEqual(tab.calls, ["abandon", "destroy_view"])
        self.assertIsNone(plugin.tab)
        self.assertIn("Discord tab torn down", decky.logger.lines)

    def test_unload_without_a_tab_finishes_without_suspending(self):
        main, decky = load_main()
        run_without_suspending(main.Plugin()._unload())
        self.assertEqual(decky.logger.lines, ["Decky Discord backend unloading"])

    def test_unload_is_bounded_when_the_view_destroy_never_answers(self):
        main, decky = load_main()
        main.UNLOAD_TEARDOWN_TIMEOUT = 0.05
        main.UNLOAD_JOIN_GRACE = 0.05

        async def never():
            await asyncio.Event().wait()

        plugin = main.Plugin()
        plugin.tab = UnloadTab(never)
        started = time.monotonic()
        run_without_suspending(plugin._unload())
        self.assertLess(time.monotonic() - started, 1.0)
        self.assertIsNone(plugin.tab)
        self.assertIn("Discord tab teardown failed: timed out", decky.logger.lines)

    def test_unload_is_bounded_when_the_helper_thread_itself_is_stuck(self):
        main, decky = load_main()
        main.UNLOAD_TEARDOWN_TIMEOUT = 0.05
        main.UNLOAD_JOIN_GRACE = 0.05
        release = threading.Event()

        async def stuck():
            release.wait(10)  # blocks the helper loop: its own timeout cannot fire

        plugin = main.Plugin()
        plugin.tab = UnloadTab(stuck)
        started = time.monotonic()
        try:
            run_without_suspending(plugin._unload())
            elapsed = time.monotonic() - started
        finally:
            release.set()
        self.assertLess(elapsed, 1.0)
        self.assertIn("Discord tab teardown failed: timed out", decky.logger.lines)

    def test_unload_logs_a_failed_view_destroy(self):
        main, decky = load_main()

        async def boom():
            raise RuntimeError("SharedJSContext is gone")

        plugin = main.Plugin()
        plugin.tab = UnloadTab(boom)
        run_without_suspending(plugin._unload())
        self.assertIn("Discord tab teardown failed: SharedJSContext is gone", decky.logger.lines)

    def test_unload_arms_the_watchdog_deadline_before_the_teardown(self):
        main, _ = load_main()
        plugin = main.Plugin()
        watchdog = plugin._watchdog = FakeWatchdog()
        seen = []

        async def destroy():
            seen.append(list(watchdog.deadlines))

        plugin.tab = UnloadTab(destroy)
        run_without_suspending(plugin._unload())
        self.assertEqual(seen, [[main.UNLOAD_DEADLINE]])
        # Below the loader's 5 s SIGKILL, and after the blocking teardown is over.
        self.assertLess(main.UNLOAD_DEADLINE, 5.0)
        self.assertLess(main.UNLOAD_TEARDOWN_TIMEOUT + main.UNLOAD_JOIN_GRACE, main.UNLOAD_DEADLINE)


class VoiceRebuildTests(unittest.IsolatedAsyncioTestCase):
    async def _plugin(self):
        main, decky = load_main()
        main.VOICE_REBUILD_DELAY_S = 0.01
        plugin = main.Plugin()
        reloads = []

        async def reload_tab():
            reloads.append(True)
            return {"ok": True}

        plugin.reload_tab = reload_tab
        return plugin, plugin._get_tab()._on_event, reloads

    async def test_leaving_voice_rebuilds_the_tab_once(self):
        plugin, forward, reloads = await self._plugin()
        forward({"type": "voice", "mute": True, "inVoice": False})  # never joined: no rebuild
        forward({"type": "voice", "mute": False, "inVoice": True})
        forward({"type": "voice", "mute": True, "inVoice": False})
        forward({"type": "voice", "mute": True, "deaf": True, "inVoice": False})
        await asyncio.sleep(0.05)
        self.assertEqual(reloads, [True])

    async def test_a_channel_switch_does_not_rebuild(self):
        plugin, forward, reloads = await self._plugin()
        forward({"type": "voice", "mute": False, "inVoice": True})
        forward({"type": "voice", "mute": False, "inVoice": False})
        forward({"type": "voice", "mute": False, "inVoice": True})
        await asyncio.sleep(0.05)
        self.assertEqual(reloads, [])


class UnloadEventTests(unittest.IsolatedAsyncioTestCase):
    async def test_main_starts_the_loop_watchdog_once(self):
        main, decky = load_main()
        FakeWatchdog.instances = []
        main.LoopWatchdog = FakeWatchdog
        plugin = main.Plugin()
        await plugin._main()
        await plugin._main()
        self.assertEqual(len(FakeWatchdog.instances), 1)
        self.assertIs(plugin._watchdog.started_on, asyncio.get_running_loop())
        self.assertEqual(plugin._watchdog.kwargs, {"log": decky.logger.error})

    async def test_unload_cancels_pending_emits_and_drops_later_events(self):
        main, decky = load_main()
        gate = asyncio.Event()

        async def blocked_emit(event, *args):
            await gate.wait()
            decky.emitted.append((event, args))

        decky.emit = blocked_emit
        plugin = main.Plugin()
        forward = plugin._get_tab()._on_event
        forward({"type": "voice"})
        await asyncio.sleep(0)
        pending = list(plugin._emit_tasks)
        self.assertEqual(len(pending), 1)

        plugin.tab = UnloadTab()
        run_without_suspending(plugin._unload())
        forward({"type": "voice"})
        self.assertEqual(plugin._emit_tasks, set())

        gate.set()
        await asyncio.gather(*pending, return_exceptions=True)
        self.assertTrue(pending[0].cancelled())
        self.assertEqual(decky.emitted, [])

    async def test_pending_emits_are_capped_while_the_loader_is_not_reading(self):
        main, decky = load_main()
        gate = asyncio.Event()

        async def blocked_emit(event, *args):
            await gate.wait()
            decky.emitted.append((event, args))

        decky.emit = blocked_emit
        plugin = main.Plugin()
        forward = plugin._get_tab()._on_event
        for _ in range(main.MAX_PENDING_EMITS + 25):
            forward({"type": "voice"})
        self.assertEqual(len(plugin._emit_tasks), main.MAX_PENDING_EMITS)
        drops = [line for line in decky.logger.lines if line.startswith("Dropping state events")]
        self.assertEqual(len(drops), 1)

        gate.set()
        await asyncio.gather(*list(plugin._emit_tasks))
        self.assertEqual(len(decky.emitted), main.MAX_PENDING_EMITS)
        # Once the backlog drained, events flow again.
        forward({"type": "voice"})
        await asyncio.gather(*list(plugin._emit_tasks))
        self.assertEqual(len(decky.emitted), main.MAX_PENDING_EMITS + 1)


class CloseTab(FakeTab):
    """A FakeTab whose close() records destroy_view and can be made to fail."""

    def __init__(self, fail=False, state="attached"):
        super().__init__()
        self.state = state
        self.fail = fail
        self.closes = []

    async def close(self, destroy_view=False):
        self.closes.append(destroy_view)
        if self.fail:
            raise RuntimeError("cdp gone")
        self.state = "detached"


class SetSettingsTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self._dir = tempfile.TemporaryDirectory()
        self.addCleanup(self._dir.cleanup)

    def make_plugin(self, main, tab=None):
        # Keep the settings file out of the repo: point SETTINGS_PATH at a temp dir.
        main.SETTINGS_PATH = Path(self._dir.name) / "settings.json"
        plugin = main.Plugin()
        plugin.tab = tab
        return plugin

    async def test_disable_closes_the_attached_tab(self):
        main, decky = load_main()
        tab = CloseTab()
        plugin = self.make_plugin(main, tab)
        result = await plugin.set_settings({"enabled": False})
        self.assertEqual(tab.closes, [True])
        self.assertEqual(tab.state, "detached")
        self.assertEqual(result, {"enabled": False, "autoStart": True, "showGameActivity": True, "tab": "detached"})
        self.assertFalse(load_settings_file(main)["enabled"])
        self.assertIn("Discord tab closed on disable (state=detached)", decky.logger.lines)

    async def test_second_disable_with_no_tab_is_a_noop(self):
        main, decky = load_main()
        plugin = self.make_plugin(main, None)
        first = await plugin.set_settings({"enabled": False})
        second = await plugin.set_settings({"enabled": False})
        self.assertEqual(first["tab"], "detached")
        self.assertEqual(second, {"enabled": False, "autoStart": True, "showGameActivity": True, "tab": "detached"})
        self.assertFalse(any("teardown on disable failed" in line for line in decky.logger.lines))

    async def test_second_disable_after_close_does_not_close_again(self):
        main, _ = load_main()
        tab = CloseTab()
        plugin = self.make_plugin(main, tab)
        await plugin.set_settings({"enabled": False})
        result = await plugin.set_settings({"enabled": False})
        self.assertEqual(tab.closes, [True])
        self.assertEqual(result["tab"], "detached")

    async def test_enable_never_attaches(self):
        main, _ = load_main()
        detached = CloseTab(state="detached")
        plugin = self.make_plugin(main, detached)
        result = await plugin.set_settings({"enabled": True})
        self.assertEqual(detached.attached, [])
        self.assertEqual(detached.closes, [])
        self.assertEqual(result, {"enabled": True, "autoStart": True, "showGameActivity": True, "tab": "detached"})

        plugin.tab = None
        result = await plugin.set_settings({"enabled": True})
        self.assertIsNone(plugin.tab)
        self.assertEqual(result["tab"], "detached")

    async def test_enable_with_attached_tab_reports_its_state_without_closing(self):
        main, _ = load_main()
        tab = CloseTab()
        plugin = self.make_plugin(main, tab)
        result = await plugin.set_settings({"enabled": True})
        self.assertEqual(tab.closes, [])
        self.assertEqual(result["tab"], "attached")

    async def test_close_failure_is_warned_not_raised(self):
        main, decky = load_main()
        tab = CloseTab(fail=True)
        plugin = self.make_plugin(main, tab)
        result = await plugin.set_settings({"enabled": False})
        self.assertEqual(tab.closes, [True])
        self.assertFalse(result["enabled"])
        self.assertEqual(result["tab"], "attached")
        self.assertIn("Discord tab teardown on disable failed: cdp gone", decky.logger.lines)

    async def test_close_tab_still_destroys_the_view(self):
        main, _ = load_main()
        tab = CloseTab()
        plugin = self.make_plugin(main, tab)
        state = await plugin.close_tab()
        self.assertEqual(tab.closes, [True])
        self.assertEqual(state["tab"], "detached")


def load_settings_file(main):
    return json.loads(main.SETTINGS_PATH.read_text(encoding="utf-8"))

class ChatTab:
    """Stands in for DiscordTab; answers with the replies the test sets."""

    def __init__(self, recent=None, send=None, raises=None):
        self._recent = recent
        self._send = send
        self._raises = raises
        self.sent_texts = []

    async def recent_messages(self, limit):
        if self._raises:
            raise self._raises
        return self._recent

    async def send_message(self, text):
        self.sent_texts.append(text)
        if self._raises:
            raise self._raises
        return self._send


class ChatEntryPointTests(unittest.IsolatedAsyncioTestCase):
    def plugin(self, tab):
        module, _ = load_main()
        plugin = module.Plugin()
        plugin.tab = tab
        return plugin

    async def test_reply_without_ok_is_a_structured_failure_not_a_key_error(self):
        tab = ChatTab(send={})
        result = await self.plugin(tab).send_chat_message("hello")
        self.assertEqual(result, {"ok": False, "error": None})
        self.assertEqual(tab.sent_texts, ["hello"])

    async def test_non_boolean_ok_from_the_bridge_is_not_a_success(self):
        tab = ChatTab(send={"ok": "yes", "error": None})
        result = await self.plugin(tab).send_chat_message("hello")
        self.assertFalse(result["ok"])

    async def test_unconfirmed_send_passes_its_error_through(self):
        tab = ChatTab(send={"ok": False, "error": "not-confirmed"})
        self.assertEqual(
            await self.plugin(tab).send_chat_message("hello"),
            {"ok": False, "error": "not-confirmed"},
        )

    async def test_blank_text_is_refused_before_it_reaches_the_tab(self):
        tab = ChatTab(send={"ok": True, "error": None})
        result = await self.plugin(tab).send_chat_message("   ")
        self.assertEqual(result, {"ok": False, "error": "message is empty"})
        self.assertEqual(tab.sent_texts, [])

    async def test_exception_in_the_tab_becomes_a_structured_failure(self):
        tab = ChatTab(raises=RuntimeError("Discord tab is gone"))
        result = await self.plugin(tab).send_chat_message("hello")
        self.assertEqual(result, {"ok": False, "error": "Discord tab is gone"})

    async def test_missing_channel_store_reaches_the_frontend_as_a_structured_error(self):
        recent = {
            "ok": False,
            "error": "channel-store-missing",
            "channelId": None,
            "messages": [],
            "stores": {"channel": False, "guild": False, "messages": False, "actions": False},
        }
        result = await self.plugin(ChatTab(recent=recent)).get_recent_messages(20)
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"], "channel-store-missing")
        self.assertEqual(result["messages"], [])

    async def test_read_exception_becomes_the_full_read_shape(self):
        result = await self.plugin(ChatTab(raises=RuntimeError("boom"))).get_recent_messages(20)
        self.assertEqual(
            result,
            {
                "ok": False,
                "error": "boom",
                "channelId": None,
                "messages": [],
                "stores": {"channel": False, "guild": False, "messages": False, "actions": False},
            },
        )


class DmTab:
    """Fake tab that records every bridge call; never reaches Discord."""

    def __init__(self, reply=None, raises=None):
        self.reply = reply
        self.raises = raises
        self.calls = []

    async def call(self, method, args=None):
        self.calls.append((method, args))
        if self.raises:
            raise self.raises
        return self.reply


class OpenDmTests(unittest.IsolatedAsyncioTestCase):
    def plugin(self, tab):
        module, _ = load_main()
        plugin = module.Plugin()
        plugin.tab = tab
        return plugin

    async def test_confirmed_open_is_ok_and_only_openDm_is_called(self):
        tab = DmTab(reply={"ok": True, "error": None, "path": "/channels/@me/555"})
        result = await self.plugin(tab).open_dm("2")
        self.assertEqual(result, {"ok": True, "error": None})
        self.assertEqual(tab.calls, [("openDm", ["2"])])

    async def test_no_channel_store_is_a_structured_failure(self):
        tab = DmTab(reply={"ok": False, "error": "channel-store-missing", "path": None})
        result = await self.plugin(tab).open_dm("2")
        self.assertEqual(result, {"ok": False, "error": "channel-store-missing"})

    async def test_non_boolean_ok_is_not_a_success(self):
        tab = DmTab(reply={"ok": "yes", "error": None})
        result = await self.plugin(tab).open_dm("2")
        self.assertFalse(result["ok"])

    async def test_tab_exception_becomes_a_structured_failure(self):
        tab = DmTab(raises=RuntimeError("Discord tab is gone"))
        result = await self.plugin(tab).open_dm("2")
        self.assertEqual(result, {"ok": False, "error": "Discord tab is gone"})


class VoiceBridge:
    """Stands in for the bridge's voice methods: which channel the user is in.

    ``applies=False`` models Discord ignoring the dispatch, which the read-back
    must catch.
    """

    def __init__(self, current=None, voice_channels=("302",), applies=True):
        self.current = current
        self.voice_channels = set(voice_channels)
        self.applies = applies
        self.selects = []
        self.recorded = []

    async def call(self, method, args=None):
        args = args or []
        if method == "checkVoiceTarget":
            ok = args[1] in self.voice_channels
            return {"ok": ok, "error": None if ok else "not-a-voice-channel"}
        if method == "voiceChannel":
            return {
                "ok": True,
                "id": self.current,
                "name": "Lounge" if self.current else "",
                "guildId": "100" if self.current else None,
                "members": [],
            }
        if method == "selectVoiceChannel":
            self.selects.append(tuple(args))
            if self.applies:
                self.current = args[1]
            return {"ok": True, "error": None, "action": "VOICE_CHANNEL_SELECT"}
        if method == "recordVoiceAction":
            self.recorded.append(args[0])
            return {"ok": True, **args[0]}
        raise AssertionError(f"unexpected bridge call: {method}")


class VoiceTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.main, self.decky = load_main()
        # Real read-back timing is seconds; the fake answers at once.
        patcher = mock.patch.multiple(self.main, VOICE_SETTLE_STEP=0.01, VOICE_SETTLE_TIMEOUT=0.05)
        patcher.start()
        self.addCleanup(patcher.stop)

    def plugin(self, bridge):
        plugin = self.main.Plugin()
        plugin.tab = bridge
        return plugin

    async def test_join_from_outside_a_channel_dispatches_once_and_reads_it_back(self):
        bridge = VoiceBridge()
        self.assertEqual(await self.plugin(bridge).join_voice("100", "302"), {"ok": True, "error": None})
        self.assertEqual(bridge.selects, [("100", "302")])
        self.assertEqual(bridge.current, "302")
        self.assertEqual(bridge.recorded, [{"ok": True, "action": "join", "channelId": "302", "error": None}])

    async def test_joining_while_in_another_channel_leaves_first_then_joins(self):
        bridge = VoiceBridge(current="301", voice_channels=("301", "302"))
        self.assertEqual(await self.plugin(bridge).join_voice("100", "302"), {"ok": True, "error": None})
        self.assertEqual(bridge.selects, [(None, None), ("100", "302")])
        self.assertEqual(bridge.current, "302")
        self.assertEqual(bridge.recorded, [{"ok": True, "action": "join", "channelId": "302", "error": None}])

    async def test_joining_the_channel_already_joined_dispatches_nothing(self):
        bridge = VoiceBridge(current="302")
        self.assertEqual(await self.plugin(bridge).join_voice("100", "302"), {"ok": True, "error": None})
        self.assertEqual(bridge.selects, [])
        self.assertEqual(bridge.recorded, [])

    async def test_leave_while_connected_clears_the_channel(self):
        bridge = VoiceBridge(current="302")
        self.assertEqual(await self.plugin(bridge).leave_voice(), {"ok": True, "error": None})
        self.assertEqual(bridge.selects, [(None, None)])
        self.assertIsNone(bridge.current)
        self.assertEqual(bridge.recorded, [{"ok": True, "action": "leave", "channelId": "302", "error": None}])

    async def test_leave_while_not_connected_is_a_clean_noop(self):
        bridge = VoiceBridge()
        self.assertEqual(await self.plugin(bridge).leave_voice(), {"ok": True, "error": None})
        self.assertEqual(bridge.selects, [])
        self.assertEqual(bridge.recorded, [])

    async def test_a_target_that_is_not_a_voice_channel_is_refused_before_leaving(self):
        bridge = VoiceBridge(current="302", voice_channels=("302",))
        result = await self.plugin(bridge).join_voice("100", "301")
        self.assertEqual(result, {"ok": False, "error": "not-a-voice-channel"})
        self.assertEqual(bridge.selects, [])
        self.assertEqual(bridge.current, "302")
        self.assertEqual(
            bridge.recorded,
            [{"ok": False, "action": "join", "channelId": "301", "error": "not-a-voice-channel"}],
        )

    async def test_discord_ignoring_the_select_is_a_readback_mismatch(self):
        bridge = VoiceBridge(applies=False)
        result = await self.plugin(bridge).join_voice("100", "302")
        self.assertEqual(result, {"ok": False, "error": "readback-mismatch"})
        self.assertEqual(
            bridge.recorded,
            [{"ok": False, "action": "join", "channelId": "302", "error": "readback-mismatch"}],
        )

    async def test_malformed_ids_are_refused_before_the_tab_is_touched(self):
        bridge = VoiceBridge(current="301")
        plugin = self.plugin(bridge)
        self.assertEqual(await plugin.join_voice("100", "not-an-id"), {"ok": False, "error": "invalid-voice-target"})
        self.assertEqual(await plugin.join_voice("", "302"), {"ok": False, "error": "invalid-voice-target"})
        self.assertEqual(bridge.selects, [])
        self.assertEqual(bridge.current, "301")

    async def test_a_tab_failure_is_reported_as_an_error(self):
        class Broken(VoiceBridge):
            async def call(self, method, args=None):
                raise RuntimeError("Discord tab is gone")

        result = await self.plugin(Broken()).leave_voice()
        self.assertEqual(result, {"ok": False, "error": "Discord tab is gone"})


if __name__ == "__main__":
    unittest.main()
