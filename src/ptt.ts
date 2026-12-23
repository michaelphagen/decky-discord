// Push-to-talk, done in the plugin: the hidden Discord tab never sees key or
// controller input, so Discord's own PTT cannot be driven. Instead the mic
// relay's gain is held at zero unless the bound button is down. Discord then
// hears silence, so its voice activity (and speaking ring) stays off.
//
// Buttons come from SteamClient.Input.RegisterForControllerInputMessages
// (press/release events). RegisterForControllerStateChanges is gone from
// current Steam builds. Steam leaves out back grips its template does not
// bind, so the backend reads those from the controller's HID device.
import { addEventListener, removeEventListener } from "@decky/api";
import { watchBackButtons } from "./backend";
import { setTransmitOpen } from "./micInput";

export interface PttSettings {
  enabled: boolean;
  /** A ControllerInputGamepadButton value, e.g. 32/33 for the back grips. */
  button: number | null;
}

export interface ButtonEvent {
  button: number;
  pressed: boolean;
}

const STORAGE_KEY = "decky-discord:ptt";

const BUTTON_NAMES: Record<number, string> = {
  0: "A", 1: "B", 2: "X", 3: "Y", 28: "L2", 29: "R2", 30: "L1", 31: "R1",
  32: "Left back", 33: "Right back", 44: "Left back (upper)", 45: "Right back (upper)",
  25: "L3", 41: "R3",
};

// Back grips have no default binding in Steam's gamepad templates, so they do
// nothing in a game unless the user mapped them; any other button still does.
export const BACK_BUTTONS = [32, 33, 44, 45];

export function pttHint(button: number | null): string {
  if (button === null) return "Bind a back button: they do nothing in games by default.";
  return BACK_BUTTONS.includes(button)
    ? `Hold ${buttonLabel(button)} to talk`
    : `Hold ${buttonLabel(button)} to talk. It still acts in games; a back button is safer.`;
}

export function buttonLabel(button: number | null): string {
  if (button === null) return "No button bound";
  return BUTTON_NAMES[button] ?? `Button ${button}`;
}

/**
 * Accepts both callback shapes Steam has used: (controller, button, pressed),
 * and one array of {nController, eAction, bPressed}.
 */
export function toButtonEvents(args: unknown[]): ButtonEvent[] {
  const [first, button, pressed] = args;
  if (Array.isArray(first)) {
    return first
      .filter((m) => m && typeof m.eAction === "number" && typeof m.bPressed === "boolean")
      .map((m) => ({ button: m.eAction, pressed: m.bPressed }));
  }
  if (typeof button === "number" && typeof pressed === "boolean") return [{ button, pressed }];
  return [];
}

export function parseSettings(raw: string | null): PttSettings {
  try {
    const value = JSON.parse(raw ?? "null");
    const button = Number.isInteger(value?.button) && value.button >= 0 ? (value.button as number) : null;
    return { enabled: value?.enabled === true && button !== null, button };
  } catch {
    return { enabled: false, button: null };
  }
}

interface Unregisterable {
  unregister(): void;
}

type ButtonCallback = (...args: unknown[]) => void;
const backListeners = new Set<ButtonCallback>();
let backFromDevice = false;
const onBackButton = (button: number, pressed: boolean) => {
  for (const cb of backListeners) cb(-1, button, pressed);
};

/**
 * Steam's controller messages plus the back grips from the backend. When the
 * backend reads the grips, Steam's own reports of them (if a template binds
 * them) are dropped so a press is not seen twice.
 */
export function registerButtons(cb: ButtonCallback): Unregisterable {
  const steam = SteamClient.Input.RegisterForControllerInputMessages(((...args: unknown[]) => {
    const events = toButtonEvents(args).filter((e) => !(backFromDevice && BACK_BUTTONS.includes(e.button)));
    for (const { button, pressed } of events) cb(-1, button, pressed);
  }) as Parameters<typeof SteamClient.Input.RegisterForControllerInputMessages>[0]);
  backListeners.add(cb);
  if (backListeners.size === 1) {
    addEventListener<[number, boolean]>("back_button", onBackButton);
    void watchBackButtons(true).then((found) => (backFromDevice = found), () => (backFromDevice = false));
  }
  return {
    unregister() {
      steam.unregister();
      if (!backListeners.delete(cb) || backListeners.size) return;
      removeEventListener<[number, boolean]>("back_button", onBackButton);
      backFromDevice = false;
      void watchBackButtons(false).catch(() => undefined);
    },
  };
}

export interface PttDeps {
  register: (callback: (...args: unknown[]) => void) => Unregisterable;
  storage: Pick<Storage, "getItem" | "setItem">;
  setOpen?: (open: boolean) => void;
}

export function createPtt(deps: PttDeps) {
  const setOpen = deps.setOpen ?? setTransmitOpen;
  let settings = parseSettings(deps.storage.getItem(STORAGE_KEY));
  let held = false;
  let learning: ((button: number) => void) | null = null;
  let reg: Unregisterable | null = null;
  let started = false;

  // Closed by default while PTT is on: an unknown button state never opens the mic.
  const apply = () => setOpen(!settings.enabled || held);

  function onMessages(...args: unknown[]) {
    for (const { button, pressed } of toButtonEvents(args)) {
      if (learning && pressed) {
        const done = learning;
        learning = null;
        done(button);
        listen();
        continue; // the bind press itself does not talk
      }
      if (button === settings.button) {
        held = pressed;
        apply();
      }
    }
  }

  // Listen only while PTT is on or a bind is pending.
  function listen() {
    const want = started && (settings.enabled || learning !== null);
    if (want && !reg) reg = deps.register(onMessages);
    if (!want && reg) {
      reg.unregister();
      reg = null;
    }
  }

  function save(next: PttSettings) {
    if (next.button !== settings.button) held = false;
    settings = next;
    deps.storage.setItem(STORAGE_KEY, JSON.stringify(next));
    listen();
    apply();
  }

  return {
    start() {
      started = true;
      listen();
      apply();
    },
    stop() {
      started = false;
      learning = null;
      held = false;
      listen();
      setOpen(true); // leaves the relay as it was before PTT existed
    },
    getSettings: () => settings,
    setEnabled(enabled: boolean) {
      save({ ...settings, enabled: enabled && settings.button !== null });
    },
    /** Resolves with the next pressed button, which becomes the binding. */
    learn(): Promise<number> {
      return new Promise((resolve) => {
        learning = (button) => {
          save({ enabled: settings.enabled, button });
          resolve(button);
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

let singleton: ReturnType<typeof createPtt> | null = null;

export function getPtt() {
  if (!singleton) {
    singleton = createPtt({
      register: registerButtons,
      storage: localStorage,
    });
  }
  return singleton;
}
