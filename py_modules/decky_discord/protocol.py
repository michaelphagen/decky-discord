"""Pure helpers for the CDP <-> bridge protocol (no I/O, unit tested)."""

from __future__ import annotations

import json
import math
import re
from typing import Any, Iterable

DISCORD_APP_URL = "https://discord.com/app"
BRIDGE_GLOBAL = "__deckyDiscord"
BINDING_NAME = "__deckyDiscordNotify"

# Decky event name matching Deckcord's SharedJSContext listener:
# ``decky.emit(STATE_EVENT, state)`` received via ``addEventListener("state", ...)``.
STATE_EVENT = "state"

KNOWN_STATUSES = ("online", "idle", "dnd", "streaming", "offline", "invisible")
MAX_FRIENDS = 500
MAX_CHAT_MESSAGES = 50
MAX_CHAT_CHARS = 2000
CHAT_STORES = ("channel", "guild", "messages", "actions")

_METHOD_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_]*$")
_SNOWFLAKE_RE = re.compile(r"^[0-9]{1,25}$")
CHANNEL_KINDS = ("text", "voice")
MAX_GUILDS = 200
MAX_CHANNELS = 300
_USER_ID_RE = re.compile(r"^[0-9]{1,20}$")

VOLUME_MIN = 0
VOLUME_MAX = 200
MAX_DEVICE_ID = 200
SENSITIVITY_MIN = -100
SENSITIVITY_MAX = 0
# Voice-processing settings the bridge can set: key -> value kind. Keep in sync
# with VOICE_SETTINGS in discord_bridge.js.
VOICE_SETTINGS = {
    "noiseSuppression": "bool",
    "echoCancellation": "bool",
    "autoSensitivity": "bool",
    "sensitivity": "number",
}
# Finder diagnostics: how many matching webpack factory ids are passed on, and
# how many store names each may carry.
MAX_MATCHED_IDS = 8
MAX_MATCHED_STORES = 12
MAX_VOICE_MEMBERS = 100


# The statuses a user can pick for themself.
OWN_STATUSES = ("online", "idle", "dnd", "invisible")
ACTIVITY_NAME_MAX = 128


def find_target(
    targets: Iterable[dict[str, Any]],
    *,
    url: str | None = None,
    target_id: str | None = None,
    title: str | None = None,
) -> dict[str, Any] | None:
    """Pick the first debuggable target matching every given criterion."""
    for target in targets:
        if not isinstance(target, dict) or not target.get("webSocketDebuggerUrl"):
            continue
        if url is not None and target.get("url") != url:
            continue
        if target_id is not None and target.get("id") != target_id:
            continue
        if title is not None and target.get("title") != title:
            continue
        return target
    return None


def build_call_expression(method: str, args: list[Any] | None = None) -> str:
    """Build the JS expression that invokes one bridge method and returns JSON."""
    if not _METHOD_RE.match(method):
        raise ValueError(f"invalid bridge method: {method!r}")
    return (
        "(() => {"
        f" const b = window.{BRIDGE_GLOBAL};"
        ' if (!b) return JSON.stringify({ ok: false, error: "bridge-missing" });'
        f" return b.call({json.dumps(method)}, {json.dumps(args or [])});"
        " })()"
    )


def parse_evaluate_result(result: Any) -> dict[str, Any]:
    """Turn a Runtime.evaluate result into the bridge's reply dict.

    Never raises: protocol problems come back as ``{"ok": False, "error": ...}``.
    """
    if not isinstance(result, dict):
        return {"ok": False, "error": "malformed-cdp-result"}
    details = result.get("exceptionDetails")
    if details:
        exception = details.get("exception") or {}
        text = exception.get("description") or details.get("text") or "exception"
        return {"ok": False, "error": f"page-exception: {str(text)[:200]}"}
    value = (result.get("result") or {}).get("value")
    if not isinstance(value, str):
        return {"ok": False, "error": "non-string-bridge-reply"}
    try:
        reply = json.loads(value)
    except ValueError:
        return {"ok": False, "error": "invalid-bridge-json"}
    if not isinstance(reply, dict):
        return {"ok": False, "error": "non-object-bridge-reply"}
    # Strict: only a real true counts as success (the bridge always sends a JSON boolean).
    reply["ok"] = reply.get("ok") is True
    return reply


def parse_binding_event(params: Any) -> dict[str, Any] | None:
    """Decode a Runtime.bindingCalled payload sent by the bridge, or None."""
    if not isinstance(params, dict) or params.get("name") != BINDING_NAME:
        return None
    try:
        event = json.loads(params.get("payload") or "")
    except (TypeError, ValueError):
        return None
    if not isinstance(event, dict) or not isinstance(event.get("type"), str):
        return None
    return event


def _is_sdp(value: Any, sdp_type: str) -> bool:
    return (
        isinstance(value, dict)
        and value.get("type") == sdp_type
        and isinstance(value.get("sdp"), str)
        and bool(value["sdp"])
    )


def webrtc_offer_problem(state: Any) -> str | None:
    """Why a ``state`` payload's ``webrtc.offer`` breaks the relay contract, or None.

    The frontend applies the same rules (``webrtcOfferProblem`` in
    ``src/micRelay.ts``); both are tested against
    ``tests/fixtures/webrtc_contract.json``.
    """
    if not isinstance(state, dict):
        return "state is not an object"
    webrtc = state.get("webrtc")
    if not isinstance(webrtc, dict):
        return "state.webrtc is not an object"
    offer = webrtc.get("offer")
    return None if _is_sdp(offer, "offer") else "webrtc.offer without an sdp of type offer"


def webrtc_answer_problem(answer: Any) -> str | None:
    """Why a frontend -> tab ``mic_webrtc_answer`` payload breaks the contract, or None."""
    if not isinstance(answer, dict):
        return "answer is not an object"
    return None if _is_sdp(answer, "answer") else "answer without an sdp of type answer"


def voice_state_problem(state: Any) -> str | None:
    """Why a ``state`` payload's ``voice`` object breaks the relay contract, or None.

    Emitted to the frontend as ``{"voice": {"mute": ..., "deaf": ...}}`` so the
    mic relay can release the SharedJSContext capture while muted.
    """
    if not isinstance(state, dict):
        return "state is not an object"
    voice = state.get("voice")
    if not isinstance(voice, dict) or not voice:
        return "state.voice without mute or deaf"
    for key in ("mute", "deaf", "inVoice"):
        if key in voice and not isinstance(voice[key], bool):
            return f"state.voice.{key} is not a boolean"
    return None


def _text(value: Any, limit: int = 100) -> str:
    return value[:limit] if isinstance(value, str) else ""


def _optional_bool(value: Any) -> bool | None:
    return value if isinstance(value, bool) else None


def _snowflake(value: Any) -> str | None:
    return value if isinstance(value, str) and _SNOWFLAKE_RE.match(value) else None


def _normalize_guilds(raw: Any) -> dict[str, Any]:
    raw = raw if isinstance(raw, dict) else {}
    guilds = []
    raw_list = raw.get("list")
    for entry in raw_list if isinstance(raw_list, list) else []:
        guild_id = _snowflake(entry.get("id")) if isinstance(entry, dict) else None
        if guild_id is None:
            continue
        guilds.append({"id": guild_id, "name": _text(entry.get("name")) or "Unnamed server"})
        if len(guilds) >= MAX_GUILDS:
            break
    return {
        "selectedId": _snowflake(raw.get("selectedId")),
        "list": guilds,
        "total": max(_int(raw.get("total")), len(guilds)),
    }


def _normalize_channels(raw: Any) -> dict[str, Any]:
    raw = raw if isinstance(raw, dict) else {}
    channels = []
    raw_list = raw.get("list")
    for entry in raw_list if isinstance(raw_list, list) else []:
        if not isinstance(entry, dict):
            continue
        channel_id = _snowflake(entry.get("id"))
        kind = entry.get("kind")
        if channel_id is None or kind not in CHANNEL_KINDS:
            continue
        channels.append({"id": channel_id, "name": _text(entry.get("name")) or "Unnamed channel", "kind": kind})
        if len(channels) >= MAX_CHANNELS:
            break
    return {
        "guildId": _snowflake(raw.get("guildId")),
        "list": channels,
        "total": max(_int(raw.get("total")), len(channels)),
    }


def _number_or_none(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return None
    return float(value)


def _scalar(value: Any) -> bool | float | str | None:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)) and math.isfinite(value):
        return value
    if isinstance(value, str):
        return value[:100]
    return None


def validate_volume(value: Any) -> float | None:
    """Discord's volume scale is 0-200 percent. Anything else is rejected."""
    number = _number_or_none(value)
    if number is None or number < VOLUME_MIN or number > VOLUME_MAX:
        return None
    return number


def validate_device_id(value: Any) -> str | None:
    if not isinstance(value, str) or not value or len(value) > MAX_DEVICE_ID:
        return None
    return value


def validate_user_id(value: Any) -> str | None:
    """Discord snowflakes are decimal strings; ints are accepted and stringified."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        value = str(value)
    if not isinstance(value, str) or not _USER_ID_RE.match(value):
        return None
    return value


def validate_voice_value(key: Any, value: Any) -> bool | float | None:
    """Checked value for a voice setting, or None when the key or value is bad."""
    kind = VOICE_SETTINGS.get(key) if isinstance(key, str) else None
    if kind == "bool":
        return value if isinstance(value, bool) else None
    if kind == "number":
        number = _number_or_none(value)
        if number is None or number < SENSITIVITY_MIN or number > SENSITIVITY_MAX:
            return None
        return number
    return None


def _voice_settings(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    return {
        "noiseSuppression": _optional_bool(raw.get("noiseSuppression")),
        "echoCancellation": _optional_bool(raw.get("echoCancellation")),
        "autoSensitivity": _optional_bool(raw.get("autoSensitivity")),
        "sensitivity": _number_or_none(raw.get("sensitivity")),
    }


def is_snowflake(value: Any) -> bool:
    return isinstance(value, str) and _SNOWFLAKE_RE.match(value) is not None


def _normalize_voice_channel(raw: Any) -> dict[str, Any]:
    """The voice channel this user is in, with its members; all-null when in none."""
    raw = raw if isinstance(raw, dict) else {}
    channel_id = _snowflake(raw.get("id"))
    members = []
    raw_members = raw.get("members")
    for entry in raw_members if channel_id and isinstance(raw_members, list) else []:
        user_id = _snowflake(entry.get("id")) if isinstance(entry, dict) else None
        if user_id is None:
            continue
        members.append(
            {
                "id": user_id,
                "name": _text(entry.get("name")),
                "mute": entry.get("mute") is True,
                "deaf": entry.get("deaf") is True,
                "selfMute": entry.get("selfMute") is True,
                "selfDeaf": entry.get("selfDeaf") is True,
            }
        )
        if len(members) >= MAX_VOICE_MEMBERS:
            break
    return {
        "id": channel_id,
        "name": _text(raw.get("name")) if channel_id else "",
        "guildId": _snowflake(raw.get("guildId")),
        "members": members,
    }


def _normalize_voice_action(raw: Any) -> dict[str, Any] | None:
    """The backend's last join/leave verdict, as the bridge recorded it."""
    if not isinstance(raw, dict):
        return None
    action = raw.get("action")
    return {
        "ok": bool(raw.get("ok")),
        "action": action if action in ("join", "leave") else None,
        "channelId": _snowflake(raw.get("channelId")),
        "error": _text(raw.get("error"), 100) or None,
    }


def _store_names(value: Any) -> list[str]:
    if not isinstance(value, list):
        return []
    return [_text(name, 40) for name in value if isinstance(name, str)][:MAX_MATCHED_STORES]


def _normalize_matched_ids(raw: Any) -> list[dict[str, Any]]:
    """The first few webpack factories whose source points at a wanted store."""
    if not isinstance(raw, list):
        return []
    matched = []
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        module_id = _text(entry.get("id"), 40)
        if not module_id:
            continue
        matched.append(
            {
                "id": module_id,
                "named": _store_names(entry.get("named")),
                "shaped": _store_names(entry.get("shaped")),
            }
        )
        if len(matched) >= MAX_MATCHED_IDS:
            break
    return matched


def _int(value: Any, default: int = 0) -> int:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return int(value)
    return default


def normalize_audio(raw: Any) -> dict[str, Any]:
    """Shape of diag.audio: store read-back plus the last audio action."""
    raw = raw if isinstance(raw, dict) else {}
    devices = []
    raw_devices = raw.get("outputDevices")
    for entry in raw_devices if isinstance(raw_devices, list) else []:
        if not isinstance(entry, dict) or not isinstance(entry.get("id"), str) or not entry["id"]:
            continue
        device_id = entry["id"][:MAX_DEVICE_ID]
        devices.append({"id": device_id, "name": _text(entry.get("name"), 60) or device_id[:60]})
        if len(devices) >= 20:
            break

    raw_last = raw.get("lastAction")
    last_action = None
    if isinstance(raw_last, dict):
        last_action = {
            "action": _text(raw_last.get("action"), 20) or None,
            "ok": bool(raw_last.get("ok")),
            "method": _text(raw_last.get("method"), 20) or None,
            "requested": _scalar(raw_last.get("requested")),
            "before": _scalar(raw_last.get("before")),
            "value": _scalar(raw_last.get("value")),
            "error": _text(raw_last.get("error"), 40) or None,
            "detail": _text(raw_last.get("detail"), 80) or None,
        }

    return {
        "source": "store" if raw.get("source") == "store" else None,
        "deaf": _optional_bool(raw.get("deaf")),
        "outputVolume": _number_or_none(raw.get("outputVolume")),
        "outputDeviceId": _text(raw.get("outputDeviceId"), MAX_DEVICE_ID) or None,
        "outputDevices": devices,
        "voice": _voice_settings(raw.get("voice")),
        "lastAction": last_action,
    }


def normalize_snapshot(raw: dict[str, Any]) -> dict[str, Any]:
    """Coerce a bridge snapshot into the fixed shape the frontend relies on."""
    friends = []
    raw_friends = raw.get("friends")
    for entry in raw_friends if isinstance(raw_friends, list) else []:
        if not isinstance(entry, dict) or not entry.get("id"):
            continue
        username = _text(entry.get("username"))
        status = entry.get("status")
        friends.append(
            {
                "id": str(entry["id"]),
                "username": username,
                "displayName": _text(entry.get("displayName")) or username or "Unknown user",
                "status": status if status in KNOWN_STATUSES else "unknown",
            }
        )
        if len(friends) >= MAX_FRIENDS:
            break

    raw_user = raw.get("user")
    user = None
    if isinstance(raw_user, dict) and raw_user.get("id"):
        username = _text(raw_user.get("username"))
        user = {
            "id": str(raw_user["id"]),
            "username": username,
            "displayName": _text(raw_user.get("displayName")) or username,
        }

    raw_voice = raw.get("voice") if isinstance(raw.get("voice"), dict) else {}
    source = raw_voice.get("source")
    raw_diag = raw.get("diag") if isinstance(raw.get("diag"), dict) else {}
    raw_errors = raw_diag.get("errors")
    raw_stores = raw_diag.get("stores")
    raw_modules = raw_diag.get("modules") if isinstance(raw_diag.get("modules"), dict) else {}
    raw_last_mute = raw_diag.get("lastMute")
    last_mute = None
    if isinstance(raw_last_mute, dict):
        lm_method = raw_last_mute.get("method")
        last_mute = {
            "ok": bool(raw_last_mute.get("ok")),
            "method": lm_method if lm_method in ("flux", "dom", "flux+dom") else None,
            "before": _optional_bool(raw_last_mute.get("before")),
            "mute": _optional_bool(raw_last_mute.get("mute")),
            "error": _text(raw_last_mute.get("error"), 100) or None,
        }

    raw_chat = raw.get("chat") if isinstance(raw.get("chat"), dict) else {}
    return {
        "chat": normalize_messages(raw_chat),
        "ready": bool(raw.get("ready")),
        "loggedIn": bool(raw.get("loggedIn")) and user is not None,
        "path": _text(raw.get("path"), 200),
        "user": user,
        "friends": friends,
        "friendTotal": max(_int(raw.get("friendTotal")), len(friends)),
        "guilds": _normalize_guilds(raw.get("guilds")),
        "channels": _normalize_channels(raw.get("channels")),
        "voiceChannel": _normalize_voice_channel(raw.get("voiceChannel")),
        "status": raw.get("status") if raw.get("status") in OWN_STATUSES else None,
        "activity": _text(raw.get("activity"), ACTIVITY_NAME_MAX) or None,
        "voice": {
            "mute": _optional_bool(raw_voice.get("mute")),
            "deaf": _optional_bool(raw_voice.get("deaf")),
            "inVoice": _optional_bool(raw_voice.get("inVoice")),
            "source": source if source in ("store", "dom") else None,
        },
        "diag": {
            "visibility": _text(raw_diag.get("visibility"), 20) or "unknown",
            "uptimeSec": _int(raw_diag.get("uptimeSec")),
            "timerMaxGapMs": _int(raw_diag.get("timerMaxGapMs")),
            "micPermission": _text(raw_diag.get("micPermission"), 20) or "unknown",
            "nativeGum": _text(raw_diag.get("nativeGum"), 120) or "pending",
            "micSource": _text(raw_diag.get("micSource"), 20) or "unknown",
            "micRelay": _text(raw_diag.get("micRelay"), 40) or "idle",
            "relaySuspended": raw_diag.get("relaySuspended") is True,
            "sharedJsMic": _text(raw_diag.get("sharedJsMic"), 40) or "unknown",
            "lastMute": last_mute,
            "audio": normalize_audio(raw_diag.get("audio")),
            "lastVoiceAction": _normalize_voice_action(raw_diag.get("lastVoiceAction")),
            "stores": [_text(s, 40) for s in raw_stores if isinstance(s, str)][:10]
            if isinstance(raw_stores, list)
            else [],
            "discovery": _text(raw_diag.get("discovery"), 60) or "none",
            "modules": {
                "chunks": _int(raw_modules.get("chunks")),
                "factories": _int(raw_modules.get("factories")),
                "cached": _int(raw_modules.get("cached")),
                "captured": _int(raw_modules.get("captured")),
                "runtimes": _int(raw_modules.get("runtimes")),
                "examined": _int(raw_modules.get("examined")),
                "matched": _int(raw_modules.get("matched")),
                "failed": _int(raw_modules.get("failed")),
                "matchedIds": _normalize_matched_ids(raw_modules.get("matchedIds")),
            },
            "errors": [_text(e, 200) for e in raw_errors if isinstance(e, str)][:5]
            if isinstance(raw_errors, list)
            else [],
        },
    }



def normalize_outgoing_text(text: Any) -> str:
    """Validate and trim a chat message typed in the frontend. Raises ValueError."""
    if not isinstance(text, str):
        raise ValueError("message must be text")
    stripped = text.strip()
    if not stripped:
        raise ValueError("message is empty")
    if len(stripped) > MAX_CHAT_CHARS:
        raise ValueError(f"message is longer than {MAX_CHAT_CHARS} characters")
    return stripped


def normalize_messages(raw: dict[str, Any]) -> dict[str, Any]:
    """Coerce a bridge ``recentMessages`` reply into a fixed shape."""
    messages = []
    raw_messages = raw.get("messages")
    for entry in raw_messages if isinstance(raw_messages, list) else []:
        if not isinstance(entry, dict) or not entry.get("id"):
            continue
        stamp = entry.get("timestamp")
        messages.append(
            {
                "id": _text(entry.get("id"), 40),
                "author": _text(entry.get("author"), 100) or "Unknown",
                "content": _text(entry.get("content"), MAX_CHAT_CHARS),
                "timestamp": stamp if isinstance(stamp, (int, float)) and not isinstance(stamp, bool) else None,
            }
        )
    messages = messages[-MAX_CHAT_MESSAGES:]

    raw_stores = raw.get("stores") if isinstance(raw.get("stores"), dict) else {}
    return {
        "ok": bool(raw.get("ok")),
        "error": _text(raw.get("error"), 200) or None,
        "channelId": _text(raw.get("channelId"), 40) or None,
        "messages": messages,
        "stores": {name: bool(raw_stores.get(name)) for name in CHAT_STORES},
    }


def normalize_send_result(raw: Any) -> dict[str, Any]:
    """Coerce a bridge ``sendMessage`` reply. A missing or odd 'ok' is a failure."""
    if not isinstance(raw, dict):
        raw = {}
    error = raw.get("error")
    return {
        "ok": raw.get("ok") is True,
        "error": _text(error, 200) or None if isinstance(error, str) else None,
    }


def notice_payload(event: dict[str, Any]) -> dict[str, Any]:
    """The frontend's view of a bridge ``notification`` or ``call`` event, bounded."""
    if event.get("type") == "call":
        return {
            "ringing": event.get("ringing") is True,
            "channelId": str(event.get("channelId") or "")[:25],
            "caller": str(event.get("caller") or "")[:100],
        }
    return {
        "title": str(event.get("title") or "Discord")[:100],
        "body": str(event.get("body") or "")[:200],
    }


# Keys the controller can press in the Discord tab. Steam's BrowserView
# ignores CDP Input events, so the bridge acts them out in the page (navKey).
NAV_KEYS = frozenset({
    "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Enter", "Escape",
    "Tab", "Shift+Tab", "Ctrl+K", "Alt+ArrowUp", "Alt+ArrowDown", "PageUp", "PageDown",
})
