import { Router } from "@decky/ui";

// The hidden tab is a Steam BrowserView owned by the Game Mode main window.
// It shares Steam's browser profile, which is where the Discord login lives.

type GamepadBrowserView = ReturnType<
  NonNullable<typeof Router.WindowStore>["GamepadUIMainWindowInstance"]["CreateBrowserView"]
>;

interface ViewHandle {
  view: GamepadBrowserView;
  visible: boolean;
}

declare global {
  interface Window {
    // On window rather than in module scope so a reloaded plugin (and the
    // backend's unload backstop) can find and destroy a previous instance.
    __DECKY_DISCORD_VIEW__?: ViewHandle;
  }
}

/** Height Steam's footer keeps at the bottom of the screen, in CSS px. */
const FOOTER_HEIGHT = 40;

function mainWindow() {
  return Router.WindowStore?.GamepadUIMainWindowInstance;
}

function applyBounds(handle: ViewHandle) {
  const win = mainWindow()?.m_BrowserWindow;
  const width = win?.innerWidth || 1280;
  const height = (win?.innerHeight || 800) - FOOTER_HEIGHT;
  handle.view.m_browserView.SetBounds(0, 0, width, height);
}

export function hasView(): boolean {
  return window.__DECKY_DISCORD_VIEW__ !== undefined;
}

export function isViewVisible(): boolean {
  return window.__DECKY_DISCORD_VIEW__?.visible ?? false;
}

export function destroyView(): void {
  const handle = window.__DECKY_DISCORD_VIEW__;
  if (!handle) return;
  delete window.__DECKY_DISCORD_VIEW__;
  if (handle.visible) {
    try {
      handle.view.m_browserView.SetVisible(false);
    } catch (error) {
      console.warn("Decky Discord: hiding the tab failed", error);
    }
  }
  try {
    handle.view.Destroy();
  } catch (error) {
    console.warn("Decky Discord: destroying the tab failed", error);
  }
}

/**
 * Create the hidden tab on a unique marker URL and return that URL, which is
 * how the backend finds the tab on the CEF debug port before loading Discord.
 * Returns null while the Game Mode main window is not ready.
 *
 * Steam creates BrowserViews hidden by default; never call SetFocus or
 * redundant SetVisible(false) here so we do not fight Steam's focus controller.
 */
export function createView(): string | null {
  if (window.__DECKY_DISCORD_VIEW__) destroyView();
  const win = mainWindow();
  if (!win) return null;
  if (win.BIsGamepadApplicationUIInitialized && !win.BIsGamepadApplicationUIInitialized()) {
    return null;
  }
  const nonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const markerUrl = `data:text/plain,decky-discord-${nonce}`;
  const handle: ViewHandle = { view: win.CreateBrowserView("decky-discord", {}), visible: false };
  window.__DECKY_DISCORD_VIEW__ = handle;
  applyBounds(handle);
  handle.view.m_browserView.LoadURL(markerUrl);
  return markerUrl;
}

/**
 * Show and focus the tab only when transitioning to visible (the login route
 * is mounted), and hide without calling SetFocus(false) on transition back so
 * Steam's active tab selection is never disturbed.
 */
export function setViewVisible(visible: boolean): boolean {
  const handle = window.__DECKY_DISCORD_VIEW__;
  if (!handle || handle.visible === visible) return false;
  handle.visible = visible;
  if (visible) {
    applyBounds(handle);
    handle.view.m_browserView.SetVisible(true);
    handle.view.m_browserView.SetFocus(true);
  } else {
    handle.view.m_browserView.SetVisible(false);
  }
  return true;
}

/** Steam only raises its keyboard for its own pages; do it for Discord's. */
export function showKeyboard(): void {
  const handle = window.__DECKY_DISCORD_VIEW__;
  if (!handle?.visible) return;
  try {
    handle.view.m_virtualKeyboardHost.m_showKeyboard();
  } catch (error) {
    console.warn("Decky Discord: showing the keyboard failed", error);
  }
}
