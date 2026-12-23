import json
import re
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "py_modules"))

from decky_discord.protocol import (  # noqa: E402
    BINDING_NAME,
    MAX_FRIENDS,
    STATE_EVENT,
    build_call_expression,
    MAX_CHAT_CHARS,
    find_target,
    normalize_messages,
    normalize_outgoing_text,
    normalize_snapshot,
    validate_device_id,
    validate_user_id,
    validate_voice_value,
    validate_volume,
    parse_binding_event,
    parse_evaluate_result,
    webrtc_answer_problem,
    webrtc_offer_problem,
)

ROOT = Path(__file__).resolve().parent.parent
CONTRACT = json.loads((ROOT / "tests" / "fixtures" / "webrtc_contract.json").read_text(encoding="utf-8"))

TARGETS = [
    {"id": "A", "title": "SharedJSContext", "url": "https://steamloopback.host/index.html", "webSocketDebuggerUrl": "ws://a"},
    {"id": "B", "title": "discord", "url": "data:text/plain,decky-discord-x1", "webSocketDebuggerUrl": "ws://b"},
    {"id": "C", "title": "busy", "url": "data:text/plain,decky-discord-x2"},
]


class FindTargetTests(unittest.TestCase):
    def test_matches_by_url_id_and_title(self):
        self.assertEqual(find_target(TARGETS, url="data:text/plain,decky-discord-x1")["id"], "B")
        self.assertEqual(find_target(TARGETS, target_id="A")["title"], "SharedJSContext")
        self.assertEqual(find_target(TARGETS, title="SharedJSContext")["id"], "A")

    def test_skips_targets_that_cannot_be_debugged(self):
        # Another debugger already holds C, so it has no websocket URL.
        self.assertIsNone(find_target(TARGETS, url="data:text/plain,decky-discord-x2"))

    def test_no_match_and_malformed_entries(self):
        self.assertIsNone(find_target(TARGETS, target_id="Z"))
        self.assertIsNone(find_target([None, "x", {}], target_id="A"))


class CallExpressionTests(unittest.TestCase):
    def test_embeds_method_and_json_arguments(self):
        expression = build_call_expression("snapshot", [{"a": 'q"uote'}, 2])
        self.assertIn('b.call("snapshot", [{"a": "q\\"uote"}, 2])', expression)
        self.assertIn("bridge-missing", expression)

    def test_rejects_method_names_that_could_inject_script(self):
        for bad in ('x");alert(1);("', "a.b", "", "1abc", "a b"):
            with self.assertRaises(ValueError):
                build_call_expression(bad)


class EvaluateResultTests(unittest.TestCase):
    def test_decodes_bridge_reply(self):
        reply = parse_evaluate_result({"result": {"type": "string", "value": '{"ok": true, "mute": false}'}})
        self.assertEqual(reply, {"ok": True, "mute": False})

    def test_page_exception_becomes_error(self):
        reply = parse_evaluate_result(
            {"result": {"type": "object"}, "exceptionDetails": {"text": "Uncaught", "exception": {"description": "TypeError: boom"}}}
        )
        self.assertFalse(reply["ok"])
        self.assertIn("TypeError: boom", reply["error"])

    def test_malformed_results_never_raise(self):
        for result in (None, {}, {"result": {"value": 5}}, {"result": {"value": "not json"}}, {"result": {"value": "[1]"}}):
            reply = parse_evaluate_result(result)
            self.assertFalse(reply["ok"], result)
            self.assertTrue(reply["error"])

    def test_missing_ok_is_treated_as_failure(self):
        self.assertFalse(parse_evaluate_result({"result": {"value": '{"mute": true}'}})["ok"])


class BindingEventTests(unittest.TestCase):
    def test_decodes_our_binding(self):
        params = {"name": BINDING_NAME, "payload": '{"type": "voice", "mute": true}'}
        self.assertEqual(parse_binding_event(params), {"type": "voice", "mute": True})

    def test_ignores_other_bindings_and_bad_payloads(self):
        self.assertIsNone(parse_binding_event({"name": "other", "payload": '{"type": "voice"}'}))
        self.assertIsNone(parse_binding_event({"name": BINDING_NAME, "payload": "nope"}))
        self.assertIsNone(parse_binding_event({"name": BINDING_NAME, "payload": '{"type": 3}'}))
        self.assertIsNone(parse_binding_event({"name": BINDING_NAME}))
        self.assertIsNone(parse_binding_event(None))


class WebrtcRelayContractTests(unittest.TestCase):
    """Backend end of tests/fixtures/webrtc_contract.json (JS end: controller.test.mjs)."""

    def test_event_name_matches_the_frontend_and_the_fixture(self):
        frontend = (ROOT / "src" / "backend.ts").read_text(encoding="utf-8")
        match = re.search(r'export const STATE_EVENT = "([^"]+)";', frontend)
        self.assertIsNotNone(match)
        self.assertEqual(match.group(1), STATE_EVENT)
        self.assertEqual(CONTRACT["event"], STATE_EVENT)
        self.assertIn(f'"{CONTRACT["answerCallable"]}"', frontend)

    def test_bridge_emits_state_webrtc_offer_and_handles_answer(self):
        bridge = (ROOT / "py_modules" / "decky_discord" / "discord_bridge.js").read_text(encoding="utf-8")
        self.assertIn('type: "state"', bridge)
        self.assertIn("micWebrtcAnswer", bridge)

    def test_tab_to_frontend_offers(self):
        for state in CONTRACT["tabToFrontend"]["valid"]:
            self.assertIsNone(webrtc_offer_problem(state), state)
        for state in CONTRACT["tabToFrontend"]["invalid"]:
            self.assertIsInstance(webrtc_offer_problem(state), str, state)

    def test_frontend_to_tab_answers(self):
        for answer in CONTRACT["frontendToTab"]["valid"]:
            self.assertIsNone(webrtc_answer_problem(answer), answer)
        for answer in CONTRACT["frontendToTab"]["invalid"]:
            self.assertIsInstance(webrtc_answer_problem(answer), str, answer)

    def test_binding_payload_round_trips_into_a_valid_state_offer(self):
        state = CONTRACT["tabToFrontend"]["valid"][0]
        event = parse_binding_event({"name": BINDING_NAME, "payload": json.dumps({"type": "state", "state": state})})
        self.assertEqual(event, {"type": "state", "state": state})
        self.assertIsNone(webrtc_offer_problem(event["state"]))


class NormalizeSnapshotTests(unittest.TestCase):
    def test_full_snapshot_keeps_its_data(self):
        snapshot = normalize_snapshot(
            {
                "ok": True,
                "ready": True,
                "loggedIn": True,
                "path": "/channels/@me",
                "user": {"id": "1", "username": "me", "displayName": "Me"},
                "friends": [
                    {"id": "2", "username": "ada", "displayName": "Ada", "status": "online"},
                    {"id": 3, "username": "bob", "displayName": "", "status": "mystery"},
                ],
                "friendTotal": 2,
                "voice": {"mute": True, "deaf": False, "source": "store"},
                "diag": {
                    "visibility": "hidden",
                    "uptimeSec": 61.4,
                    "timerMaxGapMs": 1004,
                    "micPermission": "prompt",
                    "nativeGum": "ok",
                    "micSource": "webrtc-relay",
                    "micRelay": "connected",
                    "sharedJsMic": "granted",
                    "lastMute": {"ok": True, "method": "flux", "before": True, "mute": False, "error": None},
                    "stores": ["UserStore", 7],
                    "discovery": "factory-hook (shape)",
                    "modules": {
                        "chunks": 1340,
                        "runtimes": 4,
                        "factories": 14553,
                        "cached": 6120,
                        "examined": 14553.0,
                        "matched": 11,
                        "matchedIds": [
                            {"id": "287809", "named": ["UserStore"], "shaped": []},
                            {"id": "138399", "named": [], "shaped": ["MessageActions", 3]},
                            {"id": 71393, "named": ["GuildStore"]},
                            "24898",
                            {"id": "", "named": ["PresenceStore"]},
                        ]
                        + [{"id": str(n), "named": "UserStore"} for n in range(20)],
                        "captured": 2,
                        "failed": "1",
                    },
                    "errors": ["x: y"],
                },
            }
        )
        self.assertTrue(snapshot["loggedIn"])
        self.assertEqual(snapshot["user"]["displayName"], "Me")
        self.assertEqual(
            snapshot["friends"],
            [
                {"id": "2", "username": "ada", "displayName": "Ada", "status": "online"},
                {"id": "3", "username": "bob", "displayName": "bob", "status": "unknown"},
            ],
        )
        self.assertEqual(snapshot["voice"], {"mute": True, "deaf": False, "inVoice": None, "source": "store"})
        self.assertEqual(snapshot["diag"]["uptimeSec"], 61)
        self.assertEqual(snapshot["diag"]["stores"], ["UserStore"])
        self.assertEqual(snapshot["diag"]["micSource"], "webrtc-relay")
        self.assertEqual(snapshot["diag"]["nativeGum"], "ok")
        self.assertEqual(snapshot["diag"]["micRelay"], "connected")
        self.assertEqual(snapshot["diag"]["sharedJsMic"], "granted")
        self.assertEqual(
            snapshot["diag"]["lastMute"],
            {"ok": True, "method": "flux", "before": True, "mute": False, "error": None},
        )
        self.assertEqual(snapshot["diag"]["discovery"], "factory-hook (shape)")
        modules = snapshot["diag"]["modules"]
        matched_ids = modules.pop("matchedIds")
        self.assertEqual(
            modules,
            {
                "chunks": 1340,
                "runtimes": 4,
                "factories": 14553,
                "cached": 6120,
                "examined": 14553,
                "matched": 11,
                "captured": 2,
                "failed": 0,
            },
        )
        # Entries without a string id are dropped, names must be strings, and the list is capped.
        self.assertEqual(len(matched_ids), 8)
        self.assertEqual(
            matched_ids[:3],
            [
                {"id": "287809", "named": ["UserStore"], "shaped": []},
                {"id": "138399", "named": [], "shaped": ["MessageActions"]},
                {"id": "0", "named": [], "shaped": []},
            ],
        )
        json.dumps(snapshot)

    def test_empty_snapshot_gets_safe_defaults(self):
        snapshot = normalize_snapshot({})
        self.assertFalse(snapshot["ready"])
        self.assertFalse(snapshot["loggedIn"])
        self.assertIsNone(snapshot["user"])
        self.assertEqual(snapshot["friends"], [])
        self.assertEqual(snapshot["voice"], {"mute": None, "deaf": None, "inVoice": None, "source": None})
        self.assertEqual(snapshot["diag"]["micPermission"], "unknown")
        self.assertEqual(snapshot["diag"]["micSource"], "unknown")
        self.assertEqual(snapshot["diag"]["nativeGum"], "pending")
        self.assertEqual(snapshot["diag"]["micRelay"], "idle")
        self.assertEqual(snapshot["diag"]["sharedJsMic"], "unknown")
        self.assertIsNone(snapshot["diag"]["lastMute"])
        self.assertEqual(
            snapshot["diag"]["modules"],
            {
                "chunks": 0,
                "factories": 0,
                "cached": 0,
                "captured": 0,
                "runtimes": 0,
                "examined": 0,
                "matched": 0,
                "failed": 0,
                "matchedIds": [],
            },
        )
        self.assertEqual(snapshot["diag"]["discovery"], "none")

    def test_status_and_activity_are_checked(self):
        self.assertEqual(normalize_snapshot({"status": "dnd", "activity": "Celeste"})["status"], "dnd")
        self.assertIsNone(normalize_snapshot({"status": "streaming"})["status"])
        self.assertIsNone(normalize_snapshot({"activity": ""})["activity"])
        self.assertEqual(len(normalize_snapshot({"activity": "x" * 500})["activity"]), 128)

    def test_logged_in_requires_a_user(self):
        self.assertFalse(normalize_snapshot({"loggedIn": True})["loggedIn"])

    def test_wrong_types_are_dropped_not_passed_on(self):
        snapshot = normalize_snapshot(
            {
                "friends": [None, {"username": "no id"}, {"id": "9", "username": 5}],
                "voice": {"mute": "yes", "source": "telepathy"},
                "diag": "broken",
                "friendTotal": "many",
            }
        )
        self.assertEqual(snapshot["friends"], [{"id": "9", "username": "", "displayName": "Unknown user", "status": "unknown"}])
        self.assertEqual(snapshot["friendTotal"], 1)
        self.assertEqual(snapshot["voice"], {"mute": None, "deaf": None, "inVoice": None, "source": None})
        self.assertEqual(snapshot["diag"]["errors"], [])

    def test_friend_list_is_capped_but_total_is_kept(self):
        friends = [{"id": str(i), "username": f"u{i}", "status": "offline"} for i in range(MAX_FRIENDS + 20)]
        snapshot = normalize_snapshot({"friends": friends, "friendTotal": MAX_FRIENDS + 20})
        self.assertEqual(len(snapshot["friends"]), MAX_FRIENDS)
        self.assertEqual(snapshot["friendTotal"], MAX_FRIENDS + 20)

    def test_servers_and_channels_keep_valid_entries_only(self):
        snapshot = normalize_snapshot(
            {
                "guilds": {
                    "selectedId": "100",
                    "list": [
                        {"id": "100", "name": "Zeta"},
                        {"id": 5, "name": "numeric id is not a snowflake string"},
                        "junk",
                        {"id": "200", "name": ""},
                    ],
                    "total": 3,
                },
                "channels": {
                    "guildId": "100",
                    "list": [
                        {"id": "301", "name": "general", "kind": "text"},
                        {"id": "302", "name": "x", "kind": "dm"},
                    ],
                    "total": 2,
                },
            }
        )
        self.assertEqual(
            snapshot["guilds"],
            {"selectedId": "100", "list": [{"id": "100", "name": "Zeta"}, {"id": "200", "name": "Unnamed server"}], "total": 3},
        )
        self.assertEqual(
            snapshot["channels"],
            {"guildId": "100", "list": [{"id": "301", "name": "general", "kind": "text"}], "total": 2},
        )

    def test_missing_servers_and_channels_default_to_empty(self):
        snapshot = normalize_snapshot({})
        self.assertEqual(snapshot["guilds"], {"selectedId": None, "list": [], "total": 0})
        self.assertEqual(snapshot["channels"], {"guildId": None, "list": [], "total": 0})

    def test_voice_channel_keeps_members_and_their_flags(self):
        snapshot = normalize_snapshot(
            {
                "voiceChannel": {
                    "id": "302",
                    "name": "Lounge",
                    "guildId": "100",
                    "members": [
                        {"id": "3", "name": "ada", "mute": True, "deaf": False, "selfMute": True, "selfDeaf": "yes"},
                        # Flags must be real booleans; a truthy string is not a deafen.
                        {"id": "x", "name": "not a snowflake"},
                        "junk",
                    ],
                }
            }
        )
        self.assertEqual(
            snapshot["voiceChannel"],
            {
                "id": "302",
                "name": "Lounge",
                "guildId": "100",
                "members": [{"id": "3", "name": "ada", "mute": True, "deaf": False, "selfMute": True, "selfDeaf": False}],
            },
        )

    def test_voice_channel_is_empty_when_not_connected(self):
        empty = {"id": None, "name": "", "guildId": None, "members": []}
        self.assertEqual(normalize_snapshot({})["voiceChannel"], empty)
        # Members without a channel id are never reported.
        stray = normalize_snapshot({"voiceChannel": {"members": [{"id": "3", "name": "ada"}]}})
        self.assertEqual(stray["voiceChannel"], empty)

    def test_last_voice_action_is_kept_only_when_well_formed(self):
        diag = lambda raw: normalize_snapshot({"diag": {"lastVoiceAction": raw}})["diag"]["lastVoiceAction"]
        self.assertIsNone(diag(None))
        self.assertEqual(
            diag({"ok": False, "action": "join", "channelId": "302", "error": "readback-mismatch"}),
            {"ok": False, "action": "join", "channelId": "302", "error": "readback-mismatch"},
        )
        self.assertEqual(
            diag({"ok": True, "action": "explode", "channelId": "a b", "error": ""}),
            {"ok": True, "action": None, "channelId": None, "error": None},
        )


class AudioProtocolTests(unittest.TestCase):
    def test_volume_must_be_a_number_from_0_to_200(self):
        for good in (0, 200, 150.5, 100):
            self.assertEqual(validate_volume(good), float(good))
        for bad in (-1, 201, True, "100", None, float("nan"), float("inf")):
            self.assertIsNone(validate_volume(bad), bad)

    def test_device_and_user_ids_are_checked(self):
        self.assertEqual(validate_device_id("abc"), "abc")
        for bad in ("", "x" * 201, 5, None):
            self.assertIsNone(validate_device_id(bad), bad)
        self.assertEqual(validate_user_id("123456789012345678"), "123456789012345678")
        self.assertEqual(validate_user_id(123), "123")
        for bad in ("", "12a", "1" * 21, True, None, 1.5):
            self.assertIsNone(validate_user_id(bad), bad)

    def test_diag_audio_is_normalized(self):
        snapshot = normalize_snapshot(
            {
                "diag": {
                    "audio": {
                        "source": "store",
                        "deaf": True,
                        "outputVolume": 120,
                        "outputDeviceId": "dev-b",
                        "outputDevices": [{"id": "dev-a", "name": "Speakers"}, {"id": "dev-b"}, "junk", {"id": ""}],
                        "lastAction": {
                            "action": "deafen",
                            "ok": True,
                            "method": "flux",
                            "requested": None,
                            "before": False,
                            "value": True,
                            "error": None,
                        },
                    }
                }
            }
        )
        audio = snapshot["diag"]["audio"]
        self.assertEqual(audio["source"], "store")
        self.assertIs(audio["deaf"], True)
        self.assertEqual(audio["outputVolume"], 120.0)
        self.assertEqual(audio["outputDeviceId"], "dev-b")
        self.assertEqual(
            audio["outputDevices"],
            [{"id": "dev-a", "name": "Speakers"}, {"id": "dev-b", "name": "dev-b"}],
        )
        self.assertEqual(audio["lastAction"]["action"], "deafen")
        self.assertIsNone(audio["lastAction"]["detail"])
        self.assertIs(audio["lastAction"]["value"], True)
        json.dumps(snapshot)

    def test_missing_or_junk_audio_gets_safe_defaults(self):
        for raw in ({}, {"audio": "junk"}, {"audio": {"outputVolume": "loud", "deaf": "yes", "source": "dom"}}):
            audio = normalize_snapshot({"diag": raw})["diag"]["audio"]
            self.assertEqual(
                audio,
                {
                    "source": None,
                    "deaf": None,
                    "outputVolume": None,
                    "outputDeviceId": None,
                    "outputDevices": [],
                    "voice": None,
                    "lastAction": None,
                },
            )

    def test_device_list_is_capped(self):
        devices = [{"id": f"d{i}", "name": f"Device {i}"} for i in range(50)]
        audio = normalize_snapshot({"diag": {"audio": {"outputDevices": devices}}})["diag"]["audio"]
        self.assertEqual(len(audio["outputDevices"]), 20)

    def test_voice_settings_are_validated_by_kind(self):
        self.assertIs(validate_voice_value("noiseSuppression", False), False)
        self.assertIs(validate_voice_value("autoSensitivity", True), True)
        self.assertIsNone(validate_voice_value("noiseSuppression", 0))
        self.assertEqual(validate_voice_value("sensitivity", -35), -35.0)
        self.assertEqual(validate_voice_value("sensitivity", 0), 0.0)
        for bad in (-101, 1, float("nan"), "-40", True, None):
            self.assertIsNone(validate_voice_value("sensitivity", bad), bad)
        self.assertIsNone(validate_voice_value("agc", True))
        self.assertIsNone(validate_voice_value(None, True))

    def test_diag_voice_settings_are_normalized(self):
        audio = normalize_snapshot(
            {"diag": {"audio": {"voice": {
                "noiseSuppression": True,
                "echoCancellation": "on",
                "autoSensitivity": False,
                "sensitivity": -42,
            }}}}
        )["diag"]["audio"]
        self.assertEqual(
            audio["voice"],
            {"noiseSuppression": True, "echoCancellation": None, "autoSensitivity": False, "sensitivity": -42.0},
        )


class ChatProtocolTests(unittest.TestCase):
    def test_messages_are_coerced_and_the_newest_kept(self):
        raw = {
            "ok": True,
            "channelId": "900",
            "stores": {"channel": True, "messages": True, "actions": False, "extra": True},
            "messages": [
                {"id": "m1", "author": "ada", "content": "hi", "timestamp": 1000},
                {"id": "", "author": "skipped", "content": "no id"},
                "junk",
                {"id": "m2", "author": "", "content": None, "timestamp": True},
            ],
        }
        reply = normalize_messages(raw)
        self.assertEqual(reply["channelId"], "900")
        self.assertEqual(reply["stores"], {"channel": True, "guild": False, "messages": True, "actions": False})
        self.assertEqual(
            reply["messages"],
            [
                {"id": "m1", "author": "ada", "content": "hi", "timestamp": 1000},
                {"id": "m2", "author": "Unknown", "content": "", "timestamp": None},
            ],
        )

    def test_guild_store_flag_reaches_the_frontend(self):
        reply = normalize_messages({"ok": True, "stores": {"guild": True, "channel": True}})
        self.assertIs(reply["stores"]["guild"], True)

    def test_message_list_is_capped(self):
        raw = {"ok": True, "messages": [{"id": str(i), "content": "x"} for i in range(80)]}
        messages = normalize_messages(raw)["messages"]
        self.assertEqual(len(messages), 50)
        self.assertEqual(messages[-1]["id"], "79")

    def test_failure_reply_has_the_full_shape(self):
        reply = normalize_messages({"ok": False, "error": "boom"})
        self.assertEqual(
            reply,
            {
                "ok": False,
                "error": "boom",
                "channelId": None,
                "messages": [],
                "stores": {"channel": False, "guild": False, "messages": False, "actions": False},
            },
        )

    def test_outgoing_text_is_trimmed_and_checked(self):
        self.assertEqual(normalize_outgoing_text("  hello \n"), "hello")
        for bad in ("", "   ", None, 5):
            with self.assertRaises(ValueError):
                normalize_outgoing_text(bad)
        with self.assertRaises(ValueError):
            normalize_outgoing_text("x" * (MAX_CHAT_CHARS + 1))


if __name__ == "__main__":
    unittest.main()


class NoticePayloadTests(unittest.TestCase):
    def test_bounds_and_shapes(self):
        from decky_discord.protocol import notice_payload

        self.assertEqual(
            notice_payload({"type": "notification", "title": "x" * 500, "body": None}),
            {"title": "x" * 100, "body": ""},
        )
        self.assertEqual(
            notice_payload({"type": "call", "ringing": "yes", "channelId": 900, "caller": "Zed"}),
            {"ringing": False, "channelId": "900", "caller": "Zed"},
        )


class NavKeysTests(unittest.TestCase):
    def test_allowlist(self):
        from decky_discord.protocol import NAV_KEYS

        self.assertIn("Ctrl+K", NAV_KEYS)
        self.assertNotIn("Alt+F4", NAV_KEYS)
