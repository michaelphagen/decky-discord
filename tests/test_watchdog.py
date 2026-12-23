"""The loop watchdog: when it ends the process, and when it must not."""

import asyncio
import sys
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "py_modules"))

from decky_discord.watchdog import DEADLINE_EXIT_CODE, STALL_EXIT_CODE, LoopWatchdog  # noqa: E402


class FakeClock:
    def __init__(self):
        self.now = 100.0

    def __call__(self):
        return self.now


def never_exit(code):
    raise AssertionError(f"watchdog exited with {code}")


class WatchdogTickTests(unittest.TestCase):
    """``check()`` is one watchdog-thread tick; ``beat()`` is one event-loop callback."""

    def test_trips_after_the_configured_number_of_ticks_without_a_beat(self):
        watchdog = LoopWatchdog(stall_ticks=3, exit=never_exit)
        watchdog.beat()
        self.assertIsNone(watchdog.check())  # sees the beat
        self.assertIsNone(watchdog.check())
        self.assertIsNone(watchdog.check())
        code, reason = watchdog.check()
        self.assertEqual(code, STALL_EXIT_CODE)
        self.assertIn("3 watchdog ticks", reason)

    def test_never_trips_while_the_loop_keeps_beating(self):
        watchdog = LoopWatchdog(stall_ticks=3, exit=never_exit)
        for _ in range(50):
            watchdog.beat()
            self.assertIsNone(watchdog.check())

    def test_one_beat_resets_the_stall_count(self):
        watchdog = LoopWatchdog(stall_ticks=3, exit=never_exit)
        for _ in range(10):
            watchdog.beat()
            self.assertIsNone(watchdog.check())
            self.assertIsNone(watchdog.check())
            self.assertIsNone(watchdog.check())

    def test_stalls_are_counted_in_ticks_not_wall_time(self):
        # A process frozen as a whole (suspend, swap) loses wall time but no ticks.
        clock = FakeClock()
        watchdog = LoopWatchdog(stall_ticks=3, clock=clock, exit=never_exit)
        watchdog.beat()
        self.assertIsNone(watchdog.check())
        clock.now += 3600
        self.assertIsNone(watchdog.check())

    def test_deadline_ends_the_process_even_when_the_loop_is_healthy(self):
        clock = FakeClock()
        watchdog = LoopWatchdog(stall_ticks=3, clock=clock, exit=never_exit)
        watchdog.arm_deadline(4.0)
        clock.now += 3.9
        watchdog.beat()
        self.assertIsNone(watchdog.check())
        clock.now += 0.1
        watchdog.beat()
        self.assertEqual(watchdog.check(), (DEADLINE_EXIT_CODE, "unload deadline passed"))

    def test_no_deadline_until_one_is_armed(self):
        clock = FakeClock()
        watchdog = LoopWatchdog(clock=clock, exit=never_exit)
        clock.now += 10_000
        watchdog.beat()
        self.assertIsNone(watchdog.check())


class WatchdogThreadTests(unittest.IsolatedAsyncioTestCase):
    def make(self, **kwargs):
        # These tests block the loop on purpose; keep asyncio's debug mode quiet about it.
        asyncio.get_running_loop().slow_callback_duration = 60
        self.exits = []
        self.logs = []
        watchdog = LoopWatchdog(interval=0.02, exit=self.exits.append, log=self.logs.append, **kwargs)
        self.addCleanup(watchdog.stop)
        return watchdog

    def wait_for_exit(self, timeout=3.0):
        deadline = time.monotonic() + timeout
        while not self.exits and time.monotonic() < deadline:
            time.sleep(0.01)  # blocks the event loop on purpose

    async def test_a_running_loop_is_left_alone_and_a_starved_one_is_ended(self):
        watchdog = self.make(stall_ticks=10)
        watchdog.start(asyncio.get_running_loop())
        await asyncio.sleep(0.5)
        self.assertEqual(self.exits, [])

        self.wait_for_exit()  # the loop runs nothing while this blocks
        self.assertEqual(self.exits, [STALL_EXIT_CODE])
        self.assertEqual(len(self.logs), 1)
        self.assertIn("event loop ran nothing", self.logs[0])

    async def test_the_deadline_ends_the_process_while_the_loop_still_runs(self):
        watchdog = self.make(stall_ticks=10_000)
        watchdog.start(asyncio.get_running_loop())
        watchdog.arm_deadline(0.1)
        for _ in range(300):
            if self.exits:
                break
            await asyncio.sleep(0.01)
        self.assertEqual(self.exits, [DEADLINE_EXIT_CODE])
        self.assertIn("unload deadline passed", self.logs[0])

    async def test_a_stuck_logger_does_not_hold_up_the_exit(self):
        release = threading.Event()
        self.addCleanup(release.set)
        watchdog = self.make(stall_ticks=10_000)
        watchdog._log = lambda line: release.wait(10)
        watchdog.start(asyncio.get_running_loop())
        watchdog.arm_deadline(0.0)
        started = time.monotonic()
        self.wait_for_exit()
        self.assertEqual(self.exits, [DEADLINE_EXIT_CODE])
        self.assertLess(time.monotonic() - started, 2.0)

    async def test_a_stopped_watchdog_does_nothing(self):
        watchdog = self.make(stall_ticks=2)
        watchdog.start(asyncio.get_running_loop())
        watchdog.stop()
        time.sleep(0.3)  # starve the loop
        self.assertEqual(self.exits, [])


if __name__ == "__main__":
    unittest.main()
