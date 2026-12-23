// Open-Discord hotkey: one bound controller button toggles the Discord
// tab. Same event source and learn flow as push to talk (ptt.ts).
import { registerButtons, toButtonEvents } from "./ptt";

const STORAGE_KEY = "decky-discord:hotkey";

interface Unregisterable {
  unregister(): void;
}

export interface HotkeyDeps {
  register: (callback: (...args: unknown[]) => void) => Unregisterable;
  storage: Pick<Storage, "getItem" | "setItem">;
  onPress: () => void;
}

export function parseButton(raw: string | null): number | null {
  const n = raw ? Number(raw) : NaN; // "" (cleared) must not read as button 0
  return Number.isInteger(n) && n >= 0 ? n : null;
}

export function createHotkey(deps: HotkeyDeps) {
  let button = parseButton(deps.storage.getItem(STORAGE_KEY));
  let learning: ((button: number) => void) | null = null;
  let reg: Unregisterable | null = null;
  let started = false;

  function onMessages(...args: unknown[]) {
    for (const event of toButtonEvents(args)) {
      if (!event.pressed) continue;
      if (learning) {
        const done = learning;
        learning = null;
        done(event.button);
        listen();
      } else if (event.button === button) {
        deps.onPress();
      }
    }
  }

  // Listen only while a button is bound or a bind is pending.
  function listen() {
    const want = started && (button !== null || learning !== null);
    if (want && !reg) reg = deps.register(onMessages);
    if (!want && reg) {
      reg.unregister();
      reg = null;
    }
  }

  function save(next: number | null) {
    button = next;
    deps.storage.setItem(STORAGE_KEY, next === null ? "" : String(next));
    listen();
  }

  return {
    start() {
      started = true;
      listen();
    },
    stop() {
      started = false;
      learning = null;
      listen();
    },
    getButton: () => button,
    clear: () => save(null),
    /** Resolves with the next pressed button, which becomes the binding. */
    learn(): Promise<number> {
      return new Promise((resolve) => {
        learning = (b) => {
          save(b);
          resolve(b);
        };
        listen();
      });
    },
    cancelLearn() {
      learning = null;
      listen();
    },
  };
}

let singleton: ReturnType<typeof createHotkey> | null = null;

export function getHotkey(onPress: () => void) {
  if (!singleton) {
    singleton = createHotkey({
      register: registerButtons,
      storage: localStorage,
      onPress,
    });
  }
  return singleton;
}
