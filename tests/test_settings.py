import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "py_modules"))

from decky_discord.settings import DEFAULT_SETTINGS, load_settings, save_settings


class SettingsTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.path = Path(self.dir.name) / "settings.json"

    def tearDown(self):
        self.dir.cleanup()

    def test_defaults_when_missing_or_corrupt(self):
        self.assertEqual(load_settings(self.path), DEFAULT_SETTINGS)
        self.path.write_text("not json", encoding="utf-8")
        self.assertEqual(load_settings(self.path), DEFAULT_SETTINGS)
        self.path.write_text(json.dumps([1, 2]), encoding="utf-8")
        self.assertEqual(load_settings(self.path), DEFAULT_SETTINGS)

    def test_round_trip_and_partial_updates(self):
        save_settings(self.path, {"autoStart": False})
        self.assertEqual(load_settings(self.path), {"enabled": True, "autoStart": False, "showGameActivity": True})
        save_settings(self.path, {"enabled": False})
        self.assertEqual(load_settings(self.path), {"enabled": False, "autoStart": False, "showGameActivity": True})

    def test_ignores_non_boolean_and_unknown_keys(self):
        self.path.write_text(json.dumps({"enabled": "yes", "autoStart": 0, "extra": True}), encoding="utf-8")
        self.assertEqual(load_settings(self.path), DEFAULT_SETTINGS)
        save_settings(self.path, {"enabled": "no", "bogus": False})
        self.assertEqual(load_settings(self.path), DEFAULT_SETTINGS)

    def test_creates_parent_dir(self):
        nested = Path(self.dir.name) / "nested" / "settings.json"
        save_settings(nested, {"enabled": False})
        self.assertTrue(nested.exists())


if __name__ == "__main__":
    unittest.main()
