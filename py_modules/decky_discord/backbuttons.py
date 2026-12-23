"""Back grips read straight from the Steam Deck-style HID device.

Steam does not pass back grips that its active controller template leaves
unbound to RegisterForControllerInputMessages, so on hhd's emulated
"Steam Controller (HHD)" (GPD Win 4 and others) and on a Deck they never
reached push-to-talk or the open-Discord button. The device's input reports
carry them, and hidraw allows more than one reader, so Steam is unaffected.
"""

import glob
import os
import select
import threading
import time

# Bit in the little-endian u64 at report bytes 8..15 -> Steam's
# ControllerInputGamepadButton value, the ids the frontend binds.
BITS = {41: 44, 42: 45, 15: 32, 16: 33}  # L4, R4, L5, R5
MASK = sum(1 << bit for bit in BITS)
INPUT_REPORT = 0x09
# The controller sends ~250 reports a second. Waking for each costs ~2% of a
# core in Python; draining the kernel's queue every 20 ms costs a fraction.
POLL_S = 0.02


def find_devices(root: str = "/sys/class/hidraw") -> list[str]:
    """Every hidraw node of a Valve (28DE) HID device."""
    found = []
    for uevent in sorted(glob.glob(os.path.join(root, "hidraw*", "device", "uevent"))):
        with open(uevent) as f:
            if ":000028DE:" in f.read().upper():
                found.append("/dev/" + uevent.split(os.sep)[-3])
    return found


def changes(prev: int, report: bytes) -> tuple[int, list[tuple[int, bool]]]:
    """New back-grip mask and the (button, pressed) changes in one report."""
    if len(report) < 16 or report[2] != INPUT_REPORT:
        return prev, []
    now = int.from_bytes(report[8:16], "little") & MASK
    diff = now ^ prev
    return now, [(button, bool(now >> bit & 1)) for bit, button in BITS.items() if diff >> bit & 1]


class BackButtons:
    """Reads the grips on a thread while someone listens; emit(button, pressed)."""

    def __init__(self, emit):
        self._emit = emit
        self._thread: threading.Thread | None = None
        self._wake: int | None = None

    def start(self) -> bool:
        """Start reading; False when no Valve controller is present."""
        if self._thread and self._thread.is_alive():
            return True
        fds = []
        for path in find_devices():
            try:
                fds.append(os.open(path, os.O_RDONLY | os.O_NONBLOCK))
            except OSError:
                pass
        if not fds:
            return False
        wake_r, self._wake = os.pipe()
        self._thread = threading.Thread(target=self._run, args=(fds, wake_r), daemon=True)
        self._thread.start()
        return True

    def stop(self) -> None:
        if self._wake is not None:
            os.write(self._wake, b"x")
            os.close(self._wake)
            self._wake = None
        self._thread = None

    def _run(self, fds: list[int], wake_r: int) -> None:
        masks = dict.fromkeys(fds, 0)
        try:
            while masks:
                ready, _, _ = select.select([*masks, wake_r], [], [])
                if wake_r in ready:
                    break
                for fd in ready:
                    try:
                        while True:
                            masks[fd], events = changes(masks[fd], os.read(fd, 64))
                            for button, pressed in events:
                                self._emit(button, pressed)
                    except BlockingIOError:
                        pass
                    except OSError:  # device gone; the next start() looks again
                        del masks[fd]
                        os.close(fd)
                time.sleep(POLL_S)
        finally:
            for fd in masks:
                os.close(fd)
            os.close(wake_r)
