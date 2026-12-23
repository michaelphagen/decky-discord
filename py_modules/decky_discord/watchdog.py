"""Ends the backend process when its event loop can no longer be trusted to.

Decky Loader stops a plugin and closes its end of the plugin socket almost at
once. The loader's listener inside the plugin process then reads EOF in a loop
that never yields: the event loop runs nothing else, and one task per pass
piles up until memory is gone. Nothing scheduled on the loop can stop that, so
this watchdog lives on a thread of its own.

It ends the process in two cases:

* the loop ran no callback for ``stall_ticks`` consecutive watchdog ticks;
* a deadline armed by ``_unload`` has passed (the process is meant to be gone
  by then anyway).

Stalls are counted in the watchdog's own ticks, not wall time, so a process
that was frozen as a whole (suspend, heavy swapping) does not trip it.
"""

from __future__ import annotations

import os
import threading
import time
from typing import Any, Callable

STALL_EXIT_CODE = 1
DEADLINE_EXIT_CODE = 0
# How long a log line may take before the exit goes ahead without it.
REPORT_TIMEOUT = 0.5


class LoopWatchdog:
    def __init__(
        self,
        *,
        interval: float = 1.0,
        stall_ticks: int = 10,
        clock: Callable[[], float] = time.monotonic,
        exit: Callable[[int], Any] = os._exit,
        log: Callable[[str], Any] | None = None,
    ) -> None:
        self._interval = interval
        self._stall_ticks = stall_ticks
        self._clock = clock
        self._exit = exit
        self._log = log
        self._loop: Any = None
        self._handle: Any = None
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self._beats = 0
        self._seen_beats = 0
        self._missed = 0
        self._deadline: float | None = None

    def start(self, loop: Any) -> None:
        """Start beating on ``loop`` and watching it from a daemon thread."""
        if self._thread is not None:
            return
        self._loop = loop
        self.beat()
        self._thread = threading.Thread(target=self._run, name="decky-discord-watchdog", daemon=True)
        self._thread.start()

    def beat(self) -> None:
        """Runs on the event loop: proof that the loop still runs callbacks."""
        self._beats += 1
        if self._loop is not None and not self._stop.is_set():
            self._handle = self._loop.call_later(self._interval, self.beat)

    def arm_deadline(self, seconds: float) -> None:
        """End the process ``seconds`` from now no matter what the loop does."""
        self._deadline = self._clock() + seconds

    def stop(self) -> None:
        self._stop.set()
        if self._handle is not None:
            self._handle.cancel()
            self._handle = None

    def check(self) -> tuple[int, str] | None:
        """One watchdog tick. Returns (exit code, reason) once the process must end."""
        deadline = self._deadline
        if deadline is not None and self._clock() >= deadline:
            return DEADLINE_EXIT_CODE, "unload deadline passed"
        beats = self._beats
        if beats != self._seen_beats:
            self._seen_beats = beats
            self._missed = 0
            return None
        self._missed += 1
        if self._missed >= self._stall_ticks:
            return STALL_EXIT_CODE, f"event loop ran nothing for {self._missed} watchdog ticks"
        return None

    def _report(self, reason: str) -> None:
        if self._log is None:
            return

        def write() -> None:
            try:
                self._log(f"Watchdog ending the backend process: {reason}")
            except Exception:
                pass

        # Logging takes locks; the exit must not wait on them for long.
        writer = threading.Thread(target=write, name="decky-discord-watchdog-log", daemon=True)
        writer.start()
        writer.join(REPORT_TIMEOUT)

    def _run(self) -> None:
        while not self._stop.wait(self._interval):
            verdict = self.check()
            if verdict is None:
                continue
            code, reason = verdict
            self._report(reason)
            self._exit(code)
            return
