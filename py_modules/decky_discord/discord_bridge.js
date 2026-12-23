// Bridge injected into the hidden Discord tab by the plugin backend through
// CDP (Page.addScriptToEvaluateOnNewDocument). It reads Discord's own client
// stores and dispatches Discord's own client actions, so the official web
// client still does all network traffic. It makes no requests of its own and
// never touches the user token.
//
// Every entry point is synchronous: timers in a hidden tab are throttled, so
// the backend does any waiting. Replies are JSON strings.
(() => {
  "use strict";

  const GLOBAL = "__deckyDiscord";
  const BINDING = "__deckyDiscordNotify";
  const STORE_FINDER = "__deckyDiscordStoreFinder";
  const REACQUIRE_RESTORE_MS = 1500;
  const BRIDGE_STORES = [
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
  ];
  const STATUS_RANK = { online: 0, streaming: 0, idle: 1, dnd: 2 };
  const RELATIONSHIP_FRIEND = 1;
  const MAX_FRIENDS = 500;
  const TIMER_WARMUP_MS = 30000;
  const MIC_RELAY_TIMEOUT_MS = 5000;
  const ICE_GATHER_TIMEOUT_MS = 400;
  const NATIVE_GUM_PROBE_MS = 1500;
  const MAX_GUILDS = 200;
  const MAX_CHANNELS = 300;
  const TEXT_CHANNEL_TYPES = [0, 5]; // GUILD_TEXT, GUILD_ANNOUNCEMENT
  const VOICE_CHANNEL_TYPES = [2, 13]; // GUILD_VOICE, GUILD_STAGE_VOICE
  // Discord's client action that joins a voice channel, or leaves it when both ids are null.
  const VOICE_SELECT_ACTION = "VOICE_CHANNEL_SELECT";
  const MAX_VOICE_MEMBERS = 100;
  const SNOWFLAKE = /^[0-9]{1,25}$/;

  if (window.top !== window || window[GLOBAL]) return;
  if (!/(^|\.)discord\.com$/.test(location.hostname)) return;

  const storeFinder = window[STORE_FINDER];
  if (!storeFinder || typeof storeFinder.find !== "function") return;

  const state = {
    stores: storeFinder.all(),
    listening: {},
    lastVoice: null,
    lastLoggedIn: null,
    lastFriendsNotify: 0,
    lastGuildsNotify: 0,
    lastInputNotify: 0,
    lastMute: null,
    lastAudio: null,
    lastVoiceAction: null,
    lastVoiceNotify: 0,
    errors: [],
    startedAt: Date.now(),
    lastTick: Date.now(),
    maxGap: 0,
    mic: "unknown",
    nativeGum: "pending",
    micSource: "unknown",
    micRelayHop: "idle",
    sharedJsMic: "unknown",
    relayStatus: "idle",
    relayStream: null,
    relaySink: null,
    // The stream Discord's getUserMedia call last got. Discord keeps reading
    // it until it asks again, even after the relay behind it has stopped.
    handedStream: null,
    relayPc: null,
    relayPending: null,
    relaySessionId: 0,
    relaySuspended: false,
    reacquires: 0,
    silentCtx: null,
    silentStream: null,
    relayLog: [],
    ringingChannel: null,
    lastCall: null,
    callsWatched: false,
    notificationsChecked: false,
  };

  function noteError(where, error) {
    const text = where + ": " + String((error && error.message) || error).slice(0, 150);
    if (!state.errors.includes(text)) {
      state.errors.push(text);
      if (state.errors.length > 5) state.errors.shift();
    }
  }

  function notify(event) {
    try {
      const send = window[BINDING];
      if (typeof send === "function") send(JSON.stringify(event));
    } catch (error) {
      noteError("notify", error);
    }
  }

  // --- Shared store finder ----------------------------------------------------

  function findStores() {
    storeFinder.find(BRIDGE_STORES);
    attachListeners();
  }

  function findDispatcher() {
    return storeFinder.dispatcher();
  }

  // --- Readers ---------------------------------------------------------------

  function currentUser() {
    const users = state.stores.UserStore;
    if (!users || typeof users.getCurrentUser !== "function") return null;
    try {
      const user = users.getCurrentUser();
      if (!user || !user.id) return null;
      return {
        id: String(user.id),
        username: user.username || "",
        displayName: user.globalName || user.username || "",
      };
    } catch (error) {
      noteError("currentUser", error);
      return null;
    }
  }

  function friendIds(relationships) {
    if (typeof relationships.getFriendIDs === "function") {
      return Array.from(relationships.getFriendIDs());
    }
    const all =
      typeof relationships.getMutableRelationships === "function"
        ? relationships.getMutableRelationships()
        : typeof relationships.getRelationships === "function"
          ? relationships.getRelationships()
          : null;
    if (!all) return [];
    const entries = typeof all.entries === "function" ? Array.from(all.entries()) : Object.entries(all);
    return entries.filter((entry) => entry[1] === RELATIONSHIP_FRIEND).map((entry) => entry[0]);
  }

  function readFriends() {
    const { RelationshipStore, UserStore, PresenceStore } = state.stores;
    if (!RelationshipStore || !UserStore) return { friends: [], total: 0 };
    let ids;
    try {
      ids = friendIds(RelationshipStore);
    } catch (error) {
      noteError("friends", error);
      return { friends: [], total: 0 };
    }
    const friends = [];
    for (const id of ids) {
      try {
        const user = UserStore.getUser(id);
        const username = (user && user.username) || "";
        const nickname =
          typeof RelationshipStore.getNickname === "function" ? RelationshipStore.getNickname(id) : null;
        const status =
          PresenceStore && typeof PresenceStore.getStatus === "function"
            ? PresenceStore.getStatus(id)
            : "unknown";
        friends.push({
          id: String(id),
          username,
          displayName: nickname || (user && user.globalName) || username || "Unknown user",
          status: typeof status === "string" ? status : "unknown",
        });
      } catch (error) {
        noteError("friend", error);
      }
    }
    friends.sort((a, b) => {
      const rank = (STATUS_RANK[a.status] ?? 3) - (STATUS_RANK[b.status] ?? 3);
      return rank || a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" });
    });
    return { friends: friends.slice(0, MAX_FRIENDS), total: friends.length };
  }

  // --- Servers and channels --------------------------------------------------

  function asList(collection) {
    if (!collection || typeof collection !== "object") return [];
    if (collection instanceof Map) return Array.from(collection.values());
    return Object.values(collection);
  }

  function selectedGuildId() {
    const store = state.stores.SelectedGuildStore;
    if (!store || typeof store.getGuildId !== "function") return null;
    try {
      const id = store.getGuildId();
      return id ? String(id) : null;
    } catch (error) {
      noteError("selectedGuild", error);
      return null;
    }
  }

  function readGuilds() {
    const { GuildStore } = state.stores;
    const empty = { selectedId: null, list: [], total: 0 };
    if (!GuildStore || typeof GuildStore.getGuilds !== "function") return empty;
    let guilds;
    try {
      guilds = asList(GuildStore.getGuilds());
    } catch (error) {
      noteError("guilds", error);
      return empty;
    }
    const list = [];
    for (const guild of guilds) {
      if (guild && guild.id) list.push({ id: String(guild.id), name: guild.name || "" });
    }
    list.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    return { selectedId: selectedGuildId(), list: list.slice(0, MAX_GUILDS), total: list.length };
  }

  // Channels Discord lets this user see in one guild, as raw channel objects.
  function guildChannelObjects(guildId) {
    const { GuildChannelStore, ChannelStore } = state.stores;
    if (GuildChannelStore && typeof GuildChannelStore.getChannels === "function") {
      // Grouped by section; each entry is { channel, comparator } or a bare channel.
      const found = [];
      for (const bucket of asList(GuildChannelStore.getChannels(guildId))) {
        if (!Array.isArray(bucket)) continue;
        for (const entry of bucket) {
          const channel = entry && entry.channel ? entry.channel : entry;
          if (channel) found.push(channel);
        }
      }
      if (found.length > 0) return found;
    }
    if (ChannelStore && typeof ChannelStore.getMutableGuildChannelsForGuild === "function") {
      return asList(ChannelStore.getMutableGuildChannelsForGuild(guildId)).sort(
        (a, b) => (a.position || 0) - (b.position || 0),
      );
    }
    return [];
  }

  function readChannels(guildId) {
    const empty = { guildId: null, list: [], total: 0 };
    if (!guildId) return empty;
    let channels;
    try {
      channels = guildChannelObjects(guildId);
    } catch (error) {
      noteError("channels", error);
      return { guildId, list: [], total: 0 };
    }
    const list = [];
    let total = 0;
    for (const channel of channels) {
      if (!channel || !channel.id) continue;
      let kind = null;
      if (TEXT_CHANNEL_TYPES.includes(channel.type)) kind = "text";
      else if (VOICE_CHANNEL_TYPES.includes(channel.type)) kind = "voice";
      if (!kind) continue;
      total += 1;
      if (list.length < MAX_CHANNELS) list.push({ id: String(channel.id), name: channel.name || "", kind });
    }
    return { guildId, list, total };
  }

  // Discord route changes are SPA navigations: pushState plus a popstate
  // event, no page load.
  function navigateDiscord(path) {
    try {
      if (location.pathname !== path) {
        history.pushState(history.state, "", path);
        window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
      }
      return { ok: true, error: null, path };
    } catch (error) {
      noteError("navigate", error);
      return { ok: false, error: String((error && error.message) || error), path: null };
    }
  }

  // Open a server (no channelId: Discord picks its channel) or a channel.
  function openChannel(guildId, channelId) {
    if (!SNOWFLAKE.test(String(guildId))) return { ok: false, error: "invalid-guild-id", path: null };
    const hasChannel = channelId !== null && channelId !== undefined;
    if (hasChannel && !SNOWFLAKE.test(String(channelId))) {
      return { ok: false, error: "invalid-channel-id", path: null };
    }
    return navigateDiscord("/channels/" + String(guildId) + (hasChannel ? "/" + String(channelId) : ""));
  }

  // Open a DM with a user: ChannelStore resolves (or creates) the DM channel,
  // then the same SPA navigation opens it. DMs live under /channels/@me/.
  function openDm(userId) {
    if (!SNOWFLAKE.test(String(userId))) return { ok: false, error: "invalid-user-id", path: null };
    findStores();
    const channelStore = state.stores.ChannelStore;
    if (!channelStore || typeof channelStore.getDMFromUserId !== "function") {
      return { ok: false, error: "channel-store-missing", path: null };
    }
    let dmChannelId = null;
    try {
      const resolved = channelStore.getDMFromUserId(String(userId));
      dmChannelId = typeof resolved === "string" ? resolved : resolved && resolved.id;
    } catch (error) {
      noteError("openDm", error);
      return { ok: false, error: String((error && error.message) || error), path: null };
    }
    if (!dmChannelId || !SNOWFLAKE.test(String(dmChannelId))) {
      return { ok: false, error: "dm-channel-missing", path: null };
    }
    return navigateDiscord("/channels/@me/" + String(dmChannelId));
  }

  // Fallback for when the stores cannot be found: the mute and deafen buttons
  // are the last two switches of the user panel, in every locale.
  function panelSwitches() {
    const panel =
      document.querySelector('section[class*="panels"]') || document.querySelector('[class*="panels_"]');
    if (!panel) return null;
    const switches = panel.querySelectorAll('button[role="switch"]');
    if (switches.length < 2) return null;
    return { mute: switches[switches.length - 2], deaf: switches[switches.length - 1] };
  }

  function readInVoice() {
    const selected = state.stores.SelectedChannelStore;
    if (selected && typeof selected.getVoiceChannelId === "function") {
      try {
        return Boolean(selected.getVoiceChannelId());
      } catch (error) {
        noteError("inVoice", error);
      }
    }
    return null;
  }

  function readVoice() {
    const inVoice = readInVoice();
    const attachInVoice = (voice) => {
      if (inVoice !== null) voice.inVoice = inVoice;
      return voice;
    };
    const media = state.stores.MediaEngineStore;
    if (media && typeof media.isSelfMute === "function") {
      try {
        return attachInVoice({
          mute: !!media.isSelfMute(),
          deaf: typeof media.isSelfDeaf === "function" ? !!media.isSelfDeaf() : null,
          source: "store",
        });
      } catch (error) {
        noteError("voice", error);
      }
    }
    const switches = panelSwitches();
    if (switches) {
      return attachInVoice({
        mute: switches.mute.getAttribute("aria-checked") === "true",
        deaf: switches.deaf.getAttribute("aria-checked") === "true",
        source: "dom",
      });
    }
    return attachInVoice({ mute: null, deaf: null, source: null });
  }

  // --- Voice channels -----------------------------------------------------------

  function userName(userId) {
    const { UserStore } = state.stores;
    if (!UserStore || typeof UserStore.getUser !== "function") return "";
    try {
      const user = UserStore.getUser(userId);
      return (user && (user.globalName || user.username)) || "";
    } catch (error) {
      noteError("voiceMembers", error);
      return "";
    }
  }

  // Everyone in one voice channel, read from the voice-state store. Read-only:
  // the store is never written to, and the store finder's scan state is left alone.
  function readVoiceMembers(channelId) {
    const { VoiceStateStore } = state.stores;
    if (!VoiceStateStore || typeof VoiceStateStore.getVoiceStatesForChannel !== "function") return [];
    let states;
    try {
      states = asList(VoiceStateStore.getVoiceStatesForChannel(channelId));
    } catch (error) {
      noteError("voiceMembers", error);
      return [];
    }
    const members = [];
    for (const voiceState of states) {
      if (!voiceState || !voiceState.userId) continue;
      members.push({
        id: String(voiceState.userId),
        name: userName(String(voiceState.userId)),
        mute: !!voiceState.mute,
        deaf: !!voiceState.deaf,
        selfMute: !!voiceState.selfMute,
        selfDeaf: !!voiceState.selfDeaf,
      });
    }
    members.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    return members.slice(0, MAX_VOICE_MEMBERS);
  }

  // The voice channel this user is connected to, and who else is in it.
  function readVoiceChannel() {
    const { SelectedChannelStore, ChannelStore } = state.stores;
    const empty = { id: null, name: null, guildId: null, members: [] };
    if (!SelectedChannelStore || typeof SelectedChannelStore.getVoiceChannelId !== "function") return empty;
    let channelId;
    try {
      channelId = SelectedChannelStore.getVoiceChannelId();
    } catch (error) {
      noteError("voiceChannel", error);
      return empty;
    }
    if (!channelId) return empty;
    const id = String(channelId);
    let channel = null;
    try {
      channel = ChannelStore && typeof ChannelStore.getChannel === "function" ? ChannelStore.getChannel(id) : null;
    } catch (error) {
      noteError("voiceChannel", error);
    }
    return {
      id,
      name: (channel && channel.name) || "",
      guildId: channel && channel.guild_id ? String(channel.guild_id) : null,
      members: readVoiceMembers(id),
    };
  }

  // Join a voice channel, or leave the current one when both ids are null. The
  // dispatch is fire-and-forget; the backend reads the result back afterwards.
  // Why a join target cannot be joined, or null. Checked before anything is left.
  function voiceTargetProblem(guildId, channelId) {
    if (!SNOWFLAKE.test(String(guildId)) || !SNOWFLAKE.test(String(channelId))) return "invalid-voice-target";
    findStores();
    const { ChannelStore } = state.stores;
    let channel = null;
    try {
      channel = ChannelStore && typeof ChannelStore.getChannel === "function" ? ChannelStore.getChannel(String(channelId)) : null;
    } catch (error) {
      noteError("voiceTarget", error);
    }
    if (!channel) return "unknown-channel";
    return VOICE_CHANNEL_TYPES.includes(channel.type) ? null : "not-a-voice-channel";
  }

  function selectVoiceChannel(guildId, channelId) {
    const leaving = channelId === null || channelId === undefined;
    findStores();
    if (!leaving) {
      const problem = voiceTargetProblem(guildId, channelId);
      if (problem) return { ok: false, error: problem };
    }
    const dispatcher = findDispatcher();
    if (!dispatcher) return { ok: false, error: "no-dispatcher" };
    try {
      const pending = dispatcher.dispatch({
        type: VOICE_SELECT_ACTION,
        guildId: leaving ? null : String(guildId),
        channelId: leaving ? null : String(channelId),
      });
      if (pending && typeof pending.catch === "function") {
        pending.catch((error) => noteError("selectVoiceChannel", error));
      }
    } catch (error) {
      return { ok: false, error: "dispatch-failed: " + String((error && error.message) || error).slice(0, 100) };
    }
    return { ok: true, error: null, action: VOICE_SELECT_ACTION };
  }

  // The backend's verdict on the last join/leave, after reading the channel back.
  function recordVoiceAction(entry) {
    if (!entry || typeof entry !== "object") return { ok: false, error: "invalid-voice-diag" };
    state.lastVoiceAction = {
      ok: Boolean(entry.ok),
      action: entry.action === "join" || entry.action === "leave" ? entry.action : null,
      channelId: typeof entry.channelId === "string" ? entry.channelId.slice(0, 25) : null,
      error: typeof entry.error === "string" && entry.error ? entry.error.slice(0, 100) : null,
    };
    return Object.assign({ ok: true }, state.lastVoiceAction);
  }

  // --- Push notifications to the backend --------------------------------------

  function attachListeners() {
    const listen = (name, handler) => {
      const store = state.stores[name];
      if (!store || state.listening[name] || typeof store.addChangeListener !== "function") return;
      state.listening[name] = true;
      try {
        store.addChangeListener(handler);
      } catch (error) {
        noteError("listen " + name, error);
      }
    };
    const voiceChanged = () => {
      const voice = readVoice();
      const key = voice.mute + "/" + voice.deaf + "/" + voice.inVoice;
      if (key === state.lastVoice) return;
      state.lastVoice = key;
      syncMicGate(voice);
      const payload = { type: "voice", mute: voice.mute, deaf: voice.deaf };
      if (typeof voice.inVoice === "boolean") payload.inVoice = voice.inVoice;
      notify(payload);
    };
    listen("MediaEngineStore", voiceChanged);
    listen("SelectedChannelStore", voiceChanged);
    listen("UserStore", () => {
      const loggedIn = !!currentUser();
      if (loggedIn === state.lastLoggedIn) return;
      state.lastLoggedIn = loggedIn;
      notify({ type: "login", loggedIn });
    });
    const friendsChanged = () => {
      const now = Date.now();
      if (now - state.lastFriendsNotify < 1000) return;
      state.lastFriendsNotify = now;
      notify({ type: "friends" });
    };
    listen("RelationshipStore", friendsChanged);
    listen("PresenceStore", friendsChanged);
    const guildsChanged = () => {
      const now = Date.now();
      if (now - state.lastGuildsNotify < 1000) return;
      state.lastGuildsNotify = now;
      notify({ type: "guilds" });
    };
    listen("GuildStore", guildsChanged);
    listen("SelectedGuildStore", guildsChanged);
    listen("GuildChannelStore", guildsChanged);
    const voiceChannelChanged = () => {
      const now = Date.now();
      if (now - state.lastVoiceNotify < 1000) return;
      state.lastVoiceNotify = now;
      notify({ type: "voiceChannel" });
    };
    listen("SelectedChannelStore", voiceChannelChanged);
    listen("VoiceStateStore", voiceChannelChanged);
    watchCalls();
    enableNotificationsOnce();
  }

  // --- Controller navigation -------------------------------------------

  // Steam's BrowserView ignores CDP key input, and Discord's list navigation
  // ignores synthetic arrow keys, so focus moves here by geometry. Discord's own
  // keybinds (Ctrl+K, Alt+Up/Down, Escape) do accept synthetic key events.
  const NAV_FOCUSABLE =
    "a[href], button, input, textarea, select, [tabindex='0'], [role=button], [role=link], [role=treeitem], [role=tab], [role=option], [role=menuitem], [role=switch], [role=checkbox], [data-list-item-id]";
  const NAV_COMBOS = {
    Escape: { key: "Escape", keyCode: 27 },
    "Ctrl+K": { key: "k", code: "KeyK", keyCode: 75, ctrlKey: true },
    "Alt+ArrowUp": { key: "ArrowUp", keyCode: 38, altKey: true },
    "Alt+ArrowDown": { key: "ArrowDown", keyCode: 40, altKey: true },
  };
  const NAV_DIRS = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] };

  function navTargets() {
    const out = [];
    for (const el of document.querySelectorAll(NAV_FOCUSABLE)) {
      if (el.disabled || el.closest("[aria-hidden=true]")) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;
      out.push({ el, r });
    }
    // Inside an open dialog or menu, stay in it. Skip containers (scrollers,
    // lists) that hold other targets: only the rows inside them are stops.
    const layer = document.querySelector("[role=dialog], [role=menu]");
    const scoped = layer ? out.filter((t) => layer.contains(t.el)) : out;
    return scoped.filter((t) => !scoped.some((o) => o !== t && t.el.contains(o.el)));
  }

  function navFocus(el) {
    const prev = document.querySelector(".dd-nav-focus");
    if (prev) prev.classList.remove("dd-nav-focus");
    if (!document.getElementById("dd-nav-style")) {
      const style = document.createElement("style");
      style.id = "dd-nav-style";
      style.textContent = ".dd-nav-focus{outline:3px solid #5865f2 !important;outline-offset:-3px}";
      document.head.appendChild(style);
    }
    el.classList.add("dd-nav-focus");
    // Some of Discord's list rows are role-only divs; give them a focus slot.
    if (typeof el.getAttribute === "function" && el.getAttribute("tabindex") === null && !/^(A|BUTTON|INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) {
      el.setAttribute("tabindex", "-1");
    }
    el.focus({ preventScroll: false });
    if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "nearest" });
  }

  function navCurrent(targets) {
    const active = document.activeElement;
    const ringed = document.querySelector(".dd-nav-focus");
    return (
      targets.find((t) => t.el === active || t.el.contains(active)) ||
      targets.find((t) => t.el === ringed) ||
      null
    );
  }

  // Next target in the direction pressed: edge distance ahead, plus a heavy
  // cost for sideways offset, so moves stay in the same column or row.
  function navStep(targets, from, dx, dy) {
    const f = from.r;
    let best = null;
    let bestScore = Infinity;
    for (const t of targets) {
      if (t === from) continue;
      const r = t.r;
      const ahead = dy > 0 ? r.top - f.bottom : dy < 0 ? f.top - r.bottom : dx > 0 ? r.left - f.right : f.left - r.right;
      if (ahead < -Math.min(f.height, f.width) / 2) continue;
      const sideGap = dy !== 0
        ? Math.max(0, r.left - f.right, f.left - r.right)
        : Math.max(0, r.top - f.bottom, f.top - r.bottom);
      const score = Math.max(0, ahead) + 4 * sideGap;
      if (score < bestScore) {
        bestScore = score;
        best = t;
      }
    }
    return best;
  }

  function navKey(name) {
    const target = document.activeElement || document.body;
    const combo = NAV_COMBOS[name];
    if (combo) {
      for (const type of ["keydown", "keyup"]) {
        target.dispatchEvent(new KeyboardEvent(type, Object.assign({ code: combo.key, bubbles: true, cancelable: true, which: combo.keyCode }, combo)));
      }
      return { ok: true, error: null };
    }
    const targets = navTargets();
    if (targets.length === 0) return { ok: false, error: "nothing-focusable" };
    const current = navCurrent(targets);
    if (name === "Enter") {
      if (!current) return { ok: false, error: "nothing-focused" };
      current.el.click();
      return { ok: true, error: null };
    }
    if (name === "PageUp" || name === "PageDown") {
      let box = current ? current.el : document.body;
      while (box && !(box.scrollHeight > box.clientHeight + 8 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
      if (box) box.scrollBy(0, (name === "PageUp" ? -0.8 : 0.8) * box.clientHeight);
      return { ok: true, error: null };
    }
    let next = null;
    if (!current) next = targets[0];
    else if (name === "Tab" || name === "Shift+Tab") {
      const i = targets.indexOf(current) + (name === "Tab" ? 1 : -1);
      next = targets[(i + targets.length) % targets.length];
    } else if (NAV_DIRS[name]) next = navStep(targets, current, NAV_DIRS[name][0], NAV_DIRS[name][1]);
    else return { ok: false, error: "unknown-key" };
    if (next) navFocus(next.el);
    const label = next && typeof next.el.getAttribute === "function"
      ? next.el.getAttribute("aria-label") || next.el.getAttribute("data-list-item-id") || next.el.tagName
      : null;
    return { ok: true, error: null, focused: label ? String(label).slice(0, 60) : null };
  }

  // --- In-game notifications and incoming calls -------------------

  // Discord's web client posts a browser notification only with permission, and
  // applies its own rules first (DND, muted servers and channels, per-server
  // settings). Reporting "granted" and forwarding each one keeps those rules.
  function installNotificationShim() {
    function DeckyNotification(title, options) {
      notify({
        type: "notification",
        title: String(title || "Discord").slice(0, 100),
        body: String((options && options.body) || "").slice(0, 200),
      });
      this.title = title;
    }
    DeckyNotification.prototype.close = function () {};
    DeckyNotification.prototype.addEventListener = function () {};
    DeckyNotification.prototype.removeEventListener = function () {};
    DeckyNotification.permission = "granted";
    DeckyNotification.requestPermission = function (callback) {
      if (typeof callback === "function") callback("granted");
      return Promise.resolve("granted");
    };
    try {
      Object.defineProperty(window, "Notification", { value: DeckyNotification, configurable: true, writable: true });
    } catch (error) {
      noteError("notificationShim", error);
    }
  }

  // Discord turned its desktop notifications to NEVER while the page had no
  // permission. Turn them on once per device; a later choice in Discord stands.
  // Discord deletes window.localStorage, so the reference is taken at injection.
  const NOTIFY_FLAG = "decky-discord:notifications-enabled";
  let pageStorage = null;
  try {
    pageStorage = window.localStorage;
  } catch (error) {
    pageStorage = null;
  }

  function enableNotificationsOnce() {
    if (state.notificationsChecked || !pageStorage) return;
    try {
      if (pageStorage.getItem(NOTIFY_FLAG)) {
        state.notificationsChecked = true;
        return;
      }
      const user = state.stores.UserStore;
      let all = null;
      for (let c = user && user.constructor; c && !all; c = Object.getPrototypeOf(c)) {
        if (typeof c.getAll === "function") all = c.getAll();
      }
      const settings = Array.isArray(all)
        ? all.find((store) => typeof store.getName === "function" && store.getName() === "NotificationSettingsStore")
        : null;
      const dispatcher = findDispatcher();
      if (!settings || !dispatcher || typeof settings.getDesktopType !== "function") return;
      if (settings.getDesktopType() === "NEVER") {
        dispatcher.dispatch({ type: "NOTIFICATIONS_SET_DESKTOP_TYPE", desktopType: "ALL" });
      }
      pageStorage.setItem(NOTIFY_FLAG, "1");
      state.notificationsChecked = true;
    } catch (error) {
      noteError("enableNotifications", error);
    }
  }

  function callerName(channelId) {
    const { ChannelStore } = state.stores;
    try {
      const channel = ChannelStore && ChannelStore.getChannel(channelId);
      if (!channel) return "";
      if (channel.name) return String(channel.name);
      const ids = channel.recipients || [];
      return userName(ids[0]);
    } catch (error) {
      noteError("callerName", error);
      return "";
    }
  }

  // Who an action rings. Discord's CallStore reads the keys of `ongoingRings`
  // (user id -> ring); `ringing` is the store's own array form.
  function ringedIds(action) {
    if (action && action.ongoingRings && typeof action.ongoingRings === "object") return Object.keys(action.ongoingRings);
    return action && Array.isArray(action.ringing) ? action.ringing.map(String) : [];
  }

  // Discord's CallStore follows these actions.
  function onCallAction(action) {
    const channelId = action && action.channelId ? String(action.channelId) : null;
    if (!channelId) return;
    const me = currentUser();
    const ringingMe = !!me && ringedIds(action).includes(String(me.id));
    if (ringingMe) {
      state.lastCall = action;
      if (state.ringingChannel === channelId) return;
      state.ringingChannel = channelId;
      notify({ type: "call", ringing: true, channelId, caller: callerName(channelId).slice(0, 100) });
    } else if (state.ringingChannel === channelId) {
      state.ringingChannel = null;
      notify({ type: "call", ringing: false, channelId });
    }
  }

  function watchCalls() {
    if (state.callsWatched) return;
    const dispatcher = findDispatcher();
    if (!dispatcher || typeof dispatcher.subscribe !== "function") return;
    state.callsWatched = true;
    for (const type of ["CALL_CREATE", "CALL_UPDATE", "CALL_DELETE"]) {
      try {
        dispatcher.subscribe(type, onCallAction);
      } catch (error) {
        noteError("watchCalls", error);
      }
    }
  }

  // Answering a DM call is joining its channel's voice.
  function answerCall(channelId) {
    if (!SNOWFLAKE.test(String(channelId))) return { ok: false, error: "invalid-channel" };
    const dispatcher = findDispatcher();
    if (!dispatcher) return { ok: false, error: "no-dispatcher" };
    try {
      dispatcher.dispatch({ type: VOICE_SELECT_ACTION, guildId: null, channelId: String(channelId) });
    } catch (error) {
      return { ok: false, error: "dispatch-failed: " + String((error && error.message) || error).slice(0, 100) };
    }
    return { ok: true, error: null };
  }

  // ponytail: stops the ring on this device only; telling the caller needs
  // Discord's stop-ringing REST action creator, which the store finder does not locate yet.
  function declineCall(channelId) {
    const me = currentUser();
    const last = state.lastCall;
    const dispatcher = findDispatcher();
    if (dispatcher && me && last && String(last.channelId) === String(channelId)) {
      const ongoingRings = {};
      for (const id of ringedIds(last)) if (id !== String(me.id)) ongoingRings[id] = (last.ongoingRings || {})[id] || {};
      try {
        dispatcher.dispatch(Object.assign({}, last, { type: "CALL_UPDATE", ongoingRings, ringing: Object.keys(ongoingRings) }));
      } catch (error) {
        noteError("declineCall", error);
      }
    }
    onCallAction({ channelId, ringing: [] });
    return { ok: true, error: null };
  }

  // Steam does not raise its on-screen keyboard for third-party pages, so the
  // frontend does it when told that a text field was tapped (password login).
  function onEditableInteraction(event) {
    if (document.visibilityState !== "visible") return;
    const target = event.target;
    if (!target || !target.tagName) return;
    const editable =
      target.tagName === "TEXTAREA" ||
      target.isContentEditable ||
      (target.tagName === "INPUT" && !/^(checkbox|radio|button|submit|file|range)$/.test(target.type));
    if (!editable) return;
    const now = Date.now();
    if (now - state.lastInputNotify < 500) return;
    state.lastInputNotify = now;
    notify({ type: "input-focus" });
  }

  // --- Chat: recent messages and sending text --------------------------------
  // Chat stores come from the shared store finder (stores.js), like the friends,
  // guild and channel stores: this section never scans require.c itself and
  // never clears captured modules.

  const CHAT_STORES = ["SelectedChannelStore", "MessageStore", "MessageActions"];
  const MAX_CHAT_MESSAGES = 50;
  const MAX_CHAT_CHARS = 2000;
  const SNAPSHOT_CHAT_MESSAGES = 20;
  const SENT_CHECK_ATTEMPTS = 4;
  const SENT_CHECK_MS = 250;

  // Scans only for the chat stores still missing, then reads the live map.
  function chatStores() {
    storeFinder.find(CHAT_STORES);
    const found = storeFinder.all();
    return {
      channel: found.SelectedChannelStore || null,
      messages: found.MessageStore || null,
      actions: found.MessageActions || null,
      guild: found.GuildStore || null,
    };
  }

  function chatStoreFlags(chat) {
    return { channel: !!chat.channel, guild: !!chat.guild, messages: !!chat.messages, actions: !!chat.actions };
  }

  function openChannelId(chat) {
    try {
      const id = chat.channel.getChannelId();
      return id ? String(id) : null;
    } catch (error) {
      noteError("channelId", error);
      return null;
    }
  }

  function toMessageArray(collection) {
    if (!collection) return [];
    if (Array.isArray(collection._array)) return collection._array;
    if (typeof collection.toArray === "function") return collection.toArray();
    if (Array.isArray(collection)) return collection;
    return [];
  }

  function toChatMessage(message) {
    const author = message.author || {};
    const stamp = message.timestamp;
    const millis = stamp && typeof stamp.valueOf === "function" ? Number(stamp.valueOf()) : NaN;
    return {
      id: String(message.id || ""),
      author: author.globalName || author.username || "Unknown",
      content: typeof message.content === "string" ? message.content.slice(0, MAX_CHAT_CHARS) : "",
      timestamp: Number.isFinite(millis) ? millis : null,
    };
  }

  function recentMessages(limit) {
    const chat = chatStores();
    const stores = chatStoreFlags(chat);
    if (!chat.channel) return { ok: false, error: "channel-store-missing", channelId: null, messages: [], stores };
    const channelId = openChannelId(chat);
    if (!channelId) return { ok: true, error: null, channelId: null, messages: [], stores };
    if (!chat.messages) return { ok: false, error: "message-store-missing", channelId, messages: [], stores };
    const wanted = Math.max(1, Math.min(MAX_CHAT_MESSAGES, Math.floor(Number(limit)) || SNAPSHOT_CHAT_MESSAGES));
    const all = toMessageArray(chat.messages.getMessages(channelId));
    return { ok: true, error: null, channelId, messages: all.slice(-wanted).map(toChatMessage), stores };
  }

  // A read failure must not take the whole snapshot down with it.
  function snapshotChat() {
    try {
      return recentMessages(SNAPSHOT_CHAT_MESSAGES);
    } catch (error) {
      noteError("chat", error);
      return { ok: false, error: "chat-read-failed", channelId: null, messages: [], stores: chatStoreFlags(chatStores()) };
    }
  }

  function sentMessageVisible(messages, channelId, content, userId) {
    const recent = toMessageArray(messages.getMessages(channelId)).slice(-10);
    return recent.some((m) => m && m.content === content && m.author && String(m.author.id) === userId);
  }

  // Polls the message store. Timers are throttled in hidden tabs, so each check
  // waits on a timer and the backend awaits the whole chain.
  function confirmSent(messages, channelId, content, userId, attemptsLeft) {
    if (sentMessageVisible(messages, channelId, content, userId)) return true;
    if (attemptsLeft <= 0) return false;
    return new Promise((resolve) => setTimeout(resolve, SENT_CHECK_MS)).then(() =>
      confirmSent(messages, channelId, content, userId, attemptsLeft - 1),
    );
  }

  // Resolves to {ok, error}. ok is true only once the message is seen in the
  // message store: a rejected or unseen send is never reported as sent.
  function sendChatMessage(text) {
    if (typeof text !== "string" || !text.trim() || text.length > MAX_CHAT_CHARS) {
      return { ok: false, error: "invalid-text" };
    }
    const chat = chatStores();
    if (!chat.channel) return { ok: false, error: "channel-store-missing" };
    const channelId = openChannelId(chat);
    if (!channelId) return { ok: false, error: "no-open-channel" };
    if (!chat.messages) return { ok: false, error: "message-store-missing" };
    if (!chat.actions) return { ok: false, error: "message-action-missing" };
    const me = currentUser();
    if (!me) return { ok: false, error: "not-logged-in" };
    const content = text.trim();
    return Promise.resolve()
      .then(() =>
        // Discord's action reads the 4th argument (its options); without it the
        // call throws "Cannot read properties of undefined (reading 'nonce')".
        chat.actions.sendMessage(
          channelId,
          { content, validNonShortcutEmojis: [], invalidEmojis: [], tts: false },
          undefined,
          {},
        ),
      )
      .then(
        () => confirmSent(chat.messages, channelId, content, me.id, SENT_CHECK_ATTEMPTS),
        (error) => ({ ok: false, error: String((error && error.message) || error) }),
      )
      .then((result) => {
        if (result === true) return { ok: true, error: null };
        if (result === false) return { ok: false, error: "not-confirmed" };
        return result;
      });
  }

  // --- Entry points ----------------------------------------------------------

  function effectiveMicSource() {
    if (state.mic === "granted" || state.nativeGum === "ok") return "native";
    if (state.relayStatus === "connected") return "webrtc-relay";
    if (state.relayStatus === "failed" || state.mic === "denied") return "blocked";
    return state.micSource;
  }

  function snapshot() {
    findStores();
    const user = currentUser();
    const { friends, total } = user ? readFriends() : { friends: [], total: 0 };
    const guilds = user ? readGuilds() : { selectedId: null, list: [], total: 0 };
    const channels = user ? readChannels(guilds.selectedId) : { guildId: null, list: [], total: 0 };
    const voice = readVoice();
    syncMicGate(voice);
    const now = Date.now();
    const modules = storeFinder.stats();
    return {
      ok: true,
      ready: !!storeFinder.require(),
      loggedIn: !!user,
      path: location.pathname,
      user,
      friends,
      friendTotal: total,
      guilds,
      channels,
      chat: snapshotChat(),
      voice,
      status: user ? readStatus() : null,
      activity: state.activity || null,
      voiceChannel: user ? readVoiceChannel() : { id: null, name: null, guildId: null, members: [] },
      diag: {
        visibility: document.visibilityState,
        uptimeSec: Math.round((now - state.startedAt) / 1000),
        // A 1 s interval that fires late shows how hard the hidden tab is throttled.
        timerMaxGapMs:
          now - state.startedAt > TIMER_WARMUP_MS ? Math.max(state.maxGap, now - state.lastTick) : 0,
        micPermission: state.mic,
        nativeGum: state.nativeGum,
        micSource: effectiveMicSource(),
        micRelay: state.micRelayHop,
        relaySuspended: state.relaySuspended,
        reacquires: state.reacquires,
        sharedJsMic: state.sharedJsMic,
        lastMute: state.lastMute,
        audio: audioSummary(),
        lastVoiceAction: state.lastVoiceAction,
        stores: BRIDGE_STORES.filter((name) => state.stores[name]),
        discovery: storeFinder.discovery().summary,
        modules: {
          chunks: modules.chunks,
          runtimes: modules.runtimes,
          factories: modules.factories,
          cached: modules.cached,
          examined: modules.examined,
          matched: modules.matched,
          matchedIds: modules.matchedIds,
          captured: modules.captured,
          failed: modules.failed,
          installedChunks: modules.installedChunks,
        },
        errors: state.errors.slice(),
      },
    };
  }

  function clickMute() {
    const switches = panelSwitches();
    if (!switches) return false;
    switches.mute.click();
    return true;
  }

  function saveMuteDiag(entry) {
    state.lastMute = {
      ok: Boolean(entry.ok),
      method: entry.method || null,
      before: typeof entry.before === "boolean" ? entry.before : null,
      mute: typeof entry.mute === "boolean" ? entry.mute : null,
      error: entry.error || null,
    };
    return state.lastMute;
  }

  function toggleMute() {
    findStores();
    const before = readVoice();
    syncMicGate(before);
    const dispatcher = findDispatcher();
    let method;
    if (dispatcher) {
      // The same action Discord's own mute button dispatches.
      const pending = dispatcher.dispatch({
        type: "AUDIO_TOGGLE_SELF_MUTE",
        context: "default",
        syncRemote: true,
      });
      if (pending && typeof pending.catch === "function") {
        pending.catch((error) => noteError("toggleMute", error));
      }
      method = "flux";
    } else if (clickMute()) {
      method = "dom";
    } else {
      saveMuteDiag({ ok: false, method: null, before: before.mute, mute: before.mute, error: "no-mute-control" });
      return { ok: false, error: "no-mute-control" };
    }
    const after = readVoice();
    syncMicGate(after);
    const result = { ok: true, method, before: before.mute, mute: after.mute };
    saveMuteDiag({
      ok: after.mute !== before.mute,
      method,
      before: before.mute,
      mute: after.mute,
      error: after.mute === before.mute ? "pending" : null,
    });
    return result;
  }

  function toggleMuteDom() {
    const before = readVoice();
    syncMicGate(before);
    if (!clickMute()) {
      saveMuteDiag({ ok: false, method: "dom", before: before.mute, mute: before.mute, error: "no-mute-control" });
      return { ok: false, error: "no-mute-control" };
    }
    const after = readVoice();
    syncMicGate(after);
    saveMuteDiag({
      ok: after.mute !== before.mute,
      method: "dom",
      before: before.mute,
      mute: after.mute,
      error: after.mute === before.mute ? "pending" : null,
    });
    return { ok: true, method: "dom", before: before.mute, mute: after.mute };
  }

  function recordMute(entry) {
    if (!entry || typeof entry !== "object") return { ok: false, error: "invalid-mute-diag" };
    let error = typeof entry.error === "string" && entry.error ? entry.error : null;
    const before = typeof entry.before === "boolean" ? entry.before : null;
    const mute = typeof entry.mute === "boolean" ? entry.mute : null;
    if (
      !entry.ok &&
      before === true &&
      mute === true &&
      state.mic !== "granted" &&
      state.nativeGum !== "ok" &&
      state.relayStatus !== "connected"
    ) {
      error = "no-mic-access";
    }
    const saved = saveMuteDiag({
      ok: Boolean(entry.ok),
      method: entry.method,
      before,
      mute,
      error,
    });
    return Object.assign({ ok: true }, saved);
  }

  // --- Microphone permission & SharedJSContext WebRTC relay -----------------
  // WebRTC relay pattern follows marios8543/Deckcord (BSD-3-Clause, credit
  // @aagaming): SharedJSContext captures the local microphone and answers a
  // loopback RTCPeerConnection offer from the Discord tab.

  const nativePermissions = navigator.permissions;
  const nativePermissionsQuery =
    nativePermissions && typeof nativePermissions.query === "function"
      ? nativePermissions.query.bind(nativePermissions)
      : null;

  function queryNativeMic() {
    if (!nativePermissionsQuery) return Promise.resolve(state.mic);
    try {
      return nativePermissionsQuery({ name: "microphone" }).then(
        (status) => {
          state.mic = status.state;
          if (status.state === "granted") state.micSource = "native";
          status.onchange = () => {
            state.mic = status.state;
            if (status.state === "granted") state.micSource = "native";
          };
          return status.state;
        },
        (error) => {
          noteError("mic", error);
          return state.mic;
        },
      );
    } catch (error) {
      noteError("mic", error);
      return Promise.resolve(state.mic);
    }
  }

  function closeMicRelay(reason) {
    if (state.relayPending) {
      const reject = state.relayPending.reject;
      clearTimeout(state.relayPending.timer);
      state.relayPending = null;
      if (reason) reject(reason);
    }
    if (state.relayPc) {
      try {
        state.relayPc.close();
      } catch (error) {
        // ignore close errors
      }
      state.relayPc = null;
    }
    detachRelaySink();
    state.relayStream = null;
  }

  // Chromium feeds a remote WebRTC track into WebAudio as silence unless the
  // stream is also playing in a media element. Discord's mic path is WebAudio,
  // so the relay stream gets a muted <audio> sink.
  function attachRelaySink(stream) {
    detachRelaySink();
    if (typeof Audio !== "function") return;
    try {
      const sink = new Audio();
      sink.muted = true;
      sink.srcObject = stream;
      const played = sink.play();
      // AbortError only means a newer sink replaced this one before it started.
      if (played && typeof played.catch === "function") {
        played.catch((error) => {
          if (!error || error.name !== "AbortError") noteError("relaySink", error);
        });
      }
      state.relaySink = sink;
    } catch (error) {
      noteError("relaySink", error);
    }
  }

  function detachRelaySink() {
    if (!state.relaySink) return;
    try {
      state.relaySink.pause();
      state.relaySink.srcObject = null;
    } catch (error) {
      // ignore sink teardown errors
    }
    state.relaySink = null;
  }

  function stopSilentRelayStream() {
    if (state.silentStream && typeof state.silentStream.getTracks === "function") {
      try {
        for (const track of state.silentStream.getTracks()) {
          if (typeof track.stop === "function") track.stop();
          if (typeof Event === "function" && typeof track.dispatchEvent === "function") {
            track.dispatchEvent(new Event("ended"));
          }
        }
      } catch (error) {
        // ignore stop errors
      }
    }
    state.silentStream = null;
    if (state.silentCtx && typeof state.silentCtx.close === "function") {
      try {
        state.silentCtx.close();
      } catch (error) {
        // ignore close errors
      }
    }
    state.silentCtx = null;
  }

  function makeSyntheticSilentStream() {
    const track = {
      kind: "audio",
      id: "decky-silent-mic",
      label: "Muted / Out-of-voice placeholder",
      enabled: true,
      muted: true,
      readyState: "live",
      onended: null,
      stop() {
        this.readyState = "ended";
        if (typeof this.onended === "function") this.onended();
      },
    };
    return {
      id: "decky-silent-stream",
      active: true,
      getTracks: () => [track],
      getAudioTracks: () => [track],
      getVideoTracks: () => [],
    };
  }

  // While muted or outside a voice channel, satisfy Discord's getUserMedia
  // probes (e.g. unmuting before joining a call) with a zero-capture silent
  // stream so Discord flips mute immediately without opening a SharedJSContext
  // capture stream or waiting on a parked offer timeout.
  function acquireSilentRelayStream() {
    if (
      state.silentStream &&
      typeof state.silentStream.getAudioTracks === "function" &&
      state.silentStream.getAudioTracks().some((track) => track.readyState === "live")
    ) {
      return state.silentStream;
    }
    stopSilentRelayStream();
    const AudioCtx =
      typeof AudioContext === "function"
        ? AudioContext
        : typeof webkitAudioContext === "function"
          ? webkitAudioContext
          : null;
    if (AudioCtx) {
      try {
        const ctx = new AudioCtx();
        if (typeof ctx.createMediaStreamDestination === "function") {
          const dest = ctx.createMediaStreamDestination();
          const tracks =
            dest && dest.stream && typeof dest.stream.getAudioTracks === "function"
              ? dest.stream.getAudioTracks()
              : [];
          if (tracks.length > 0) {
            state.silentCtx = ctx;
            state.silentStream = dest.stream;
            return dest.stream;
          }
        }
        if (typeof ctx.close === "function") ctx.close();
      } catch (error) {
        noteError("silentStream", error);
      }
    }
    state.silentStream = makeSyntheticSilentStream();
    return state.silentStream;
  }

  // The frontend releases the SharedJSContext mic while muted or
  // out of voice. Mirror that here: while suspended the tab-side relay stream
  // is dropped, so an unmute or voice join re-solicits a fresh offer instead of
  // reusing a dead relay.
  function trackMicGate(mute, deaf, outOfVoice) {
    const shouldSuspend = mute === true || deaf === true || outOfVoice === true;
    if (shouldSuspend === state.relaySuspended) return;
    state.relaySuspended = shouldSuspend;
    if (!shouldSuspend) {
      stopSilentRelayStream();
      return;
    }
    closeMicRelay();
    state.relayStatus = "idle";
    state.micRelayHop = "idle";
    state.micSource = "unknown";
  }

  function syncMicGate(voice) {
    if (!voice) return;
    trackMicGate(voice.mute === true, voice.deaf === true, voice.inVoice === false);
  }

  function requestMicRelay() {
    if (state.relaySuspended) {
      return { ok: false, error: "relay-suspended" };
    }
    // Keep any already-live relay stream or in-flight offer (e.g. if Discord
    // already called getUserMedia right as the gate resumed).
    const pending = requestMicRelayStream();
    if (pending && typeof pending.catch === "function") pending.catch(() => {});
    return { ok: true, relay: state.relayStatus, pending: Boolean(pending && typeof pending.catch === "function") };
  }

  // A relay restart (unmute after a muted release, or a first unmute) gives the
  // tab a new stream, but Discord keeps the one it already has. Switching its
  // input device away and back makes it call getUserMedia again.
  function reacquireDiscordInput() {
    const dispatcher = findDispatcher();
    const media = state.stores.MediaEngineStore;
    if (!dispatcher || !media || typeof media.getInputDeviceId !== "function") {
      noteError("reacquire", "dispatcher or MediaEngineStore missing");
      return false;
    }
    const id = media.getInputDeviceId();
    const devices = typeof media.getInputDevices === "function" ? Object.keys(media.getInputDevices() || {}) : [];
    const other = devices.find((d) => d !== id);
    try {
      dispatcher.dispatch({ type: "AUDIO_SET_INPUT_DEVICE", id: other || id });
      if (other) setTimeout(() => dispatcher.dispatch({ type: "AUDIO_SET_INPUT_DEVICE", id }), REACQUIRE_RESTORE_MS);
    } catch (error) {
      noteError("reacquire", error);
      return false;
    }
    state.reacquires += 1;
    return true;
  }

  function makeMicError(message) {
    try {
      return new DOMException(message, "NotAllowedError");
    } catch (error) {
      const err = new Error(message);
      err.name = "NotAllowedError";
      return err;
    }
  }

  function requestMicRelayStream() {
    if (
      state.relayStream &&
      typeof state.relayStream.getAudioTracks === "function" &&
      state.relayStream.getAudioTracks().some((track) => track.readyState === "live")
    ) {
      state.relayStatus = "connected";
      state.micSource = "webrtc-relay";
      return Promise.resolve(state.relayStream);
    }
    if (state.relayPending) return state.relayPending.promise;
    if (typeof RTCPeerConnection !== "function" || typeof window[BINDING] !== "function") {
      state.relayStatus = "failed";
      state.micSource = "blocked";
      state.micRelayHop = "unavailable";
      return Promise.reject(makeMicError("WebRTC mic relay unavailable"));
    }

    closeMicRelay();
    state.relayStatus = "connecting";
    state.micRelayHop = "creating-offer";
    state.relaySessionId += 1;
    const sessionId = state.relaySessionId;

    let resolvePending;
    let rejectPending;
    const promise = new Promise((resolve, reject) => {
      resolvePending = resolve;
      rejectPending = reject;
    });

    const timer = setTimeout(() => {
      if (state.relayPending && state.relayPending.sessionId === sessionId) {
        state.relayStatus = "failed";
        state.micSource = "blocked";
        state.micRelayHop = "offer-timeout";
        noteError("micRelay", "timed out waiting for SharedJSContext mic relay (offer-timeout)");
        closeMicRelay(makeMicError("Timed out waiting for microphone relay"));
      }
    }, MIC_RELAY_TIMEOUT_MS);

    state.relayPending = {
      sessionId,
      promise,
      resolve: resolvePending,
      reject: rejectPending,
      timer,
    };

    try {
      const pc = new RTCPeerConnection(null);
      state.relayPc = pc;

      const acceptStream = (stream) => {
        if (!stream) return;
        const tracks = typeof stream.getAudioTracks === "function" ? stream.getAudioTracks() : [];
        if (tracks.length === 0) return;
        for (const track of tracks) {
          // Keep the relay track alive across Discord permission probes / mute toggles.
          track.stop = () => {};
        }
        state.relayStream = stream;
        attachRelaySink(stream);
        if (state.handedStream && state.handedStream !== stream) reacquireDiscordInput();
        state.relayStatus = "connected";
        state.micSource = "webrtc-relay";
        state.micRelayHop = "connected";
        state.sharedJsMic = "granted";
        if (state.relayPending && state.relayPending.sessionId === sessionId) {
          clearTimeout(state.relayPending.timer);
          const resolve = state.relayPending.resolve;
          state.relayPending = null;
          resolve(stream);
        }
      };

      pc.ontrack = (ev) => {
        const stream = (ev.streams && ev.streams[0]) || (typeof MediaStream === "function" ? new MediaStream([ev.track]) : null);
        acceptStream(stream);
      };
      pc.onaddstream = (ev) => {
        acceptStream(ev && ev.stream);
      };
      let gathered = false;
      let finishGather;
      let gatherTimer;
      const gatherPromise = new Promise((resolve) => {
        finishGather = () => {
          if (gathered) return;
          gathered = true;
          clearTimeout(gatherTimer);
          resolve();
        };
      });
      pc.onicecandidate = (ev) => {
        if (!ev || !ev.candidate) finishGather();
      };
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === "complete") finishGather();
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "failed" && state.relayPending && state.relayPending.sessionId === sessionId) {
          state.relayStatus = "failed";
          state.micSource = "blocked";
          state.micRelayHop = "ice-failed";
          closeMicRelay(makeMicError("WebRTC mic relay connection failed"));
        }
      };

      Promise.resolve()
        .then(() => pc.createOffer({ offerToReceiveVideo: false, offerToReceiveAudio: true }))
        .then((offer) =>
          Promise.resolve(pc.setLocalDescription(offer)).then(() => {
            if (pc.iceGatheringState !== "new" && pc.iceGatheringState !== "gathering") {
              finishGather();
            } else {
              gatherTimer = setTimeout(finishGather, ICE_GATHER_TIMEOUT_MS);
            }
            return gatherPromise.then(() => pc.localDescription || offer);
          }),
        )
        .then((offer) => {
          if (state.relaySessionId !== sessionId) return;
          state.micRelayHop = "offer-sent";
          notify({
            type: "state",
            state: {
              webrtc: {
                offer: { type: offer.type, sdp: offer.sdp },
              },
            },
          });
        })
        .catch((error) => {
          if (state.relayPending && state.relayPending.sessionId === sessionId) {
            state.relayStatus = "failed";
            state.micSource = "blocked";
            state.micRelayHop = "offer-error";
            noteError("micRelay", error);
            closeMicRelay(makeMicError((error && error.message) || "Mic relay offer failed"));
          }
        });
    } catch (error) {
      state.relayStatus = "failed";
      state.micSource = "blocked";
      state.micRelayHop = "init-error";
      noteError("micRelay", error);
      closeMicRelay(makeMicError((error && error.message) || "Mic relay init failed"));
    }

    return promise;
  }

  function micWebrtcAnswer(answer) {
    if (
      !answer ||
      typeof answer !== "object" ||
      answer.type !== "answer" ||
      typeof answer.sdp !== "string" ||
      !answer.sdp
    ) {
      return { ok: false, error: "invalid-answer" };
    }
    const pc = state.relayPc;
    if (!pc) return { ok: false, error: "no-peer-connection" };
    state.micRelayHop = "answer-received";
    const desc = typeof RTCSessionDescription === "function" ? new RTCSessionDescription(answer) : answer;
    Promise.resolve(pc.setRemoteDescription(desc)).catch((error) => {
      noteError("micRelay", error);
    });
    return { ok: true };
  }

  function installMicHooks() {
    if (nativePermissions && nativePermissionsQuery) {
      try {
        nativePermissions.query = function (descriptor) {
          if (descriptor && descriptor.name === "microphone") {
            return queryNativeMic().then((nativeState) => {
              if (nativeState === "granted" || state.relayStatus === "failed") {
                return nativePermissionsQuery(descriptor);
              }
              return {
                name: "microphone",
                state: "granted",
                onchange: null,
                addEventListener() {},
                removeEventListener() {},
                dispatchEvent() { return true; },
              };
            });
          }
          return nativePermissionsQuery(descriptor);
        };
      } catch (error) {
        noteError("permHook", error);
      }
    }

    const mediaDevices = navigator.mediaDevices;
    const nativeGetUserMedia =
      mediaDevices && typeof mediaDevices.getUserMedia === "function"
        ? mediaDevices.getUserMedia.bind(mediaDevices)
        : null;

    function probeNativeGetUserMedia() {
      if (!nativeGetUserMedia) {
        state.nativeGum = "unavailable";
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          state.nativeGum = "timeout";
        }
      }, NATIVE_GUM_PROBE_MS);
      try {
        Promise.resolve(nativeGetUserMedia({ audio: true })).then(
          (stream) => {
            clearTimeout(timer);
            if (stream && typeof stream.getTracks === "function") {
              try {
                stream.getTracks().forEach((track) => track.stop());
              } catch (error) {
                // ignore stop errors
              }
            }
            if (!settled) {
              settled = true;
              state.nativeGum = "ok";
              state.micSource = "native";
            }
          },
          (error) => {
            clearTimeout(timer);
            if (!settled) {
              settled = true;
              const name = (error && error.name) || "Error";
              const msg = error && error.message ? " " + error.message : "";
              state.nativeGum = ("error: " + name + msg).slice(0, 120);
            }
          },
        );
      } catch (error) {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          state.nativeGum = ("error: " + String((error && error.message) || error)).slice(0, 120);
        }
      }
    }

    if (nativeGetUserMedia) {
      try {
        mediaDevices.getUserMedia = function (constraints) {
          if (!constraints || !constraints.audio) {
            return nativeGetUserMedia(constraints);
          }
          return queryNativeMic().then((nativeState) => {
            if (nativeState === "granted" || state.nativeGum === "ok") {
              state.micSource = "native";
              return nativeGetUserMedia(constraints);
            }
            const next = state.relaySuspended ? acquireSilentRelayStream() : requestMicRelayStream();
            return Promise.resolve(next).then((stream) => {
              state.handedStream = stream;
              return stream;
            });
          });
        };
      } catch (error) {
        noteError("gumHook", error);
      }
    }

    if (mediaDevices && typeof mediaDevices.enumerateDevices === "function") {
      const nativeEnumerateDevices = mediaDevices.enumerateDevices.bind(mediaDevices);
      try {
        mediaDevices.enumerateDevices = function () {
          return nativeEnumerateDevices().then(
            (devices) => {
              const list = Array.isArray(devices) ? devices : [];
              const hasNamedAudioInput = list.some(
                (d) => d && d.kind === "audioinput" && d.deviceId && d.deviceId !== "",
              );
              if (
                !hasNamedAudioInput &&
                state.mic !== "granted" &&
                state.nativeGum !== "ok" &&
                state.relayStatus !== "failed"
              ) {
                return list
                  .filter((d) => !(d && d.kind === "audioinput" && !d.deviceId))
                  .concat([
                    {
                      deviceId: "default",
                      kind: "audioinput",
                      label: "Default Microphone (Steam Relay)",
                      groupId: "default",
                      toJSON() {
                        return {
                          deviceId: this.deviceId,
                          kind: this.kind,
                          label: this.label,
                          groupId: this.groupId,
                        };
                      },
                    },
                  ]);
              }
              return list;
            },
            () => [],
          );
        };
      } catch (error) {
        noteError("enumHook", error);
      }
    }
    return probeNativeGetUserMedia;
  }

  const runNativeGumProbe = installMicHooks();
  installNotificationShim();

  // --- Audio settings: deafen, output device/volume, per-user volume ---------
  // Same pattern as mute: Discord's own Flux action where we can find the
  // dispatcher, then read the store back. No microphone code is involved.
  // Action type names and store getters are not verified against a live
  // client yet; the diag records which ones answered (see audio.lastAction).

  const VOLUME_MIN = 0;
  const VOLUME_MAX = 200;
  const DEVICE_ID_MAX = 200;
  const USER_ID_MAX = 40;
  const SENSITIVITY_MIN = -100;
  const SENSITIVITY_MAX = 0;

  // Voice-processing settings, as Discord's web client handles them (checked
  // on a GPD Win 4, Dec 2026): noise suppression and echo cancellation take
  // { enabled }; sensitivity lives in the voice-activity mode options and is
  // set with AUDIO_SET_MODE carrying the whole options object. A wrong field
  // stores undefined in Discord's settings, so the shapes matter. Keep the
  // keys in sync with VOICE_SETTINGS in py_modules/decky_discord/protocol.py.
  const modeOptions = () => {
    const options = callMedia("getModeOptions");
    return options && typeof options === "object" ? options : null;
  };
  // null when the current mode cannot be read: dispatching then would wipe it.
  const modeAction = (patch) => {
    const mode = callMedia("getMode");
    const options = modeOptions();
    if (typeof mode !== "string" || !options) return null;
    return { type: "AUDIO_SET_MODE", context: "default", mode, options: { ...options, ...patch } };
  };
  const VOICE_SETTINGS = {
    noiseSuppression: {
      kind: "bool",
      read: () => callMedia("getNoiseSuppression"),
      action: (enabled) => ({ type: "AUDIO_SET_NOISE_SUPPRESSION", enabled }),
    },
    echoCancellation: {
      kind: "bool",
      read: () => callMedia("getEchoCancellation"),
      action: (enabled) => ({ type: "AUDIO_SET_ECHO_CANCELLATION", enabled }),
    },
    autoSensitivity: {
      kind: "bool",
      read: () => modeOptions()?.autoThreshold,
      action: (autoThreshold) => modeAction({ autoThreshold }),
    },
    sensitivity: {
      kind: "number",
      read: () => modeOptions()?.threshold,
      action: (threshold) => modeAction({ threshold }),
    },
  };
  const hasVoiceSetting = (key) => Object.prototype.hasOwnProperty.call(VOICE_SETTINGS, key);

  function callMedia(method, ...args) {
    const media = state.stores.MediaEngineStore;
    if (!media || typeof media[method] !== "function") return undefined;
    try {
      return media[method](...args);
    } catch (error) {
      noteError("audio " + method, error);
      return undefined;
    }
  }

  function numOrNull(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }

  function strOrNull(value) {
    return typeof value === "string" && value ? value.slice(0, DEVICE_ID_MAX) : null;
  }

  function sameValue(a, b) {
    if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) < 0.5;
    return a === b;
  }

  function outputDeviceList() {
    const raw = callMedia("getOutputDevices");
    let entries = [];
    if (Array.isArray(raw)) {
      entries = raw.map((d) => (d && typeof d === "object" ? { id: d.id ?? d.deviceId, name: d.name ?? d.label } : { id: d }));
    } else if (raw && typeof raw === "object") {
      entries = Object.keys(raw).map((key) => {
        const d = raw[key];
        return { id: (d && typeof d === "object" && (d.id ?? d.deviceId)) || key, name: d && typeof d === "object" ? d.name ?? d.label : null };
      });
    }
    return entries
      .filter((d) => typeof d.id === "string" && d.id)
      .slice(0, 20)
      .map((d) => ({ id: d.id.slice(0, DEVICE_ID_MAX), name: typeof d.name === "string" ? d.name.slice(0, 60) : null }));
  }

  // Current value for one audio setting, read straight from the store.
  function readVoiceSetting(key) {
    const spec = VOICE_SETTINGS[key];
    const raw = spec.read();
    if (spec.kind === "bool") return typeof raw === "boolean" ? raw : null;
    return numOrNull(raw);
  }

  function readAudioValue(kind, arg) {
    if (hasVoiceSetting(kind)) return readVoiceSetting(kind);
    if (kind === "deaf") return readVoice().deaf;
    if (kind === "outputVolume") return numOrNull(callMedia("getOutputVolume"));
    if (kind === "outputDeviceId") return strOrNull(callMedia("getOutputDeviceId"));
    if (kind === "userVolume") return numOrNull(callMedia("getLocalVolume", String(arg)));
    return null;
  }

  function audioSummary() {
    const media = state.stores.MediaEngineStore;
    const devices = media ? outputDeviceList() : [];
    return {
      source: media ? "store" : null,
      deaf: readAudioValue("deaf"),
      outputVolume: readAudioValue("outputVolume"),
      outputDeviceId: readAudioValue("outputDeviceId"),
      outputDevices: devices,
      voice: media ? readVoiceSettings() : null,
      lastAction: state.lastAudio,
    };
  }

  function readVoiceSettings() {
    const out = {};
    Object.keys(VOICE_SETTINGS).forEach((key) => {
      out[key] = readVoiceSetting(key);
    });
    return out;
  }

  function dispatchAudio(action) {
    const dispatcher = findDispatcher();
    if (!dispatcher) return false;
    const pending = dispatcher.dispatch(Object.assign({ context: "default" }, action));
    if (pending && typeof pending.catch === "function") {
      pending.catch((error) => noteError(action.type, error));
    }
    return true;
  }

  // Records the outcome. "pending" means dispatched but not yet visible in the
  // store; the backend re-reads once before it gives up.
  function audioOutcome(name, method, requested, before, kind, arg, expected, detail) {
    const value = readAudioValue(kind, arg);
    const matched = sameValue(value, expected);
    const entry = {
      action: name,
      ok: matched,
      method,
      requested,
      before,
      value,
      error: matched ? null : "pending",
      detail: typeof detail === "string" ? detail.slice(0, 80) : null,
    };
    state.lastAudio = entry;
    // ok: the action was dispatched; matched: the store shows the requested value yet.
    return Object.assign({}, entry, { ok: true, matched });
  }

  function audioFailure(name, requested, error) {
    const entry = { action: name, ok: false, method: null, requested, before: null, value: null, error };
    state.lastAudio = entry;
    return Object.assign({}, entry, { matched: false });
  }

  function toggleDeafen() {
    findStores();
    const before = readVoice().deaf;
    if (before === null) return audioFailure("deafen", null, "no-voice-state");
    let method;
    if (dispatchAudio({ type: "AUDIO_TOGGLE_SELF_DEAF", syncRemote: true })) {
      method = "flux";
    } else {
      const switches = panelSwitches();
      if (!switches) return audioFailure("deafen", null, "no-deafen-control");
      switches.deaf.click();
      method = "dom";
    }
    return audioOutcome("deafen", method, null, before, "deaf", null, !before);
  }

  function setOutputVolume(volume) {
    findStores();
    if (typeof volume !== "number" || !Number.isFinite(volume) || volume < VOLUME_MIN || volume > VOLUME_MAX) {
      return audioFailure("outputVolume", volume, "invalid-volume");
    }
    const before = readAudioValue("outputVolume");
    if (!state.stores.MediaEngineStore) return audioFailure("outputVolume", volume, "no-media-store");
    if (!dispatchAudio({ type: "AUDIO_SET_OUTPUT_VOLUME", volume })) {
      return audioFailure("outputVolume", volume, "no-dispatcher");
    }
    return audioOutcome("outputVolume", "flux", volume, before, "outputVolume", null, volume);
  }

  function setOutputDevice(deviceId) {
    findStores();
    if (typeof deviceId !== "string" || !deviceId || deviceId.length > DEVICE_ID_MAX) {
      return audioFailure("outputDevice", deviceId, "invalid-device");
    }
    if (!state.stores.MediaEngineStore) return audioFailure("outputDevice", deviceId, "no-media-store");
    const known = outputDeviceList().map((d) => d.id);
    if (known.length > 0 && !known.includes(deviceId)) {
      return audioFailure("outputDevice", deviceId, "unknown-device");
    }
    const before = readAudioValue("outputDeviceId");
    if (!dispatchAudio({ type: "AUDIO_SET_OUTPUT_DEVICE", id: deviceId })) {
      return audioFailure("outputDevice", deviceId, "no-dispatcher");
    }
    // Context for debugging: how many devices the store lists, and whether
    // the requested id is one of them.
    const detail = "listed=" + known.includes(deviceId) + ",devices=" + known.length;
    return audioOutcome("outputDevice", "flux", deviceId, before, "outputDeviceId", null, deviceId, detail);
  }

  function setUserVolume(userId, volume) {
    findStores();
    const id = typeof userId === "number" ? String(userId) : userId;
    if (typeof id !== "string" || !/^[0-9]{1,20}$/.test(id) || id.length > USER_ID_MAX) {
      return audioFailure("userVolume", volume, "invalid-user");
    }
    if (typeof volume !== "number" || !Number.isFinite(volume) || volume < VOLUME_MIN || volume > VOLUME_MAX) {
      return audioFailure("userVolume", volume, "invalid-volume");
    }
    if (!state.stores.MediaEngineStore) return audioFailure("userVolume", volume, "no-media-store");
    const before = readAudioValue("userVolume", id);
    if (!dispatchAudio({ type: "AUDIO_SET_LOCAL_VOLUME", userId: id, volume })) {
      return audioFailure("userVolume", volume, "no-dispatcher");
    }
    return audioOutcome("userVolume", "flux", volume, before, "userVolume", id, volume);
  }

  // Noise suppression, echo cancellation, automatic sensitivity and the
  // sensitivity threshold. Same flow as the audio actions above.
  function setVoiceSetting(key, value) {
    findStores();
    if (!hasVoiceSetting(key)) return audioFailure("voiceSetting", key, "unknown-setting");
    const spec = VOICE_SETTINGS[key];
    const valid =
      spec.kind === "bool"
        ? typeof value === "boolean"
        : typeof value === "number" && Number.isFinite(value) && value >= SENSITIVITY_MIN && value <= SENSITIVITY_MAX;
    if (!valid) return audioFailure(key, value, "invalid-value");
    if (!state.stores.MediaEngineStore) return audioFailure(key, value, "no-media-store");
    const before = readAudioValue(key);
    const action = spec.action(value);
    if (!action) return audioFailure(key, value, "no-mode");
    if (!dispatchAudio(action)) return audioFailure(key, value, "no-dispatcher");
    return audioOutcome(key, "flux", value, before, key, null, value);
  }

  // Backend re-read after a "pending" outcome, and the diag readback.
  function readAudio(kind, arg, expected) {
    findStores();
    const value = readAudioValue(kind, arg);
    return { ok: true, value, matched: expected === undefined ? null : sameValue(value, expected) };
  }

  function recordAudio(entry) {
    if (!entry || typeof entry !== "object") return { ok: false, error: "invalid-audio-diag" };
    const clean = {
      action: typeof entry.action === "string" ? entry.action.slice(0, 20) : null,
      ok: Boolean(entry.ok),
      method: typeof entry.method === "string" ? entry.method.slice(0, 20) : null,
      requested: typeof entry.requested === "number" || typeof entry.requested === "string" || typeof entry.requested === "boolean" ? entry.requested : null,
      before: typeof entry.before === "number" || typeof entry.before === "string" || typeof entry.before === "boolean" ? entry.before : null,
      value: typeof entry.value === "number" || typeof entry.value === "string" || typeof entry.value === "boolean" ? entry.value : null,
      error: typeof entry.error === "string" && entry.error ? entry.error.slice(0, 40) : null,
      detail: typeof entry.detail === "string" && entry.detail ? entry.detail.slice(0, 80) : null,
    };
    state.lastAudio = clean;
    return { ok: true, recorded: clean };
  }

  // --- Own status and game activity ------------------------------------
  // Status is Discord's own user setting (status.status), the one its status
  // menu writes. Discord syncs it to the account, so it outlives tab rebuilds
  // and Steam restarts. The setting object is found in the module that defines
  // it with ("status","status") as the one export holding a status value.
  const STATUSES = ["online", "idle", "dnd", "invisible"];
  const STATUS_SEARCH_MS = 5000;
  const ACTIVITY_SOCKET = "decky-discord";
  const ACTIVITY_NAME_MAX = 128;

  function statusSetting() {
    if (state.statusSetting) return state.statusSetting;
    const now = Date.now();
    if (now - (state.statusSearchAt || 0) < STATUS_SEARCH_MS) return null;
    state.statusSearchAt = now;
    const req = storeFinder.require();
    if (!req || !req.c || !req.m) return null;
    for (const id of Object.keys(req.c)) {
      const exported = req.c[id] && req.c[id].exports;
      if (!exported || typeof exported !== "object") continue;
      try {
        for (const key of Object.keys(exported)) {
          const setting = exported[key];
          if (
            setting &&
            typeof setting.getSetting === "function" &&
            typeof setting.updateSetting === "function" &&
            STATUSES.concat("unknown").includes(setting.getSetting()) &&
            String(req.m[id]).includes('"status","status"')
          ) {
            state.statusSetting = setting;
            return setting;
          }
        }
      } catch (error) {
        // Half-loaded modules can throw while their exports are read.
      }
    }
    return null;
  }

  function readStatus() {
    const setting = statusSetting();
    if (!setting) return null;
    try {
      const value = setting.getSetting();
      return STATUSES.includes(value) ? value : null;
    } catch (error) {
      noteError("readStatus", error);
      return null;
    }
  }

  async function setStatus(status) {
    if (!STATUSES.includes(status)) return { ok: false, error: "invalid-status" };
    const setting = statusSetting();
    if (!setting) return { ok: false, error: "no-status-setting" };
    await setting.updateSetting(status);
    const now = readStatus();
    return { ok: now === status, error: now === status ? null : "not-applied: " + String(now) };
  }

  // "Playing <name>" through Discord's local-activity path, as Deckcord does
  // (credit: github.com/marios8543/Deckcord). LocalActivityStore drops an
  // activity without an application_id, so unknown games use "0" like Deckcord.
  function setActivity(name) {
    const clean = typeof name === "string" ? name.trim().slice(0, ACTIVITY_NAME_MAX) : "";
    const dispatcher = findDispatcher();
    if (!dispatcher) return { ok: false, error: "no-dispatcher" };
    const activity = clean
      ? { application_id: "0", name: clean, type: 0, flags: 1, timestamps: { start: Date.now() } }
      : null;
    dispatcher.dispatch({ type: "LOCAL_ACTIVITY_UPDATE", socketId: ACTIVITY_SOCKET, activity });
    state.activity = clean || null;
    return { ok: true, error: null };
  }

  const handlers = {
    setStatus,
    setActivity,
    snapshot,
    toggleMute,
    toggleMuteDom,
    recordMute,
    micWebrtcAnswer,
    toggleDeafen,
    setOutputVolume,
    setOutputDevice,
    setUserVolume,
    setVoiceSetting,
    readAudio,
    recordAudio,
    requestMicRelay,
    openChannel,
    openDm,
    recentMessages,
    sendMessage: sendChatMessage,
    checkVoiceTarget: (guildId, channelId) => {
      const problem = voiceTargetProblem(guildId, channelId);
      return { ok: !problem, error: problem };
    },
    selectVoiceChannel,
    recordVoiceAction,
    answerCall,
    declineCall,
    navKey,
    voiceChannel: () => {
      findStores();
      return Object.assign({ ok: true }, readVoiceChannel());
    },
    voice: () => {
      findStores();
      // `relay` lets the backend wait out an in-flight mic relay handshake.
      return Object.assign({ ok: true }, readVoice(), { relay: state.relayStatus });
    },
  };

  window[GLOBAL] = {
    version: 1,
    call(method, args) {
      try {
        if (!Object.prototype.hasOwnProperty.call(handlers, method)) {
          return JSON.stringify({ ok: false, error: "unknown-method" });
        }
        const reply = handlers[method].apply(null, args || []);
        // Async handlers (sendMessage) hand back a promise; the backend awaits it.
        if (reply && typeof reply.then === "function") {
          return reply.then(
            (value) => JSON.stringify(value),
            (error) => {
              noteError(method, error);
              return JSON.stringify({ ok: false, error: String((error && error.message) || error) });
            },
          );
        }
        return JSON.stringify(reply);
      } catch (error) {
        noteError(method, error);
        return JSON.stringify({ ok: false, error: String((error && error.message) || error) });
      }
    },
  };

  setInterval(() => {
    const now = Date.now();
    // Page load blocks the main thread for seconds; that is not throttling.
    if (now - state.startedAt > TIMER_WARMUP_MS) {
      state.maxGap = Math.max(state.maxGap, now - state.lastTick);
    }
    state.lastTick = now;
  }, 1000);

  document.addEventListener("focusin", onEditableInteraction, true);
  document.addEventListener("pointerdown", onEditableInteraction, true);

  queryNativeMic().then(() => {
    if (typeof runNativeGumProbe === "function") runNativeGumProbe();
  });
})();
