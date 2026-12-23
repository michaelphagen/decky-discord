import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "py_modules"))

from decky_discord.backbuttons import changes, find_devices  # noqa: E402


def report(byte13=0, byte9=0, kind=0x09):
    r = bytearray(64)
    r[0], r[2], r[9], r[13] = 1, kind, byte9, byte13
    return bytes(r)


class ChangesTests(unittest.TestCase):
    def test_reports_captured_on_hhd(self):
        # Left then right back button on hhd's Steam Controller (HHD).
        left = bytes.fromhex("010009401d2029000000000000020000") + bytes(48)
        right = bytes.fromhex("01000940643029000000000000040000") + bytes(48)
        mask, events = changes(0, left)
        self.assertEqual(events, [(44, True)])
        mask, events = changes(mask, report())
        self.assertEqual(events, [(44, False)])
        self.assertEqual(changes(mask, right)[1], [(45, True)])

    def test_lower_grips_other_reports_and_no_change(self):
        mask, events = changes(0, report(byte9=0x80))
        self.assertEqual(events, [(32, True)])
        self.assertEqual(changes(mask, report(byte9=0x80)), (mask, []))
        self.assertEqual(changes(mask, report(kind=0x04)), (mask, []))
        self.assertEqual(changes(0, b"\x01\x00\x09"), (0, []))


class FindDevicesTests(unittest.TestCase):
    def test_only_valve_devices(self):
        with tempfile.TemporaryDirectory() as root:
            for name, hid in (("hidraw2", "0003:0000258A:0000002A"), ("hidraw5", "0003:000028DE:000012FF")):
                os.makedirs(os.path.join(root, name, "device"))
                with open(os.path.join(root, name, "device", "uevent"), "w") as f:
                    f.write(f"HID_ID={hid}\nHID_NAME=x\n")
            self.assertEqual(find_devices(root), ["/dev/hidraw5"])


if __name__ == "__main__":
    unittest.main()
