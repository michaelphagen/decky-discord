// Runs the exact script that gets injected into the Discord tab against a fake
// page: a webpack-style module cache holding Flux-style stores.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const STORE_SOURCE = readFileSync(
  new URL("../py_modules/decky_discord/stores.js", import.meta.url),
  "utf8",
);
const SOURCE = readFileSync(
  new URL("../py_modules/decky_discord/discord_bridge.js", import.meta.url),
  "utf8",
);
const BRIDGE_SOURCE = STORE_SOURCE + "\n" + SOURCE;
const RSPACK_PAGE = readFileSync(new URL("./fixtures/rspack_page.js", import.meta.url), "utf8");

class FakeStore {
  constructor(name, dispatcher, methods) {
    this._name = name;
    this._dispatcher = dispatcher;
    this._dispatchToken = "token-" + name;
    this._listeners = [];
    Object.assign(this, methods);
  }
  getName() {
    return this._name;
  }
  addChangeListener(listener) {
    this._listeners.push(listener);
  }
  emitChange() {
    this._listeners.forEach((listener) => listener());
  }
}

function fakeDiscord({ loggedIn = true, relationshipsAsMap = false } = {}) {
  const world = {
    muted: false,
    deafened: false,
    user: loggedIn ? { id: "1", username: "me", globalName: "Me" } : null,
    dispatched: [],
    subs: {},
    selectedGuild: "100",
    voiceChannelId: null,
    voiceStates: {},
    outputVolume: 100,
    outputDeviceId: "dev-a",
    outputDevices: { "dev-a": { name: "Speakers" }, "dev-b": { name: "Headset" } },
    localVolumes: {},
    noiseSuppression: true,
    echoCancellation: true,
    mode: "VOICE_ACTIVITY",
    modeOptions: { threshold: -60, autoThreshold: true, vadLeading: 5 },
  };
  const guilds = { 100: { id: "100", name: "Zeta Server" }, 200: { id: "200", name: "Alpha" } };
  const guildChannels = {
    100: [
      { id: "301", name: "general", type: 0 },
      { id: "302", name: "Lounge", type: 2 },
      { id: "303", name: "Rules", type: 0 },
      { id: "304", name: "Some Category", type: 4 },
      { id: "305", name: "Forum", type: 15 },
    ],
  };
  const users = {
    2: { id: "2", username: "zed", globalName: "Zed" },
    3: { id: "3", username: "ada", globalName: null },
    4: { id: "4", username: "bob", globalName: "Bob" },
    5: { id: "5", username: "eve", globalName: "Eve" },
  };
  const presence = { 2: "online", 3: "offline", 4: "dnd", 5: "idle" };
  const relationships = { 2: 1, 3: 1, 4: 1, 5: 1, 6: 2 /* blocked */, 7: 3 /* incoming request */ };

  const stores = {};
  const dispatcher = {
    subscribe(type, handler) {
      (world.subs[type] ??= []).push(handler);
    },
    dispatch(action) {
      world.dispatched.push(action);
      (world.subs[action.type] ?? []).forEach((handler) => handler(action));
      if (action.type === "AUDIO_TOGGLE_SELF_MUTE") {
        world.muted = !world.muted;
        stores.media.emitChange();
      }
      if (action.type === "VOICE_CHANNEL_SELECT" && world.acceptVoiceSelect !== false) {
        world.voiceChannelId = action.channelId;
        stores.selectedChannel.emitChange();
        stores.voiceState.emitChange();
      }
      if (action.type === "AUDIO_TOGGLE_SELF_DEAF") {
        world.deafened = !world.deafened;
        stores.media.emitChange();
      }
      if (action.type === "AUDIO_SET_OUTPUT_VOLUME") world.outputVolume = action.volume;
      if (action.type === "AUDIO_SET_OUTPUT_DEVICE") world.outputDeviceId = action.id;
      if (action.type === "AUDIO_SET_LOCAL_VOLUME") world.localVolumes[action.userId] = action.volume;
      // Discord's own handlers: a wrong field stores undefined, like the real client.
      if (action.type === "AUDIO_SET_NOISE_SUPPRESSION") world.noiseSuppression = action.enabled;
      if (action.type === "AUDIO_SET_ECHO_CANCELLATION") world.echoCancellation = action.enabled;
      if (action.type === "AUDIO_SET_MODE") {
        world.mode = action.mode;
        world.modeOptions = action.options;
      }
      return Promise.resolve();
    },
  };
  stores.user = new FakeStore("UserStore", dispatcher, {
    getCurrentUser: () => world.user,
    getUser: (id) => users[id],
  });
  stores.relationship = new FakeStore("RelationshipStore", dispatcher, {
    ...(relationshipsAsMap
      ? { getMutableRelationships: () => new Map(Object.entries(relationships)) }
      : { getFriendIDs: () => Object.keys(relationships).filter((id) => relationships[id] === 1) }),
    getNickname: (id) => (id === "4" ? "Bobby" : null),
  });
  stores.presence = new FakeStore("PresenceStore", dispatcher, { getStatus: (id) => presence[id] ?? "offline" });
  stores.media = new FakeStore("MediaEngineStore", dispatcher, {
    isSelfMute: () => world.muted,
    isSelfDeaf: () => world.deafened,
    getInputDeviceId: () => "default",
    getInputDevices: () => ({ default: { id: "default" }, mic2: { id: "mic2" } }),
    getOutputVolume: () => world.outputVolume,
    getOutputDeviceId: () => world.outputDeviceId,
    getOutputDevices: () => world.outputDevices,
    getLocalVolume: (id) => world.localVolumes[id] ?? 100,
    getNoiseSuppression: () => world.noiseSuppression,
    getEchoCancellation: () => world.echoCancellation,
    getMode: () => world.mode,
    getModeOptions: () => world.modeOptions,
  });

  stores.guild = new FakeStore("GuildStore", dispatcher, {
    getGuilds: () => guilds,
    getGuild: (id) => guilds[id],
  });
  stores.selectedGuild = new FakeStore("SelectedGuildStore", dispatcher, {
    getGuildId: () => world.selectedGuild,
  });
  stores.guildChannels = new FakeStore("GuildChannelStore", dispatcher, {
    getChannels: (guildId) => ({
      SELECTABLE: (guildChannels[guildId] ?? []).map((channel) => ({ channel, comparator: 0 })),
      VOCAL: [],
    }),
  });
  const channelObjects = Object.fromEntries(
    Object.values(guildChannels).flat().map((channel) => [channel.id, { ...channel, guild_id: "100" }]),
  );
  channelObjects["900"] = { id: "900", type: 1, recipients: ["2"] };
  stores.channel = new FakeStore("ChannelStore", dispatcher, {
    getChannel: (id) => channelObjects[id],
    getMutableGuildChannelsForGuild: () => channelObjects,
  });
  stores.selectedChannel = new FakeStore("SelectedChannelStore", dispatcher, {
    getChannelId: () => null,
    getVoiceChannelId: () => world.voiceChannelId,
  });
  stores.voiceState = new FakeStore("VoiceStateStore", dispatcher, {
    getVoiceStatesForChannel: (channelId) => world.voiceStates[channelId] ?? {},
    getVoiceStateForUser: () => null,
  });

  const throwing = {};
  Object.defineProperty(throwing, "Z", { enumerable: true, get() { throw new Error("not initialised"); } });
  const cache = {
    10: { exports: { Z: stores.user } },
    11: { exports: { default: stores.relationship, helper: () => 1 } },
    12: { exports: stores.presence },
    13: { exports: { A: stores.media } },
    14: { exports: throwing },
    15: { exports: null },
    16: { exports: { notAStore: { getName: () => "UserStore" } } },
    17: {},
    18: { exports: { G: stores.guild } },
    19: { exports: { S: stores.selectedGuild, C: stores.guildChannels } },
    // Scanned last: a test may inject its own SelectedChannelStore at a lower id and have it win.
    99: { exports: { Ch: stores.channel, Sc: stores.selectedChannel, V: stores.voiceState } },
  };
  return { world, stores, cache, dispatcher };
}

// A webpack-shaped require. With factories, modules run on demand the way
// webpack's own require runs them, and require.m / require.c are exposed.
function makeRequire(discord) {
  if (!discord.factories) return { c: discord.cache };
  const cache = discord.cache ?? {};
  const factories = discord.factories;
  const req = (id) => {
    if (cache[id]) return cache[id].exports;
    const mod = (cache[id] = { id, exports: {} });
    factories[id](mod, mod.exports, req);
    return mod.exports;
  };
  req.c = cache;
  req.m = factories;
  return req;
}

function useClock(bridge) {
  if (bridge.window.__clockPatched) return;
  bridge.window.__clockPatched = true;
  bridge.window.__scanOffset = 0;
  vm.runInContext(
    `Date.now = (() => { const real = Date.now.bind(Date); return () => real() + (globalThis.__scanOffset || 0); })();`,
    bridge.window,
  );
}

// Advances the page clock past RESCAN_MS between scans until every name resolves.
function scanUntilFound(bridge, names, maxRounds = 40) {
  useClock(bridge);
  const finder = bridge.window.__deckyDiscordStoreFinder;
  for (let round = 0; round < maxRounds; round++) {
    const found = finder.find(names);
    if (names.every((name) => found[name])) return round;
    bridge.window.__scanOffset += 3000;
  }
  return -1;
}

function loadBridge({ discord = null, hostname = "discord.com", pathname = "/channels/@me", runtimeReady = true, switches = null, visibilityState = "hidden", setupWindow = null } = {}) {
  const events = [];
  const documentListeners = {};
  const window = {
    location: { hostname, pathname },
    history: {
      state: null,
      pushed: [],
      pushState(state, title, url) {
        this.pushed.push(url);
        window.location.pathname = url;
      },
    },
    popstates: 0,
    dispatchEvent(event) {
      if (event.type === "popstate") window.popstates += 1;
      return true;
    },
    PopStateEvent: class {
      constructor(type, init) {
        this.type = type;
        this.state = init.state;
      }
    },
    document: {
      visibilityState,
      addEventListener: (type, listener) => { documentListeners[type] = listener; },
      querySelector: () => (switches ? { querySelectorAll: () => switches } : null),
    },
    navigator: { permissions: { query: () => Promise.resolve({ state: "prompt" }) } },
    setInterval: () => 0,
    __deckyDiscordNotify: (payload) => events.push(JSON.parse(payload)),
  };
  window.window = window;
  window.top = window;
  if (setupWindow) setupWindow(window);
  const context = vm.createContext(window);

  if (discord) {
    vm.runInContext("webpackChunkdiscord_app = []", context);
    if (runtimeReady) {
      const require = makeRequire(discord);
      const chunks = window.webpackChunkdiscord_app;
      const arrayPush = chunks.push.bind(chunks);
      chunks.push = (chunk) => {
        arrayPush(chunk);
        if (typeof chunk[2] === "function") chunk[2](require);
      };
    }
  }
  vm.runInContext(BRIDGE_SOURCE, context);
  const call = (method, ...args) => JSON.parse(window.__deckyDiscord.call(method, args));
  return { window, events, documentListeners, call };
}

function muteSwitches(state) {
  const button = (name) => ({
    getAttribute: (attr) => (attr === "aria-checked" ? String(state[name]) : null),
    click: () => { state[name] = !state[name]; },
  });
  return [button("noiseSuppression"), button("muted"), button("deafened")];
}

test("installs only on Discord's top-level page", () => {
  assert.equal(loadBridge({ hostname: "example.com" }).window.__deckyDiscord, undefined);
  assert.equal(loadBridge({ hostname: "notdiscord.com" }).window.__deckyDiscord, undefined);
  assert.ok(loadBridge({ hostname: "canary.discord.com" }).window.__deckyDiscord);
});

test("snapshot before Discord's modules exist reports not ready", () => {
  const snapshot = loadBridge().call("snapshot");
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.ready, false);
  assert.equal(snapshot.loggedIn, false);
  assert.deepEqual(snapshot.friends, []);
  assert.deepEqual(snapshot.voice, { mute: null, deaf: null, source: null });
});

test("does not push into the chunk array before the bundler runtime is up", () => {
  const discord = fakeDiscord();
  const bridge = loadBridge({ discord, runtimeReady: false });
  assert.equal(bridge.call("snapshot").ready, false);
  assert.equal(bridge.window.webpackChunkdiscord_app.length, 0);
});

test("snapshot reads the user, friends with presence, and mute state", () => {
  const discord = fakeDiscord();
  const bridge = loadBridge({ discord });
  const snapshot = bridge.call("snapshot");
  assert.equal(snapshot.ready, true);
  assert.equal(snapshot.loggedIn, true);
  assert.deepEqual(snapshot.user, { id: "1", username: "me", displayName: "Me" });
  // Online first, then idle, dnd, offline; nickname beats global name beats username.
  assert.deepEqual(
    snapshot.friends.map((friend) => [friend.displayName, friend.username, friend.status]),
    [["Zed", "zed", "online"], ["Eve", "eve", "idle"], ["Bobby", "bob", "dnd"], ["ada", "ada", "offline"]],
  );
  assert.equal(snapshot.friendTotal, 4);
  // Not in a voice channel: the selected-channel store is there and reports none.
  assert.deepEqual(snapshot.voice, { mute: false, deaf: false, inVoice: false, source: "store" });
  assert.deepEqual(snapshot.diag.stores, [
    "UserStore",
    "RelationshipStore",
    "PresenceStore",
    "MediaEngineStore",
    "GuildStore",
    "ChannelStore",
    "SelectedGuildStore",
    "GuildChannelStore",
    "SelectedChannelStore",
    "VoiceStateStore",
  ]);
  assert.equal(snapshot.diag.discovery, "require.c (name)");
  // Ten fake modules plus the voice-store module (id 99).
  assert.equal(snapshot.diag.modules.cached, 11);
  assert.deepEqual(snapshot.diag.errors, []);
  assert.equal(snapshot.diag.visibility, "hidden");
  // The probe chunk must not stay behind in Discord's chunk array.
  assert.equal(bridge.window.webpackChunkdiscord_app.length, 0);
});

test("friends are read from a relationship map when there is no getFriendIDs", () => {
  const snapshot = loadBridge({ discord: fakeDiscord({ relationshipsAsMap: true }) }).call("snapshot");
  assert.deepEqual(snapshot.friends.map((friend) => friend.id).sort(), ["2", "3", "4", "5"]);
});

test("logged out: no friends are read and login is reported false", () => {
  const snapshot = loadBridge({ discord: fakeDiscord({ loggedIn: false }), pathname: "/login" }).call("snapshot");
  assert.equal(snapshot.ready, true);
  assert.equal(snapshot.loggedIn, false);
  assert.equal(snapshot.user, null);
  assert.deepEqual(snapshot.friends, []);
  assert.equal(snapshot.path, "/login");
});

test("toggleMute dispatches Discord's own action and reports the new state", () => {
  const discord = fakeDiscord();
  const bridge = loadBridge({ discord });
  assert.deepEqual(bridge.call("toggleMute"), { ok: true, method: "flux", before: false, mute: true });
  // Round-tripped because the action object was created in the page's realm.
  assert.deepEqual(JSON.parse(JSON.stringify(discord.world.dispatched)), [
    { type: "AUDIO_TOGGLE_SELF_MUTE", context: "default", syncRemote: true },
  ]);
  assert.equal(bridge.call("voice").mute, true);
  assert.deepEqual(bridge.call("toggleMute"), { ok: true, method: "flux", before: true, mute: false });
});

test("mute falls back to the user panel switches when stores are unavailable", () => {
  const state = { noiseSuppression: true, muted: false, deafened: false };
  const bridge = loadBridge({ switches: muteSwitches(state) });
  assert.deepEqual(bridge.call("voice"), { ok: true, mute: false, deaf: false, source: "dom", relay: "idle" });
  assert.deepEqual(bridge.call("toggleMute"), { ok: true, method: "dom", before: false, mute: true });
  assert.equal(state.muted, true);
  assert.equal(state.noiseSuppression, true);
  assert.deepEqual(bridge.call("toggleMuteDom"), { ok: true, method: "dom", before: true, mute: false });
});

test("toggleMute without any mute control fails instead of pretending", () => {
  const bridge = loadBridge();
  assert.deepEqual(bridge.call("toggleMute"), { ok: false, error: "no-mute-control" });
  assert.deepEqual(bridge.call("toggleMuteDom"), { ok: false, error: "no-mute-control" });
});

test("store changes are pushed to the backend binding once per real change", () => {
  const discord = fakeDiscord({ loggedIn: false });
  const bridge = loadBridge({ discord });
  bridge.call("snapshot");

  discord.stores.user.emitChange();
  discord.world.user = { id: "1", username: "me" };
  discord.stores.user.emitChange();
  discord.stores.user.emitChange();
  bridge.call("toggleMute");
  discord.stores.media.emitChange();
  discord.stores.presence.emitChange();
  discord.stores.relationship.emitChange();

  assert.deepEqual(bridge.events, [
    { type: "login", loggedIn: false },
    { type: "login", loggedIn: true },
    { type: "voice", mute: true, deaf: false, inVoice: false },
    { type: "friends" },
  ]);
});

test("tapping a text field asks the frontend for the on-screen keyboard only when visible", () => {
  const hidden = loadBridge({ visibilityState: "hidden" });
  hidden.documentListeners.pointerdown({ target: { tagName: "INPUT", type: "password" } });
  hidden.documentListeners.focusin({ target: { tagName: "INPUT", type: "password" } });
  assert.deepEqual(hidden.events, []);

  const bridge = loadBridge({ visibilityState: "visible" });
  bridge.documentListeners.pointerdown({ target: { tagName: "INPUT", type: "checkbox" } });
  bridge.documentListeners.pointerdown({ target: { tagName: "DIV" } });
  assert.deepEqual(bridge.events, []);
  bridge.documentListeners.pointerdown({ target: { tagName: "INPUT", type: "password" } });
  bridge.documentListeners.focusin({ target: { tagName: "INPUT", type: "password" } });
  assert.deepEqual(bridge.events, [{ type: "input-focus" }]);
});

test("unknown methods and handler crashes come back as errors", () => {
  const discord = fakeDiscord();
  const bridge = loadBridge({ discord });
  assert.deepEqual(bridge.call("constructor"), { ok: false, error: "unknown-method" });
  assert.deepEqual(bridge.call("nope"), { ok: false, error: "unknown-method" });
  discord.stores.user.getCurrentUser = () => { throw new Error("store exploded"); };
  const snapshot = bridge.call("snapshot");
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.loggedIn, false);
  assert.match(snapshot.diag.errors[0], /store exploded/);
});

function fakeBundlerWorld({ stripNames = false, separateDispatcher = false } = {}) {
  const world = { muted: false, deafened: false, user: { id: "1", username: "me", globalName: "Me" }, dispatched: [] };
  const users = { 2: { id: "2", username: "ada", globalName: "Ada" } };
  const dispatcher = {
    dispatch(action) {
      world.dispatched.push(action);
      if (action.type === "AUDIO_TOGGLE_SELF_MUTE") world.muted = !world.muted;
      return Promise.resolve();
    },
    subscribe() {},
    unsubscribe() {},
    register() { return "tok"; },
  };
  // Flux stores are class instances: listener/name methods live on the
  // prototype, data fields are own properties.
  class FakeFluxStore {
    constructor(impl) {
      Object.assign(this, impl);
    }
    addChangeListener() {}
    emitChange() {}
    getName() { return this._name; }
  }
  const makeStore = (name, methods) => new FakeFluxStore({
    _name: stripNames ? "mangled" : name,
    _dispatchToken: "tok-" + name,
    ...(separateDispatcher ? {} : { _dispatcher: dispatcher }),
    ...methods,
  });
  return { world, users, dispatcher, makeStore };
}

test("require.m resolves stores whose modules never ran, when require.c is much smaller", () => {
  // Discord registers thousands of factories but has run only a handful, so
  // the stores live in factories that never executed. Only the require.m walk
  // can reach them. Consumers that call the same methods must stay unexecuted.
  const { world, users, makeStore } = fakeBundlerWorld({ stripNames: false });
  const ran = { filler: 0, decoy: 0 };
  const factories = {};
  factories[300] = (module) => {
    module.exports = {
      Z: makeStore("UserStore", {
        getCurrentUser() { return world.user; },
        getUser(id) { return users[id] ?? null; },
      }),
    };
  };
  factories[301] = (module) => {
    module.exports = {
      default: makeStore("RelationshipStore", { getNickname() { return null; }, getFriendIDs() { return ["2"]; } }),
    };
  };
  factories[302] = (module) => {
    module.exports = { A: makeStore("MediaEngineStore", { isSelfMute() { return world.muted; }, isSelfDeaf() { return false; } }) };
  };
  factories[303] = (module) => {
    ran.decoy += 1;
    module.exports = { useUser: () => UserStore.getCurrentUser(), other: (id) => UserStore.getUser(id) };
  };
  for (let id = 1000; id < 4000; id++) {
    factories[id] = (module) => {
      ran.filler += 1;
      module.exports = { value: id };
    };
  }

  const discord = { cache: { 1: { exports: { unrelated: true } } }, factories };
  const bridge = loadBridge({ discord });
  const finder = bridge.window.__deckyDiscordStoreFinder;
  const wanted = ["UserStore", "RelationshipStore", "MediaEngineStore"];
  assert.ok(scanUntilFound(bridge, wanted) >= 0);

  assert.equal(finder.get("UserStore"), finder.get("UserStore"));
  assert.equal(finder.all().UserStore.getCurrentUser(), world.user);
  assert.equal(finder.stats().captured, 3, "only the three store factories are executed");
  // require.c: the unrelated module plus the three store modules that were executed.
  assert.equal(finder.stats().cached, 4);
  assert.equal(ran.decoy, 0);
  assert.equal(ran.filler, 0);
  assert.match(finder.discovery().summary, /require\.m/);
  const snapshot = bridge.call("snapshot");
  assert.equal(snapshot.loggedIn, true);
  assert.equal(snapshot.user.id, "1");
});

test("store factories added to require.m by a later chunk are found on a later scan", () => {
  const { makeStore } = fakeBundlerWorld({ stripNames: false });
  const factories = {};
  factories[10] = (module) => {
    module.exports = { Z: makeStore("PresenceStore", { getStatus() { return "online"; }, getActivities() { return []; } }) };
  };
  const bridge = loadBridge({ discord: { cache: {}, factories } });
  const finder = bridge.window.__deckyDiscordStoreFinder;
  assert.ok(scanUntilFound(bridge, ["PresenceStore"]) >= 0);

  // Discord loads another chunk later; no existing module changes.
  factories[11] = (module) => {
    module.exports = { A: makeStore("MediaEngineStore", { isSelfMute() { return false; }, isSelfDeaf() { return false; } }) };
  };
  assert.equal(finder.get("MediaEngineStore"), null);
  assert.ok(scanUntilFound(bridge, ["MediaEngineStore"]) >= 0);
  assert.equal(finder.get("PresenceStore").getStatus(), "online");
});

test("captured require is re-probed when Discord replaces the chunk global", () => {
  // require.m must be populated for a require to count as usable.
  const bridge = loadBridge({ discord: { cache: {}, factories: { 1: (module) => { module.exports = {}; } } } });
  const finder = bridge.window.__deckyDiscordStoreFinder;
  const first = finder.require();
  assert.ok(first);
  assert.equal(finder.require(), first, "the same runtime is reused while it is still attached");

  const nextRequire = makeRequire({ cache: {}, factories: { 1: (module) => { module.exports = {}; } } });
  const next = [];
  const nextPush = Array.prototype.push.bind(next);
  next.push = (chunk) => {
    nextPush(chunk);
    if (typeof chunk[2] === "function") chunk[2](nextRequire);
  };
  bridge.window.webpackChunkdiscord_app = next;
  assert.equal(finder.require(), nextRequire);
  assert.notEqual(finder.require(), first);
  assert.equal(next.length, 0, "the probe chunk is removed again");
});

test("scan stays bounded over a large require.m with no store factories", () => {
  const factories = {};
  for (let id = 0; id < 9000; id++) {
    factories[id] = (module) => {
      module.exports = { value: id, label: "module " + id, helper() { return 1; } };
    };
  }
  const bridge = loadBridge({ discord: { cache: {}, factories } });
  const finder = bridge.window.__deckyDiscordStoreFinder;
  useClock(bridge);
  for (let n = 0; n < 8; n++) {
    bridge.window.__scanOffset = n * 3000;
    const start = Date.now();
    finder.find();
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 500, `scan ${n} took ${elapsed}ms`);
  }
  assert.equal(finder.stats().captured, 0);
  assert.equal(finder.discovery().summary, "none");
});

// The finder is registered as a new-document script, so it is in place before
// any page script runs. The page that then loads is shaped like Discord's real
// build; see fixtures/rspack_page.js.
function loadRspackBridge() {
  const bridge = loadBridge();
  vm.runInContext(RSPACK_PAGE, bridge.window);
  return { bridge, fixture: bridge.window.__rspackFixture, finder: bridge.window.__deckyDiscordStoreFinder };
}

const RSPACK_STORES = [
  "UserStore",
  "RelationshipStore",
  "PresenceStore",
  "MediaEngineStore",
  "GuildStore",
  "ChannelStore",
  "SelectedGuildStore",
  "GuildChannelStore",
  "SelectedChannelStore",
  "VoiceStateStore",
  "MessageStore",
];

test("the probe keeps the app runtime when helper runtimes share the chunk global", () => {
  // On a GPD Win 4 the finder held a helper bundle's require: all 9211 chunk
  // factories but none of the app bundle's own modules, 102 cached modules,
  // and therefore no store anywhere it looked.
  const { fixture, finder, bridge } = loadRspackBridge();
  fixture.loadPage();
  const app = fixture.requires.app;

  assert.equal(finder.require(), app);
  const stats = finder.stats();
  assert.equal(stats.runtimes, 4);
  assert.equal(stats.factories, Object.keys(app.m).length);
  assert.equal(stats.cached, Object.keys(app.c).length);
  assert.ok(stats.factories > Object.keys(fixture.requires.libdiscore.m).length);
  assert.equal(stats.installedChunks, -1);
  assert.equal(bridge.window.webpackChunkdiscord_app.length, 7, "the probe chunk is removed again");
});

test("a booted page resolves every v1 store from the app runtime without running any module", () => {
  const { fixture, finder, bridge } = loadRspackBridge();
  fixture.loadPage();
  const ranAtBoot = { ...fixture.ran };

  assert.ok(scanUntilFound(bridge, finder.names) >= 0);
  for (const name of RSPACK_STORES) assert.equal(finder.get(name).getName(), name);
  assert.equal(typeof finder.get("MessageActions").sendMessage, "function");
  assert.equal(finder.get("GuildStore").getGuild("100").name, "Zeta Server");

  assert.deepEqual({ ...fixture.ran }, ranAtBoot, "the finder executed nothing");
  assert.equal(finder.stats().captured, 0);
  assert.equal(fixture.ran.consumer, undefined);
  const snapshot = bridge.call("snapshot");
  assert.equal(snapshot.loggedIn, true);
  assert.equal(snapshot.user.id, "1");
});

test("stores whose modules never ran are executed by name; consumers and look-alikes are not", () => {
  const { fixture, finder, bridge } = loadRspackBridge();
  fixture.loadPage({ bootStores: false });
  assert.equal(fixture.ran.UserStore, undefined);

  assert.ok(scanUntilFound(bridge, finder.names) >= 0);
  for (const name of RSPACK_STORES) assert.equal(finder.get(name).getName(), name);
  assert.equal(typeof finder.get("MessageActions").editMessage, "function");

  // Exactly the ten named store modules and the unnamed MessageActions ran.
  // Not the module that only calls their methods, not RTCConnectionStore
  // (getGuildId + getChannelId), and not the PresenceStore look-alike.
  const expected = { helper: 3, MessageActions: 1 };
  for (const name of RSPACK_STORES) expected[name] = 1;
  assert.deepEqual({ ...fixture.ran }, expected);
  const stats = finder.stats();
  // Eleven named stores (the v1 list plus VoiceStateStore) and MessageActions.
  assert.equal(stats.captured, 12);
  assert.equal(stats.failed, 0);
  assert.match(finder.discovery().summary, /require\.m/);
  assert.equal(finder.get("SelectedChannelStore").getChannelId(), "301");
});

test("finder stats report what the require.m walk examined and matched", () => {
  const { fixture, finder, bridge } = loadRspackBridge();
  fixture.loadPage({ bootStores: false });
  assert.deepEqual(
    { examined: finder.stats().examined, matched: finder.stats().matched, matchedIds: finder.stats().matchedIds.length },
    { examined: 0, matched: 0, matchedIds: 0 },
  );
  assert.ok(scanUntilFound(bridge, finder.names) >= 0);

  const stats = finder.stats();
  assert.equal(stats.examined, stats.factories, "every factory was judged exactly once");
  // Eleven named stores, MessageActions by shape, and the PresenceStore look-alike.
  assert.equal(stats.matched, 13);
  assert.equal(stats.matchedIds.length, 8, "only the first few ids are kept");
  const byId = Object.fromEntries(stats.matchedIds.map((entry) => [entry.id, entry]));
  assert.deepEqual(
    JSON.parse(JSON.stringify(byId["287809"])),
    { id: "287809", named: ["UserStore"], shaped: [] },
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(byId["138399"])),
    { id: "138399", named: [], shaped: ["MessageActions"] },
  );

  const modules = bridge.call("snapshot").diag.modules;
  assert.equal(modules.examined, stats.examined);
  assert.equal(modules.matched, 13);
  assert.equal(modules.captured, 12);
  assert.equal(modules.runtimes, 4);
  assert.equal(modules.failed, 0);
  assert.deepEqual(modules.matchedIds, JSON.parse(JSON.stringify(stats.matchedIds)));
});

test("real minified definitions are recognised: class fields, default arguments, async methods", () => {
  const { makeStore } = fakeBundlerWorld({ stripNames: true });
  const ran = { decoy: 0 };
  const run = (module, name, methods) => { module.exports = { A: makeStore(name, methods) }; };
  const methods = {
    guild: { getGuild() { return null; }, getGuilds() { return {}; } },
    message: { getMessages() { return []; }, getMessage() { return null; } },
    actions: { sendMessage(channelId, message) {}, editMessage(channelId, messageId) {} },
  };
  // Source in the shapes Discord's build uses; the bodies only hand out a store.
  const context = vm.createContext({ run, methods, makeStore, ran });
  const factories = vm.runInContext(
    `({
      // class fields, as in the real GuildStore
      71393(e,t,n){class f{database={};getGuild=e=>{if(null!=e)return this.database[e]};getGuilds=this.m(e=>({...e}));m(e){return e}}run(e,"GuildStore",methods.guild)},
      // a default argument that itself contains parentheses
      596344(e,t,n){class s{getMessages(e,t=Date.now()){return[]}getMessage(e,t){return null}}run(e,"MessageStore",methods.message)},
      // async method shorthand in a plain object, as in the real MessageActions
      138399(e,t,n){let e$={async sendMessage(e,t){return 1},async editMessage(e,t,n){return 1}};e.exports={A:methods.actions}},
      // callers and comparisons define nothing
      55619(e,t,n){ran.decoy+=1;let g=n(71393);g.A.getGuild(e);g.A.getGuilds();x.getGuild==null;y.getMessages(e).getMessage(t);z.sendMessage(e),z.editMessage(e)},
    })`,
    context,
  );
  const bridge = loadBridge({ discord: { cache: {}, factories } });
  const finder = bridge.window.__deckyDiscordStoreFinder;
  assert.ok(scanUntilFound(bridge, ["GuildStore", "MessageStore", "MessageActions"]) >= 0);
  assert.equal(ran.decoy, 0);
  assert.equal(finder.stats().captured, 3);
  assert.equal(finder.stats().matched, 3);
});

test("nothing is run through a helper runtime while the document is still loading", () => {
  const { fixture, finder, bridge } = loadRspackBridge();
  useClock(bridge);
  bridge.window.document.readyState = "loading";
  fixture.pushChunk();
  const helper = fixture.installHelper("libdiscore", { exposeCache: true });
  // A chunk module that names a wanted store reaches every runtime's require.m.
  vm.runInContext(
    `webpackChunkdiscord_app.push([[777],{777001(e,t,n){__ran("chunkStore");class s{static displayName="UserStore";getCurrentUser(){return null}getUser(e){return null}}e.exports={A:new s}}}])`,
    bridge.window,
  );

  finder.find();
  assert.equal(finder.require(), helper, "only the helper runtime exists so far");
  assert.equal(finder.stats().matched, 1, "judging goes on");
  assert.equal(finder.stats().captured, 0);
  assert.equal(fixture.ran.chunkStore, undefined);

  // The app bundle is the last deferred script; then the document is done.
  const app = fixture.installApp({ bootStores: false });
  bridge.window.document.readyState = "interactive";
  assert.equal(finder.require(), app, "a newly installed runtime triggers a new probe");
  assert.ok(scanUntilFound(bridge, ["UserStore"]) >= 0);
  assert.equal(finder.get("UserStore").getName(), "UserStore");
  assert.equal(fixture.ran.UserStore, 1);
});

test("a slow require.c walk does not keep the require.m walk from running", () => {
  const { makeStore } = fakeBundlerWorld({ stripNames: false });
  const cache = {};
  const factories = { 1: (module) => { module.exports = {}; } };
  const bridge = loadBridge({ discord: { cache, factories } });
  useClock(bridge);
  const finder = bridge.window.__deckyDiscordStoreFinder;

  // The app boots: every cached module costs 1 ms of page time to look at, so
  // the cache walk uses up its slice of the budget long before it is through.
  for (let id = 10; id < 2010; id++) {
    const exports = {};
    Object.defineProperty(exports, "value", {
      enumerable: true,
      get() {
        bridge.window.__scanOffset += 1;
        return id;
      },
    });
    cache[id] = { exports };
  }
  factories[5000] = (module) => {
    module.exports = { A: makeStore("MediaEngineStore", { isSelfMute() { return false; }, isSelfDeaf() { return false; } }) };
  };

  bridge.window.__scanOffset += 3000;
  const before = bridge.window.__scanOffset;
  assert.ok(finder.find(["MediaEngineStore"]).MediaEngineStore, "found by the first scan after boot");
  const spent = bridge.window.__scanOffset - before;
  assert.ok(spent > 0 && spent < 100, `one scan spent ${spent} ms of page time`);
});

test("an unfinished require.m walk resumes on the next poll and judges each factory once", () => {
  const factories = { 1: (module) => { module.exports = {}; } };
  const bridge = loadBridge({ discord: { cache: {}, factories } });
  useClock(bridge);
  const finder = bridge.window.__deckyDiscordStoreFinder;
  // Reading a factory costs 1 ms of page time, so one scan judges only a slice.
  const addFactory = (id) => {
    const factory = (module) => { module.exports = { value: id }; };
    Object.defineProperty(factories, id, {
      enumerable: true,
      get() {
        bridge.window.__scanOffset += 1;
        return factory;
      },
    });
  };
  for (let id = 2; id <= 200; id++) addFactory(id);

  bridge.window.__scanOffset += 3000;
  finder.find();
  const first = finder.stats().examined;
  assert.ok(first > 1 && first < 200, `first scan judged ${first}`);

  // Well under RESCAN_MS: a walk in progress continues after RESCAN_BUSY_MS.
  bridge.window.__scanOffset += 300;
  finder.find();
  const second = finder.stats().examined;
  assert.ok(second > first, "the walk continued");

  // A chunk arrives mid-walk. Judged ids are not judged again.
  addFactory(201);
  for (let round = 0; round < 100 && finder.stats().examined < 201; round++) {
    bridge.window.__scanOffset += 300;
    finder.find();
  }
  assert.equal(finder.stats().examined, 201);
  bridge.window.__scanOffset += 3000;
  finder.find();
  assert.equal(finder.stats().examined, 201);
  assert.equal(finder.stats().matched, 0);
});

test("mic hooks mask prompt via SharedJSContext WebRTC relay and connect on answer", async () => {
  const events = [];
  let pcInstance;
  const fakeTrack = { kind: "audio", readyState: "live", stop: () => {} };
  const fakeStream = { getAudioTracks: () => [fakeTrack] };
  const sinks = [];

  const window = {
    Audio: function FakeAudio() {
      const sink = { muted: false, srcObject: null, play: () => Promise.resolve(), pause() {} };
      sinks.push(sink);
      return sink;
    },
    location: { hostname: "discord.com", pathname: "/channels/@me" },
    document: { visibilityState: "hidden", addEventListener() {}, querySelector: () => null },
    navigator: {
      permissions: { query: () => Promise.resolve({ state: "prompt", onchange: null }) },
      mediaDevices: {
        getUserMedia: () => Promise.reject(new Error("native should not run when prompt")),
        enumerateDevices: () => Promise.resolve([{ kind: "audioinput", deviceId: "", label: "" }]),
      },
    },
    RTCPeerConnection: function FakePC() {
      pcInstance = {
        remoteDescription: null,
        localDescription: { type: "offer", sdp: "v=0 bridge gathered" },
        iceGatheringState: "gathering",
        addTransceiver() {},
        createOffer: () => Promise.resolve({ type: "offer", sdp: "v=0 bridge" }),
        setLocalDescription: () => Promise.resolve(),
        setRemoteDescription(desc) {
          this.remoteDescription = desc;
          return Promise.resolve();
        },
        close() {},
      };
      return pcInstance;
    },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    __deckyDiscordNotify: (payload) => events.push(JSON.parse(payload)),
  };
  window.window = window;
  window.top = window;
  const context = vm.createContext(window);
  vm.runInContext(BRIDGE_SOURCE, context);

  // permissions.query reports granted while relay is available, and enumerateDevices provides a default mic.
  const perm = await window.navigator.permissions.query({ name: "microphone" });
  assert.equal(perm.state, "granted");
  const devices = await window.navigator.mediaDevices.enumerateDevices();
  assert.equal(devices[0].deviceId, "default");

  // getUserMedia opens the WebRTC relay offer, gathers ICE, and resolves once SharedJSContext supplies the track.
  const gumPromise = window.navigator.mediaDevices.getUserMedia({ audio: true });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(events.length, 0); // waiting for ICE gathering end
  pcInstance.onicecandidate({ candidate: null });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(events[0], {
    type: "state",
    state: { webrtc: { offer: { type: "offer", sdp: "v=0 bridge gathered" } } },
  });

  const answerReply = JSON.parse(
    window.__deckyDiscord.call("micWebrtcAnswer", [{ type: "answer", sdp: "v=0 answer" }]),
  );
  assert.deepEqual(answerReply, { ok: true });
  assert.equal(JSON.parse(window.__deckyDiscord.call("snapshot", [])).diag.micRelay, "answer-received");

  pcInstance.onaddstream({ stream: fakeStream });
  const resolved = await gumPromise;
  assert.equal(resolved, fakeStream);

  const snap = JSON.parse(window.__deckyDiscord.call("snapshot", []));
  assert.equal(snap.diag.micPermission, "prompt");
  assert.match(snap.diag.nativeGum, /^error: Error native should not run/);
  assert.equal(snap.diag.micSource, "webrtc-relay");
  assert.equal(snap.diag.micRelay, "connected");
  assert.equal(snap.diag.sharedJsMic, "granted");
  // The relay stream plays into a muted media element, or Chromium hands WebAudio silence.
  assert.equal(sinks.length, 1);
  assert.equal(sinks[0].srcObject, fakeStream);
  assert.equal(sinks[0].muted, true);

  // Subsequent getUserMedia reuses the live relay stream without a second offer.
  const secondGum = window.navigator.mediaDevices.getUserMedia({ audio: true });
  assert.equal(await secondGum, fakeStream);
  assert.equal(events.length, 1);
});

test("relay contract, tab end: the emitted offer and every accepted answer match the shared fixture", async () => {
  const contract = JSON.parse(readFileSync(new URL("./fixtures/webrtc_contract.json", import.meta.url), "utf8"));
  const events = [];
  let pc;
  const window = {
    location: { hostname: "discord.com", pathname: "/channels/@me" },
    document: { visibilityState: "hidden", addEventListener() {}, querySelector: () => null },
    navigator: {
      permissions: { query: () => Promise.resolve({ state: "prompt", onchange: null }) },
      mediaDevices: { getUserMedia: () => Promise.reject(new Error("blocked")) },
    },
    RTCPeerConnection: function FakePC() {
      pc = {
        remoteDescription: null,
        iceGatheringState: "complete",
        createOffer: () => Promise.resolve({ type: "offer", sdp: "v=0 offer" }),
        setLocalDescription: () => Promise.resolve(),
        setRemoteDescription(desc) {
          this.remoteDescription = desc;
          return Promise.resolve();
        },
        close() {},
      };
      return pc;
    },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    __deckyDiscordNotify: (payload) => events.push(JSON.parse(payload)),
  };
  window.window = window;
  window.top = window;
  vm.runInContext(BRIDGE_SOURCE, vm.createContext(window));
  const call = (method, ...args) => JSON.parse(window.__deckyDiscord.call(method, args));

  assert.equal(call("voice").relay, "idle");
  const [answer] = contract.frontendToTab.valid;
  assert.deepEqual(call("micWebrtcAnswer", answer), { ok: false, error: "no-peer-connection" });
  window.navigator.mediaDevices.getUserMedia({ audio: true }).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 10));

  // Tab -> frontend: the emitted state wraps the fixture's valid webrtc.offer payload.
  const [offerState] = contract.tabToFrontend.valid;
  assert.deepEqual(events[0], { type: "state", state: offerState });
  assert.equal(call("voice").relay, "connecting");
  assert.equal(call("snapshot").diag.micRelay, "offer-sent");
  assert.equal(call("snapshot").diag.sharedJsMic, "unknown");

  // Frontend -> tab: valid answer is accepted and applied to the peer connection.
  assert.deepEqual(call("micWebrtcAnswer", answer), { ok: true });
  assert.equal(call("snapshot").diag.micRelay, "answer-received");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(JSON.parse(JSON.stringify(pc.remoteDescription)), answer);

  pc.onaddstream({ stream: { getAudioTracks: () => [{ kind: "audio", readyState: "live", stop() {} }] } });
  assert.equal(call("voice").relay, "connected");
  assert.equal(call("snapshot").diag.micRelay, "connected");

  // Shapes the bridge itself refuses.
  for (const invalidAnswer of contract.frontendToTab.invalid) {
    assert.deepEqual(call("micWebrtcAnswer", invalidAnswer), { ok: false, error: "invalid-answer" });
  }
});

test("Store.getAll fallback finds all stores from a single cached store", () => {
  const { world, users, makeStore } = fakeBundlerWorld({ stripNames: false });
  class BaseStore {
    static _all = [];
    static getAll() { return BaseStore._all; }
    constructor(impl) {
      Object.assign(this, impl);
      BaseStore._all.push(this);
    }
    addChangeListener() {}
    emitChange() {}
    getName() { return this._name; }
  }
  const user = new BaseStore(makeStore("UserStore", { getCurrentUser: () => world.user, getUser: (id) => users[id] }));
  new BaseStore(makeStore("RelationshipStore", { getFriendIDs: () => ["2"], getNickname: () => null }));
  new BaseStore(makeStore("PresenceStore", { getStatus: () => "online", getActivities: () => [] }));
  new BaseStore(makeStore("MediaEngineStore", { isSelfMute: () => false, isSelfDeaf: () => false }));
  const unrelated = new BaseStore({ _dispatchToken: "tok-other", addChangeListener() {}, getName: () => "OtherStore" });

  // Only an unrelated Flux store is present in require.c.
  const bridge = loadBridge({ discord: { cache: { 1: { exports: { Z: unrelated } } } } });
  const snapshot = bridge.call("snapshot");
  assert.equal(snapshot.loggedIn, true);
  assert.equal(snapshot.user.id, "1");
  assert.deepEqual(snapshot.diag.stores, ["UserStore", "RelationshipStore", "PresenceStore", "MediaEngineStore"]);
  assert.equal(snapshot.diag.discovery, "store.getAll (name)");
  assert.ok(user);
});

test("shared finder resolves every v1 store, including ones only in the Flux registry", () => {
  const V1_STORES = [
    "UserStore",
    "RelationshipStore",
    "PresenceStore",
    "MediaEngineStore",
    "GuildStore",
    "ChannelStore",
    "SelectedGuildStore",
    "GuildChannelStore",
    "SelectedChannelStore",
    "MessageStore",
    "MessageActions",
  ];
  const { makeStore } = fakeBundlerWorld({ stripNames: false });
  class BaseStore {
    static _all = [];
    static getAll() { return BaseStore._all; }
    constructor(impl) {
      Object.assign(this, impl);
      BaseStore._all.push(this);
    }
    addChangeListener() {}
    emitChange() {}
    getName() { return this._name; }
  }

  // Every Flux store lives only in the registry: require.c holds just UserStore
  // and MessageActions, so the factory hooks and cache never saw the rest.
  const registry = {};
  for (const name of V1_STORES.filter((name) => name !== "MessageActions")) {
    registry[name] = new BaseStore(makeStore(name, {}));
  }
  const actions = {
    sendMessage(channelId, message) { throw new Error("tests must not send Discord messages"); },
    editMessage(channelId, messageId) {},
  };
  const discord = {
    cache: {
      1: { exports: { default: registry.UserStore } },
      2: { exports: { MessageActions: actions } },
    },
  };
  const bridge = loadBridge({ discord });
  const finder = bridge.window.__deckyDiscordStoreFinder;
  const found = finder.find(V1_STORES);

  for (const name of V1_STORES) {
    assert.ok(found[name], name);
  }
  for (const name of V1_STORES.filter((name) => name !== "MessageActions")) {
    assert.equal(found[name], registry[name], name);
  }
  assert.equal(found.MessageActions, actions);
  assert.match(finder.discovery().summary, /store\.getAll/);
});

test("store finder re-enumerates the Flux registry on later scans", () => {
  const { makeStore } = fakeBundlerWorld({ stripNames: false });
  class BaseStore {
    static _all = [];
    static getAll() { return BaseStore._all; }
    constructor(impl) {
      Object.assign(this, impl);
      BaseStore._all.push(this);
    }
    addChangeListener() {}
    emitChange() {}
    getName() { return this._name; }
  }
  const user = new BaseStore(makeStore("UserStore", {}));
  const discord = { cache: { 1: { exports: { default: user } } } };
  const bridge = loadBridge({ discord });
  const finder = bridge.window.__deckyDiscordStoreFinder;

  // First scan: the registry holds only UserStore.
  let found = finder.find(["UserStore", "RelationshipStore"]);
  assert.ok(found.UserStore);
  assert.equal(found.RelationshipStore, undefined);

  // Lazy chunks finish later: RelationshipStore registers without any new
  // module reaching require.c or the factory hooks.
  const relationship = new BaseStore(makeStore("RelationshipStore", {}));

  // Advance the page clock past the rescan interval, then look up again.
  vm.runInContext(
    `Date.now = (() => { const real = Date.now.bind(Date); return () => real() + (globalThis.__scanOffset || 0); })();`,
    bridge.window,
  );
  bridge.window.__scanOffset = 5000;

  found = finder.find(["UserStore", "RelationshipStore"]);
  assert.equal(found.RelationshipStore, relationship);
});

test("plain wrapper objects with own-method stores are rejected", () => {
  // Mirrors the reload_tab failure: a re-export wrapper carries store methods
  // as own properties on Object.prototype, not on a Flux store class.
  const wrapper = {
    _dispatchToken: "tok-wrapper",
    _dispatcher: { dispatch() {}, subscribe() {}, register() { return "t"; } },
    addChangeListener() {},
    emitChange() {},
    getName: () => "UserStore",
    getCurrentUser: () => ({ id: "1", username: "me", globalName: "Me" }),
    getUser: () => null,
  };
  const discord = { cache: { 1: { exports: { default: wrapper, Z: { connectStores() {}, Store: function () {} } } } } };
  const bridge = loadBridge({ discord });
  const finder = bridge.window.__deckyDiscordStoreFinder;
  assert.equal(finder.get("UserStore"), null);
  const snapshot = bridge.call("snapshot");
  assert.equal(snapshot.loggedIn, false);
  assert.deepEqual(snapshot.friends, []);
});

test("loggedIn follows getCurrentUser even when other stores are missing", () => {
  const discord = fakeDiscord();
  // require.c holds only the real UserStore module; every other store is absent.
  const cache = { 10: discord.cache[10] };
  const snapshot = loadBridge({ discord: { cache } }).call("snapshot");
  assert.equal(snapshot.ready, true);
  assert.equal(snapshot.loggedIn, true);
  assert.deepEqual(snapshot.user, { id: "1", username: "me", displayName: "Me" });
  assert.deepEqual(snapshot.friends, []);
  assert.deepEqual(snapshot.guilds, { selectedId: null, list: [], total: 0 });
});

test("registry enumeration kicks in when the real Store class arrives on a later scan", () => {
  const { dispatcher, makeStore } = fakeBundlerWorld({ stripNames: false });
  const wrapper = {
    _dispatchToken: "tok-wrapper",
    addChangeListener() {},
    emitChange() {},
    getName: () => "UserStore",
    getCurrentUser: () => ({ id: "9", username: "ghost" }),
    getUser: () => null,
  };
  const cache = { 1: { exports: { default: wrapper } } };
  const discord = { cache };
  const bridge = loadBridge({ discord });
  const finder = bridge.window.__deckyDiscordStoreFinder;

  // First scan: only the wrapper is visible, so nothing resolves.
  assert.equal(finder.get("UserStore"), null);

  // A later lazy chunk delivers the real Flux Store class plus stores that
  // were never seen by the factory hooks.
  class RealStore {
    static _all = [];
    static getAll() { return RealStore._all; }
    constructor(impl) {
      Object.assign(this, impl);
      RealStore._all.push(this);
    }
    addChangeListener() {}
    emitChange() {}
    getName() { return this._name; }
  }
  const user = new RealStore(makeStore("UserStore", {
    _dispatcher: dispatcher,
    getCurrentUser: () => ({ id: "1", username: "me", globalName: "Me" }),
    getUser: () => null,
  }));
  const relationship = new RealStore(makeStore("RelationshipStore", { getFriendIDs: () => ["2"], getNickname: () => null }));
  cache[2] = { exports: { Store: RealStore, connectStores() {} } };

  vm.runInContext(
    `Date.now = (() => { const real = Date.now.bind(Date); return () => real() + (globalThis.__scanOffset || 0); })();`,
    bridge.window,
  );
  bridge.window.__scanOffset = 5000;

  const found = finder.find(["UserStore", "RelationshipStore"]);
  assert.equal(found.UserStore, user);
  assert.equal(found.RelationshipStore, relationship);
});

test("real Discord store shapes resolve: own-method class instances and registry plain objects", () => {
  // Discord ships stores as class instances whose listener/name methods can
  // be own properties rather than prototype methods, extending a Flux Store
  // base that carries the static getAll registry.
  class FluxStoreBase {
    static _all = [];
    static getAll() {
      return FluxStoreBase._all;
    }
    addChangeListener() {}
    emitChange() {}
  }
  class OwnMethodStore extends FluxStoreBase {
    constructor(name, methods) {
      super();
      this._name = name;
      this._dispatchToken = "tok-" + name;
      this.getName = () => name;
      Object.assign(this, methods);
      FluxStoreBase._all.push(this);
    }
  }
  const user = new OwnMethodStore("UserStore", {
    getCurrentUser: () => ({ id: "1", username: "me" }),
    getUser: () => null,
  });
  // A plain-object store reachable only through the Flux registry: it fails
  // the prototype check on its own but is trusted because Store.getAll()
  // returned it.
  const plainRelationship = {
    _dispatchToken: "tok-rel",
    getName: () => "RelationshipStore",
    addChangeListener() {},
    emitChange() {},
    getNickname: () => null,
    getFriendIDs: () => ["2"],
  };
  FluxStoreBase._all.push(plainRelationship);

  const discord = { cache: { 1: { exports: { default: user } } } };
  const bridge = loadBridge({ discord });
  const finder = bridge.window.__deckyDiscordStoreFinder;
  const found = finder.find(["UserStore", "RelationshipStore"]);
  assert.equal(found.UserStore, user);
  assert.equal(found.RelationshipStore, plainRelationship);
});

test("scan stays bounded when stores never appear", () => {
  // Mirrors the reload_tab hang: thousands of cached modules, none of them
  // stores. Every find() must return quickly; the scan resumes on later calls
  // instead of blocking the page in one pass.
  const cache = {};
  for (let i = 0; i < 4000; i++) {
    const exports = {};
    for (let k = 0; k < 40; k++) {
      exports["k" + k] = { id: i * 100 + k, nested: { a: 1, b: "x" } };
    }
    cache[i] = { exports };
  }
  const discord = { cache };
  const bridge = loadBridge({ discord });
  const finder = bridge.window.__deckyDiscordStoreFinder;

  vm.runInContext(
    `Date.now = (() => { const real = Date.now.bind(Date); return () => real() + (globalThis.__scanOffset || 0); })();`,
    bridge.window,
  );

  for (let n = 0; n < 6; n++) {
    bridge.window.__scanOffset = n * 3000;
    const start = Date.now();
    finder.find();
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 500, `scan ${n} took ${elapsed}ms`);
  }
  assert.equal(finder.discovery().summary, "none");
});

test("servers come from the guild store sorted by name, channels from the selected server", () => {
  const discord = fakeDiscord();
  const snapshot = loadBridge({ discord }).call("snapshot");
  assert.deepEqual(snapshot.guilds, {
    selectedId: "100",
    list: [
      { id: "200", name: "Alpha" },
      { id: "100", name: "Zeta Server" },
    ],
    total: 2,
  });
  // Categories and forums are not chat channels; text and voice are kept in order.
  assert.deepEqual(snapshot.channels, {
    guildId: "100",
    list: [
      { id: "301", name: "general", kind: "text" },
      { id: "302", name: "Lounge", kind: "voice" },
      { id: "303", name: "Rules", kind: "text" },
    ],
    total: 3,
  });
});

test("no selected server means no channels; logged out reads no servers at all", () => {
  const discord = fakeDiscord();
  discord.world.selectedGuild = null;
  const snapshot = loadBridge({ discord }).call("snapshot");
  assert.equal(snapshot.guilds.selectedId, null);
  assert.deepEqual(snapshot.channels, { guildId: null, list: [], total: 0 });

  const loggedOut = loadBridge({ discord: fakeDiscord({ loggedIn: false }) }).call("snapshot");
  assert.deepEqual(loggedOut.guilds, { selectedId: null, list: [], total: 0 });
  assert.deepEqual(loggedOut.channels, { guildId: null, list: [], total: 0 });
});

test("openChannel routes the SPA to the server or channel and rejects non-snowflake ids", () => {
  const bridge = loadBridge({ discord: fakeDiscord() });
  assert.deepEqual(bridge.call("openChannel", "100", "301"), { ok: true, error: null, path: "/channels/100/301" });
  assert.equal(bridge.window.location.pathname, "/channels/100/301");
  assert.deepEqual(bridge.call("openChannel", "200", null), { ok: true, error: null, path: "/channels/200" });
  assert.deepEqual(bridge.window.history.pushed, ["/channels/100/301", "/channels/200"]);
  assert.equal(bridge.window.popstates, 2);

  assert.deepEqual(bridge.call("openChannel", "100; alert(1)", "301"), {
    ok: false,
    error: "invalid-guild-id",
    path: null,
  });
  assert.deepEqual(bridge.call("openChannel", "100", "abc"), { ok: false, error: "invalid-channel-id", path: null });
  assert.deepEqual(bridge.call("openChannel", null, null), { ok: false, error: "invalid-guild-id", path: null });
  assert.equal(bridge.window.history.pushed.length, 2);
});

test("opening the current location again does not push a duplicate history entry", () => {
  const bridge = loadBridge({ discord: fakeDiscord(), pathname: "/channels/100/301" });
  assert.equal(bridge.call("openChannel", "100", "301").ok, true);
  assert.deepEqual(bridge.window.history.pushed, []);
});

test("guild store changes push a throttled guilds event", () => {
  const discord = fakeDiscord();
  const bridge = loadBridge({ discord });
  bridge.call("snapshot");
  discord.stores.selectedGuild.emitChange();
  discord.stores.guild.emitChange();
  assert.equal(bridge.events.filter((event) => event.type === "guilds").length, 1);
});

// --- Chat: recent messages (read-only; no Discord message is ever sent here) ---

function fakeChat({ channelId = "900", messages = [] } = {}) {
  const channel = new FakeStore("SelectedChannelStore", null, {
    getChannelId: () => channelId,
    getGuildId: () => null,
  });
  const messageStore = new FakeStore("MessageStore", null, {
    getMessages: (id) => ({ _array: id === channelId ? messages : [] }),
    getMessage: () => null,
  });
  const guild = new FakeStore("GuildStore", null, { getGuilds: () => [], getGuild: (id) => ({ id }) });
  // The send action is replaced by a counter so no test can post anything.
  const sendCalls = [];
  const actions = {
    sendMessage(id, message) {
      sendCalls.push({ id, message });
      return Promise.resolve();
    },
    editMessage(channelId, messageId) {},
  };
  return { channel, guild, messageStore, actions, sendCalls };
}

function withChat(discord, chat) {
  discord.cache[18] = { exports: { default: chat.channel } };
  discord.cache[19] = { exports: { MessageStore: chat.messageStore } };
  discord.cache[21] = { exports: { GuildStore: chat.guild } };
  if (chat.actions) discord.cache[20] = { exports: { MessageActions: chat.actions } };
  return discord;
}

const message = (id, author, content, millis) => ({
  id,
  author,
  content,
  timestamp: { valueOf: () => millis },
});

test("recent messages come from the open channel, oldest first, with display names", () => {
  const chat = fakeChat({
    messages: [
      message("m1", { username: "ada", globalName: null }, "hi", 1000),
      message("m2", { username: "bob", globalName: "Bobby" }, "yo", 2000),
      message("m3", { username: "me", globalName: "Me" }, "ok", 3000),
    ],
  });
  const reply = loadBridge({ discord: withChat(fakeDiscord(), chat) }).call("recentMessages", 2);
  assert.equal(reply.ok, true);
  assert.equal(reply.channelId, "900");
  assert.deepEqual(reply.messages, [
    { id: "m2", author: "Bobby", content: "yo", timestamp: 2000 },
    { id: "m3", author: "Me", content: "ok", timestamp: 3000 },
  ]);
  assert.deepEqual(reply.stores, { channel: true, guild: true, messages: true, actions: true });
  assert.equal(chat.sendCalls.length, 0);
});

test("recent messages with no open channel is an empty success", () => {
  const reply = loadBridge({ discord: withChat(fakeDiscord(), fakeChat({ channelId: null })) }).call("recentMessages", 20);
  assert.equal(reply.ok, true);
  assert.equal(reply.channelId, null);
  assert.deepEqual(reply.messages, []);
});

test("recent messages reports a missing channel store instead of guessing", () => {
  const discord = fakeDiscord();
  delete discord.cache[99].exports.Sc;
  const reply = loadBridge({ discord }).call("recentMessages", 20);
  assert.equal(reply.ok, false);
  assert.equal(reply.error, "channel-store-missing");
  assert.deepEqual(reply.messages, []);
});

test("snapshot exposes the open channel's recent messages next to the friends data", () => {
  const chat = fakeChat({ messages: [message("m1", { username: "ada", globalName: null }, "hi", 1000)] });
  const snapshot = loadBridge({ discord: withChat(fakeDiscord(), chat) }).call("snapshot");
  assert.equal(snapshot.chat.ok, true);
  assert.equal(snapshot.chat.channelId, "900");
  assert.deepEqual(snapshot.chat.messages, [{ id: "m1", author: "ada", content: "hi", timestamp: 1000 }]);
});

test("send rejects blank and oversized text before any message action is reached", async () => {
  const chat = fakeChat();
  const bridge = loadBridge({ discord: withChat(fakeDiscord(), chat) });
  const blank = JSON.parse(await bridge.window.__deckyDiscord.call("sendMessage", ["   "]));
  const huge = JSON.parse(await bridge.window.__deckyDiscord.call("sendMessage", ["x".repeat(2001)]));
  assert.equal(blank.error, "invalid-text");
  assert.equal(huge.error, "invalid-text");
  assert.equal(chat.sendCalls.length, 0);
});

test("send without a message action fails instead of typing into the composer", async () => {
  const chat = fakeChat();
  chat.actions = null;
  const bridge = loadBridge({ discord: withChat(fakeDiscord(), chat) });
  const reply = JSON.parse(await bridge.window.__deckyDiscord.call("sendMessage", ["hi"]));
  assert.deepEqual(reply, { ok: false, error: "message-action-missing" });
});

test("chat stores resolve when require.c is empty: factory modules that define each store's methods", () => {
  // The shared finder judges require.m factories by their source, so each store
  // factory defines the methods it exports. require.c stays empty.
  const { world, users, makeStore } = fakeBundlerWorld({ stripNames: false });
  const factories = {
    400: (module) => {
      module.exports = {
        Z: makeStore("UserStore", {
          getCurrentUser() { return world.user; },
          getUser(id) { return users[id] ?? null; },
        }),
      };
    },
    401: (module) => {
      module.exports = {
        default: makeStore("SelectedChannelStore", {
          getChannelId() { return "900"; },
          getGuildId() { return "800"; },
          getVoiceChannelId() { return null; },
        }),
      };
    },
    402: (module) => {
      module.exports = {
        Z: makeStore("GuildStore", {
          getGuilds() { return []; },
          getGuild(id) { return { id }; },
        }),
      };
    },
    403: (module) => {
      module.exports = {
        Z: makeStore("MessageStore", {
          getMessages() { return { _array: [message("m1", { id: "2", username: "ada", globalName: "Ada" }, "hi", 1000)] }; },
          getMessage() { return null; },
        }),
      };
    },
    404: (module) => {
      module.exports = {
        MessageActions: {
          // Never called here: a test must not post a Discord message.
          sendMessage(channelId, message) { throw new Error("tests must not send Discord messages"); },
          editMessage(channelId, messageId) {},
        },
      };
    },
  };
  const bridge = loadBridge({ discord: { cache: {}, factories } });
  scanUntilFound(bridge, ["UserStore", "SelectedChannelStore", "GuildStore", "MessageStore", "MessageActions"]);

  const snapshot = bridge.call("snapshot");
  assert.equal(snapshot.loggedIn, true);
  assert.deepEqual(snapshot.chat.stores, { channel: true, guild: true, messages: true, actions: true });
  assert.equal(snapshot.chat.channelId, "900");
  assert.deepEqual(snapshot.chat.messages, [{ id: "m1", author: "Ada", content: "hi", timestamp: 1000 }]);
});

// --- open_dm and the lazy MessageActions wrapper guard ----------------------

test("openDm resolves the DM channel via ChannelStore and navigates to it", () => {
  const discord = fakeDiscord();
  const channelStore = new FakeStore("ChannelStore", null, {
    getDMFromUserId: (id) => (id === "2" ? "555" : null),
    getMutableGuildChannelsForGuild: () => [],
  });
  discord.cache[30] = { exports: { Z: channelStore } };
  const bridge = loadBridge({ discord });
  assert.deepEqual(bridge.call("openDm", "2"), { ok: true, error: null, path: "/channels/@me/555" });
  assert.equal(bridge.window.location.pathname, "/channels/@me/555");
  assert.deepEqual(bridge.window.history.pushed, ["/channels/@me/555"]);
  assert.deepEqual(bridge.call("openDm", "3"), { ok: false, error: "dm-channel-missing", path: null });
  assert.deepEqual(bridge.call("openDm", "2; alert(1)"), { ok: false, error: "invalid-user-id", path: null });
  assert.equal(bridge.window.history.pushed.length, 1);
});

test("openDm without a ChannelStore fails with channel-store-missing and navigates nowhere", () => {
  const bridge = loadBridge({ discord: fakeDiscord() });
  assert.deepEqual(bridge.call("openDm", "2"), { ok: false, error: "channel-store-missing", path: null });
  assert.deepEqual(bridge.window.history.pushed ?? [], []);
});

test("a lazy MessageActions wrapper (one-argument forwarding) is not taken as the message action", () => {
  const discord = fakeDiscord();
  // Discord's lazy module wrappers forward by name with one argument: r => e.get(t, r).
  discord.cache[31] = {
    exports: { MessageActions: { sendMessage: (r) => r, editMessage: (r) => r } },
  };
  const bridge = loadBridge({ discord });
  const found = bridge.window.__deckyDiscordStoreFinder.find(["MessageActions"]);
  assert.equal(found.MessageActions, undefined);
});

test("sendMessage calls Discord's action as (channelId, message, undefined, {}) — regression for the nonce error", async () => {
  // A recording fake, not Discord: it records the arguments and writes the
  // message into the fake message store, as the real client does on success.
  const stored = [];
  const chat = fakeChat({ messages: stored });
  const calls = [];
  chat.actions = {
    sendMessage(channelId, message) {
      // Named parameters keep arity 2 (the real check); every argument is read from `arguments`.
      const args = Array.from(arguments);
      // Discord's action reads its options (4th argument) for a nonce and throws
      // "Cannot read properties of undefined (reading 'nonce')" without it, so
      // the fake fails the same way instead of silently accepting 2-arg calls.
      const { nonce } = args[3];
      calls.push(args);
      stored.push({ id: "m9", author: { id: "1", username: "me" }, content: message.content, timestamp: null });
      return Promise.resolve({ ok: true });
    },
    editMessage(channelId, messageId) {},
  };
  const bridge = loadBridge({ discord: withChat(fakeDiscord(), chat) });
  const reply = JSON.parse(await bridge.window.__deckyDiscord.call("sendMessage", ["  hello  "]));
  assert.deepEqual(reply, { ok: true, error: null });
  assert.equal(calls.length, 1);
  const [channelId, message, third, options] = calls[0];
  assert.equal(calls[0].length, 4);
  assert.equal(channelId, "900");
  assert.equal(message.content, "hello");
  assert.equal(third, undefined);
  // The options object comes from the VM realm, so check its shape rather than its prototype.
  assert.equal(typeof options, "object");
  assert.deepEqual(Object.keys(options), []);
});

test("voice channel membership and mute gate relaySuspended in the bridge", () => {
  const discord = fakeDiscord();
  let voiceChannelId = "302";
  const listeners = new Set();
  const proto = {
    getName: () => "SelectedChannelStore",
    addChangeListener: (fn) => listeners.add(fn),
    getChannelId: () => "301",
    getGuildId: () => "100",
    getVoiceChannelId: () => voiceChannelId,
  };
  const selectedChannel = Object.create(proto);
  selectedChannel.emitChange = () => { for (const fn of listeners) fn(); };
  discord.cache[20] = { exports: { SC: selectedChannel } };
  const bridge = loadBridge({ discord });

  const initial = bridge.call("snapshot");
  assert.equal(initial.voice.inVoice, true);
  assert.equal(initial.diag.relaySuspended, false);

  voiceChannelId = null;
  selectedChannel.emitChange();
  const afterLeave = bridge.call("snapshot");
  assert.equal(afterLeave.voice.inVoice, false);
  assert.equal(afterLeave.diag.relaySuspended, true);
  assert.deepEqual(bridge.events.at(-1), { type: "voice", mute: false, deaf: false, inVoice: false });

  voiceChannelId = "302";
  selectedChannel.emitChange();
  const afterJoin = bridge.call("snapshot");
  assert.equal(afterJoin.voice.inVoice, true);
  assert.equal(afterJoin.diag.relaySuspended, false);
  assert.deepEqual(bridge.events.at(-1), { type: "voice", mute: false, deaf: false, inVoice: true });
});

test("unmuting while not in a voice channel flips mute without opening a relay capture stream or timing out", async () => {
  const discord = fakeDiscord();
  discord.world.muted = true;
  let voiceChannelId = null;
  const listeners = new Set();
  const proto = {
    getName: () => "SelectedChannelStore",
    addChangeListener: (fn) => listeners.add(fn),
    getChannelId: () => "301",
    getGuildId: () => "100",
    getVoiceChannelId: () => voiceChannelId,
  };
  const selectedChannel = Object.create(proto);
  selectedChannel.emitChange = () => { for (const fn of listeners) fn(); };
  discord.cache[20] = { exports: { SC: selectedChannel } };

  let pcCreations = 0;
  let pcInstance = null;
  const nativeGumCalls = [];
  const bridge = loadBridge({
    discord,
    setupWindow: (window) => {
      window.setTimeout = setTimeout;
      window.clearTimeout = clearTimeout;
      window.navigator.mediaDevices = {
        getUserMedia: (c) => {
          nativeGumCalls.push(c);
          return Promise.reject(new Error("native mic denied"));
        },
        enumerateDevices: () => Promise.resolve([{ kind: "audioinput", deviceId: "", label: "" }]),
      };
      window.RTCPeerConnection = function FakePC() {
        pcCreations += 1;
        pcInstance = {
          remoteDescription: null,
          localDescription: { type: "offer", sdp: "v=0 bridge gathered" },
          iceGatheringState: "complete",
          addTransceiver() {},
          createOffer: () => Promise.resolve({ type: "offer", sdp: "v=0 bridge" }),
          setLocalDescription: () => Promise.resolve(),
          setRemoteDescription(desc) {
            this.remoteDescription = desc;
            return Promise.resolve();
          },
          close() {},
        };
        return pcInstance;
      };
    },
  });

  // Initial snapshot: muted and NOT in voice -> relaySuspended = true.
  await new Promise((resolve) => setTimeout(resolve, 0));
  const snap0 = bridge.call("snapshot");
  assert.equal(snap0.voice.mute, true);
  assert.equal(snap0.voice.inVoice, false);
  assert.equal(snap0.diag.relaySuspended, true);
  const nativeCallsBefore = nativeGumCalls.length;

  // When Discord unmutes outside a voice channel, it probes getUserMedia:
  // it must receive a live placeholder stream without starting a relay offer or timing out.
  let probeStreamPromise;
  const origDispatch = discord.stores.media._dispatcher.dispatch.bind(discord.stores.media._dispatcher);
  discord.stores.media._dispatcher.dispatch = (action) => {
    origDispatch(action);
    if (action.type === "AUDIO_TOGGLE_SELF_MUTE") {
      probeStreamPromise = bridge.window.navigator.mediaDevices.getUserMedia({ audio: true });
    }
  };

  const toggleReply = bridge.call("toggleMute");
  assert.deepEqual(toggleReply, { ok: true, method: "flux", before: true, mute: false });

  const probeStream = await probeStreamPromise;
  assert.equal(probeStream.getAudioTracks().length, 1);
  assert.equal(probeStream.getAudioTracks()[0].readyState, "live");
  assert.equal(nativeGumCalls.length, nativeCallsBefore);
  assert.equal(pcCreations, 0);
  assert.equal(bridge.events.some((e) => e.type === "state" && e.state && e.state.webrtc), false);

  const voiceState = bridge.call("voice");
  assert.equal(voiceState.mute, false);
  assert.equal(voiceState.inVoice, false);
  assert.equal(voiceState.relay, "idle");

  const snapAfterUnmute = bridge.call("snapshot");
  assert.equal(snapAfterUnmute.diag.relaySuspended, true);
  assert.equal(snapAfterUnmute.diag.micRelay, "idle");
  assert.notEqual(snapAfterUnmute.diag.micSource, "blocked");
  assert.deepEqual(snapAfterUnmute.diag.errors, []);

  // Now join a voice channel while already unmuted: silent placeholder ends,
  // relaySuspended clears, and requestMicRelay opens the real relay offer.
  voiceChannelId = "302";
  selectedChannel.emitChange();
  assert.equal(probeStream.getAudioTracks()[0].readyState, "ended");

  const solicit = bridge.call("requestMicRelay");
  assert.equal(solicit.ok, true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(pcCreations, 1);
  const offerEvent = bridge.events.find((e) => e.type === "state" && e.state && e.state.webrtc && e.state.webrtc.offer);
  assert.ok(offerEvent, "joining voice after out-of-voice unmute emits a webrtc.offer");

  const ans = bridge.call("micWebrtcAnswer", { type: "answer", sdp: "v=0 answer" });
  assert.equal(ans.ok, true);
  pcInstance.onaddstream({ stream: { getAudioTracks: () => [{ kind: "audio", readyState: "live", stop: () => {} }] } });
  const snapInVoice = bridge.call("snapshot");
  assert.equal(snapInVoice.diag.relaySuspended, false);
  assert.equal(snapInVoice.diag.micRelay, "connected");
  assert.equal(snapInVoice.diag.micSource, "webrtc-relay");

  // Discord still holds the silent probe stream: it is told to re-acquire its
  // input (device away and back), so it reads the new relay stream.
  const inputSwitches = () =>
    discord.world.dispatched.filter((a) => a.type === "AUDIO_SET_INPUT_DEVICE").map((a) => a.id);
  assert.deepEqual(inputSwitches(), ["mic2"]);
  assert.equal(snapInVoice.diag.reacquires, 1);
  await new Promise((resolve) => setTimeout(resolve, 1600));
  assert.deepEqual(inputSwitches(), ["mic2", "default"]);
});

test("the voice channel and its members come from the voice-state store, sorted, with mute and deafen flags", () => {
  const discord = fakeDiscord();
  discord.world.voiceChannelId = "302";
  discord.world.voiceStates = {
    302: {
      2: { userId: "2", mute: false, deaf: false, selfMute: true, selfDeaf: false },
      3: { userId: "3", mute: true, deaf: false, selfMute: true, selfDeaf: true },
    },
  };
  const snapshot = loadBridge({ discord }).call("snapshot");
  assert.deepEqual(snapshot.voiceChannel, {
    id: "302",
    name: "Lounge",
    guildId: "100",
    members: [
      { id: "3", name: "ada", mute: true, deaf: false, selfMute: true, selfDeaf: true },
      { id: "2", name: "Zed", mute: false, deaf: false, selfMute: true, selfDeaf: false },
    ],
  });
});

test("not in a voice channel, or logged out, reads an empty voice channel", () => {
  const empty = { id: null, name: null, guildId: null, members: [] };
  assert.deepEqual(loadBridge({ discord: fakeDiscord() }).call("snapshot").voiceChannel, empty);
  const loggedOut = loadBridge({ discord: fakeDiscord({ loggedIn: false }) });
  assert.deepEqual(loggedOut.call("snapshot").voiceChannel, empty);
});

test("selectVoiceChannel dispatches Discord's VOICE_CHANNEL_SELECT to join, and with no ids to leave", () => {
  const discord = fakeDiscord();
  const bridge = loadBridge({ discord });
  assert.deepEqual(bridge.call("selectVoiceChannel", "100", "302"), {
    ok: true,
    error: null,
    action: "VOICE_CHANNEL_SELECT",
  });
  // Actions are built inside the page's realm; copy them out before comparing.
  const lastAction = () => JSON.parse(JSON.stringify(discord.world.dispatched.at(-1)));
  assert.deepEqual(lastAction(), { type: "VOICE_CHANNEL_SELECT", guildId: "100", channelId: "302" });
  assert.equal(bridge.call("voiceChannel").id, "302");

  assert.equal(bridge.call("selectVoiceChannel", null, null).ok, true);
  assert.deepEqual(lastAction(), { type: "VOICE_CHANNEL_SELECT", guildId: null, channelId: null });
  assert.equal(bridge.call("voiceChannel").id, null);
});

test("selectVoiceChannel refuses text channels, unknown channels and malformed ids without dispatching", () => {
  const discord = fakeDiscord();
  const bridge = loadBridge({ discord });
  assert.equal(bridge.call("selectVoiceChannel", "100", "301").error, "not-a-voice-channel");
  assert.equal(bridge.call("selectVoiceChannel", "100", "999").error, "unknown-channel");
  assert.equal(bridge.call("selectVoiceChannel", "100", "abc").error, "invalid-voice-target");
  assert.equal(bridge.call("selectVoiceChannel", "x", "302").error, "invalid-voice-target");
  assert.deepEqual(bridge.call("checkVoiceTarget", "100", "302"), { ok: true, error: null });
  assert.deepEqual(bridge.call("checkVoiceTarget", "100", "301"), { ok: false, error: "not-a-voice-channel" });
  assert.deepEqual(discord.world.dispatched, []);
});

test("a dispatch Discord ignores is visible on read-back: the channel does not change", () => {
  const discord = fakeDiscord();
  discord.world.acceptVoiceSelect = false;
  const bridge = loadBridge({ discord });
  assert.equal(bridge.call("selectVoiceChannel", "100", "302").ok, true);
  assert.equal(bridge.call("voiceChannel").id, null);
});

test("voice-state and selected-channel changes push one throttled voiceChannel event", () => {
  const discord = fakeDiscord();
  const bridge = loadBridge({ discord });
  bridge.call("snapshot");
  discord.stores.selectedChannel.emitChange();
  discord.stores.voiceState.emitChange();
  assert.equal(bridge.events.filter((event) => event.type === "voiceChannel").length, 1);
});

test("the last join or leave verdict is kept in the diagnostics", () => {
  const bridge = loadBridge({ discord: fakeDiscord() });
  assert.equal(bridge.call("snapshot").diag.lastVoiceAction, null);
  bridge.call("recordVoiceAction", { ok: false, action: "join", channelId: "302", error: "readback-mismatch" });
  assert.deepEqual(bridge.call("snapshot").diag.lastVoiceAction, {
    ok: false,
    action: "join",
    channelId: "302",
    error: "readback-mismatch",
  });
});

test("reading voice members leaves the store finder's stores and counts in place", () => {
  const discord = fakeDiscord();
  discord.world.voiceChannelId = "302";
  discord.world.voiceStates = { 302: { 2: { userId: "2", mute: false, deaf: false, selfMute: false, selfDeaf: false } } };
  const bridge = loadBridge({ discord });
  const before = bridge.call("snapshot").diag.modules;
  bridge.call("voiceChannel");
  bridge.call("voiceChannel");
  const after = bridge.call("snapshot").diag.modules;
  assert.deepEqual(after.captured, before.captured);
  assert.ok(bridge.window.__deckyDiscordStoreFinder.all().VoiceStateStore);
  assert.equal(bridge.call("voiceChannel").members.length, 1);
});

test("deafen dispatches Discord's action, reads back, and shows up in diag", () => {
  const discord = fakeDiscord();
  const bridge = loadBridge({ discord });
  const result = bridge.call("toggleDeafen");
  assert.equal(result.ok, true);
  assert.equal(result.matched, true);
  assert.equal(result.method, "flux");
  assert.equal(result.before, false);
  assert.equal(result.value, true);
  assert.deepEqual(JSON.parse(JSON.stringify(discord.world.dispatched)), [
    { type: "AUDIO_TOGGLE_SELF_DEAF", context: "default", syncRemote: true },
  ]);
  const diag = bridge.call("snapshot").diag.audio;
  assert.equal(diag.deaf, true);
  assert.equal(diag.lastAction.action, "deafen");
  assert.equal(diag.lastAction.ok, true);
  assert.equal(diag.lastAction.value, true);
  assert.equal(bridge.call("voice").deaf, true);
  assert.equal(bridge.call("toggleDeafen").value, false);
});

test("deafen falls back to the user panel switch when stores are unavailable", () => {
  const state = { noiseSuppression: true, muted: false, deafened: false };
  const bridge = loadBridge({ switches: muteSwitches(state) });
  const result = bridge.call("toggleDeafen");
  assert.equal(result.ok, true);
  assert.equal(result.method, "dom");
  assert.equal(result.value, true);
  assert.equal(state.deafened, true);
});

test("deafen without any voice state fails instead of pretending", () => {
  const bridge = loadBridge({});
  const result = bridge.call("toggleDeafen");
  assert.equal(result.ok, false);
  assert.equal(result.error, "no-voice-state");
  assert.equal(bridge.call("snapshot").diag.audio.lastAction.error, "no-voice-state");
});

test("output volume is set and read back, and out-of-range values are refused", () => {
  const discord = fakeDiscord();
  const bridge = loadBridge({ discord });
  assert.equal(bridge.call("snapshot").diag.audio.outputVolume, 100);
  const result = bridge.call("setOutputVolume", 150);
  assert.deepEqual(
    { ok: result.ok, matched: result.matched, value: result.value, error: result.error },
    { ok: true, matched: true, value: 150, error: null },
  );
  assert.equal(discord.world.outputVolume, 150);
  assert.equal(bridge.call("snapshot").diag.audio.outputVolume, 150);
  assert.equal(bridge.call("setOutputVolume", 250).error, "invalid-volume");
  assert.equal(bridge.call("setOutputVolume", "150").error, "invalid-volume");
  assert.equal(discord.world.outputVolume, 150);
});

test("output device is set from the device list and unknown ids are refused", () => {
  const discord = fakeDiscord();
  const bridge = loadBridge({ discord });
  assert.deepEqual(
    bridge.call("snapshot").diag.audio.outputDevices,
    [
      { id: "dev-a", name: "Speakers" },
      { id: "dev-b", name: "Headset" },
    ],
  );
  const result = bridge.call("setOutputDevice", "dev-b");
  assert.equal(result.ok, true);
  assert.equal(result.value, "dev-b");
  assert.equal(result.detail, "listed=true,devices=2");
  assert.equal(bridge.call("snapshot").diag.audio.outputDeviceId, "dev-b");
  assert.equal(bridge.call("setOutputDevice", "dev-z").error, "unknown-device");
  assert.equal(bridge.call("setOutputDevice", "").error, "invalid-device");
  assert.equal(discord.world.outputDeviceId, "dev-b");
});

test("per-user volume is set and read back for one user only", () => {
  const discord = fakeDiscord();
  const bridge = loadBridge({ discord });
  const result = bridge.call("setUserVolume", "2", 50);
  assert.equal(result.ok, true);
  assert.equal(result.matched, true);
  assert.equal(result.value, 50);
  assert.equal(discord.world.localVolumes["2"], 50);
  assert.equal(discord.world.localVolumes["3"], undefined);
  assert.deepEqual(bridge.call("readAudio", "userVolume", "2", 50), { ok: true, value: 50, matched: true });
  assert.equal(bridge.call("setUserVolume", 2, 80).value, 80, "numeric ids are accepted");
  assert.equal(bridge.call("setUserVolume", "abc", 50).error, "invalid-user");
  assert.equal(bridge.call("setUserVolume", "2", -1).error, "invalid-volume");
});

test("audio diag records a pending outcome and the backend can overwrite it", () => {
  const bridge = loadBridge({ discord: fakeDiscord() });
  const saved = bridge.call("recordAudio", {
    action: "outputVolume",
    ok: false,
    method: "flux",
    requested: 120,
    before: 100,
    value: 100,
    error: "readback-mismatch",
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.recorded.ok, false);
  assert.equal(saved.recorded.error, "readback-mismatch");
  assert.equal(bridge.call("snapshot").diag.audio.lastAction.value, 100);
});

test("voice processing settings are read from the store and set through Discord's action", () => {
  const discord = fakeDiscord();
  const bridge = loadBridge({ discord });
  assert.deepEqual(bridge.call("snapshot").diag.audio.voice, {
    noiseSuppression: true,
    echoCancellation: true,
    autoSensitivity: true,
    sensitivity: -60,
  });

  const off = bridge.call("setVoiceSetting", "noiseSuppression", false);
  assert.deepEqual(
    { ok: off.ok, matched: off.matched, value: off.value, error: off.error },
    { ok: true, matched: true, value: false, error: null },
  );
  assert.equal(discord.world.noiseSuppression, false);

  assert.equal(bridge.call("setVoiceSetting", "echoCancellation", false).matched, true);
  assert.equal(discord.world.echoCancellation, false);

  assert.equal(bridge.call("setVoiceSetting", "autoSensitivity", false).matched, true);
  const manual = bridge.call("setVoiceSetting", "sensitivity", -35);
  assert.equal(manual.matched, true);
  // One AUDIO_SET_MODE per change, carrying the rest of the options untouched.
  assert.deepEqual({ ...discord.world.modeOptions }, { threshold: -35, autoThreshold: false, vadLeading: 5 });
  assert.equal(discord.world.mode, "VOICE_ACTIVITY");

  const voice = bridge.call("snapshot").diag.audio.voice;
  assert.deepEqual(voice, { noiseSuppression: false, echoCancellation: false, autoSensitivity: false, sensitivity: -35 });
});

test("voice settings refuse unknown keys and out-of-range or mistyped values", () => {
  const discord = fakeDiscord();
  const bridge = loadBridge({ discord });
  assert.equal(bridge.call("setVoiceSetting", "agc", true).error, "unknown-setting");
  assert.equal(bridge.call("setVoiceSetting", "noiseSuppression", "yes").error, "invalid-value");
  assert.equal(bridge.call("setVoiceSetting", "sensitivity", 5).error, "invalid-value");
  assert.equal(bridge.call("setVoiceSetting", "sensitivity", -101).error, "invalid-value");
  assert.equal(bridge.call("setVoiceSetting", "sensitivity", "-40").error, "invalid-value");
  assert.equal(discord.world.modeOptions.threshold, -60);
  assert.equal(discord.world.noiseSuppression, true);
  assert.equal(discord.world.dispatched.length, 0);
});

test("voice settings report a pending outcome when the store does not show the change", () => {
  const discord = fakeDiscord();
  const bridge = loadBridge({ discord });
  discord.stores.media.getNoiseSuppression = () => true;
  const result = bridge.call("setVoiceSetting", "noiseSuppression", false);
  assert.equal(result.ok, true);
  assert.equal(result.matched, false);
  assert.equal(result.error, "pending");
});

test("Discord's browser notifications are forwarded; permission reads granted", () => {
  const bridge = loadBridge({ discord: fakeDiscord() });
  assert.equal(bridge.window.Notification.permission, "granted");
  const n = new bridge.window.Notification("Zed", { body: "hi there" });
  n.close();
  assert.deepEqual(bridge.events, [{ type: "notification", title: "Zed", body: "hi there" }]);
});

test("a call ringing this user is pushed once, answered by joining, and ends on decline", () => {
  const discord = fakeDiscord();
  const bridge = loadBridge({ discord });
  bridge.call("snapshot"); // finds the stores and subscribes
  const ring = { type: "CALL_CREATE", channelId: "900", ongoingRings: { 1: {} }, messageId: "m" }; // Discord's real shape
  discord.dispatcher.dispatch(ring);
  discord.dispatcher.dispatch({ ...ring, type: "CALL_UPDATE" });
  discord.dispatcher.dispatch({ type: "CALL_UPDATE", channelId: "901", ringing: ["7"] }); // someone else
  const calls = () => bridge.events.filter((e) => e.type === "call");
  assert.deepEqual(calls(), [{ type: "call", ringing: true, channelId: "900", caller: "Zed" }]);

  assert.deepEqual(bridge.call("answerCall", "900"), { ok: true, error: null });
  assert.deepEqual({ ...discord.world.dispatched.at(-1) }, { type: "VOICE_CHANNEL_SELECT", guildId: null, channelId: "900" });
  assert.equal(bridge.call("answerCall", "x").ok, false);

  assert.deepEqual(bridge.call("declineCall", "900"), { ok: true, error: null });
  assert.deepEqual(Object.keys(discord.world.dispatched.at(-1).ongoingRings), []); // ring stopped locally
  assert.deepEqual(calls().at(-1), { type: "call", ringing: false, channelId: "900" });
  assert.equal(calls().length, 2);
});

test("navKey moves focus by geometry, clicks on Enter, and sends Discord keybinds", () => {
  const bridge = loadBridge({ discord: fakeDiscord() });
  const w = bridge.window;
  const clicks = [];
  const mk = (id, left, top) => {
    const el = {
      id, disabled: false, classList: new Set(), dispatched: [],
      getBoundingClientRect: () => ({ left, top, width: 40, height: 20, right: left + 40, bottom: top + 20 }),
      closest: () => null, contains: (o) => o === el, focus() { w.document.activeElement = el; },
      click() { clicks.push(id); }, dispatchEvent(e) { el.dispatched.push([e.type, e.key, e.ctrlKey]); return true; },
    };
    el.classList.remove = el.classList.delete;
    return el;
  };
  const a = mk("a", 0, 0), b = mk("b", 0, 100), c = mk("c", 200, 0);
  Object.assign(w, { innerWidth: 1280, innerHeight: 800, KeyboardEvent: class { constructor(type, o) { Object.assign(this, o, { type }); } } });
  Object.assign(w.document, {
    activeElement: null, body: mk("body", 0, 0), head: { appendChild() {} },
    querySelectorAll: () => [a, b, c],
    querySelector: () => null,
    getElementById: () => ({}),
  });
  assert.equal(bridge.call("navKey", "ArrowDown").ok, true);
  assert.equal(w.document.activeElement, a); // nothing focused yet: first target
  bridge.call("navKey", "ArrowDown");
  assert.equal(w.document.activeElement, b);
  bridge.call("navKey", "ArrowUp");
  bridge.call("navKey", "ArrowRight");
  assert.equal(w.document.activeElement, c);
  bridge.call("navKey", "Enter");
  assert.deepEqual(clicks, ["c"]);
  bridge.call("navKey", "Ctrl+K");
  assert.deepEqual(c.dispatched.map((x) => x.join()), ["keydown,k,true", "keyup,k,true"]);
  assert.equal(bridge.call("navKey", "Alt+F4").error, "unknown-key");
});

test("desktop notifications are turned on once per device, then Discord's setting stands", () => {
  const discord = fakeDiscord();
  let desktopType = "NEVER";
  const settings = new FakeStore("NotificationSettingsStore", discord.dispatcher, { getDesktopType: () => desktopType });
  const stored = new Map();
  const storage = { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v) };
  FakeStore.getAll = () => [settings];
  try {
    const run = () => {
      const bridge = loadBridge({ discord, setupWindow: (w) => { w.localStorage = storage; } });
      bridge.call("snapshot");
    };
    run();
    assert.equal(discord.world.dispatched.filter((a) => a.type === "NOTIFICATIONS_SET_DESKTOP_TYPE").length, 1);
    assert.equal(stored.get("decky-discord:notifications-enabled"), "1");
    desktopType = "NEVER"; // the user turned them off again
    run();
    assert.equal(discord.world.dispatched.filter((a) => a.type === "NOTIFICATIONS_SET_DESKTOP_TYPE").length, 1);
  } finally {
    delete FakeStore.getAll;
  }
});

test("navKey stays in its column on a Discord-like layout", () => {
  const bridge = loadBridge({ discord: fakeDiscord() });
  const w = bridge.window;
  const mk = (id, left, top, width, height) => {
    const el = {
      id, disabled: false, classList: new Set(), tagName: "DIV",
      getBoundingClientRect: () => ({ left, top, width, height, right: left + width, bottom: top + height }),
      getAttribute: (k) => (k === "aria-label" ? id : null), setAttribute() {},
      closest: () => null, contains: (o) => o === el, focus() { w.document.activeElement = el; },
      click() {}, dispatchEvent() { return true; }, scrollIntoView() {},
    };
    el.classList.remove = el.classList.delete;
    return el;
  };
  // Measured on a GPD Win 4: guild column, DM rows, header icons, user panel.
  const els = [
    mk("inbox", 956, 4, 24, 24), mk("help", 992, 4, 24, 24),
    mk("home", 16, 32, 40, 40), mk("guild1", 16, 80, 40, 40), mk("guild2", 16, 137, 40, 40),
    mk("find", 81, 41, 286, 31), mk("dm1", 81, 91, 287, 38), mk("dm2", 81, 130, 287, 38), mk("dm3", 81, 170, 287, 38),
    mk("settings", 322, 487, 32, 32), mk("addFriend", 420, 41, 80, 24),
  ];
  Object.assign(w, { innerWidth: 1028, innerHeight: 539 });
  Object.assign(w.document, {
    activeElement: null, body: mk("body", 0, 0, 1, 1), head: { appendChild() {} },
    querySelectorAll: () => els, querySelector: () => null, getElementById: () => ({}),
  });
  const go = (key) => bridge.call("navKey", key).focused;
  els[6].focus(); // dm1
  assert.equal(go("ArrowDown"), "dm2");
  assert.equal(go("ArrowDown"), "dm3");
  assert.equal(go("ArrowUp"), "dm2");
  assert.equal(go("ArrowLeft"), "guild2"); // nearest in that row band
  assert.equal(go("ArrowUp"), "guild1");
  assert.equal(go("ArrowRight"), "dm1");
  assert.equal(go("ArrowUp"), "find");
  assert.equal(go("ArrowRight"), "addFriend");
});
