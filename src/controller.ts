import { addEventListener, removeEventListener, toaster } from "@decky/api";
import { Navigation, Router } from "@decky/ui";
import { useEffect, useState } from "react";

import {
  attachTab,
  BackendState,
  closeTab,
  getState,
  IncomingCall,
  logFrontend,
  pressKey,
  requestMicRelay,
  sendMicWebrtcAnswer,
  STATE_EVENT,
  StateEvent,
} from "./backend";
import {
  createView,
  destroyView,
  hasView,
  isViewVisible,
  setViewVisible,
  showKeyboard,
} from "./discordView";
import { createGamepadNav } from "./gamepadNav";
import { createMicRelay, formatMicLog, MicLog } from "./micRelay";
import { getUiBlockReason, readSteamUiSnapshot } from "./steamUiGuard";

export const TAB_ROUTE = "/decky-discord/tab";

/** How often the tab is checked (and recreated if it died) with no UI open. */
const KEEPALIVE_MS = 10_000;
/** Refresh rate while the QAM panel or the Discord tab is on screen. */
const WATCHED_MS = 2_000;
/** The tab's page is on screen but Discord is not: clear a stale dismissal after this long. */
const HEAL_MS = 2_000;
/** ...then rebuild the tab once after this long... */
const REBUILD_MS = 10_000;
/** ...and give up with a Retry button after this long. */
const GIVE_UP_MS = 20_000;

/** What Decky hands a `"state"` event listener: the payload emitted by `decky.emit("state", state)`. */
export type StateListener = (data: StateEvent) => void;

export interface ControllerState {
  backend: BackendState | null;
  visible: boolean;
  /** The call ringing this user now, if any. */
  call?: IncomingCall | null;
  /** Seconds the tab's page has been on screen without Discord over it. */
  waitingS?: number;
  /** Set when Discord did not come up even after a rebuild; the page offers Retry. */
  openError?: string | null;
}

interface Unregisterable {
  unregister(): void;
}

export interface ControllerDeps {
  getState: () => Promise<BackendState>;
  attachTab: (markerUrl: string) => Promise<BackendState>;
  closeTab?: () => Promise<BackendState>;
  createView: () => string | null;
  destroyView: () => void;
  hasView: () => boolean;
  isViewVisible: () => boolean;
  setViewVisible: (visible: boolean) => boolean;
  showKeyboard: () => void;
  getUiBlockReason: (flags: { overlayActive: boolean; overlayGameWindowFocused: boolean }) => string | null;
  navigate: (route: string) => void;
  /** The Game Mode main window's current route. */
  getMainPath?: () => string | undefined;
  navigateBack: () => void;
  closeSideMenus: () => void;
  addStateListener: (handler: StateListener) => void;
  removeStateListener: (handler: StateListener) => void;
  handleStateEvent?: (data: unknown) => boolean;
  /** Called when the tab goes on or off screen (controller navigation). */
  onVisibleChange?: (visible: boolean) => void;
  /** A Steam toast; shows over games. */
  toast?: (title: string, body: string) => void;
  stopMicRelay?: () => void;
  /** Park/resume the mic relay while muted or out of voice. */
  suspendMicRelay?: (active: boolean, reason: string) => void;
  requestMicRelay?: () => Promise<unknown>;
  /** Mic relay hop log; defaults to the SharedJSContext console. */
  micLog?: MicLog;
  onOverlayActivated?: (handler: (active: boolean) => void) => Unregisterable | void;
  onOverlayGameWindowFocusChanged?: (handler: (focused: boolean) => void) => Unregisterable | void;
  now?: () => number;
  setIntervalFn?: (handler: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (id: ReturnType<typeof setInterval>) => void;
}

/** gamescope's app id for Steam's own UI. */
const STEAM_UI_APPID = 769;

function defaultDeps(): ControllerDeps {
  const overlay = typeof SteamClient !== "undefined" ? SteamClient?.Overlay : undefined;
  const systemUi = typeof SteamClient !== "undefined" ? SteamClient?.System?.UI : undefined;
  // Every mic hop goes to the SharedJSContext console and, mirrored through
  // the backend, to the plugin log, so one `tail -f` shows the whole chain.
  const micLog: MicLog = (step, detail) => {
    const line = formatMicLog(step, detail);
    console.log(line);
    void logFrontend(line).catch(() => {});
  };
  const micRelay = createMicRelay({
    sendAnswer: (answer) => sendMicWebrtcAnswer(answer),
    log: micLog,
  });
  return {
    getState,
    attachTab,
    closeTab,
    createView,
    destroyView,
    hasView,
    isViewVisible,
    setViewVisible,
    showKeyboard,
    getUiBlockReason: (flags) => getUiBlockReason(readSteamUiSnapshot(Router, flags)),
    navigate: (route) => Navigation.Navigate(route),
    getMainPath: () => Router.WindowStore?.GamepadUIMainWindowInstance?.m_locationPathname,
    navigateBack: () => Navigation.NavigateBack(),
    closeSideMenus: () => Navigation.CloseSideMenus(),
    addStateListener: (handler) => addEventListener<[data: StateEvent]>(STATE_EVENT, handler),
    removeStateListener: (handler) => removeEventListener<[data: StateEvent]>(STATE_EVENT, handler),
    handleStateEvent: micRelay.handleStateEvent,
    toast: (title, body) => toaster.toast({ title, body }),
    onVisibleChange: createGamepadNav({
      register: (cb) =>
        SteamClient.Input.RegisterForControllerInputMessages(cb as Parameters<
          typeof SteamClient.Input.RegisterForControllerInputMessages
        >[0]),
      pressKey: (name) => pressKey(name),
      showKeyboard,
      // @decky/ui types this as returning void; Steam returns { Unregister }.
      suppress: (filter) =>
        (window.FocusNavController.SetCatchAllGamepadInput as unknown as (
          f: (button: number) => boolean,
        ) => { Unregister(): void })(filter),
      isShown: () => singleton?.isShown() ?? false,
    }).setActive,
    stopMicRelay: micRelay.stop,
    suspendMicRelay: micRelay.suspend,
    requestMicRelay: () => requestMicRelay(),
    micLog,
    // Steam's UI being in front of a running game is not a block: the user
    // opened the Discord route there. What matters is whether a game window
    // has gamescope's focus. Focus events report the current app on
    // registration and on every change, so the flag cannot latch the way the
    // overlay-activated events did (a game running kept Discord from ever
    // showing). The older events stay as the fallback.
    onOverlayActivated:
      !systemUi?.RegisterForFocusChangeEvents && overlay?.RegisterForOverlayActivated
        ? (handler) => overlay.RegisterForOverlayActivated((_pid, _appId, active) => handler(Boolean(active)))
        : undefined,
    onOverlayGameWindowFocusChanged: systemUi?.RegisterForFocusChangeEvents
      ? (handler) =>
          systemUi.RegisterForFocusChangeEvents((event: { focusedApp?: { appid?: number } } | undefined) =>
            handler((event?.focusedApp?.appid ?? STEAM_UI_APPID) !== STEAM_UI_APPID),
          )
      : systemUi?.RegisterForOverlayGameWindowFocusChanged
        ? (handler) => systemUi.RegisterForOverlayGameWindowFocusChanged((_appId, pid) => handler(pid > 0))
        : undefined,
  };
}

export function createController(deps: ControllerDeps) {
  const now = deps.now ?? (() => Date.now());
  const setIntervalFn = deps.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
  const clearIntervalFn = deps.clearIntervalFn ?? ((id) => clearInterval(id));
  const micLog: MicLog = deps.micLog ?? ((step, detail) => console.log(formatMicLog(step, detail)));

  let current: ControllerState = { backend: null, visible: false };
  const listeners = new Set<(state: ControllerState) => void>();
  let watchers = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let lastSync = 0;
  let syncing: Promise<void> | null = null;
  let refreshing: Promise<void> | null = null;
  let routeMounted = false;
  // Set once the user opens Discord from the QAM; lets autoStart=off stay closed
  // at plugin load while still allowing a manual open.
  let wantsOpen = false;
  let overlayActive = false;
  let overlayGameWindowFocused = false;
  // Set when a game takes focus while the route is up: the user went back to
  // the game, so Steam's UI coming back over it (QAM, volume, Steam menu)
  // must not bring Discord with it. Cleared by an explicit open.
  let dismissed = false;
  let unregOverlay: Unregisterable | void;
  let unregOverlayFocus: Unregisterable | void;
  let started = false;
  /** When the tab's page came on screen without Discord over it (open watchdog). */
  let waitingSince: number | null = null;
  let rebuilt = false;
  /** routeMounted was set by the watchdog, not by a mount (a page left from a previous plugin load). */
  let healedMount = false;
  /** Last mute/deaf state the mic gate acted on, so it only reacts to changes. */
  let lastGate: string | null = null;
  /** True while the relay is parked (muted or out of voice): offers are held. */
  let relayParked = false;

  /**
   * While Discord is muted or not in a voice channel, the relay's
   * SharedJSContext getUserMedia track must be released so nothing captures
   * the mic; unmuting or rejoining re-acquires it. Event-driven only: mute
   * changes arrive as `{refresh: "voice"}` state events (and every snapshot
   * refresh re-checks the gate), so no polling or timers are added here.
   */
  async function micGateVoice(
    voice: { mute?: boolean | null; deaf?: boolean | null; inVoice?: boolean | null } | undefined,
  ): Promise<void> {
    const mute = voice?.mute;
    const deaf = voice?.deaf;
    const inVoice = voice?.inVoice;
    if (typeof mute !== "boolean" && typeof deaf !== "boolean" && typeof inVoice !== "boolean") {
      lastGate = null;
      return;
    }
    const gate =
      typeof inVoice === "boolean"
        ? `mute:${String(mute)} deaf:${String(deaf)} inVoice:${String(inVoice)}`
        : `mute:${String(mute)} deaf:${String(deaf)}`;
    if (gate === lastGate) return;
    lastGate = gate;
    const blocked = mute === true || deaf === true || inVoice === false;
    if (blocked === relayParked) return;
    relayParked = blocked;
    if (blocked) {
      // Releases the SharedJSContext getUserMedia tracks and closes the peer.
      deps.suspendMicRelay?.(true, gate);
      return;
    }
    deps.suspendMicRelay?.(false, gate);
    // Discord does not always re-send its offer on unmute (the tab-side relay
    // stream can still look alive), so re-solicit through the existing bridge
    // path; a fresh offer re-runs the handshake and re-acquires the mic.
    try {
      await deps.requestMicRelay?.();
    } catch (error) {
      micLog("re-solicit-failed", { error: String(error) });
    }
  }

  async function micGate(backend: BackendState): Promise<void> {
    await micGateVoice(backend.snapshot?.voice);
  }

  function publish(patch: Partial<ControllerState>) {
    const wasVisible = current.visible;
    current = { ...current, ...patch };
    if (current.visible !== wasVisible) deps.onVisibleChange?.(current.visible);
    listeners.forEach((listener) => listener(current));
  }

  /**
   * A game in front blocks showing the tab, not creating it hidden: Discord
   * must still connect (voice, activity) while the user plays.
   */
  function isBlocked(gameBlocks = true): boolean {
    return (
      deps.getUiBlockReason({ overlayActive, overlayGameWindowFocused: gameBlocks && overlayGameWindowFocused }) !== null
    );
  }

  /** The main window is on the tab's route (true when that can't be read). */
  function onTabPath(): boolean {
    const path = deps.getMainPath?.();
    return path === undefined || path === TAB_ROUTE;
  }

  /**
   * Align actual view visibility with `routeMounted`. Showing waits until no
   * overlay, menu or modal is open; hiding never waits.
   */
  function reconcileVisibility(): void {
    const shouldBeVisible = routeMounted && onTabPath() && !dismissed && deps.hasView();
    if (deps.isViewVisible() === shouldBeVisible) return;
    if (shouldBeVisible && isBlocked()) return;
    deps.setViewVisible(shouldBeVisible);
  }

  async function refreshOnce() {
    lastSync = now();
    let backend: BackendState;
    try {
      backend = await deps.getState();
    } catch (error) {
      console.error("Decky Discord: backend call failed", error);
      backend = { tab: "detached", snapshot: null, error: String(error) };
    }
    if (!started) return;
    publish({ backend, visible: deps.isViewVisible() });
    await micGate(backend);
  }

  function refreshState(): Promise<void> {
    if (!refreshing) {
      refreshing = refreshOnce().finally(() => {
        refreshing = null;
      });
    }
    return refreshing;
  }

  async function syncOnce() {
    lastSync = now();
    let backend: BackendState;
    try {
      backend = await deps.getState();
      if (!started) return;
      const settings = backend.settings;
      const enabled = settings?.enabled !== false;
      if (!enabled) {
        // The QAM switch is off: fully close the tab, the backend session,
        // and the mic relay instead of just hiding the view.
        if (backend.tab !== "detached" || deps.hasView()) {
          deps.destroyView();
          deps.stopMicRelay?.();
          relayParked = false;
          lastGate = null;
          if (backend.tab !== "detached" && deps.closeTab) {
            try {
              backend = await deps.closeTab();
            } catch (error) {
              console.error("Decky Discord: closing the tab failed", error);
              backend = { ...backend, tab: "detached", snapshot: null };
            }
          } else {
            backend = { ...backend, tab: "detached", snapshot: null, error: null };
          }
        }
      } else {
        // autoStart=off keeps Discord closed at plugin load until the user
        // opens it from the QAM (wantsOpen) or the tab route is mounted.
        const mayAttach = settings?.autoStart !== false || wantsOpen || routeMounted;
        if ((backend.tab !== "attached" || !deps.hasView()) && mayAttach) {
          if (isBlocked(false)) {
            if (!backend.error) {
              backend = { ...backend, error: "Paused while Steam overlay or menu is open" };
            }
          } else {
            const markerUrl = deps.createView();
            if (!markerUrl) {
              backend = { tab: "detached", snapshot: null, error: "Steam window not ready" };
            } else {
              console.info("Decky Discord: attaching tab", {
                backendTab: backend.tab,
                hadView: deps.hasView(),
                markerUrl,
              });
              backend = await deps.attachTab(markerUrl);
              if (!started) {
                deps.destroyView();
                return;
              }
              if (backend.tab !== "attached") deps.destroyView();
              else reconcileVisibility();
            }
          }
        } else {
          reconcileVisibility();
        }
      }
    } catch (error) {
      console.error("Decky Discord: backend call failed", error);
      backend = { tab: "detached", snapshot: null, error: String(error) };
    }
    if (!started) return;
    publish({ backend, visible: deps.isViewVisible() });
    await micGate(backend);
  }

  /** Check the tab, (re)create it if needed when UI is idle, and publish state. */
  function sync(): Promise<void> {
    if (!syncing) {
      syncing = syncOnce().finally(() => {
        syncing = null;
      });
    }
    return syncing;
  }

  function onStateEvent(data: StateEvent) {
    if (data && typeof data === "object") {
      if (data.webrtc?.offer !== undefined) {
        micLog("state-offer-received", { sdpLength: data.webrtc.offer?.sdp?.length ?? 0 });
        if (!deps.handleStateEvent) {
          micLog("event-dropped", { reason: "no mic relay handler" });
          return;
        }
        deps.handleStateEvent(data);
        return;
      }
      if (data.voice && typeof data.voice === "object") {
        if (data.voice.inVoice) publish({ call: null }); // answered, here or elsewhere
        void micGateVoice({ ...current.backend?.snapshot?.voice, ...data.voice });
      }
      if (data.notification) {
        deps.toast?.(data.notification.title, data.notification.body);
        return;
      }
      if (data.call) {
        const { ringing, channelId, caller } = data.call;
        if (!ringing) {
          if (current.call?.channelId === channelId) publish({ call: null });
          return;
        }
        publish({ call: { channelId, caller } });
        deps.toast?.(
          "Incoming Discord call",
          `${caller || "Someone"} is calling. Answer in the Quick Access Menu, Decky Discord.`,
        );
        return;
      }
      if (data.inputFocus) {
        if (routeMounted && deps.isViewVisible() && !isBlocked()) {
          deps.showKeyboard();
        }
        return;
      }
    }
    void refreshState();
  }

  /** Drop the tab and attach a fresh one. */
  async function rebuildTab(): Promise<void> {
    console.warn("Decky Discord: Discord did not show, rebuilding the tab");
    deps.destroyView();
    try {
      await deps.closeTab?.();
    } catch (error) {
      console.error("Decky Discord: closing the tab failed", error);
    }
    await syncing; // an attach already in flight would otherwise win
    await sync();
  }

  /**
   * Watchdog for the tab's page: whenever it is really on screen (Steam's UI
   * in front, nothing over it) Discord must be shown on top within seconds.
   * A dismissal left over from a game taking focus is cleared, then the tab is
   * rebuilt once, then the page shows an error with Retry. Never a permanent
   * "Opening".
   */
  function watchOpen(): void {
    if (healedMount && !onTabPath()) {
      healedMount = false;
      routeMounted = false;
      reconcileVisibility();
    }
    const onScreen =
      deps.getMainPath?.() === TAB_ROUTE &&
      current.backend?.settings?.enabled !== false &&
      !isBlocked();
    if (!onScreen || deps.isViewVisible()) {
      waitingSince = null;
      rebuilt = false;
      if (current.waitingS || (current.openError && deps.isViewVisible())) {
        publish({ waitingS: 0, openError: deps.isViewVisible() ? null : current.openError });
      }
      return;
    }
    waitingSince ??= now();
    const waited = now() - waitingSince;
    if ((dismissed || !routeMounted) && waited >= HEAL_MS) {
      // The page is on screen: a dismissal left by a game-focus race, or a
      // page rendered by a previous plugin load, must not keep Discord off it.
      dismissed = false;
      if (!routeMounted) healedMount = routeMounted = true;
      reconcileVisibility();
    }
    if (!rebuilt && waited >= REBUILD_MS) {
      rebuilt = true;
      void rebuildTab();
    }
    const openError =
      waited >= GIVE_UP_MS
        ? (current.openError ?? `Discord did not open: ${current.backend?.error ?? "the tab never appeared"}`)
        : current.openError;
    publish({ visible: deps.isViewVisible(), waitingS: Math.floor(waited / 1000), openError });
  }

  function onOverlayStateChange() {
    reconcileVisibility();
    publish({ visible: deps.isViewVisible() });
    if (!isBlocked(false) && (current.backend?.tab !== "attached" || !deps.hasView())) {
      void sync();
    }
  }

  function startController() {
    if (started) return;
    started = true;
    deps.addStateListener(onStateEvent);
    micLog("listener-registered", { event: STATE_EVENT });
    try {
      unregOverlay = deps.onOverlayActivated?.((active) => {
        overlayActive = active;
        onOverlayStateChange();
      });
    } catch {
      unregOverlay = undefined;
    }
    try {
      unregOverlayFocus = deps.onOverlayGameWindowFocusChanged?.((focused) => {
        overlayGameWindowFocused = focused;
        if (focused && routeMounted) dismissed = true;
        onOverlayStateChange();
      });
    } catch {
      unregOverlayFocus = undefined;
    }
    timer = setIntervalFn(() => {
      const prevVisible = deps.isViewVisible();
      reconcileVisibility();
      if (deps.isViewVisible() !== prevVisible) {
        publish({ visible: deps.isViewVisible() });
      }
      watchOpen();
      const interval = watchers > 0 ? WATCHED_MS : KEEPALIVE_MS;
      if (now() - lastSync >= interval) void sync();
    }, 1_000);
    void sync();
  }

  function stopController() {
    started = false;
    if (timer !== undefined) clearIntervalFn(timer);
    timer = undefined;
    deps.removeStateListener(onStateEvent);
    try {
      unregOverlay?.unregister();
    } catch {
      // ignore teardown errors
    }
    unregOverlay = undefined;
    try {
      unregOverlayFocus?.unregister();
    } catch {
      // ignore teardown errors
    }
    unregOverlayFocus = undefined;
    listeners.clear();
    routeMounted = false;
    wantsOpen = false;
    overlayActive = false;
    overlayGameWindowFocused = false;
    dismissed = false;
    waitingSince = null;
    rebuilt = false;
    deps.destroyView();
    deps.stopMicRelay?.();
    relayParked = false;
    lastGate = null;
    current = { backend: null, visible: false };
    deps.onVisibleChange?.(false);
  }

  function showDiscord() {
    dismissed = false;
    deps.navigate(TAB_ROUTE);
    deps.closeSideMenus();
    reconcileVisibility();
    publish({ visible: deps.isViewVisible() });
  }

  /** The page's Retry button: start the watchdog over on a fresh tab. */
  function retryOpen() {
    waitingSince = null;
    rebuilt = true;
    publish({ openError: null, waitingS: 0 });
    wantsOpen = true;
    showDiscord();
    void rebuildTab();
  }

  /**
   * Manual open from the QAM: marks the tab as wanted so autoStart=off still
   * attaches it, then shows the Discord route.
   */
  function openDiscord() {
    wantsOpen = true;
    showDiscord();
    void sync();
  }

  function hideDiscord() {
    const wasMounted = routeMounted;
    routeMounted = false;
    reconcileVisibility();
    publish({ visible: deps.isViewVisible() });
    if (wasMounted) {
      deps.navigateBack();
      deps.closeSideMenus();
    }
  }

  /** Called by the tab route: the tab is visible only while mounted and unblocked. */
  function setRouteMounted(mounted: boolean) {
    routeMounted = mounted;
    healedMount = false;
    if (mounted) dismissed = false;
    else if (current.openError) publish({ openError: null });
    reconcileVisibility();
    publish({ visible: deps.isViewVisible() });
  }

  function subscribe(listener: (state: ControllerState) => void, watch = true): () => void {
    listeners.add(listener);
    if (watch) watchers += 1;
    listener(current);
    void refreshState();
    return () => {
      listeners.delete(listener);
      if (watch) watchers -= 1;
    };
  }

  return {
    startController,
    stopController,
    showDiscord,
    openDiscord,
    retryOpen,
    hideDiscord,
    setRouteMounted,
    sync,
    refreshState,
    subscribe,
    getStateSnapshot: () => current,
    /** The tab is on screen: its route is up, the view visible, and nothing (a game, a menu) is in front. */
    isShown: () => routeMounted && onTabPath() && !dismissed && deps.isViewVisible() && !isBlocked(),
  };
}

let singleton: ReturnType<typeof createController> | null = null;

function getSingleton() {
  if (!singleton) singleton = createController(defaultDeps());
  return singleton;
}

export function startController() {
  getSingleton().startController();
}

export function stopController() {
  getSingleton().stopController();
  singleton = null;
}

export function showDiscord() {
  getSingleton().showDiscord();
}

export function openDiscord() {
  getSingleton().openDiscord();
}

export function retryOpen() {
  getSingleton().retryOpen();
}

export function hideDiscord() {
  getSingleton().hideDiscord();
}

/** Open-Discord hotkey: hide when shown, else open; nothing while Discord is off. */
export function toggleDiscord() {
  const c = getSingleton();
  const state = c.getStateSnapshot();
  if (state.visible) c.hideDiscord();
  else if (state.backend?.settings?.enabled !== false) c.openDiscord();
}

export function setRouteMounted(mounted: boolean) {
  getSingleton().setRouteMounted(mounted);
}

export function sync(): Promise<void> {
  return getSingleton().sync();
}

/** Controller state changes, without the fast refresh a mounted panel asks for. */
export function subscribeController(listener: (state: ControllerState) => void): () => void {
  return getSingleton().subscribe(listener, false);
}

/** Live controller state; keeps the fast refresh running while mounted. */
export function useController(): ControllerState {
  const controller = getSingleton();
  const [state, setState] = useState(controller.getStateSnapshot);
  useEffect(() => controller.subscribe(setState, true), [controller]);
  return state;
}
