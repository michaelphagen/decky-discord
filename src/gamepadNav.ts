// Controller navigation in the shown Discord tab. Steam does not pass
// controller input to the tab's BrowserView, so while it is on screen the
// buttons below become Discord keys, acted out in the page by the bridge (navKey).
// B is left alone: Steam already uses it to go back, which hides the tab.
// Steam's own focus navigation would still act on the page under the tab, so
// every other button is swallowed there while the tab is shown.
import { toButtonEvents } from "./ptt";

/** ControllerInputGamepadButton -> NAV_KEYS name (py_modules/decky_discord/protocol.py), or "keyboard". */
export const NAV_MAP: Record<number, string> = {
  4: "ArrowUp", 5: "ArrowRight", 6: "ArrowDown", 7: "ArrowLeft", // D-pad
  20: "ArrowUp", 21: "ArrowDown", 22: "ArrowLeft", 23: "ArrowRight", // left stick
  0: "Enter", // A
  2: "Ctrl+K", // X: quick switcher
  3: "keyboard", // Y: on-screen keyboard
  9: "Escape", 35: "Escape", // View (arrives as 35 on Bazzite)
  30: "Shift+Tab", 31: "Tab", // L1 / R1: previous / next area
  28: "Alt+ArrowUp", 29: "Alt+ArrowDown", // L2 / R2: previous / next channel
  15: "PageUp", 16: "PageDown", // right trackpad up / down: scroll
};

interface Unregisterable {
  unregister(): void;
}

/** Steam GamepadButton values that still reach Steam's UI: B, Steam, QAM. */
export const STEAM_PASSTHROUGH = new Set([2, 27, 28]);

export interface GamepadNavDeps {
  register: (callback: (...args: unknown[]) => void) => Unregisterable;
  pressKey: (name: string) => unknown;
  showKeyboard: () => void;
  /** FocusNavController.SetCatchAllGamepadInput: a true return swallows the button. */
  suppress: (filter: (button: number) => boolean) => { Unregister(): void };
  /**
   * Checked on every press: is the tab really on screen right now? The
   * shown flag can lag behind Steam (a game took focus while it was set),
   * so a stale flag must never eat Steam's buttons.
   */
  isShown: () => boolean;
}

export function createGamepadNav(deps: GamepadNavDeps) {
  let reg: Unregisterable | null = null;
  let catchAll: { Unregister(): void } | null = null;

  function onMessages(...args: unknown[]) {
    if (!deps.isShown()) return;
    for (const { button, pressed } of toButtonEvents(args)) {
      const key = pressed ? NAV_MAP[button] : undefined;
      if (key === "keyboard") deps.showKeyboard();
      else if (key) void deps.pressKey(key);
    }
  }

  return {
    /** Listen only while the tab is on screen. */
    setActive(active: boolean) {
      if (active && !reg) {
        reg = deps.register(onMessages);
        catchAll = deps.suppress((button) => !STEAM_PASSTHROUGH.has(button) && deps.isShown());
      }
      if (!active && reg) {
        reg.unregister();
        catchAll?.Unregister();
        reg = null;
        catchAll = null;
      }
    },
  };
}
