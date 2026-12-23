// Plugin-side microphone input gain and the mic test meter. Both run in
// SharedJSContext (the frontend's own context), which holds the mic permission.
// Gain is applied to the audio the mic relay sends to Discord, so lowering it
// lowers the level Discord receives. Discord's own input volume is not touched,
// so the two never stack. Gain is session state only; it resets on reload.

// Raw capture: the GPD Win 4 mic is hot, and Discord's own processing is left to Discord.
export const RAW_AUDIO_CONSTRAINTS = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
};

export const INPUT_GAIN_PERCENT_MIN = 0;
export const INPUT_GAIN_PERCENT_MAX = 200;
// A test meter never holds the mic longer than this, even if the user walks away.
export const METER_SESSION_MS = 20000;
export const METER_SAMPLE_MS = 150;

export interface GainChain {
  /** The processed stream the relay sends to Discord. */
  stream: MediaStream;
  /** Swap the mic feeding the chain; the sent track stays the same, so Discord needs no new offer. */
  setSource(source: MediaStream): void;
  /** Post-gain node; the meter taps it, so it shows what Discord receives. */
  gain: GainNode;
  setGainPercent(percent: number): void;
  close(): void;
}

export type ContextFactory = () => AudioContext | null;

let inputGainPercent = 100;
const liveChains = new Set<GainChain>();
// Session state like the gain: null is the system default mic.
let inputDeviceId: string | null = null;
const deviceListeners = new Set<() => void>();

export function getInputDeviceId(): string | null {
  return inputDeviceId;
}

/** Picks the mic for the relay and the test meter; a live relay switches over at once. */
export function setInputDeviceId(id: string | null): void {
  const next = id || null;
  if (next === inputDeviceId) return;
  inputDeviceId = next;
  deviceListeners.forEach((listener) => listener());
}

export function onInputDeviceChange(listener: () => void): () => void {
  deviceListeners.add(listener);
  return () => deviceListeners.delete(listener);
}

/** Raw capture on the chosen mic. */
export function audioConstraints(): MediaTrackConstraints {
  return inputDeviceId
    ? { ...RAW_AUDIO_CONSTRAINTS, deviceId: { exact: inputDeviceId } }
    : { ...RAW_AUDIO_CONSTRAINTS };
}

// Push-to-talk gate: while closed every chain sends silence (ptt.ts).
let transmitOpen = true;
const effectiveGain = (percent: number) => (transmitOpen ? clampGainPercent(percent) / 100 : 0);

export function setTransmitOpen(open: boolean): void {
  if (open === transmitOpen) return;
  transmitOpen = open;
  liveChains.forEach((chain) => chain.setGainPercent(inputGainPercent));
}

export function isTransmitOpen(): boolean {
  return transmitOpen;
}

export function clampGainPercent(value: number): number {
  if (!Number.isFinite(value)) return inputGainPercent;
  return Math.min(INPUT_GAIN_PERCENT_MAX, Math.max(INPUT_GAIN_PERCENT_MIN, Math.round(value)));
}

export function getInputGainPercent(): number {
  return inputGainPercent;
}

/** Sets the gain for the relay and any meter running right now. */
export function setInputGainPercent(percent: number): void {
  inputGainPercent = clampGainPercent(percent);
  liveChains.forEach((chain) => chain.setGainPercent(inputGainPercent));
}

function defaultContext(): AudioContext | null {
  return typeof AudioContext !== "undefined" ? new AudioContext() : null;
}

/**
 * source -> gain -> destination. Returns null when Web Audio is unavailable,
 * so the caller can fall back to the raw track.
 */
export function buildGainChain(
  source: MediaStream,
  percent: number = inputGainPercent,
  createContext: ContextFactory | null = defaultContext,
): GainChain | null {
  if (!createContext) return null;
  let created: AudioContext | null = null;
  try {
    created = createContext();
  } catch {
    return null;
  }
  if (!created) return null;
  const ctx: AudioContext = created;

  let input = ctx.createMediaStreamSource(source);
  const gain = ctx.createGain();
  const out = ctx.createMediaStreamDestination();
  gain.gain.value = effectiveGain(percent);
  input.connect(gain);
  gain.connect(out);
  try {
    // Contexts can start suspended; a suspended graph passes no audio.
    void Promise.resolve(ctx.resume?.()).catch(() => undefined);
  } catch {
    // ignore resume errors
  }

  let closed = false;
  const chain: GainChain = {
    stream: out.stream,
    gain,
    setSource(next) {
      if (closed) return;
      input.disconnect();
      input = ctx.createMediaStreamSource(next);
      input.connect(gain);
    },
    setGainPercent(next) {
      gain.gain.value = effectiveGain(next);
    },
    close() {
      if (closed) return;
      closed = true;
      liveChains.delete(chain);
      try {
        input.disconnect();
        gain.disconnect();
        out.stream.getTracks().forEach((track) => track.stop());
      } catch {
        // ignore teardown errors
      }
      try {
        void Promise.resolve(ctx.close()).catch(() => undefined);
      } catch {
        // ignore close errors
      }
    },
  };
  liveChains.add(chain);
  return chain;
}

/** Peak amplitude of one sample block, 0 to 1. */
export function peakLevel(samples: ArrayLike<number>): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const magnitude = Math.abs(samples[i]);
    if (magnitude > peak) peak = magnitude;
  }
  return Math.min(1, peak);
}

export interface MicMeterDeps {
  getUserMedia: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  createContext?: ContextFactory | null;
  onLevel: (level: number) => void;
  /** Called once: "stopped", "timeout", "no-mic-access" or "meter-error". */
  onEnd: (reason: string) => void;
  sessionMs?: number;
  sampleMs?: number;
}

export interface MicMeterSession {
  stop(): void;
}

function stopTracks(stream: MediaStream | null): void {
  if (!stream) return;
  try {
    stream.getTracks().forEach((track) => track.stop());
  } catch {
    // ignore stop errors
  }
}

/**
 * Opens the mic for a test and reports the post-gain level. Holds the mic only
 * until stop(), the session timeout, or an error, whichever comes first.
 */
export function startMicMeter(deps: MicMeterDeps): MicMeterSession {
  let stream: MediaStream | null = null;
  let chain: GainChain | null = null;
  let sampleTimer: ReturnType<typeof setInterval> | undefined;
  let endTimer: ReturnType<typeof setTimeout> | undefined;
  let ended = false;

  function teardown(): void {
    if (sampleTimer !== undefined) clearInterval(sampleTimer);
    if (endTimer !== undefined) clearTimeout(endTimer);
    sampleTimer = undefined;
    endTimer = undefined;
    if (chain) chain.close();
    chain = null;
    stopTracks(stream);
    stream = null;
  }

  function finish(reason: string): void {
    if (ended) return;
    ended = true;
    teardown();
    deps.onEnd(reason);
  }

  void (async () => {
    let opened: MediaStream;
    try {
      opened = await deps.getUserMedia({ audio: audioConstraints(), video: false });
    } catch (error) {
      const name = error && typeof error === "object" && "name" in error ? String((error as { name: unknown }).name) : "";
      finish(name === "NotAllowedError" ? "no-mic-access" : "meter-error");
      return;
    }
    if (ended) {
      stopTracks(opened);
      return;
    }
    stream = opened;

    const built = buildGainChain(opened, inputGainPercent, deps.createContext ?? defaultContext);
    if (!built) {
      finish("meter-error");
      return;
    }
    chain = built;

    const analyser = built.gain.context.createAnalyser();
    analyser.fftSize = 1024;
    built.gain.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    sampleTimer = setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      deps.onLevel(peakLevel(samples));
    }, deps.sampleMs ?? METER_SAMPLE_MS);
    endTimer = setTimeout(() => finish("timeout"), deps.sessionMs ?? METER_SESSION_MS);
  })();

  return { stop: () => finish("stopped") };
}
