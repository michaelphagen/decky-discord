import { call, callable } from "@decky/api";

export type TabState = "detached" | "attached" | "lost";

export type FriendStatus =
  | "online"
  | "idle"
  | "dnd"
  | "streaming"
  | "offline"
  | "invisible"
  | "unknown";

export interface Friend {
  id: string;
  username: string;
  displayName: string;
  status: FriendStatus;
}

export interface Guild {
  id: string;
  name: string;
}

export interface Channel {
  id: string;
  name: string;
  kind: "text" | "voice";
}

export interface VoiceMember {
  id: string;
  name: string;
  /** Server mute. */
  mute: boolean;
  /** Server deafen. */
  deaf: boolean;
  selfMute: boolean;
  selfDeaf: boolean;
}

/** The voice channel this user is connected to; all-null when in none. */
export interface VoiceChannel {
  id: string | null;
  name: string;
  guildId: string | null;
  members: VoiceMember[];
}

export interface Snapshot {
  /** Discord's module system is up; false while the page is still loading. */
  ready: boolean;
  /** Recent messages of the open channel or DM. */
  chat: ChatResult;
  loggedIn: boolean;
  path: string;
  user: { id: string; username: string; displayName: string } | null;
  /** The status this user picked in Discord; null until Discord's setting is found. */
  status: OwnStatus | null;
  /** The "Playing" name this plugin set in the tab, if any. */
  activity: string | null;
  friends: Friend[];
  friendTotal: number;
  guilds: { selectedId: string | null; list: Guild[]; total: number };
  channels: { guildId: string | null; list: Channel[]; total: number };
  voiceChannel: VoiceChannel;
  voice: { mute: boolean | null; deaf: boolean | null; inVoice?: boolean | null; source: "store" | "dom" | null };
  diag: {
    visibility: string;
    uptimeSec: number;
    timerMaxGapMs: number;
    micPermission: string;
    nativeGum: string;
    micSource: string;
    micRelay: string;
    relaySuspended: boolean;
    sharedJsMic: string;
    lastMute: {
      ok: boolean;
      method: "flux" | "dom" | "flux+dom" | null;
      before: boolean | null;
      mute: boolean | null;
      error: string | null;
    } | null;
    audio: AudioDiag;
    lastVoiceAction: {
      ok: boolean;
      action: "join" | "leave" | null;
      channelId: string | null;
      error: string | null;
    } | null;
    stores: string[];
    discovery: string;
    modules: {
      chunks: number;
      /** Webpack runtimes sharing the chunk global; the counts below are the app's. */
      runtimes: number;
      factories: number;
      cached: number;
      /** Factories whose source the store finder has judged so far. */
      examined: number;
      /** Judged factories that name, or have the shape of, a wanted store. */
      matched: number;
      /** The first few matching factory ids and the stores they point at. */
      matchedIds: { id: string; named: string[]; shaped: string[] }[];
      /** Store factories the finder ran through require, and how many threw. */
      captured: number;
      failed: number;
    };
    errors: string[];
  };
}

export type OwnStatus = "online" | "idle" | "dnd" | "invisible";

export interface PluginSettings {
  /** Off fully closes the Discord tab and the voice relay. */
  enabled: boolean;
  /** On opens the Discord tab when the plugin loads. */
  autoStart: boolean;
  /** On shows the running game as Discord's "Playing" activity. */
  showGameActivity: boolean;
}

export interface BackendState {
  tab: TabState;
  snapshot: Snapshot | null;
  error: string | null;
  settings?: PluginSettings;
}

export interface MuteResult {
  ok: boolean;
  mute: boolean | null;
  method: "flux" | "dom" | "flux+dom" | null;
  error: string | null;
}

export interface ActionResult {
  ok: boolean;
  error: string | null;
}

/** Pushed by the backend on Decky's `"state"` event (Deckcord pattern). */
export interface StateEvent {
  webrtc?: {
    offer?: RTCSessionDescriptionInit;
  };
  voice?: {
    mute?: boolean;
    deaf?: boolean;
    inVoice?: boolean;
  };
  inputFocus?: boolean;
  /** A Discord browser notification, already filtered by Discord's own rules. */
  notification?: { title: string; body: string };
  /** Incoming call ringing this user starts or stops. */
  call?: IncomingCall & { ringing: boolean };
  refresh?: string;
}

export interface IncomingCall {
  channelId: string;
  caller: string;
}

export interface ChatMessage {
  id: string;
  author: string;
  content: string;
  timestamp: number | null;
}

export interface ChatResult {
  ok: boolean;
  error: string | null;
  channelId: string | null;
  messages: ChatMessage[];
  stores: { channel: boolean; guild: boolean; messages: boolean; actions: boolean };
}

export type AudioValue = boolean | number | string | null;

export interface AudioResult {
  ok: boolean;
  action: string | null;
  method: "flux" | "dom" | null;
  requested: AudioValue;
  before: AudioValue;
  value: AudioValue;
  error: string | null;
  detail: string | null;
}

export interface VoiceSettings {
  noiseSuppression: boolean | null;
  echoCancellation: boolean | null;
  autoSensitivity: boolean | null;
  /** Discord's input sensitivity threshold in dB, -100 to 0. */
  sensitivity: number | null;
}

export type VoiceSettingKey = keyof VoiceSettings;

export interface AudioDiag {
  source: "store" | null;
  deaf: boolean | null;
  outputVolume: number | null;
  outputDeviceId: string | null;
  outputDevices: { id: string; name: string }[];
  voice: VoiceSettings | null;
  lastAction: AudioResult | null;
}

export const STATE_EVENT = "state";

export const getState = callable<[], BackendState>("get_state");
export const attachTab = callable<[markerUrl: string], BackendState>("attach_tab");
export const toggleMute = callable<[], MuteResult>("toggle_mute");
export const reloadTab = callable<[], ActionResult>("reload_tab");
export const openChannel = callable<[guildId: string, channelId: string | null], ActionResult>("open_channel");
export const sendMicWebrtcAnswer = (answer: RTCSessionDescriptionInit): Promise<ActionResult> =>
  call<[answer: RTCSessionDescriptionInit], ActionResult>("mic_webrtc_answer", answer);
/** Re-solicits the tab's mic relay offer after an unmute. */
export const requestMicRelay = callable<[], ActionResult>("request_mic_relay");
/** Copies a frontend log line into the backend log, readable over SSH. */
export const logFrontend = callable<[message: string], void>("log_frontend");
export const openDm = callable<[userId: string], ActionResult>("open_dm");
export const getRecentMessages = callable<[limit: number], ChatResult>("get_recent_messages");
export const sendChatMessage = callable<[text: string], ActionResult>("send_chat_message");
export const toggleDeafen = callable<[], AudioResult>("toggle_deafen");
export const setOutputVolume = callable<[volume: number], AudioResult>("set_output_volume");
export const setOutputDevice = callable<[deviceId: string], AudioResult>("set_output_device");
export const setUserVolume = callable<[userId: string, volume: number], AudioResult>("set_user_volume");
export const setVoiceSetting = callable<[key: VoiceSettingKey, value: boolean | number], AudioResult>(
  "set_voice_setting",
);
export const setSettings = callable<[settings: PluginSettings], PluginSettings>("set_settings");
export const closeTab = callable<[], BackendState>("close_tab");
/** Joins a voice channel (switching if connected elsewhere). Read back by the backend before ok. */
export const joinVoice = callable<[guildId: string, channelId: string], ActionResult>("join_voice");
/** Leaves the current voice channel; a no-op when connected to none. */
export const leaveVoice = callable<[], ActionResult>("leave_voice");
export const setStatus = callable<[status: OwnStatus], ActionResult>("set_status");
/** Sets Discord's "Playing <name>" activity; null clears it. */
export const setActivity = callable<[name: string | null], ActionResult>("set_activity");
export const answerCall = callable<[channelId: string], ActionResult>("answer_call");
export const declineCall = callable<[channelId: string], ActionResult>("decline_call");
export const pressKey = callable<[name: string], ActionResult>("press_key");
/** Start or stop reading the back grips from the controller's HID device; true when found. */
export const watchBackButtons = callable<[on: boolean], boolean>("back_buttons");
