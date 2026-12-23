import type { CSteamUIStore } from "@decky/ui";

export interface MenuStoreLike {
  IsAnySideMenuVisible?: () => boolean;
  GetOpenSideMenu?: () => number;
}

export interface WindowLike {
  BIsGamepadApplicationUIInitialized?: () => boolean;
  BIsOverlayPath?: () => boolean;
  GetShowingGlobalModal?: () => boolean;
  m_locationPathname?: string;
  MenuStore?: MenuStoreLike;
}

export interface SteamUiSnapshot {
  overlayActive?: boolean;
  overlayGameWindowFocused?: boolean;
  mainWindow?: WindowLike | null;
  activeWindow?: WindowLike | null;
  focusedWindow?: WindowLike | null;
  overlayWindows?: readonly WindowLike[] | null;
  showingLockScreen?: boolean;
  hasStandaloneConfigurator?: boolean;
  hasStandaloneKeyboard?: boolean;
  isOverlayPath?: (path: string) => boolean;
}

function isWindowShowingUi(win: WindowLike): boolean {
  if (win.BIsOverlayPath?.()) return true;
  if (win.GetShowingGlobalModal?.()) return true;
  if (win.MenuStore?.IsAnySideMenuVisible?.()) return true;
  if ((win.MenuStore?.GetOpenSideMenu?.() ?? 0) !== 0) return true;
  return false;
}

/**
 * Returns a non-null reason while Steam's overlay, another window, a menu, or
 * a modal is open (or the main GamepadUI window is still booting). While blocked,
 * the hidden Discord view must not change visibility/focus or be recreated.
 */
export function getUiBlockReason(snapshot: SteamUiSnapshot): string | null {
  if (snapshot.overlayActive) return "overlay-active";
  if (snapshot.overlayGameWindowFocused) return "overlay-game-window";
  if (snapshot.showingLockScreen) return "lock-screen";
  if (snapshot.hasStandaloneConfigurator) return "standalone-configurator";
  if (snapshot.hasStandaloneKeyboard) return "standalone-keyboard";

  const main = snapshot.mainWindow;
  if (!main) return "main-window-missing";
  if (main.BIsGamepadApplicationUIInitialized && !main.BIsGamepadApplicationUIInitialized()) {
    return "main-window-initializing";
  }

  if (main.BIsOverlayPath?.()) return "main-overlay-path";
  if (main.m_locationPathname && snapshot.isOverlayPath?.(main.m_locationPathname)) {
    return "overlay-route";
  }
  if (main.GetShowingGlobalModal?.()) return "global-modal";
  if (main.MenuStore?.IsAnySideMenuVisible?.() || (main.MenuStore?.GetOpenSideMenu?.() ?? 0) !== 0) {
    return "side-menu";
  }

  if (snapshot.activeWindow && snapshot.activeWindow !== main) return "other-active-window";
  if (snapshot.focusedWindow && snapshot.focusedWindow !== main) return "other-focused-window";

  for (const overlayWin of snapshot.overlayWindows ?? []) {
    if (overlayWin && isWindowShowingUi(overlayWin)) return "overlay-window-active";
  }

  return null;
}

export function isSteamUiBlocked(snapshot: SteamUiSnapshot): boolean {
  return getUiBlockReason(snapshot) !== null;
}

export function readSteamUiSnapshot(
  router: CSteamUIStore | undefined,
  flags: { overlayActive: boolean; overlayGameWindowFocused: boolean },
): SteamUiSnapshot {
  const windowStore = router?.WindowStore;
  const mainWindow = windowStore?.GamepadUIMainWindowInstance ?? null;
  let focusedWindow: WindowLike | null = null;
  try {
    focusedWindow = router?.GetFocusedWindowInstance?.() ?? null;
  } catch {
    focusedWindow = null;
  }

  return {
    overlayActive: flags.overlayActive,
    overlayGameWindowFocused: flags.overlayGameWindowFocused,
    mainWindow,
    activeWindow: router?.ActiveWindowInstance ?? null,
    focusedWindow,
    overlayWindows: windowStore?.OverlayWindows ?? null,
    showingLockScreen: router?.GetShowingLockScreen?.() ?? false,
    hasStandaloneConfigurator: windowStore?.BHasStandaloneConfiguratorWindow?.() ?? false,
    hasStandaloneKeyboard: windowStore?.BHasStandaloneKeyboard?.() ?? false,
    isOverlayPath: router?.BIsOverlayPath ? (path) => router.BIsOverlayPath(path) : undefined,
  };
}
