import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import ts from "typescript";

function loadTsModule(relPath, mocks = {}, globals = {}) {
  const fullUrl = new URL(relPath, import.meta.url);
  const source = readFileSync(fullUrl, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  });
  const module = { exports: {} };
  const context = vm.createContext({
    module,
    exports: module.exports,
    console,
    Date,
    Math,
    Promise,
    Set,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    require(id) {
      if (id in mocks) return mocks[id];
      throw new Error(`Unexpected require in test: ${id}`);
    },
    ...globals,
  });
  vm.runInContext(outputText, context);
  return module.exports;
}

function makeMainWindow(overrides = {}) {
  return {
    BIsGamepadApplicationUIInitialized: () => true,
    BIsOverlayPath: () => false,
    BHasMenus: () => false,
    GetShowingGlobalModal: () => false,
    m_locationPathname: "/library/home",
    MenuStore: {
      IsAnySideMenuVisible: () => false,
      GetOpenSideMenu: () => 0,
    },
    ...overrides,
  };
}

// --- steamUiGuard tests ------------------------------------------------------

const guard = loadTsModule("../src/steamUiGuard.ts");

test("steamUiGuard returns null when main window is initialized and idle", () => {
  const mainWindow = makeMainWindow();
  assert.equal(
    guard.getUiBlockReason({
      overlayActive: false,
      overlayGameWindowFocused: false,
      mainWindow,
      activeWindow: mainWindow,
      focusedWindow: mainWindow,
      overlayWindows: [{ ...makeMainWindow() }],
      showingLockScreen: false,
      hasStandaloneConfigurator: false,
      hasStandaloneKeyboard: false,
      isOverlayPath: (p) => p.startsWith("/appoverlay"),
    }),
    null,
  );
  assert.equal(guard.isSteamUiBlocked({ mainWindow }), false);
});

test("steamUiGuard blocks when overlay, menu, modal, lock screen, or another window is open", () => {
  const mainWindow = makeMainWindow();
  assert.equal(guard.getUiBlockReason({ overlayActive: true, mainWindow }), "overlay-active");
  assert.equal(guard.getUiBlockReason({ overlayGameWindowFocused: true, mainWindow }), "overlay-game-window");
  assert.equal(guard.getUiBlockReason({ showingLockScreen: true, mainWindow }), "lock-screen");
  assert.equal(guard.getUiBlockReason({ hasStandaloneConfigurator: true, mainWindow }), "standalone-configurator");
  assert.equal(guard.getUiBlockReason({ hasStandaloneKeyboard: true, mainWindow }), "standalone-keyboard");
  assert.equal(guard.getUiBlockReason({ mainWindow: null }), "main-window-missing");
  assert.equal(
    guard.getUiBlockReason({ mainWindow: makeMainWindow({ BIsGamepadApplicationUIInitialized: () => false }) }),
    "main-window-initializing",
  );
  assert.equal(
    guard.getUiBlockReason({ mainWindow: makeMainWindow({ BIsOverlayPath: () => true }) }),
    "main-overlay-path",
  );
  assert.equal(
    guard.getUiBlockReason({
      mainWindow: makeMainWindow({ m_locationPathname: "/appoverlay/440" }),
      isOverlayPath: (p) => p.startsWith("/appoverlay"),
    }),
    "overlay-route",
  );
  assert.equal(
    guard.getUiBlockReason({ mainWindow: makeMainWindow({ GetShowingGlobalModal: () => true }) }),
    "global-modal",
  );
  assert.equal(
    guard.getUiBlockReason({
      mainWindow: makeMainWindow({ MenuStore: { IsAnySideMenuVisible: () => true, GetOpenSideMenu: () => 2 } }),
    }),
    "side-menu",
  );
  assert.equal(
    guard.getUiBlockReason({ mainWindow, activeWindow: makeMainWindow() }),
    "other-active-window",
  );
  assert.equal(
    guard.getUiBlockReason({ mainWindow, focusedWindow: makeMainWindow() }),
    "other-focused-window",
  );
  assert.equal(
    guard.getUiBlockReason({
      mainWindow,
      overlayWindows: [makeMainWindow({ BIsOverlayPath: () => true })],
    }),
    "overlay-window-active",
  );
});

test("steamUiGuard does not block when BHasMenus is true but nothing is open", () => {
  // BHasMenus means "this window can host menus" (always true for GamepadUI
  // windows in Game Mode), not "a menu is open".
  const mainWindow = makeMainWindow({ BHasMenus: () => true });
  assert.equal(
    guard.getUiBlockReason({
      overlayActive: false,
      overlayGameWindowFocused: false,
      mainWindow,
      activeWindow: mainWindow,
      focusedWindow: mainWindow,
      overlayWindows: [],
      showingLockScreen: false,
      hasStandaloneConfigurator: false,
      hasStandaloneKeyboard: false,
      isOverlayPath: (p) => p.startsWith("/appoverlay"),
    }),
    null,
  );
});

// --- discordView tests -------------------------------------------------------

function loadDiscordView({ initialized = true } = {}) {
  const calls = [];
  const windowObj = {};
  const fakeBrowserView = {
    SetBounds: (...args) => calls.push(["SetBounds", ...args]),
    SetVisible: (v) => calls.push(["SetVisible", v]),
    SetFocus: (v) => calls.push(["SetFocus", v]),
    LoadURL: (u) => calls.push(["LoadURL", u]),
  };
  const fakeGamepadView = {
    m_browserView: fakeBrowserView,
    m_virtualKeyboardHost: { m_showKeyboard: () => calls.push(["m_showKeyboard"]) },
    Destroy: () => calls.push(["Destroy"]),
  };
  const mainWin = {
    m_BrowserWindow: { innerWidth: 1280, innerHeight: 800 },
    BIsGamepadApplicationUIInitialized: () => initialized,
    CreateBrowserView: (name, opts) => {
      calls.push(["CreateBrowserView", name, opts]);
      return fakeGamepadView;
    },
  };
  const mod = loadTsModule(
    "../src/discordView.ts",
    { "@decky/ui": { Router: { WindowStore: { GamepadUIMainWindowInstance: mainWin } } } },
    { window: windowObj },
  );
  return { mod, calls, windowObj };
}

test("discordView creates hidden view without SetFocus or SetVisible toggles, and never calls SetFocus(false)", () => {
  const { mod, calls } = loadDiscordView();
  const marker = mod.createView();
  assert.match(marker, /^data:text\/plain,decky-discord-/);
  assert.equal(mod.hasView(), true);
  assert.equal(mod.isViewVisible(), false);
  assert.deepEqual(
    calls.map((c) => c[0]),
    ["CreateBrowserView", "SetBounds", "LoadURL"],
  );

  // Redundant hide is a complete no-op.
  assert.equal(mod.setViewVisible(false), false);
  assert.equal(calls.length, 3);

  // Showing transitions once and focuses once; second show is a no-op.
  assert.equal(mod.setViewVisible(true), true);
  assert.equal(mod.setViewVisible(true), false);
  assert.deepEqual(calls.slice(3), [
    ["SetBounds", 0, 0, 1280, 760],
    ["SetVisible", true],
    ["SetFocus", true],
  ]);

  // Hiding hides without calling SetFocus(false).
  assert.equal(mod.setViewVisible(false), true);
  assert.deepEqual(calls.slice(6), [["SetVisible", false]]);
  assert.equal(calls.some((c) => c[0] === "SetFocus" && c[1] === false), false);

  // Destroying when hidden does not call SetVisible or SetFocus.
  mod.destroyView();
  assert.deepEqual(calls.slice(7), [["Destroy"]]);
});

test("discordView skips creation while GamepadUI is still initializing", () => {
  const { mod, calls } = loadDiscordView({ initialized: false });
  assert.equal(mod.createView(), null);
  assert.equal(calls.length, 0);
});

// --- controller tests --------------------------------------------------------

const micInputMod = loadTsModule("../src/micInput.ts", {}, { Float32Array });
const micRelayMod = loadTsModule("../src/micRelay.ts", { "./micInput": micInputMod });

// The relay contract shared with the Python tests (tests/test_protocol.py, tests/test_main.py).
const CONTRACT = JSON.parse(readFileSync(new URL("./fixtures/webrtc_contract.json", import.meta.url), "utf8"));
const BACKEND_SOURCE = readFileSync(new URL("../src/backend.ts", import.meta.url), "utf8");
const STATE_EVENT = /export const STATE_EVENT = "([^"]+)";/.exec(BACKEND_SOURCE)[1];

const controllerMod = loadTsModule("../src/controller.ts", {
  "@decky/api": { addEventListener: () => {}, removeEventListener: () => {}, call: async () => ({ ok: true }) },
  "@decky/ui": { Navigation: {}, Router: {} },
  react: { useEffect: () => {}, useState: (x) => [x, () => {}] },
  "./backend": {
    STATE_EVENT,
    attachTab: async () => ({}),
    getState: async () => ({}),
    sendMicWebrtcAnswer: async () => ({ ok: true }),
    logFrontend: async () => {},
  },
  "./discordView": {},
  "./gamepadNav": { createGamepadNav: () => ({ setActive() {} }) },
  "./micRelay": micRelayMod,
  "./steamUiGuard": guard,
});

function makeControllerHarness({ initialTab = "detached", blockReason = null, handleStateEvent, suspendMicRelay, stopMicRelay } = {}) {
  const ops = [];
  const micLogs = [];
  const micOps = [];
  let hasViewFlag = false;
  let visibleFlag = false;
  let currentBlockReason = blockReason;
  let backendState = { tab: initialTab, snapshot: null, error: null };
  let stateListener = null;
  let overlayListener = null;
  let overlayFocusListener = null;
  let intervalFn = null;
  let nowMs = 0;
  let mainPath; // unknown, as in older Steam builds
  let attachFails = false;

  const ctrl = controllerMod.createController({
    getState: async () => {
      ops.push("getState");
      return backendState;
    },
    closeTab: async () => {
      ops.push("closeTab");
      backendState = { tab: "detached", snapshot: null, error: null, settings: backendState.settings };
      hasViewFlag = false;
      visibleFlag = false;
      return backendState;
    },
    attachTab: async (marker) => {
      ops.push(["attachTab", marker]);
      if (attachFails) {
        backendState = { tab: "detached", snapshot: null, error: "no target", settings: backendState.settings };
        return backendState;
      }
      backendState = { tab: "attached", snapshot: null, error: null, settings: backendState.settings };
      return backendState;
    },
    createView: () => {
      ops.push("createView");
      hasViewFlag = true;
      visibleFlag = false;
      return "data:text/plain,marker";
    },
    destroyView: () => {
      ops.push("destroyView");
      hasViewFlag = false;
      visibleFlag = false;
    },
    hasView: () => hasViewFlag,
    isViewVisible: () => visibleFlag,
    setViewVisible: (visible) => {
      ops.push(["setViewVisible", visible]);
      if (!hasViewFlag || visibleFlag === visible) return false;
      visibleFlag = visible;
      return true;
    },
    showKeyboard: () => ops.push("showKeyboard"),
    getUiBlockReason: (flags) => {
      if (flags.overlayActive) return "overlay-active";
      if (flags.overlayGameWindowFocused) return "overlay-game-window";
      return currentBlockReason;
    },
    navigate: (r) => ops.push(["navigate", r]),
    getMainPath: () => mainPath,
    navigateBack: () => ops.push("navigateBack"),
    closeSideMenus: () => ops.push("closeSideMenus"),
    addStateListener: (fn) => { stateListener = fn; },
    removeStateListener: () => { stateListener = null; },
    handleStateEvent,
    toast: (title, body) => ops.push(["toast", title, body]),
    stopMicRelay: () => {
      micOps.push("stopMicRelay");
      stopMicRelay?.();
    },
    suspendMicRelay: (active, reason) => {
      micOps.push(["suspend", active, reason]);
      suspendMicRelay?.(active, reason);
    },
    requestMicRelay: async () => {
      micOps.push("requestMicRelay");
    },
    micLog: (step, detail) => micLogs.push(JSON.parse(JSON.stringify([step, detail ?? null]))),
    onOverlayActivated: (fn) => {
      overlayListener = fn;
      return { unregister: () => { overlayListener = null; } };
    },
    onOverlayGameWindowFocusChanged: (fn) => {
      overlayFocusListener = fn;
      return { unregister: () => { overlayFocusListener = null; } };
    },
    now: () => nowMs,
    setIntervalFn: (fn) => {
      intervalFn = fn;
      return 1;
    },
    clearIntervalFn: () => { intervalFn = null; },
  });

  return {
    ctrl,
    ops,
    micOps,
    setBlockReason: (reason) => { currentBlockReason = reason; },
    setMainPath: (path) => { mainPath = path; },
    setAttachFails: (fails) => { attachFails = fails; },
    setBackendTab: (tab) => { backendState = { tab, snapshot: null, error: null, settings: backendState.settings }; },
    setSettings: (settings) => { backendState = { ...backendState, settings }; },
    setSnapshot: (snapshot) => { backendState = { ...backendState, snapshot, error: null }; },
    setViewExists: (exists) => {
      hasViewFlag = exists;
      if (!exists) visibleFlag = false;
    },
    micLogs,
    emitState: (data) => stateListener?.(data),
    emitOverlay: (active) => overlayListener?.(active),
    emitOverlayFocus: (focused) => overlayFocusListener?.(focused),
    tick: (advanceMs = 1000) => {
      nowMs += advanceMs;
      intervalFn?.();
    },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test("controller attaches hidden view without visibility/focus changes and ignores inputFocus while hidden", async () => {
  const h = makeControllerHarness();
  h.ctrl.startController();
  await flush();

  assert.deepEqual(h.ops, ["getState", "createView", ["attachTab", "data:text/plain,marker"]]);
  assert.equal(h.ctrl.getStateSnapshot().visible, false);

  h.ops.length = 0;
  h.emitState({ refresh: "friends" });
  h.emitState({ inputFocus: true });
  await flush();

  assert.deepEqual(h.ops, ["getState"]);
  h.ctrl.stopController();
});


test("overlay-open guard pauses keep-alive recreate and skips visibility/focus changes until overlay closes", async () => {
  const h = makeControllerHarness({ blockReason: "side-menu" });
  h.ctrl.startController();
  await flush();

  // Blocked by side-menu on startup: keep-alive createView must be paused.
  assert.deepEqual(h.ops, ["getState"]);
  assert.match(h.ctrl.getStateSnapshot().backend.error, /Paused/);

  // Menu closes -> next tick recreates and attaches hidden view.
  h.ops.length = 0;
  h.setBlockReason(null);
  h.tick(10_000);
  await flush();
  assert.deepEqual(h.ops, ["getState", "createView", ["attachTab", "data:text/plain,marker"]]);

  // Steam overlay opens -> keep-alive drop is paused and route mount skips SetVisible.
  h.ops.length = 0;
  h.emitOverlay(true);
  h.setBackendTab("lost");
  h.setViewExists(false);
  h.ctrl.setRouteMounted(true);
  h.tick(10_000);
  await flush();

  assert.equal(h.ops.includes("createView"), false);
  assert.equal(h.ops.some((op) => Array.isArray(op) && op[0] === "setViewVisible"), false);

  // Input-focus while overlay is open must not raise keyboard.
  h.emitState({ inputFocus: true });
  assert.equal(h.ops.includes("showKeyboard"), false);

  // Overlay closes -> keep-alive recreates and shows the mounted route.
  h.ops.length = 0;
  h.emitOverlay(false);
  await flush();
  assert.deepEqual(h.ops, [
    "getState",
    "createView",
    ["attachTab", "data:text/plain,marker"],
    ["setViewVisible", true],
  ]);

  // Keyboard only fires while route is mounted, visible, and unblocked.
  h.ops.length = 0;
  h.emitState({ inputFocus: true });
  assert.deepEqual(h.ops, ["showKeyboard"]);

  // The game taking focus hides the tab at once, and Steam's UI coming back
  // over the game (QAM, volume, Steam menu) does not bring Discord back.
  h.ops.length = 0;
  h.emitOverlayFocus(true);
  assert.deepEqual(h.ops, [["setViewVisible", false]]);
  for (let i = 0; i < 3; i++) {
    h.emitOverlayFocus(false);
    h.tick(1000);
    h.emitOverlayFocus(true);
  }
  assert.equal(h.ops.some((op) => Array.isArray(op) && op[0] === "setViewVisible" && op[1] === true), false);

  // An explicit open shows it again once Steam's UI is in front.
  h.ops.length = 0;
  h.ctrl.showDiscord();
  h.emitOverlayFocus(false);
  assert.deepEqual(h.ops, [["navigate", "/decky-discord/tab"], "closeSideMenus", ["setViewVisible", true]]);

  // Hiding never waits for a block.
  h.ops.length = 0;
  h.emitOverlay(true);
  h.ctrl.hideDiscord();
  assert.deepEqual(h.ops, [["setViewVisible", false], "navigateBack", "closeSideMenus"]);

  h.ctrl.stopController();
});

test("a game in front still attaches the hidden tab but never shows it", async () => {
  const h = makeControllerHarness();
  h.ctrl.startController();
  h.emitOverlayFocus(true);
  await flush();
  h.ops.length = 0;
  h.setBackendTab("lost");
  h.setViewExists(false);
  h.tick(10_000);
  await flush();
  assert.deepEqual(h.ops, ["getState", "createView", ["attachTab", "data:text/plain,marker"]]);
  h.ops.length = 0;
  h.ctrl.setRouteMounted(true);
  assert.equal(h.ops.some((op) => Array.isArray(op) && op[0] === "setViewVisible"), false);
  h.ctrl.stopController();
});

test("autoStart off keeps Discord closed until openDiscord is called", async () => {
  const h = makeControllerHarness();
  h.setSettings({ enabled: true, autoStart: false });
  h.ctrl.startController();
  await flush();

  // No view is created and nothing attaches while autoStart is off.
  assert.deepEqual(h.ops, ["getState"]);

  // A keep-alive tick still does not attach.
  h.ops.length = 0;
  h.tick(10_000);
  await flush();
  assert.deepEqual(h.ops, ["getState"]);

  // openDiscord marks the tab wanted: next sync creates and attaches it.
  h.ops.length = 0;
  h.ctrl.openDiscord();
  await flush();
  assert.deepEqual(h.ops, [
    ["navigate", "/decky-discord/tab"],
    "closeSideMenus",
    "getState",
    "createView",
    ["attachTab", "data:text/plain,marker"],
  ]);
  h.ctrl.stopController();
});

test("enabled off fully closes the view, backend session, and relay", async () => {
  const h = makeControllerHarness({ initialTab: "attached" });
  h.setSettings({ enabled: true, autoStart: true });
  h.ctrl.startController();
  await flush();
  h.setViewExists(true);

  h.ops.length = 0;
  h.setSettings({ enabled: false, autoStart: true });
  h.tick(10_000);
  await flush();

  assert.deepEqual(h.ops, ["getState", "destroyView", "closeTab"]);
  assert.equal(h.ctrl.getStateSnapshot().backend.tab, "detached");

  // It stays closed on later ticks: no recreate, no repeated closeTab.
  h.ops.length = 0;
  h.tick(10_000);
  await flush();
  assert.deepEqual(h.ops, ["getState"]);
  h.ctrl.stopController();
});

// --- Deckcord-style WebRTC relay contract, frontend end ---------------------

function makeFakePeer(record = {}) {
  return {
    iceGatheringState: "complete",
    onicecandidate: null,
    onicegatheringstatechange: null,
    addTrack: (track) => (record.tracks ??= []).push(track.id),
    setRemoteDescription: async (desc) => { record.remote = desc; },
    createAnswer: async () => ({ type: "answer", sdp: "v=0 answer" }),
    setLocalDescription: async (desc) => { record.local = desc; },
    get localDescription() { return record.local ?? null; },
    close: () => { record.closed = true; },
  };
}

function makeRelayHarness(overrides = {}) {
  const sent = [];
  const logs = [];
  const peer = {};
  const relay = micRelayMod.createMicRelay({
    sendAnswer: async (answer) => { sent.push(answer); return { ok: true, error: null }; },
    queryPermission: async () => "granted",
    getUserMedia: async () => ({ getTracks: () => [{ id: "t1", stop: () => {} }] }),
    createPeerConnection: () => makeFakePeer(peer),
    // JSON round trip: details are built inside the module's vm realm.
    log: (step, detail) => logs.push(JSON.parse(JSON.stringify([step, detail ?? null]))),
    ...overrides,
  });
  const plain = () => JSON.parse(JSON.stringify(sent));
  return { relay, sent: plain, logs, steps: () => logs.map(([step]) => step), peer };
}

test("frontend and backend agree on the Deckcord state event and mic_webrtc_answer callable", () => {
  const protocol = readFileSync(new URL("../py_modules/decky_discord/protocol.py", import.meta.url), "utf8");
  assert.equal(/^STATE_EVENT = "([^"]+)"$/m.exec(protocol)[1], STATE_EVENT);
  assert.equal(STATE_EVENT, "state");
  assert.equal(CONTRACT.event, STATE_EVENT);
  assert.match(BACKEND_SOURCE, /call<[^>]+>\("mic_webrtc_answer", answer\)/);

  // The default wiring registers addEventListener("state", ...) and forwards via decky.emit("state", state).
  const source = readFileSync(new URL("../src/controller.ts", import.meta.url), "utf8");
  assert.match(source, /addEventListener<[^>]+>\(STATE_EVENT, handler\)/);
  assert.match(source, /removeEventListener<[^>]+>\(STATE_EVENT, handler\)/);
  const main = readFileSync(new URL("../main.py", import.meta.url), "utf8");
  assert.match(main, /await decky\.emit\(STATE_EVENT, state\)/);
});

test("contract fixture: every valid state offer is accepted and every invalid one rejected", () => {
  for (const state of CONTRACT.tabToFrontend.valid) {
    assert.equal(micRelayMod.webrtcOfferProblem(state.webrtc.offer), null, JSON.stringify(state));
  }
  for (const state of CONTRACT.tabToFrontend.invalid) {
    const offer = state && typeof state === "object" && state.webrtc && typeof state.webrtc === "object"
      ? state.webrtc.offer
      : undefined;
    assert.equal(typeof micRelayMod.webrtcOfferProblem(offer), "string", JSON.stringify(state));
  }
});

test("data.webrtc.offer emitted on state is answered via mic_webrtc_answer", async () => {
  const r = makeRelayHarness();
  const h = makeControllerHarness({ handleStateEvent: r.relay.handleStateEvent });
  h.ctrl.startController();
  await flush();
  assert.deepEqual(h.micLogs[0], ["listener-registered", { event: STATE_EVENT }]);

  const [offerState] = CONTRACT.tabToFrontend.valid;
  h.emitState(offerState);
  await flush();

  assert.deepEqual(r.sent(), CONTRACT.frontendToTab.valid);
  assert.deepEqual(r.peer.remote, offerState.webrtc.offer);

  assert.deepEqual(h.micLogs.filter(([step]) => step === "state-offer-received")[0][1], {
    sdpLength: offerState.webrtc.offer.sdp.length,
  });
  assert.deepEqual(r.steps(), [
    "offer-received",
    "gum-start",
    "shared-permission",
    "gum-ok",
    "gain-unavailable",
    "answer-created",
    "answer-result",
  ]);
  h.ctrl.stopController();
});


test("malformed data.webrtc.offer is rejected and logged without invoking getUserMedia", async () => {
  let gumCalled = false;
  const r = makeRelayHarness({
    getUserMedia: async () => {
      gumCalled = true;
      return { getTracks: () => [] };
    },
  });
  assert.equal(r.relay.handleStateEvent({ webrtc: { offer: { type: "answer", sdp: "v=0" } } }), true);
  assert.equal(r.relay.handleStateEvent({ refresh: "voice" }), false);
  await flush();
  assert.equal(gumCalled, false);
  assert.deepEqual(r.sent(), []);
  assert.deepEqual(r.steps(), ["offer-rejected"]);
});

test("a slow permission query never delays getUserMedia or the answer", async () => {
  const r = makeRelayHarness({ queryPermission: () => new Promise(() => {}), permissionTimeoutMs: 10 });
  r.relay.handleStateEvent(CONTRACT.tabToFrontend.valid[0]);
  await flush();
  assert.deepEqual(r.sent(), CONTRACT.frontendToTab.valid);

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(r.logs.some(([step, detail]) => step === "shared-permission" && detail.sharedJsPerm === "query-timeout"));
});

test("a failing mic_webrtc_answer call is logged without throwing", async () => {
  const r = makeRelayHarness({ sendAnswer: async () => { throw new Error("backend gone"); } });
  r.relay.handleStateEvent(CONTRACT.tabToFrontend.valid[0]);
  await flush();
  assert.ok(r.logs.some(([step, detail]) => step === "answer-failed" && /backend gone/.test(detail.error)));
});

test("SharedJSContext capture and ICE gather budgets fit inside the tab's relay timeout", () => {
  const relay = readFileSync(new URL("../src/micRelay.ts", import.meta.url), "utf8");
  const bridge = readFileSync(new URL("../py_modules/decky_discord/discord_bridge.js", import.meta.url), "utf8");
  const open = Number(/const DEFAULT_OPEN_TIMEOUT_MS = (\d+);/.exec(relay)[1]);
  const sharedGather = Number(/const DEFAULT_ICE_GATHER_TIMEOUT_MS = (\d+);/.exec(relay)[1]);
  const tabGather = Number(/const ICE_GATHER_TIMEOUT_MS = (\d+);/.exec(bridge)[1]);
  const handshake = Number(/const MIC_RELAY_TIMEOUT_MS = (\d+);/.exec(bridge)[1]);
  assert.ok(tabGather + open + sharedGather + 500 <= handshake, `${tabGather} + ${open} + ${sharedGather} + 500 > ${handshake}`);
});

test("formatMicLog renders one text line without object placeholders", () => {
  assert.equal(
    micRelayMod.formatMicLog("offer-received", { sdpLength: 9 }),
    'Decky Discord [mic] offer-received {"sdpLength":9}',
  );
  assert.equal(micRelayMod.formatMicLog("relay-stop"), "Decky Discord [mic] relay-stop");
});

test("micRelay waits for ICE gathering before sending answer and cleans up on stop", async () => {
  const sent = [];
  const stoppedTracks = [];
  const addedTracks = [];
  let closed = false;
  let fakePc;

  const relay = micRelayMod.createMicRelay({
    log: () => {},
    sendAnswer: async (answer) => { sent.push(answer); },
    queryPermission: async () => "granted",
    getUserMedia: async () => ({
      getTracks: () => [{ id: "t1", stop: () => stoppedTracks.push("t1") }],
    }),
    createPeerConnection: () => {
      fakePc = {
        iceGatheringState: "gathering",
        localDescription: { type: "answer", sdp: "v=0 answer+ice" },
        onicecandidate: null,
        onicegatheringstatechange: null,
        addTrack: (track) => addedTracks.push(track.id),
        setRemoteDescription: async () => {},
        createAnswer: async () => ({ type: "answer", sdp: "v=0 answer" }),
        setLocalDescription: async () => {},
        close: () => { closed = true; },
      };
      return fakePc;
    },
  });

  assert.equal(relay.handleStateEvent({ webrtc: { offer: { type: "offer", sdp: "v=0" } } }), true);
  await flush();
  assert.deepEqual(sent, []); // still waiting on ICE gathering
  fakePc.onicecandidate({ candidate: null });
  await flush();

  assert.deepEqual(addedTracks, ["t1"]);
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [{ type: "answer", sdp: "v=0 answer+ice" }]);

  relay.stop();
  assert.equal(closed, true);
  assert.deepEqual(stoppedTracks, ["t1"]);
});

test("micRelay logs getUserMedia errors without calling mic_webrtc_answer", async () => {
  const sent = [];
  const logs = [];
  const relay = micRelayMod.createMicRelay({
    log: (step, detail) => logs.push([step, detail]),
    sendAnswer: async (answer) => { sent.push(answer); },
    queryPermission: async () => "denied",
    getUserMedia: async () => { throw new Error("no capture device"); },
    createPeerConnection: () => ({}),
  });
  relay.handleStateEvent({ webrtc: { offer: { type: "offer", sdp: "v=0" } } });
  await flush();
  assert.deepEqual(sent, []);
  assert.ok(logs.some(([step, detail]) => step === "relay-failed" && detail.message === "no capture device"));
});

test("micRelay times out hung getUserMedia in SharedJSContext and cleans up late streams", async () => {
  const sent = [];
  const logs = [];
  let lateStopped = false;
  let resolveLate;
  const relay = micRelayMod.createMicRelay({
    log: (step, detail) => logs.push([step, detail]),
    sendAnswer: async (answer) => { sent.push(answer); },
    queryPermission: async () => "prompt",
    openTimeoutMs: 15,
    getUserMedia: () => new Promise((resolve) => { resolveLate = resolve; }),
    createPeerConnection: () => ({}),
  });

  relay.handleStateEvent({ webrtc: { offer: { type: "offer", sdp: "v=0" } } });
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.deepEqual(sent, []);
  assert.ok(logs.some(([step, detail]) => step === "relay-failed" && detail.code === "sharedjs-mic-prompt-timeout"));

  resolveLate({ getTracks: () => [{ stop: () => { lateStopped = true; } }] });
  await flush();
  assert.equal(lateStopped, true);
});

test("micRelay sends answer after iceGatherTimeoutMs if ICE gathering never finishes", async () => {
  const sent = [];
  const relay = micRelayMod.createMicRelay({
    log: () => {},
    sendAnswer: async (answer) => { sent.push(answer); },
    queryPermission: async () => "granted",
    iceGatherTimeoutMs: 15,
    getUserMedia: async () => ({ getTracks: () => [{ id: "t1", stop: () => {} }] }),
    createPeerConnection: () => ({
      iceGatheringState: "gathering",
      localDescription: { type: "answer", sdp: "v=0 partial-ice" },
      addTrack: () => {},
      setRemoteDescription: async () => {},
      createAnswer: async () => ({ type: "answer", sdp: "v=0 answer" }),
      setLocalDescription: async () => {},
      close: () => {},
    }),
  });

  relay.handleStateEvent({ webrtc: { offer: { type: "offer", sdp: "v=0" } } });
  await flush();
  assert.deepEqual(sent, []);
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [{ type: "answer", sdp: "v=0 partial-ice" }]);
});

test("micRelay stops superseded offer stream and answers only the newest offer", async () => {
  const sent = [];
  const stopped = [];
  let resolveFirst;
  let callIndex = 0;

  const relay = micRelayMod.createMicRelay({
    log: () => {},
    sendAnswer: async (answer) => { sent.push(answer); },
    queryPermission: async () => "granted",
    getUserMedia: () => {
      callIndex += 1;
      if (callIndex === 1) {
        return new Promise((resolve) => { resolveFirst = resolve; });
      }
      return Promise.resolve({ getTracks: () => [{ id: "t2", stop: () => stopped.push("t2") }] });
    },
    createPeerConnection: () => makeFakePeer(),
  });

  relay.handleStateEvent({ webrtc: { offer: { type: "offer", sdp: "v=0 first" } } });
  relay.handleStateEvent({ webrtc: { offer: { type: "offer", sdp: "v=0 second" } } });
  await flush();

  resolveFirst({ getTracks: () => [{ id: "t1", stop: () => stopped.push("t1") }] });
  await flush();

  assert.ok(stopped.includes("t1"));
  assert.equal(stopped.includes("t2"), false);
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [{ type: "answer", sdp: "v=0 answer" }]);
});

test("suspend(true) releases the mic; offers park and replay on suspend(false)", async () => {
  const sent = [];
  const logs = [];
  const stopped = [];
  let gumCalls = 0;
  const relay = micRelayMod.createMicRelay({
    log: (step, detail) => logs.push([step, detail]),
    sendAnswer: async (answer) => { sent.push(answer); },
    queryPermission: async () => "granted",
    getUserMedia: async () => {
      gumCalls += 1;
      return { getTracks: () => [{ id: `t${gumCalls}`, stop: () => stopped.push(`t${gumCalls}`) }] };
    },
    createPeerConnection: () => makeFakePeer(),
  });

  relay.handleStateEvent({ webrtc: { offer: { type: "offer", sdp: "v=0 first" } } });
  await flush();
  assert.equal(gumCalls, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [{ type: "answer", sdp: "v=0 answer" }]);

  // Muted: the getUserMedia track is stopped and the peer closed.
  relay.suspend(true, "mute:true deaf:false");
  await flush();
  assert.deepEqual(stopped, ["t1"]);
  assert.ok(logs.some(([step]) => step === "relay-suspended"));

  // Offers that arrive parked are held, not acted on.
  relay.handleStateEvent({ webrtc: { offer: { type: "offer", sdp: "v=0 parked" } } });
  await flush();
  assert.equal(gumCalls, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [{ type: "answer", sdp: "v=0 answer" }]);
  assert.ok(logs.some(([step]) => step === "offer-parked"));

  // Unmute: the newest parked offer is replayed and the mic re-acquired.
  relay.suspend(false, "mute:false deaf:false");
  await flush();
  assert.equal(gumCalls, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [
    { type: "answer", sdp: "v=0 answer" },
    { type: "answer", sdp: "v=0 answer" },
  ]);
  assert.ok(logs.some(([step]) => step === "relay-resumed"));

  // Redundant suspends are no-ops.
  relay.suspend(false, "mute:false deaf:false");
  assert.equal(gumCalls, 2);
});

test("suspend(false) with no parked offer just re-arms; the next offer re-acquires", async () => {
  const sent = [];
  let gumCalls = 0;
  const relay = micRelayMod.createMicRelay({
    log: () => {},
    sendAnswer: async (answer) => { sent.push(answer); },
    queryPermission: async () => "granted",
    getUserMedia: async () => {
      gumCalls += 1;
      return { getTracks: () => [{ id: `t${gumCalls}`, stop: () => {} }] };
    },
    createPeerConnection: () => makeFakePeer(),
  });

  relay.suspend(true, "mute:true deaf:false");
  relay.suspend(false, "mute:false deaf:false");
  await flush();
  assert.equal(gumCalls, 0);

  relay.handleStateEvent({ webrtc: { offer: { type: "offer", sdp: "v=0 after unmute" } } });
  await flush();
  assert.equal(gumCalls, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [{ type: "answer", sdp: "v=0 answer" }]);
});

// --- Mic relay mute gate -----------------------------------------

test("muting releases the SharedJSContext mic track; unmuting re-acquires it", async () => {
  const sent = [];
  const logs = [];
  const stoppedTracks = [];
  const peer = {};
  let gumCalls = 0;
  const relay = micRelayMod.createMicRelay({
    sendAnswer: async (answer) => { sent.push(answer); },
    queryPermission: async () => "granted",
    getUserMedia: async () => {
      gumCalls += 1;
      return { getTracks: () => [{ id: `t${gumCalls}`, stop: () => stoppedTracks.push(`t${gumCalls}`) }] };
    },
    createPeerConnection: () => makeFakePeer(peer),
    log: (step, detail) => logs.push(JSON.parse(JSON.stringify([step, detail ?? null]))),
  });
  const plainSent = () => JSON.parse(JSON.stringify(sent));

  const h = makeControllerHarness({
    handleStateEvent: relay.handleStateEvent,
    suspendMicRelay: relay.suspend,
    stopMicRelay: relay.stop,
  });
  h.ctrl.startController();
  await flush();

  // In voice, unmuted: the offer is answered and the mic is live.
  const [offerState] = CONTRACT.tabToFrontend.valid;
  h.emitState(offerState);
  await flush();
  assert.equal(gumCalls, 1);
  assert.deepEqual(plainSent(), CONTRACT.frontendToTab.valid);
  assert.deepEqual(peer.remote, offerState.webrtc.offer);

  // Muting arrives as a voice state event -> relay suspended, mic track released.
  h.setSnapshot({ voice: { mute: true, deaf: false, source: "store" } });
  h.emitState({ voice: { mute: true, deaf: false } });
  await flush();
  assert.deepEqual(h.micOps, [["suspend", true, "mute:true deaf:false"]]);
  assert.deepEqual(stoppedTracks, ["t1"]);
  assert.equal(peer.closed, true);

  // Offers arriving while muted are parked, never answered with a live mic.
  h.emitState({ webrtc: { offer: { type: "offer", sdp: "v=0 second" } } });
  await flush();
  assert.equal(gumCalls, 1);
  assert.equal(sent.length, 1);
  assert.ok(logs.some(([step]) => step === "offer-parked"));

  // Unmuting resumes the relay, replays the parked offer, and re-acquires.
  h.setSnapshot({ voice: { mute: false, deaf: false, source: "store" } });
  h.emitState({ voice: { mute: false, deaf: false } });
  await flush();
  assert.deepEqual(h.micOps, [
    ["suspend", true, "mute:true deaf:false"],
    ["suspend", false, "mute:false deaf:false"],
    "requestMicRelay",
  ]);
  assert.equal(gumCalls, 2);
  assert.deepEqual(plainSent(), [
    { type: "answer", sdp: "v=0 answer" },
    { type: "answer", sdp: "v=0 answer" },
  ]);
  assert.ok(logs.some(([step]) => step === "relay-resumed"));

  h.ctrl.stopController();
});


test("unmute without a parked offer re-solicits the bridge offer; snapshot refreshes re-check the gate", async () => {
  const h = makeControllerHarness();
  h.ctrl.startController();
  await flush();

  // Snapshot-only path (e.g. after rejoin): mute with no voice event at all.
  h.setSnapshot({ voice: { mute: true, deaf: false, source: "store" } });
  h.emitState({ refresh: "friends" });
  await flush();
  assert.deepEqual(h.micOps, [["suspend", true, "mute:true deaf:false"]]);

  // Unmute: resume + re-solicit through the bridge's own mic request path.
  h.micOps.length = 0;
  h.setSnapshot({ voice: { mute: false, deaf: false, source: "store" } });
  h.emitState({ voice: { mute: false, deaf: false } });
  await flush();
  assert.deepEqual(h.micOps, [
    ["suspend", false, "mute:false deaf:false"],
    "requestMicRelay",
  ]);

  // Deafening also gates (deaf implies no live capture), and no-voice-info snapshots never toggle.
  h.setSnapshot({ voice: { mute: false, deaf: true, source: "store" } });
  h.emitState({ refresh: "friends" });
  await flush();
  assert.deepEqual(h.micOps[h.micOps.length - 1], ["suspend", true, "mute:false deaf:true"]);

  h.micOps.length = 0;
  h.setSnapshot(null);
  h.emitState({ refresh: "friends" });
  await flush();
  assert.deepEqual(h.micOps, []);
  h.ctrl.stopController();
});


test("stopController clears the mute gate so a restarted controller re-checks from scratch", async () => {
  const h = makeControllerHarness();
  h.ctrl.startController();
  await flush();
  h.setSnapshot({ voice: { mute: true, deaf: false, source: "store" } });
  h.emitState({ voice: { mute: true, deaf: false } });
  await flush();
  assert.deepEqual(h.micOps, [["suspend", true, "mute:true deaf:false"]]);

  h.ctrl.stopController();
  assert.deepEqual(h.micOps, [["suspend", true, "mute:true deaf:false"], "stopMicRelay"]);

  h.ctrl.startController();
  await flush();
  h.setSnapshot({ voice: { mute: true, deaf: false, source: "store" } });
  h.emitState({ voice: { mute: true, deaf: false } });
  await flush();
  assert.deepEqual(h.micOps, [
    ["suspend", true, "mute:true deaf:false"],
    "stopMicRelay",
    ["suspend", true, "mute:true deaf:false"],
  ]);
  h.ctrl.stopController();
});

test("leaving voice channel releases the SharedJSContext mic track; rejoining re-acquires it", async () => {
  const sent = [];
  const stoppedTracks = [];
  const peer = {};
  let gumCalls = 0;
  const relay = micRelayMod.createMicRelay({
    sendAnswer: async (answer) => { sent.push(answer); },
    queryPermission: async () => "granted",
    getUserMedia: async () => {
      gumCalls += 1;
      return { getTracks: () => [{ id: `t${gumCalls}`, stop: () => stoppedTracks.push(`t${gumCalls}`) }] };
    },
    createPeerConnection: () => makeFakePeer(peer),
    log: () => {},
  });

  const h = makeControllerHarness({
    handleStateEvent: relay.handleStateEvent,
    suspendMicRelay: relay.suspend,
    stopMicRelay: relay.stop,
  });
  h.ctrl.startController();
  await flush();

  // In voice, unmuted -> mic is live.
  h.setSnapshot({ voice: { mute: false, deaf: false, inVoice: true, source: "store" } });
  const [offerState] = CONTRACT.tabToFrontend.valid;
  h.emitState(offerState);
  await flush();
  assert.equal(gumCalls, 1);

  // Leave voice channel while unmuted -> relay suspended, mic track released.
  h.setSnapshot({ voice: { mute: false, deaf: false, inVoice: false, source: "store" } });
  h.emitState({ voice: { mute: false, deaf: false, inVoice: false } });
  await flush();
  assert.deepEqual(h.micOps, [["suspend", true, "mute:false deaf:false inVoice:false"]]);
  assert.deepEqual(stoppedTracks, ["t1"]);
  assert.equal(peer.closed, true);

  // Rejoin voice channel -> relay resumes, re-solicits, and re-acquires on offer.
  h.setSnapshot({ voice: { mute: false, deaf: false, inVoice: true, source: "store" } });
  h.emitState({ voice: { mute: false, deaf: false, inVoice: true } });
  await flush();
  assert.deepEqual(h.micOps, [
    ["suspend", true, "mute:false deaf:false inVoice:false"],
    ["suspend", false, "mute:false deaf:false inVoice:true"],
    "requestMicRelay",
  ]);
  h.emitState({ webrtc: { offer: { type: "offer", sdp: "v=0 rejoin" } } });
  await flush();
  assert.equal(gumCalls, 2);
  assert.equal(sent.length, 2);

  h.ctrl.stopController();
});

test("unmuting while not in a voice channel keeps the SharedJSContext mic released until voice join", async () => {
  const sent = [];
  const stoppedTracks = [];
  const peer = {};
  let gumCalls = 0;
  const relay = micRelayMod.createMicRelay({
    sendAnswer: async (answer) => { sent.push(answer); },
    queryPermission: async () => "granted",
    getUserMedia: async () => {
      gumCalls += 1;
      return { getTracks: () => [{ id: `t${gumCalls}`, stop: () => stoppedTracks.push(`t${gumCalls}`) }] };
    },
    createPeerConnection: () => makeFakePeer(peer),
    log: () => {},
  });

  const h = makeControllerHarness({
    handleStateEvent: relay.handleStateEvent,
    suspendMicRelay: relay.suspend,
    stopMicRelay: relay.stop,
  });
  h.ctrl.startController();
  await flush();

  // Start muted and out of voice -> relay parked, 0 capture streams.
  h.setSnapshot({ voice: { mute: true, deaf: false, inVoice: false, source: "store" } });
  h.emitState({ voice: { mute: true, deaf: false, inVoice: false } });
  await flush();
  assert.equal(gumCalls, 0);
  assert.deepEqual(h.micOps, [["suspend", true, "mute:true deaf:false inVoice:false"]]);

  // Unmute while still NOT in voice -> gate stays suspended, no capture stream, no requestMicRelay.
  h.setSnapshot({ voice: { mute: false, deaf: false, inVoice: false, source: "store" } });
  h.emitState({ voice: { mute: false, deaf: false, inVoice: false } });
  await flush();
  assert.equal(gumCalls, 0);
  assert.deepEqual(h.micOps, [["suspend", true, "mute:true deaf:false inVoice:false"]]);

  // Now join voice while unmuted -> resumes, re-solicits, and acquires mic on offer.
  h.setSnapshot({ voice: { mute: false, deaf: false, inVoice: true, source: "store" } });
  h.emitState({ voice: { mute: false, deaf: false, inVoice: true } });
  await flush();
  assert.deepEqual(h.micOps, [
    ["suspend", true, "mute:true deaf:false inVoice:false"],
    ["suspend", false, "mute:false deaf:false inVoice:true"],
    "requestMicRelay",
  ]);
  h.emitState({ webrtc: { offer: { type: "offer", sdp: "v=0 join-unmuted" } } });
  await flush();
  assert.equal(gumCalls, 1);
  assert.equal(sent.length, 1);
  assert.deepEqual(stoppedTracks, []);

  h.ctrl.stopController();
});

// --- Mic input gain and test meter ------------------------------------------

function fakeAudioContext() {
  const ctx = {
    closed: false,
    sample: 0,
    nodes: [],
    createMediaStreamSource() {
      const node = { connect() {}, disconnect() {} };
      ctx.nodes.push(node);
      return node;
    },
    createGain() {
      const node = { gain: { value: 1 }, context: ctx, connect() {}, disconnect() {} };
      ctx.nodes.push(node);
      ctx.gainNode = node;
      return node;
    },
    createMediaStreamDestination() {
      const stopped = [];
      return {
        stream: { getTracks: () => [{ id: "gained", stop: () => stopped.push("gained") }], stopped },
        connect() {},
        disconnect() {},
      };
    },
    createAnalyser() {
      // The analyser sees the post-gain signal, as the meter does in the browser.
      return { fftSize: 0, getFloatTimeDomainData: (buf) => buf.fill(ctx.sample * ctx.gainNode.gain.value) };
    },
    resume: () => Promise.resolve(),
    close() {
      ctx.closed = true;
      return Promise.resolve();
    },
  };
  return ctx;
}

// Waits for a condition with a hard bound, so timer-driven assertions do not
// depend on exact wall-clock timing on a loaded runner.
async function waitUntil(condition, limitMs = 2000) {
  const deadline = Date.now() + limitMs;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function fakeMicStream(id, stopped) {
  return { getTracks: () => [{ id, stop: () => stopped.push(id) }] };
}

test("input gain is clamped, applied to the chain, and updated live", () => {
  const ctx = fakeAudioContext();
  const source = fakeMicStream("mic", []);
  const chain = micInputMod.buildGainChain(source, 50, () => ctx);
  assert.equal(chain.gain.gain.value, 0.5);
  chain.setGainPercent(20);
  assert.equal(chain.gain.gain.value, 0.2);

  micInputMod.setInputGainPercent(80);
  assert.equal(chain.gain.gain.value, 0.8);
  assert.equal(micInputMod.getInputGainPercent(), 80);

  assert.equal(micInputMod.clampGainPercent(250), 200);
  assert.equal(micInputMod.clampGainPercent(-5), 0);
  assert.equal(micInputMod.clampGainPercent(NaN), 80);

  chain.close();
  assert.equal(ctx.closed, true);
  micInputMod.setInputGainPercent(100);
  assert.equal(chain.gain.gain.value, 0.8); // closed chains are no longer updated
});

test("gain chain is absent without Web Audio, so the relay sends the raw mic", () => {
  assert.equal(micInputMod.buildGainChain(fakeMicStream("m", []), 100, null), null);
  assert.equal(
    micInputMod.buildGainChain(fakeMicStream("m", []), 100, () => { throw new Error("no audio"); }),
    null,
  );
});

test("peak level reads the loudest sample as 0 to 1", () => {
  assert.equal(micInputMod.peakLevel([0.1, -0.5, 0.2]), 0.5);
  assert.equal(micInputMod.peakLevel([0, 0]), 0);
  assert.equal(micInputMod.peakLevel([2]), 1);
});

test("mic test meter reports the post-gain level and releases the mic on stop", async () => {
  micInputMod.setInputGainPercent(100);
  const ctx = fakeAudioContext();
  const stopped = [];
  const levels = [];
  const ends = [];
  ctx.sample = 0.4;
  const session = micInputMod.startMicMeter({
    getUserMedia: async () => fakeMicStream("mic", stopped),
    createContext: () => ctx,
    onLevel: (level) => levels.push(level),
    onEnd: (reason) => ends.push(reason),
    sampleMs: 5,
    sessionMs: 1000,
  });
  await flush();
  await waitUntil(() => levels.length > 0);
  assert.ok(levels.length > 0);
  assert.ok(levels.every((level) => Math.abs(level - 0.4) < 1e-6)); // Float32 rounding

  // Lowering the input volume lowers the level the meter measures.
  micInputMod.setInputGainPercent(50);
  levels.length = 0;
  await waitUntil(() => levels.length > 0);
  assert.ok(levels.length > 0);
  assert.ok(levels.every((level) => Math.abs(level - 0.2) < 1e-6));
  micInputMod.setInputGainPercent(100);

  session.stop();
  session.stop(); // second stop is a no-op
  assert.deepEqual(ends, ["stopped"]);
  assert.deepEqual(stopped, ["mic"]);
  assert.equal(ctx.closed, true);
  const seen = levels.length;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(levels.length, seen); // sampling stops with the session
});

test("mic test meter ends on its own after the session timeout", async () => {
  const ctx = fakeAudioContext();
  const stopped = [];
  const ends = [];
  micInputMod.startMicMeter({
    getUserMedia: async () => fakeMicStream("mic", stopped),
    createContext: () => ctx,
    onLevel: () => {},
    onEnd: (reason) => ends.push(reason),
    sampleMs: 5,
    sessionMs: 20,
  });
  await waitUntil(() => ends.length > 0);
  assert.deepEqual(ends, ["timeout"]);
  assert.deepEqual(stopped, ["mic"]);
});

test("mic test meter maps a denied prompt and a stop during the prompt", async () => {
  const denied = [];
  micInputMod.startMicMeter({
    getUserMedia: async () => { throw Object.assign(new Error("denied"), { name: "NotAllowedError" }); },
    createContext: () => fakeAudioContext(),
    onLevel: () => {},
    onEnd: (reason) => denied.push(reason),
  });
  await flush();
  assert.deepEqual(denied, ["no-mic-access"]);

  const stopped = [];
  let resolveMic;
  const pending = micInputMod.startMicMeter({
    getUserMedia: () => new Promise((resolve) => { resolveMic = resolve; }),
    createContext: () => fakeAudioContext(),
    onLevel: () => {},
    onEnd: (reason) => stopped.push(reason),
  });
  pending.stop();
  resolveMic(fakeMicStream("late", []));
  await flush();
  assert.deepEqual(stopped, ["stopped"]);
});

test("micRelay sends the gain-processed stream and closes the chain on stop", async () => {
  const added = [];
  const chainStops = [];
  const sent = [];
  const relay = micRelayMod.createMicRelay({
    log: () => {},
    sendAnswer: async (answer) => { sent.push(answer); },
    queryPermission: async () => "granted",
    getUserMedia: async () => fakeMicStream("raw", []),
    buildChain: () => ({
      stream: { getTracks: () => [{ id: "gained" }] , id: "gained-stream" },
      gain: null,
      setGainPercent() {},
      close: () => chainStops.push("closed"),
    }),
    createPeerConnection: () => ({
      iceGatheringState: "complete",
      onicecandidate: null,
      onicegatheringstatechange: null,
      addTrack: (track, stream) => added.push([track.id, stream.id]),
      setRemoteDescription: async () => {},
      createAnswer: async () => ({ type: "answer", sdp: "v=0 answer" }),
      setLocalDescription: async () => {},
      localDescription: { type: "answer", sdp: "v=0 answer" },
      close: () => {},
    }),
  });
  relay.handleStateEvent({ webrtc: { offer: { type: "offer", sdp: "v=0" } } });
  await flush();
  assert.deepEqual(added, [["gained", "gained-stream"]]);
  assert.equal(sent.length, 1);
  relay.stop();
  assert.deepEqual(chainStops, ["closed"]);
});

test("choosing an input device swaps the live relay's mic without a new offer", async () => {
  const asked = [];
  const stopped = [];
  const sources = [];
  let added = 0;
  const relay = micRelayMod.createMicRelay({
    log: () => {},
    sendAnswer: async () => {},
    queryPermission: async () => "granted",
    getUserMedia: async (constraints) => {
      asked.push(constraints.audio.deviceId?.exact ?? "default");
      return fakeMicStream(`mic${asked.length}`, stopped);
    },
    buildChain: (source) => ({
      stream: { getTracks: () => [{ id: "gained" }], id: "gained-stream" },
      gain: null,
      setGainPercent() {},
      setSource: (next) => sources.push(next.getTracks()[0].id),
      close() {},
    }),
    createPeerConnection: () => ({
      iceGatheringState: "complete",
      addTrack: () => { added += 1; },
      setRemoteDescription: async () => {},
      createAnswer: async () => ({ type: "answer", sdp: "v=0 answer" }),
      setLocalDescription: async () => {},
      localDescription: { type: "answer", sdp: "v=0 answer" },
      close: () => {},
    }),
  });
  relay.handleStateEvent({ webrtc: { offer: { type: "offer", sdp: "v=0" } } });
  await flush();
  micInputMod.setInputDeviceId("usb-mic");
  await flush();
  assert.deepEqual(asked, ["default", "usb-mic"]);
  assert.deepEqual(sources, ["mic2"]);
  assert.deepEqual(stopped, ["mic1"]); // the old mic is released
  assert.equal(added, 1); // same peer, same sent track
  relay.stop();
  micInputMod.setInputDeviceId(null);
  assert.deepEqual(micInputMod.audioConstraints().deviceId, undefined);
});

// --- Push to talk ------------------------------------------------------------

const backEvents = { handlers: new Map(), watch: [], found: true, steamCb: null, steamRegs: 0 };
const pttMod = loadTsModule(
  "../src/ptt.ts",
  {
    "./micInput": micInputMod,
    "@decky/api": {
      addEventListener: (name, fn) => backEvents.handlers.set(name, fn),
      removeEventListener: (name) => backEvents.handlers.delete(name),
    },
    "./backend": { watchBackButtons: async (on) => (backEvents.watch.push(on), on && backEvents.found) },
  },
  {
    JSON,
    Number,
    Set,
    SteamClient: {
      Input: {
        RegisterForControllerInputMessages: (cb) => {
          backEvents.steamCb = cb;
          backEvents.steamRegs++;
          return { unregister: () => backEvents.steamRegs-- };
        },
      },
    },
  },
);

test("registerButtons adds the back grips the backend reads and drops Steam's copies", async () => {
  const seen = [];
  const reg = pttMod.registerButtons((...args) => seen.push(args.slice(1)));
  assert.deepEqual(backEvents.watch, [true]);
  await new Promise((r) => setTimeout(r, 0));
  backEvents.handlers.get("back_button")(44, true);
  backEvents.steamCb(15, 44, true); // Steam's own report of the same grip: dropped
  backEvents.steamCb(15, 0, true); // A
  assert.deepEqual(seen, [[44, true], [0, true]]);
  reg.unregister();
  assert.deepEqual(backEvents.watch, [true, false]);
  assert.equal(backEvents.handlers.size, 0);
  assert.equal(backEvents.steamRegs, 0);
});
// VM-realm objects fail strict deepEqual on prototype; compare plain copies.
const plain = (value) => JSON.parse(JSON.stringify(value));

function fakePtt(stored = null) {
  const store = new Map(stored ? [["decky-discord:ptt", stored]] : []);
  let cb = null;
  const opens = [];
  const ptt = pttMod.createPtt({
    register: (fn) => { cb = fn; return { unregister: () => { cb = null; } }; },
    storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) },
    setOpen: (open) => opens.push(open),
  });
  return { ptt, store, opens, send: (...args) => cb(...args), get cb() { return cb; } };
}

test("push to talk opens the mic only while the bound button is held", async () => {
  const h = fakePtt();
  h.ptt.start();
  assert.deepEqual(h.opens, [true]); // off by default: mic as before
  assert.equal(h.cb, null); // and no controller listener while off
  const learned = h.ptt.learn();
  h.send(0, 33, true); // right back grip
  assert.equal(await learned, 33);
  assert.equal(h.cb, null); // bound but not enabled: listener released again
  h.opens.length = 0;
  h.ptt.setEnabled(true); // closes at once
  h.send(0, 0, true); // another button: still closed
  h.send(0, 33, true);
  h.send([{ nController: 0, eAction: 33, bPressed: false }]); // the array shape too
  assert.deepEqual(h.opens, [false, true, false]);
  assert.deepEqual(plain(pttMod.parseSettings(h.store.get("decky-discord:ptt"))), { enabled: true, button: 33 });
  h.ptt.stop();
  assert.equal(h.opens.at(-1), true);
  assert.equal(h.cb, null);
});

test("push to talk cannot be enabled without a binding and ignores bad storage", () => {
  const h = fakePtt("{not json");
  h.ptt.start();
  h.ptt.setEnabled(true);
  assert.equal(h.ptt.getSettings().enabled, false);
  assert.deepEqual(h.opens, [true, true]);
  assert.deepEqual(plain(pttMod.parseSettings('{"enabled":true,"button":-1}')), { enabled: false, button: null });
  assert.deepEqual(plain(pttMod.toButtonEvents([0, 32, true])), [{ button: 32, pressed: true }]);
  assert.deepEqual(plain(pttMod.toButtonEvents(["junk"])), []);
  assert.equal(pttMod.buttonLabel(33), "Right back");
  assert.match(pttMod.pttHint(0), /still acts in games/);
  assert.doesNotMatch(pttMod.pttHint(32), /still acts/);
});

test("a closed transmit gate silences live gain chains and reopens at the set gain", () => {
  micInputMod.setInputGainPercent(60);
  const ctx = fakeAudioContext();
  const chain = micInputMod.buildGainChain(fakeMicStream("m", []), 60, () => ctx);
  micInputMod.setTransmitOpen(false);
  assert.equal(chain.gain.gain.value, 0);
  micInputMod.setInputGainPercent(70); // still silent while closed
  assert.equal(chain.gain.gain.value, 0);
  micInputMod.setTransmitOpen(true);
  assert.equal(chain.gain.gain.value, 0.7);
  chain.close();
  micInputMod.setInputGainPercent(100);
});

test("a capture track that ends mid-call is re-captured without a new offer", async () => {
  const tracks = [];
  const sources = [];
  let added = 0;
  const relay = micRelayMod.createMicRelay({
    log: () => {},
    sendAnswer: async () => {},
    queryPermission: async () => "granted",
    getUserMedia: async () => {
      const listeners = {};
      const track = {
        id: `mic${tracks.length + 1}`,
        label: "Ryzen",
        stopped: false,
        stop() { this.stopped = true; },
        addEventListener: (type, fn) => { listeners[type] = fn; },
        end: () => listeners.ended?.(),
      };
      tracks.push(track);
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    },
    buildChain: () => ({
      stream: { getTracks: () => [{ id: "gained" }], id: "gained-stream" },
      gain: null,
      setGainPercent() {},
      setSource: (next) => sources.push(next.getTracks()[0].id),
      close() {},
    }),
    createPeerConnection: () => ({
      iceGatheringState: "complete",
      addTrack: () => { added += 1; },
      setRemoteDescription: async () => {},
      createAnswer: async () => ({ type: "answer", sdp: "v=0 answer" }),
      setLocalDescription: async () => {},
      localDescription: { type: "answer", sdp: "v=0 answer" },
      close: () => {},
    }),
  });
  relay.handleStateEvent({ webrtc: { offer: { type: "offer", sdp: "v=0" } } });
  await flush();
  tracks[0].end(); // e.g. Bluetooth earbuds connected and the source moved
  await flush();
  assert.deepEqual(sources, ["mic2"]);
  assert.equal(added, 1);
  tracks[1].end(); // the replacement is watched too
  await flush();
  assert.deepEqual(sources, ["mic2", "mic3"]);
  relay.stop();
  tracks[2].end(); // after stop: nothing re-captures
  await flush();
  assert.equal(tracks.length, 3);
});

// --- Microphone section UI state --------------------------------------------

const voiceState = loadTsModule("../src/voiceState.ts");

test("voice toggles ask for the opposite of the value Discord reports", () => {
  const voice = { noiseSuppression: true, echoCancellation: false, autoSensitivity: null, sensitivity: -40 };
  assert.equal(voiceState.voiceToggleTarget(voice, "noiseSuppression"), false);
  assert.equal(voiceState.voiceToggleTarget(voice, "echoCancellation"), true);
  assert.equal(voiceState.voiceToggleTarget(voice, "autoSensitivity"), null); // unknown: no request
  assert.equal(voiceState.voiceToggleTarget(null, "noiseSuppression"), null);
});

test("sensitivity slider is editable only in manual mode and shows the draft first", () => {
  assert.equal(voiceState.sensitivityEditable({ autoSensitivity: false }), true);
  assert.equal(voiceState.sensitivityEditable({ autoSensitivity: true }), false);
  assert.equal(voiceState.sensitivityEditable({ autoSensitivity: null }), false);
  assert.equal(voiceState.sensitivityEditable(null), false);
  assert.equal(voiceState.sensitivityShown(-25, { sensitivity: -40 }), -25);
  assert.equal(voiceState.sensitivityShown(null, { sensitivity: -40 }), -40);
  assert.equal(voiceState.sensitivityShown(null, null), -60);
});

test("mic test label and meter percent follow the running state", () => {
  assert.equal(voiceState.micTestLabel(null), "Test microphone");
  assert.equal(voiceState.micTestLabel(0), "Stop microphone test");
  assert.equal(voiceState.levelPercent(0.456), 46);
  assert.equal(voiceState.levelPercent(1.7), 100);
  assert.equal(voiceState.levelPercent(-1), 0);
  assert.equal(voiceState.levelPercent(NaN), 0);
});


// --- Open-Discord hotkey ----------------------------------------------

const hotkeyMod = loadTsModule("../src/hotkey.ts", { "./ptt": pttMod }, { Number, String });

test("the open-Discord hotkey binds a button, fires on press only, and clears", async () => {
  const store = new Map();
  let cb = null;
  let presses = 0;
  const hk = hotkeyMod.createHotkey({
    register: (fn) => { cb = fn; return { unregister: () => { cb = null; } }; },
    storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) },
    onPress: () => presses++,
  });
  hk.start();
  assert.equal(cb, null); // nothing bound: no listener
  const learned = hk.learn();
  cb(0, 44, true);
  assert.equal(await learned, 44);
  assert.equal(presses, 0); // the bind press does not toggle
  cb(0, 44, false);
  cb(0, 0, true);
  cb(0, 44, true);
  assert.equal(presses, 1);
  assert.equal(hotkeyMod.parseButton(store.get("decky-discord:hotkey")), 44);
  hk.clear();
  assert.equal(cb, null);
  assert.equal(hotkeyMod.parseButton(store.get("decky-discord:hotkey")), null); // "" is not button 0
  assert.equal(hotkeyMod.parseButton("0"), 0);
});

test("notifications toast; a ringing call is published until answered or stopped", async () => {
  const h = makeControllerHarness();
  h.ctrl.startController();
  await flush();
  h.ops.length = 0;
  h.emitState({ notification: { title: "Zed", body: "hi" } });
  h.emitState({ call: { ringing: true, channelId: "900", caller: "Zed" } });
  assert.deepEqual(h.ops.map((op) => op[0]), ["toast", "toast"]);
  assert.deepEqual({ ...h.ctrl.getStateSnapshot().call }, { channelId: "900", caller: "Zed" });
  h.emitState({ call: { ringing: false, channelId: "901", caller: "" } }); // another call
  assert.equal(h.ctrl.getStateSnapshot().call?.channelId, "900");
  h.emitState({ voice: { inVoice: true } }); // answered
  assert.equal(h.ctrl.getStateSnapshot().call, null);
  h.emitState({ call: { ringing: true, channelId: "900", caller: "Zed" } });
  h.emitState({ call: { ringing: false, channelId: "900", caller: "" } });
  assert.equal(h.ctrl.getStateSnapshot().call, null);
  h.ctrl.stopController();
});

// --- Controller navigation in the Discord tab --------------------------

const navMod = loadTsModule("../src/gamepadNav.ts", { "./ptt": pttMod }, {});

test("gamepad nav maps buttons to Discord keys only while active", () => {
  let cb = null;
  const pressed = [];
  let keyboards = 0;
  let filter = null;
  let shown = true;
  const nav = navMod.createGamepadNav({
    register: (fn) => { cb = fn; return { unregister: () => { cb = null; } }; },
    pressKey: (name) => pressed.push(name),
    showKeyboard: () => keyboards++,
    suppress: (fn) => { filter = fn; return { Unregister: () => { filter = null; } }; },
    isShown: () => shown,
  });
  assert.equal(cb, null);
  assert.equal(filter, null);
  nav.setActive(true);
  // Steam's own navigation is swallowed except B (2), Steam (27) and QAM (28).
  assert.deepEqual([1, 2, 9, 10, 27, 28].map(filter), [true, false, true, true, false, false]);
  cb(0, 6, true); // D-pad down
  cb(0, 6, false); // release: nothing
  cb(0, 0, true); // A
  cb(0, 1, true); // B: left to Steam
  cb(0, 3, true); // Y
  assert.deepEqual(pressed, ["ArrowDown", "Enter"]);
  assert.equal(keyboards, 1);
  // A stale shown flag (a game took focus) must not eat Steam's buttons or send keys.
  shown = false;
  assert.equal(filter(9), false);
  cb(0, 6, true);
  assert.deepEqual(pressed, ["ArrowDown", "Enter"]);
  shown = true;
  nav.setActive(false);
  assert.equal(cb, null);
  assert.equal(filter, null);
});

// --- open watchdog: "Open Discord" always ends in Discord on screen ---------

const shows = (ops) => ops.some((op) => Array.isArray(op) && op[0] === "setViewVisible" && op[1] === true);

async function onTabPage(h, seconds) {
  for (let i = 0; i < seconds; i++) {
    h.tick(1000);
    await flush();
  }
}

test("open with no tab yet: the page attaches and shows Discord", async () => {
  const h = makeControllerHarness();
  h.setSettings({ enabled: true, autoStart: false });
  h.ctrl.startController();
  await flush();
  h.ctrl.openDiscord();
  h.ctrl.setRouteMounted(true);
  h.ctrl.subscribe(() => {}); // the page watches the controller
  h.setMainPath("/decky-discord/tab");
  await onTabPage(h, 3);
  assert.equal(h.ctrl.isShown(), true);
  h.ctrl.stopController();
});

test("a dismissal left by a game focus race heals while the page is on screen", async () => {
  const h = makeControllerHarness({ initialTab: "attached" });
  h.ctrl.startController();
  await flush();
  h.ctrl.setRouteMounted(true);
  h.ctrl.subscribe(() => {}); // the page watches the controller
  h.setMainPath("/decky-discord/tab");
  // Open, then a stray game-focus event lands after it (QAM closing over a game).
  h.ctrl.openDiscord();
  h.emitOverlayFocus(true);
  h.emitOverlayFocus(false);
  await flush();
  assert.equal(h.ctrl.isShown(), false);
  await onTabPage(h, 3);
  assert.equal(h.ctrl.isShown(), true);
  h.ctrl.stopController();
});

test("Steam's UI over a game with the page under a menu never pops Discord up", async () => {
  const h = makeControllerHarness({ initialTab: "attached" });
  h.ctrl.startController();
  await flush();
  h.ctrl.setRouteMounted(true);
  h.ctrl.subscribe(() => {}); // the page watches the controller
  h.setMainPath("/decky-discord/tab");
  await onTabPage(h, 1);
  h.emitOverlayFocus(true); // back to the game: dismissed
  h.ops.length = 0;
  // QAM / Steam menu over the game: a side menu is open the whole time.
  h.setBlockReason("side-menu");
  h.emitOverlayFocus(false);
  await onTabPage(h, 5);
  h.emitOverlayFocus(true);
  h.setBlockReason(null);
  await onTabPage(h, 5);
  assert.equal(shows(h.ops), false);
  h.ctrl.stopController();
});

test("a tab that never shows is rebuilt once, then the page offers Retry", async () => {
  const h = makeControllerHarness();
  h.ctrl.startController();
  await flush();
  h.setAttachFails(true);
  h.ctrl.setRouteMounted(true);
  h.ctrl.subscribe(() => {}); // the page watches the controller
  h.setMainPath("/decky-discord/tab");
  h.setBackendTab("lost");
  h.setViewExists(false);
  h.ops.length = 0;
  await onTabPage(h, 11);
  assert.equal(h.ops.filter((op) => op === "closeTab").length, 1);
  assert.match(String(h.ctrl.getStateSnapshot().waitingS), /^1[01]$/);
  assert.equal(h.ctrl.getStateSnapshot().openError ?? null, null);
  await onTabPage(h, 10);
  assert.match(h.ctrl.getStateSnapshot().openError, /Discord did not open: no target/);
  assert.equal(h.ops.filter((op) => op === "closeTab").length, 1);
  // Retry on a working backend: fresh tab, shown, error gone.
  h.setAttachFails(false);
  h.ctrl.retryOpen();
  await flush();
  await flush();
  await onTabPage(h, 2);
  assert.equal(h.ctrl.isShown(), true);
  assert.equal(h.ctrl.getStateSnapshot().openError, null);
  h.ctrl.stopController();
});

test("a rebuild or reload while the page is up shows the new tab", async () => {
  const h = makeControllerHarness({ initialTab: "attached" });
  h.ctrl.startController();
  await flush();
  h.ctrl.setRouteMounted(true);
  h.ctrl.subscribe(() => {}); // the page watches the controller
  h.setMainPath("/decky-discord/tab");
  await onTabPage(h, 1);
  assert.equal(h.ctrl.isShown(), true);
  // The tab dies (rebuild, Steam reloading the view).
  h.setBackendTab("detached");
  h.setViewExists(false);
  await onTabPage(h, 3);
  assert.equal(h.ctrl.isShown(), true);
  h.ctrl.stopController();
});

test("with Discord off the page waits without the watchdog; on again shows it", async () => {
  const h = makeControllerHarness({ initialTab: "attached" });
  h.setSettings({ enabled: false });
  h.ctrl.startController();
  await flush();
  h.ctrl.setRouteMounted(true);
  h.ctrl.subscribe(() => {}); // the page watches the controller
  h.setMainPath("/decky-discord/tab");
  h.ops.length = 0;
  await onTabPage(h, 25);
  assert.equal(h.ops.includes("closeTab"), false);
  assert.equal(h.ctrl.getStateSnapshot().openError ?? null, null);
  h.setSettings({ enabled: true });
  await onTabPage(h, 3);
  assert.equal(h.ctrl.isShown(), true);
  h.ctrl.stopController();
});

test("leaving the page clears the open error", async () => {
  const h = makeControllerHarness();
  h.ctrl.startController();
  await flush();
  h.setAttachFails(true);
  h.ctrl.setRouteMounted(true);
  h.ctrl.subscribe(() => {}); // the page watches the controller
  h.setMainPath("/decky-discord/tab");
  h.setBackendTab("lost");
  h.setViewExists(false);
  await onTabPage(h, 21);
  assert.ok(h.ctrl.getStateSnapshot().openError);
  h.ctrl.setRouteMounted(false);
  assert.equal(h.ctrl.getStateSnapshot().openError, null);
  h.ctrl.stopController();
});

test("a page left by a previous plugin load (no mount) still gets Discord, and loses it on leaving", async () => {
  const h = makeControllerHarness({ initialTab: "attached" });
  h.ctrl.startController();
  await flush();
  h.ctrl.subscribe(() => {});
  h.setMainPath("/decky-discord/tab");
  await onTabPage(h, 3);
  assert.equal(h.ctrl.isShown(), true);
  h.ops.length = 0;
  h.setMainPath("/library/home");
  await onTabPage(h, 1);
  assert.deepEqual(h.ops.filter((op) => Array.isArray(op) && op[0] === "setViewVisible"), [["setViewVisible", false]]);
  await onTabPage(h, 5);
  assert.equal(shows(h.ops), false);
  h.ctrl.stopController();
});

test("Discord never shows over another page even if the route stays mounted", async () => {
  const h = makeControllerHarness({ initialTab: "attached" });
  h.ctrl.startController();
  await flush();
  h.setMainPath("/library/home");
  h.ops.length = 0;
  h.ctrl.setRouteMounted(true);
  await onTabPage(h, 5);
  assert.equal(shows(h.ops), false);
  h.ctrl.stopController();
});
