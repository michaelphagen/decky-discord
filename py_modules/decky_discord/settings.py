"""Plugin settings persisted as JSON in Decky's plugin settings dir."""

import json
from pathlib import Path
from typing import Any

DEFAULT_SETTINGS = {"enabled": True, "autoStart": True, "showGameActivity": True}
_BOOLEAN_KEYS = ("enabled", "autoStart", "showGameActivity")


def load_settings(path: str | Path) -> dict[str, bool]:
    """Read settings, keeping only known boolean keys and defaults for the rest."""
    try:
        raw = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raw = {}
    if not isinstance(raw, dict):
        raw = {}
    settings = dict(DEFAULT_SETTINGS)
    for key in _BOOLEAN_KEYS:
        if isinstance(raw.get(key), bool):
            settings[key] = raw[key]
    return settings


def save_settings(path: str | Path, updates: Any) -> dict[str, bool]:
    """Merge boolean updates over the stored settings and write them atomically."""
    settings = load_settings(path)
    if isinstance(updates, dict):
        for key in _BOOLEAN_KEYS:
            value = updates.get(key)
            if isinstance(value, bool):
                settings[key] = value
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(settings), encoding="utf-8")
    tmp.replace(path)
    return settings
