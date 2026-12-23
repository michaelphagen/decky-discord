// Shared Discord store finder injected before feature bridges. Each document
// captures the app's webpack require function with a probe chunk, then
// resolves stores from require.c (modules that already ran) and require.m
// (factories that define a wanted store are run through require). It exposes
// a name/shape lookup that every feature can share.
(() => {
  "use strict";

  const GLOBAL = "__deckyDiscordStoreFinder";
  const CHUNK_GLOBAL = "webpackChunkdiscord_app";
  const RESCAN_MS = 2000;
  // While a walk over require.c or require.m is still unfinished the next
  // scan may follow sooner, so resolving stores does not take many polls.
  const RESCAN_BUSY_MS = 250;
  // One scan blocks the page for at most the sum of these slices. Each phase
  // has its own, so a large module cache cannot starve the require.m walk.
  const CACHE_BUDGET_MS = 15;
  const MAP_BUDGET_MS = 30;
  const REGISTRY_BUDGET_MS = 5;
  const MATCHED_IDS_KEPT = 8;

  const STORE_NAMES = [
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
    "MessageActions",
  ];

  const has = (candidate, method) => candidate && typeof candidate[method] === "function";

  const MATCHERS = [
    {
      name: "UserStore",
      names: ["UserStore"],
      test: (candidate) => has(candidate, "getCurrentUser") && has(candidate, "getUser"),
    },
    {
      name: "RelationshipStore",
      names: ["RelationshipStore"],
      test: (candidate) =>
        has(candidate, "getNickname") &&
        (has(candidate, "getFriendIDs") ||
          has(candidate, "getMutableRelationships") ||
          has(candidate, "getRelationships")),
    },
    {
      name: "PresenceStore",
      names: ["PresenceStore"],
      test: (candidate) =>
        has(candidate, "getStatus") &&
        (has(candidate, "getActivities") ||
          has(candidate, "getPrimaryActivity") ||
          has(candidate, "isMobileOnline") ||
          has(candidate, "getClientStatus")),
    },
    {
      name: "MediaEngineStore",
      names: ["MediaEngineStore"],
      test: (candidate) => has(candidate, "isSelfMute") && has(candidate, "isSelfDeaf"),
    },
    {
      name: "SelectedChannelStore",
      names: ["SelectedChannelStore"],
      // Not getChannelId + getGuildId: that pair is RTCConnectionStore.
      test: (candidate) =>
        has(candidate, "getChannelId") &&
        (has(candidate, "getVoiceChannelId") || has(candidate, "getLastSelectedChannelId")),
    },
    {
      name: "VoiceStateStore",
      names: ["VoiceStateStore"],
      // Per-channel voice states; the members of a voice channel live here.
      test: (candidate) => has(candidate, "getVoiceStatesForChannel") && has(candidate, "getVoiceStateForUser"),
    },
    {
      name: "SelectedGuildStore",
      names: ["SelectedGuildStore"],
      // Many stores have a getGuildId; only this one tracks the last selection.
      test: (candidate) => has(candidate, "getGuildId") && has(candidate, "getLastSelectedGuildId"),
    },
    {
      name: "GuildStore",
      names: ["GuildStore"],
      test: (candidate) => has(candidate, "getGuilds") && has(candidate, "getGuild"),
    },
    {
      name: "GuildChannelStore",
      names: ["GuildChannelStore"],
      test: (candidate) => has(candidate, "getChannels") && !has(candidate, "getMutableGuildChannelsForGuild"),
    },
    {
      name: "ChannelStore",
      names: ["ChannelStore"],
      test: (candidate) =>
        has(candidate, "getMutableGuildChannelsForGuild") ||
        (has(candidate, "getChannel") && has(candidate, "getChannels")),
    },
    {
      name: "MessageStore",
      names: ["MessageStore"],
      test: (candidate) => has(candidate, "getMessages") && has(candidate, "getMessage"),
    },
    {
      name: "MessageActions",
      names: ["MessageActions", "MessageActionStore"],
      flux: false,
      // Discord's action creators take (channelId, message, ...). Lazy module
      // wrappers expose the same names as one-arg forwarding getters
      // (r => e.get(t, r)), so arity is what tells them apart.
      test: (candidate) =>
        has(candidate, "sendMessage") &&
        has(candidate, "editMessage") &&
        candidate.sendMessage.length >= 2 &&
        candidate.editMessage.length >= 2,
    },
  ];

  if (window.top !== window || window[GLOBAL]) return;
  if (!/(^|\.)discord\.com$/.test(location.hostname)) return;

  // getAll fn -> (thisArg -> { pathName, lastCall, list, index }). Registry
  // snapshots are cached and consumed a slice per scan, so a huge registry
  // can never monopolize the page; accessors re-run at most once per
  // RESCAN_MS and only already-seen entries are skipped on refresh.
  const getAllCalls = new WeakMap();
  const seenRegistryItems = new WeakSet();

  const installChunks = (() => {
    try {
      const chunks = chunkGlobal();
      return Array.isArray(chunks) ? chunks.length : -1;
    } catch (error) {
      return -1;
    }
  })();

  const state = {
    require: null,
    // { chunks, push, require }: the require is trusted only while these still hold.
    capture: null,
    dispatcher: null,
    stores: {},
    storeMatchKind: {},
    discoveryPaths: [],
    // How many runtimes answered the last probe (Discord's page has several).
    runtimes: 0,
    executed: 0,
    failed: 0,
    mapKeyCount: -1,
    mapCursor: 0,
    mapHints: new Map(),
    mapExecuted: new Set(),
    // Store name -> ids of factories that carry its displayName / its shape.
    mapNamed: new Map(),
    mapShaped: new Map(),
    examined: 0,
    matched: 0,
    matchedIds: [],
    // The first full walk over require.c is still unfinished.
    cacheBusy: false,
    cacheWalked: 0,
    lastScan: 0,
    scanDeadline: 0,
    installedChunks: installChunks,
    cacheKeys: null,
    cacheKeyCount: -1,
    cacheCursor: 0,
    reEnumOffset: 0,
    // getAll fn -> (thisArg -> pathName) for every registry accessor seen.
    registries: new Map(),
  };

  function scanExpired() {
    return Date.now() > state.scanDeadline;
  }

  function noteError(where, error) {
    // The finder is shared, so keep errors out of Discord's own modules.
  }

  // --- Webpack access ---------------------------------------------------------

  // The bundler runtime is reached through its own chunk callback. A probe
  // chunk whose callback receives __webpack_require__ is pushed into the chunk
  // global, and the runtime hands its require function over. Nothing is
  // wrapped: require.m keeps every original factory (so its source stays
  // readable for matching) and require.c keeps every module that ran.
  //
  // Discord's page runs several runtimes on the one chunk global: small helper
  // bundles (libdiscore-wasm-fetch, fast-connect, sentry) install theirs
  // first, the app bundle installs its own last, and each wraps the previous
  // push. A pushed chunk therefore reaches every runtime, newest first, and
  // each one calls the probe with its own require. Chunk modules are copied
  // into every runtime's require.m, but the app bundle's inline modules, where
  // all the stores are defined, exist only in the app runtime. That makes the
  // app runtime the one with the most factories.

  function chunkGlobal() {
    if (Array.isArray(window[CHUNK_GLOBAL])) return window[CHUNK_GLOBAL];
    for (const key of Object.keys(window)) {
      if (key.startsWith("webpackChunk") && Array.isArray(window[key])) return window[key];
    }
    return null;
  }

  // The runtime replaces the array's push with its own callback, which leaves
  // an own property behind. Before that, a probe chunk would sit unread.
  function isRuntimeReady(chunks) {
    return !!chunks && Object.prototype.hasOwnProperty.call(chunks, "push");
  }

  function usableRequire(candidate) {
    if (!candidate || (typeof candidate !== "function" && typeof candidate !== "object")) return false;
    try {
      if (candidate.m !== undefined) return typeof candidate.m === "object" && countKeys(candidate.m) > 0;
      return !!candidate.c && typeof candidate.c === "object";
    } catch (error) {
      return false;
    }
  }

  function resetModuleState() {
    state.mapKeyCount = -1;
    state.mapCursor = 0;
    state.mapHints = new Map();
    state.mapExecuted = new Set();
    state.mapNamed = new Map();
    state.mapShaped = new Map();
    state.examined = 0;
    state.matched = 0;
    state.matchedIds = [];
    state.cacheKeys = null;
    state.cacheKeyCount = -1;
    state.cacheCursor = 0;
    state.cacheBusy = false;
    state.cacheWalked = 0;
  }

  // Picks the app runtime out of every require the probe was handed: the one
  // with the most factories, then the most executed modules. On a full tie the
  // first one offered wins, which is the runtime installed last.
  function pickRuntime(offered) {
    let best = null;
    let bestFactories = -1;
    let bestCached = -1;
    let usable = 0;
    const seen = new Set();
    for (const candidate of offered) {
      if (seen.has(candidate) || !usableRequire(candidate)) continue;
      seen.add(candidate);
      usable += 1;
      const factories = countKeys(candidate.m);
      const cached = countKeys(candidate.c);
      if (factories > bestFactories || (factories === bestFactories && cached > bestCached)) {
        best = candidate;
        bestFactories = factories;
        bestCached = cached;
      }
    }
    state.runtimes = usable;
    return best;
  }

  // Called before every read. The held require is reused only while the chunk
  // global is still the same array, its push is still the newest runtime's
  // callback, and require.m is still populated. Otherwise a new probe runs;
  // that is also how a runtime installed after the last probe gets noticed.
  function captureRequire() {
    const chunks = chunkGlobal();
    const held = state.capture;
    if (held && held.chunks === chunks && chunks && chunks.push === held.push && usableRequire(held.require)) {
      return held.require;
    }
    state.capture = null;
    state.require = null;
    if (!isRuntimeReady(chunks)) return null;

    const offered = [];
    const probe = [[Symbol("decky-discord")], {}, (require) => { offered.push(require); }];
    try {
      chunks.push(probe);
      // Remove only our own entry, never a real chunk.
      if (chunks[chunks.length - 1] === probe) chunks.pop();
    } catch (error) {
      // try again on the next call
    }
    const found = pickRuntime(offered);
    if (!found) return null;
    state.require = found;
    state.capture = { chunks, push: chunks.push, require: found };
    // A helper runtime installing later changes push but not the app runtime;
    // what was learned about its modules still holds then.
    if (!held || held.require !== found) resetModuleState();
    return found;
  }

  // --- Store identification ---------------------------------------------------

  function hasProtoMethod(candidate, method) {
    let proto = Object.getPrototypeOf(candidate);
    for (let depth = 0; depth < 6 && proto && proto !== Object.prototype; depth++) {
      if (typeof proto[method] === "function") return true;
      proto = Object.getPrototypeOf(proto);
    }
    return false;
  }

  function isFluxStore(candidate) {
    if (!candidate || (typeof candidate !== "object" && typeof candidate !== "function") || candidate === window) {
      return false;
    }
    try {
      // Real Flux stores are class instances: their prototype is a store
      // class prototype, never plain Object.prototype. Listener/name methods
      // may live on the prototype chain or as own properties depending on the
      // Discord build, so a class instance with Flux markers is enough.
      // Plain re-export wrappers sit on Object.prototype with own-method
      // copies and must not be accepted — their getAll walks lead nowhere.
      // Object.prototype is detected via its null prototype so the check is
      // safe across realms.
      const proto = Object.getPrototypeOf(candidate);
      const classInstance = !!proto && Object.getPrototypeOf(proto) !== null;
      const protoMethods =
        hasProtoMethod(candidate, "addChangeListener") && hasProtoMethod(candidate, "getName");
      if (!protoMethods && !classInstance) {
        return false;
      }
      return (
        "_dispatchToken" in candidate ||
        typeof candidate.getDispatchToken === "function" ||
        typeof candidate.emitChange === "function" ||
        "_dispatcher" in candidate
      );
    } catch (error) {
      return false;
    }
  }

  function storeName(candidate) {
    if (!has(candidate, "getName")) return null;
    try {
      const name = candidate.getName();
      return typeof name === "string" ? name : null;
    } catch (error) {
      return null;
    }
  }

  function matcherForName(name) {
    for (const matcher of MATCHERS) {
      if (matcher.names.includes(name)) return matcher;
    }
    return null;
  }

  function identifyStore(candidate, trustedFlux) {
    if (!candidate || typeof candidate !== "object" || candidate === window) return null;
    const flux = trustedFlux === true || isFluxStore(candidate);
    const name = storeName(candidate);
    const named = name ? matcherForName(name) : null;
    if (named && (named.flux === false || flux)) {
      // Non-flux matchers (MessageActions) must also pass their shape test: a
      // named wrapper can carry the store's getName without the real action
      // creators behind it.
      let ok = named.flux !== false;
      if (!ok) {
        try {
          ok = named.test(candidate);
        } catch (error) {
          ok = false;
        }
      }
      if (ok) return { name: named.name, kind: "name" };
    }

    for (const matcher of MATCHERS) {
      if (matcher.flux === false && flux) continue;
      if (matcher.flux !== false && !flux) continue;
      try {
        if (matcher.test(candidate)) return { name: matcher.name, kind: "shape" };
      } catch (error) {
        // Half-loaded modules can throw while their methods are inspected.
      }
    }
    return null;
  }

  function toArray(value) {
    if (Array.isArray(value)) return value;
    if (value && typeof value[Symbol.iterator] === "function") {
      try {
        return Array.from(value);
      } catch (error) {
        return null;
      }
    }
    return null;
  }

  function registerRegistry(getAll, thisArg, pathName) {
    let byThis = state.registries.get(getAll);
    if (!byThis) {
      byThis = new Map();
      state.registries.set(getAll, byThis);
    }
    if (!byThis.has(thisArg)) byThis.set(thisArg, pathName);
  }

  // Flux keeps every live store in a registry reachable through a static
  // Store.getAll(). Enumerating it is what lets lookup survive Discord's lazy
  // chunks: stores whose modules never ran still resolve
  // by name as long as one store (or the Flux module) was seen. The accessor
  // must hang off a real Flux Store class — wrapper objects with a getAll of
  // their own are never called. Each accessor re-runs at most once per
  // RESCAN_MS, and its result list is consumed under the scan budget with a
  // persistent index so huge registries finish over several scans.
  function enumerateGetAll(getAll, thisArg, pathName) {
    if (typeof getAll !== "function" || !thisArg) return;
    if (!isFluxStoreClass(thisArg)) return;
    let byThis = getAllCalls.get(getAll);
    if (!byThis) {
      byThis = new Map();
      getAllCalls.set(getAll, byThis);
    }
    let rec = byThis.get(thisArg);
    if (!rec) {
      rec = { pathName, lastCall: 0, list: null, index: 0 };
      byThis.set(thisArg, rec);
    }
    const now = Date.now();
    if (rec.list === null || rec.index >= rec.list.length) {
      if (now - rec.lastCall < RESCAN_MS) return;
      rec.lastCall = now;
      let all;
      try {
        all = getAll.call(thisArg);
      } catch (error) {
        rec.list = null;
        rec.index = 0;
        return;
      }
      const list = toArray(all);
      if (!list) {
        rec.list = null;
        rec.index = 0;
        return;
      }
      rec.list = list;
      rec.index = 0;
      registerRegistry(getAll, thisArg, pathName);
    }
    const list = rec.list;
    for (let i = rec.index; i < list.length; i++) {
      if ((i & 31) === 0 && scanExpired()) {
        rec.index = i;
        return;
      }
      const item = list[i];
      rec.index = i + 1;
      if (
        item &&
        (typeof item === "object" || typeof item === "function") &&
        !seenRegistryItems.has(item)
      ) {
        seenRegistryItems.add(item);
        considerCandidate(item, pathName, true);
      }
    }
  }

  // Re-run every registry accessor discovered so far. Called on scans that
  // still miss stores, so stores registered after the first enumeration are
  // picked up even when no new module reached require.m or require.c.
  // Accessors are visited round-robin and each call is budget-checked, so
  // this phase never runs longer than its slice of the scan budget.
  function reEnumerateRegistries() {
    const snapshot = [];
    for (const [getAll, byThis] of state.registries) {
      for (const [thisArg, pathName] of byThis) {
        snapshot.push([getAll, thisArg, pathName]);
      }
    }
    if (snapshot.length === 0) return;
    const start = state.reEnumOffset % snapshot.length;
    let processed = 0;
    for (let n = 0; n < snapshot.length; n++) {
      if (scanExpired()) break;
      const [getAll, thisArg, pathName] = snapshot[(start + n) % snapshot.length];
      enumerateGetAll(getAll, thisArg, pathName);
      processed++;
    }
    state.reEnumOffset = (start + processed) % snapshot.length;
  }

  function discoverViaStoreGetAll(store) {
    try {
      let proto = Object.getPrototypeOf(store);
      for (let depth = 0; depth < 5 && proto && proto !== Object.prototype; depth++) {
        const ctor = proto.constructor;
        if (typeof ctor === "function" && typeof ctor.getAll === "function") {
          enumerateGetAll(ctor.getAll, ctor, "store.getAll");
        }
        proto = Object.getPrototypeOf(proto);
      }
      const ctor = store.constructor;
      if (typeof ctor === "function" && typeof ctor.getAll === "function") {
        enumerateGetAll(ctor.getAll, ctor, "store.getAll");
      }
    } catch (error) {
      // ignore if getAll is not a static store registry
    }
  }

  function classProtoHas(klass, method) {
    let proto = klass && klass.prototype;
    for (let depth = 0; depth < 6 && proto && proto !== Object.prototype; depth++) {
      if (typeof proto[method] === "function") return true;
      proto = Object.getPrototypeOf(proto);
    }
    return false;
  }

  function isFluxStoreClass(candidate) {
    return (
      typeof candidate === "function" &&
      typeof candidate.getAll === "function" &&
      candidate.prototype &&
      (classProtoHas(candidate, "addChangeListener") ||
        classProtoHas(candidate, "emitChange") ||
        classProtoHas(candidate, "getDispatchToken"))
    );
  }

  // The Flux module itself (exports.Store / connectStores) and the Store
  // constructor both expose the same registry.
  function discoverViaFluxModule(candidate) {
    try {
      if (isFluxStoreClass(candidate)) {
        enumerateGetAll(candidate.getAll, candidate, "flux.getAll");
        return;
      }
      if (!candidate || (typeof candidate !== "object" && typeof candidate !== "function")) return;
      const storeClass = candidate.Store;
      if (storeClass && typeof storeClass.getAll === "function") {
        enumerateGetAll(storeClass.getAll, storeClass, "flux.getAll");
      }
    } catch (error) {
      // not a Flux module
    }
  }

  function dispatcherNodes(dispatcher) {
    try {
      const handlers = dispatcher && dispatcher._actionHandlers;
      if (!handlers) return null;
      const graph = handlers._dependencyGraph && handlers._dependencyGraph.nodes;
      if (graph) return Array.isArray(graph) ? graph : Object.values(graph);
      const nodes = handlers._nodes;
      if (nodes instanceof Map) return Array.from(nodes.values());
      if (nodes && typeof nodes === "object") return Object.values(nodes);
    } catch (error) {
      return null;
    }
    return null;
  }

  // Some Discord builds hang store references off dispatcher graph nodes;
  // pick them up when present without depending on the graph's exact shape.
  function discoverViaDispatcher(dispatcher) {
    const nodes = dispatcherNodes(dispatcher);
    if (!nodes) return;
    for (let i = 0; i < nodes.length; i++) {
      if ((i & 15) === 0 && scanExpired()) return;
      const node = nodes[i];
      if (!node || typeof node !== "object") continue;
      for (const key of ["store", "fluxStore", "_store", "flux"]) {
        const value = node[key];
        if (value && typeof value === "object") considerCandidate(value, "dispatcher.nodes");
      }
      if (isFluxStore(node)) considerCandidate(node, "dispatcher.nodes");
    }
  }

  function considerCandidate(candidate, pathName, trustedFlux) {
    if (!candidate || (typeof candidate !== "object" && typeof candidate !== "function") || candidate === window) {
      return;
    }

    try {
      if (
        !state.dispatcher &&
        typeof candidate.dispatch === "function" &&
        typeof candidate.subscribe === "function" &&
        typeof candidate.register === "function"
      ) {
        state.dispatcher = candidate;
      }
    } catch (error) {
      // ignore proxies or objects whose property checks throw
    }

    if (candidate && typeof candidate === "object" && candidate._actionHandlers) {
      discoverViaDispatcher(candidate);
    }

    // Items returned by a validated Flux Store.getAll() registry are stores by
    // definition, even when their methods are own properties on a shape our
    // prototype check cannot see.
    const flux = trustedFlux === true || isFluxStore(candidate);
    const actualName = flux ? storeName(candidate) : null;

    const match = identifyStore(candidate, trustedFlux);
    if (match) {
      const existingKind = state.storeMatchKind[match.name];
      if (!state.stores[match.name] || (existingKind === "shape" && match.kind === "name")) {
        state.stores[match.name] = candidate;
        state.storeMatchKind[match.name] = match.kind;
        if (pathName && !state.discoveryPaths.includes(pathName)) {
          state.discoveryPaths.push(pathName);
        }
      }
    }

    if (flux) {
      // Registry enumeration surfaces every live Flux store, including ones
      // whose modules were never captured. Keep them all resolvable by their
      // real getName() without touching the v1 match-kind bookkeeping.
      if (
        actualName &&
        actualName.length > 1 &&
        actualName !== "__proto__" &&
        !state.stores[actualName]
      ) {
        state.stores[actualName] = candidate;
      }
      discoverViaStoreGetAll(candidate);
    }
    discoverViaFluxModule(candidate);
  }

  function inspectExports(exported, pathName) {
    if (!exported || exported === window) return false;
    if (typeof exported !== "object" && typeof exported !== "function") return false;
    considerCandidate(exported, pathName);
    let keys;
    try {
      keys = Object.keys(exported);
    } catch (error) {
      return false;
    }
    if (keys.length > 50) return false; // large barrels are not store modules
    let hadGetterError = false;
    for (const key of keys) {
      try {
        considerCandidate(exported[key], pathName);
      } catch (error) {
        // export getters may throw before their module finished loading
        hadGetterError = true;
      }
    }
    return hadGetterError;
  }

  // Factories are judged by their ORIGINAL source text (nothing in require.m
  // is wrapped) and never by running them. Two kinds of evidence count:
  //
  // - named: the source carries the store's Flux name, the way Discord's build
  //   writes it (`static displayName="UserStore"`, or the older
  //   `x(Store,"displayName","UserStore")`). This is exact.
  // - shaped: the source *defines* the store's methods (method shorthand, a
  //   property, an assignment, a class field, or a babel defineProperty key).
  //   Consumers that merely call getCurrentUser() do not qualify. Shapes also
  //   fit unrelated stores, so they are only acted on for a store that no
  //   factory names.
  const SOURCE_HINTS = {
    UserStore: (d) => d("getCurrentUser") && d("getUser"),
    RelationshipStore: (d) =>
      d("getNickname") && (d("getFriendIDs") || d("getMutableRelationships") || d("getRelationships")),
    PresenceStore: (d) =>
      d("getStatus") && (d("getActivities") || d("getPrimaryActivity") || d("isMobileOnline") || d("getClientStatus")),
    MediaEngineStore: (d) => d("isSelfMute") && d("isSelfDeaf"),
    SelectedChannelStore: (d) => d("getChannelId") && (d("getVoiceChannelId") || d("getLastSelectedChannelId")),
    VoiceStateStore: (d) => d("getVoiceStatesForChannel") && d("getVoiceStateForUser"),
    SelectedGuildStore: (d) => d("getGuildId") && d("getLastSelectedGuildId"),
    GuildStore: (d) => d("getGuilds") && d("getGuild"),
    GuildChannelStore: (d) => d("getChannels"),
    ChannelStore: (d) => d("getMutableGuildChannelsForGuild") || (d("getChannel") && d("getChannels")),
    MessageStore: (d) => d("getMessages") && d("getMessage"),
    MessageActions: (d) => d("sendMessage") && d("editMessage"),
  };
  const HINT_NAMES = Object.keys(SOURCE_HINTS);
  const NO_HINTS = { named: [], shaped: [] };
  const DEFINITION_RE = new Map();
  const DISPLAY_NAME_RE = /displayName["']?\s*[=:,]\s*["']([\w$]+)["']/g;

  function definesMethod(source, method) {
    if (!source.includes(method)) return false;
    let re = DEFINITION_RE.get(method);
    if (!re) {
      re = new RegExp(
        // getUser(e){ / getUser(e,t=f()){ / getUser:function / getUser:e=>
        "(?:^|[^.\\w$])" + method +
          "\\s*(?:\\((?:[^()]|\\([^()]*\\))*\\)\\s*\\{|:\\s*(?:async\\s+)?(?:function\\b|\\(|[\\w$]+\\s*=>))" +
          // x.getUser=function / x.getUser=e=>
          "|\\." + method + "\\s*=\\s*(?:async\\s+)?(?:function\\b|\\(|[\\w$]+\\s*=>)" +
          // class field: }getGuild=e=>... / ;getGuilds=this.db.memoized(...)
          "|[;{}]\\s*(?:static\\s+)?" + method + "\\s*=(?!=)" +
          "|key\\s*:\\s*[\"']" + method + "[\"']",
      );
      DEFINITION_RE.set(method, re);
    }
    return re.test(source);
  }

  function judgeSource(source) {
    const named = [];
    if (source.includes("displayName")) {
      DISPLAY_NAME_RE.lastIndex = 0;
      let match;
      while ((match = DISPLAY_NAME_RE.exec(source)) !== null) {
        const matcher = matcherForName(match[1]);
        if (matcher && matcher.flux !== false && !named.includes(matcher.name)) named.push(matcher.name);
      }
    }
    const define = (method) => definesMethod(source, method);
    const shaped = HINT_NAMES.filter((name) => !named.includes(name) && SOURCE_HINTS[name](define));
    return named.length === 0 && shaped.length === 0 ? NO_HINTS : { named, shaped };
  }

  function sourceHints(factory) {
    let source;
    try {
      source = Function.prototype.toString.call(factory);
    } catch (error) {
      return NO_HINTS;
    }
    return judgeSource(source);
  }

  function noteHints(id, hints) {
    state.matched += 1;
    if (state.matchedIds.length < MATCHED_IDS_KEPT) {
      state.matchedIds.push({ id: String(id), named: hints.named.slice(), shaped: hints.shaped.slice() });
    }
    for (const [names, byName] of [[hints.named, state.mapNamed], [hints.shaped, state.mapShaped]]) {
      for (const name of names) {
        const ids = byName.get(name);
        if (ids) ids.push(id);
        else byName.set(name, [id]);
      }
    }
  }

  // Deferred scripts run in order and the app runtime is the last of them.
  // Until the document has finished parsing, the require in hand may belong
  // to a helper runtime, and a store module must never be run through that.
  function mayExecute() {
    try {
      return typeof document === "undefined" || !document || document.readyState !== "loading";
    } catch (error) {
      return true;
    }
  }

  // Runs one store module through webpack's own require, the same call
  // Discord makes when it loads that module. A module that already ran is
  // only read back from the cache.
  function executeModule(req, id) {
    state.mapExecuted.add(id);
    let cached = false;
    try {
      cached = !!req.c && Object.prototype.hasOwnProperty.call(req.c, id);
    } catch (error) {
      cached = false;
    }
    if (!cached) state.executed += 1;
    let exported;
    try {
      exported = req(id);
    } catch (error) {
      state.failed += 1;
      return; // a module that throws during init is skipped
    }
    inspectExports(exported, "require.m");
  }

  // Judges every factory in require.m once (hints are cached per id), a
  // budgeted slice per scan. Discord registers chunks lazily, so when the
  // module count changes the walk starts over; already judged ids cost only
  // a lookup.
  function judgeRequireMap(modules) {
    let keys;
    try {
      keys = Object.keys(modules);
    } catch (error) {
      return;
    }
    if (keys.length !== state.mapKeyCount) {
      state.mapKeyCount = keys.length;
      state.mapCursor = 0;
    }
    for (let i = state.mapCursor; i < keys.length; i++) {
      if ((i & 15) === 0 && scanExpired()) {
        state.mapCursor = i;
        return;
      }
      const id = keys[i];
      if (state.mapHints.has(id)) continue;
      const hints = typeof modules[id] === "function" ? sourceHints(modules[id]) : NO_HINTS;
      state.mapHints.set(id, hints);
      state.examined += 1;
      if (hints !== NO_HINTS) noteHints(id, hints);
    }
    state.mapCursor = keys.length;
  }

  function mapWalkDone() {
    return state.mapKeyCount >= 0 && state.mapCursor >= state.mapKeyCount;
  }

  function executeCandidates(req, ids) {
    for (const id of ids) {
      if (state.mapExecuted.has(id)) continue;
      if (scanExpired()) return false;
      executeModule(req, id);
    }
    return true;
  }

  // Runs the factories that define a still-missing store: the ones naming it
  // as soon as they are judged, the merely store-shaped ones only after the
  // whole map was judged and no factory turned out to name that store.
  function scanRequireMap(missing) {
    const req = state.require;
    const modules = req && req.m;
    if (!modules || typeof modules !== "object") return;
    judgeRequireMap(modules);
    if (!mayExecute()) return;
    for (const name of missing) {
      if (state.stores[name]) continue;
      const named = state.mapNamed.get(name);
      if (named) {
        if (!executeCandidates(req, named)) return;
        continue;
      }
      if (!mapWalkDone()) continue;
      const shaped = state.mapShaped.get(name);
      if (shaped && !executeCandidates(req, shaped)) return;
    }
  }

  // require.c is re-walked on a rotating cursor: every cached module is
  // re-inspected once per pass (exports fill in lazily), but a pass is spread
  // across scans under the budget instead of blocking the page in one go.
  function scanRequireCache() {
    const require = state.require;
    if (!require || !require.c) return;
    const cache = require.c;
    const count = countKeys(cache);
    if (!state.cacheKeys || state.cacheKeyCount !== count) {
      state.cacheKeys = Object.keys(cache);
      state.cacheKeyCount = state.cacheKeys.length;
      state.cacheCursor = 0;
    }
    const keys = state.cacheKeys;
    if (keys.length === 0) return;
    let processed = 0;
    for (let n = 0; n < keys.length; n++) {
      if ((n & 15) === 0 && scanExpired()) break;
      const id = keys[(state.cacheCursor + n) % keys.length];
      let exported;
      try {
        exported = cache[id] && cache[id].exports;
      } catch (error) {
        continue;
      }
      inspectExports(exported, "require.c");
      processed++;
    }
    if (processed > 0) state.cacheCursor = (state.cacheCursor + processed) % keys.length;
    state.cacheWalked += processed;
    state.cacheBusy = state.cacheWalked < keys.length;
  }

  function requiredNames(required) {
    if (required == null) return STORE_NAMES.slice();
    if (typeof required === "string") return [required];
    if (Array.isArray(required)) {
      return required.filter((name) => typeof name === "string" && name.length > 1);
    }
    return STORE_NAMES.slice();
  }

  function missingStores(names) {
    return names.filter((name) => !state.stores[name]);
  }

  function startBudget(ms) {
    state.scanDeadline = Date.now() + ms;
  }

  function findStores(required) {
    const names = requiredNames(required);
    if (missingStores(names).length === 0) return state.stores;
    const now = Date.now();
    const busy = state.cacheBusy || (state.mapKeyCount >= 0 && !mapWalkDone());
    if (now - state.lastScan < (busy ? RESCAN_BUSY_MS : RESCAN_MS)) return state.stores;
    if (!captureRequire()) return state.stores;
    state.lastScan = now;

    startBudget(CACHE_BUDGET_MS);
    scanRequireCache();
    if (missingStores(names).length > 0) {
      startBudget(MAP_BUDGET_MS);
      scanRequireMap(missingStores(names));
    }
    if (missingStores(names).length > 0) {
      startBudget(REGISTRY_BUDGET_MS);
      reEnumerateRegistries();
    }
    return state.stores;
  }

  function countKeys(obj) {
    if (!obj || typeof obj !== "object") return 0;
    try {
      return Object.keys(obj).length;
    } catch (error) {
      return 0;
    }
  }

  function discovery() {
    const kinds = new Set(Object.values(state.storeMatchKind));
    const paths = state.discoveryPaths.slice();
    const summary = paths.length === 0
      ? "none"
      : paths.join("+") + (kinds.size === 0 ? "" : " (" + Array.from(kinds).sort().join(",") + ")");
    return { paths, kinds: Array.from(kinds).sort(), summary };
  }

  function dispatcher() {
    for (const name of STORE_NAMES) {
      const store = state.stores[name];
      if (!store) continue;
      if (store._dispatcher && typeof store._dispatcher.dispatch === "function") {
        return store._dispatcher;
      }
      try {
        for (const prop of Object.getOwnPropertyNames(store)) {
          const val = store[prop];
          if (
            val &&
            typeof val === "object" &&
            typeof val.dispatch === "function" &&
            typeof val.subscribe === "function"
          ) {
            return val;
          }
        }
      } catch (error) {
        // ignore inaccessible properties
      }
    }
    return state.dispatcher;
  }

  window[GLOBAL] = {
    names: STORE_NAMES,
    get(name) {
      findStores(name);
      return state.stores[name] || null;
    },
    all() {
      findStores();
      return state.stores;
    },
    find(required) {
      return findStores(required);
    },
    require() {
      return captureRequire();
    },
    dispatcher() {
      return dispatcher();
    },
    discovery() {
      return discovery();
    },
    stats() {
      const require = captureRequire();
      const chunks = chunkGlobal();
      return {
        chunks: Array.isArray(chunks) ? chunks.length : 0,
        // Runtimes that answered the probe; the counts below are the app's.
        runtimes: state.runtimes,
        factories: countKeys(require && require.m),
        cached: countKeys(require && require.c),
        // Factories whose source was judged, and how many of those name or
        // have the shape of a wanted store.
        examined: state.examined,
        matched: state.matched,
        // The first few matching factory ids with the stores they point at.
        matchedIds: state.matchedIds.map((entry) => ({
          id: entry.id,
          named: entry.named.slice(),
          shaped: entry.shaped.slice(),
        })),
        // Store factories this document ran through require.m (already
        // executed modules are not counted), and how many of them threw.
        captured: state.executed,
        failed: state.failed,
        // -1: the chunk global did not exist yet when the finder loaded;
        // >=0: the chunk array already held entries, i.e. late injection.
        installedChunks: state.installedChunks,
      };
    },
  };
})();
