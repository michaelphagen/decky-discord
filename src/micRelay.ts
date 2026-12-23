import { audioConstraints, buildGainChain, onInputDeviceChange } from "./micInput";
import type { GainChain } from "./micInput";

export type MicLog = (step: string, detail?: Record<string, unknown>) => void;

export interface MicRelayDeps {
  sendAnswer: (answer: RTCSessionDescriptionInit) => Promise<unknown>;
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  queryPermission?: () => Promise<string>;
  createPeerConnection?: () => RTCPeerConnection;
  /** Input gain stage between capture and Discord; null means send the raw track. */
  buildChain?: (source: MediaStream) => GainChain | null;
  openTimeoutMs?: number;
  permissionTimeoutMs?: number;
  iceGatherTimeoutMs?: number;
  log?: MicLog;
}

// The tab gives the whole handshake 5 s (MIC_RELAY_TIMEOUT_MS in the bridge).
// Capture plus ICE gathering must stay well inside that budget.
const DEFAULT_OPEN_TIMEOUT_MS = 3500;
const DEFAULT_PERMISSION_TIMEOUT_MS = 500;
const DEFAULT_ICE_GATHER_TIMEOUT_MS = 400;

/** One text line per hop, so a log capture never shows `[object Object]`. */
export function formatMicLog(step: string, detail?: Record<string, unknown>): string {
  let suffix = "";
  if (detail) {
    try {
      suffix = " " + JSON.stringify(detail);
    } catch {
      suffix = " (unserializable detail)";
    }
  }
  return `Decky Discord [mic] ${step}${suffix}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Why a `data.webrtc.offer` payload cannot be acted on, or null when it matches
 * the contract in tests/fixtures/webrtc_contract.json (the backend checks the
 * same shape in protocol.py before it emits `"state"`).
 */
export function webrtcOfferProblem(offer: unknown): string | null {
  if (!isRecord(offer)) return "offer is not an object";
  if (offer.type !== "offer" || typeof offer.sdp !== "string" || !offer.sdp) {
    return "webrtc.offer without an sdp of type offer";
  }
  return null;
}

/**
 * Relays microphone audio from Steam's SharedJSContext (which holds mic
 * permission) to the hidden Discord BrowserView over a loopback WebRTC
 * connection.
 *
 * WebRTC relay pattern follows marios8543/Deckcord (BSD-3-Clause, credit
 * @aagaming): SharedJSContext `addEventListener("state", ...)` reacts to
 * `data.webrtc.offer`, answers with a getUserMedia stream, and returns the
 * answer via `call("mic_webrtc_answer", answer)`.
 *
 * While Discord is muted (or not in a voice channel) the controller parks the
 * relay via `suspend(true)`: the getUserMedia tracks are stopped so nothing
 * captures the mic, and offers that arrive parked are held and replayed on
 * `suspend(false)` — no polling, purely event-driven.
 */
export function createMicRelay(deps: MicRelayDeps) {
  let pc: RTCPeerConnection | null = null;
  let stream: MediaStream | null = null;
  let gainChain: GainChain | null = null;
  let offerSeq = 0;
  /** Set while muted or outside a voice channel, so arriving offers only arm the relay. */
  let parked = false;
  let parkedOffer: RTCSessionDescriptionInit | null = null;

  const log: MicLog = deps.log ?? ((step, detail) => console.log(formatMicLog(step, detail)));

  /**
   * Stop the peer connection and getUserMedia tracks, or arm the relay: a
   * captured `webrtc.offer` is replayed on the next `suspend(false)` without
   * waiting for the bridge to re-send it.
   */
  function suspend(active: boolean, reason: string): void {
    if (active === parked) return;
    parked = active;
    log(active ? "relay-suspended" : "relay-resumed", { reason });
    if (active) {
      stop();
    } else if (parkedOffer) {
      const offer = parkedOffer;
      parkedOffer = null;
      void handleOffer(offer);
    }
  }

  function stop(): void {
    const hadSession = pc !== null || stream !== null;
    offerSeq += 1;
    if (hadSession) log("relay-stop");
    if (pc) {
      try {
        pc.close();
      } catch {
        // ignore close errors
      }
      pc = null;
    }
    if (gainChain) {
      gainChain.close();
      gainChain = null;
    }
    if (stream) {
      try {
        stream.getTracks().forEach((track) => track.stop());
      } catch {
        // ignore stop errors
      }
      stream = null;
    }
  }

  async function querySharedPermission(): Promise<string> {
    if (deps.queryPermission) return deps.queryPermission();
    if (typeof navigator === "undefined" || !navigator.permissions?.query) return "query-unsupported";
    const status = await navigator.permissions.query({ name: "microphone" as PermissionName });
    return status.state;
  }

  /** Never rejects and never hangs: capture and answer must not wait on this. */
  async function readSharedPermission(): Promise<string> {
    const timeoutMs = deps.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve("query-timeout"), timeoutMs);
    });
    try {
      return await Promise.race([querySharedPermission().catch(() => "query-error"), timeout]);
    } catch {
      return "query-error";
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function openAudioStream(): Promise<MediaStream> {
    const getUserMedia =
      deps.getUserMedia ??
      (typeof navigator !== "undefined" && navigator.mediaDevices?.getUserMedia
        ? navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
        : null);
    if (!getUserMedia) {
      throw new Error("navigator.mediaDevices.getUserMedia is unavailable in SharedJSContext");
    }
    try {
      return await getUserMedia({
        video: false,
        audio: audioConstraints(),
      });
    } catch {
      return await getUserMedia({ video: false, audio: true });
    }
  }

  async function openAudioStreamWithTimeout(seq: number): Promise<MediaStream> {
    const timeoutMs = deps.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const streamPromise = openAudioStream().then((opened) => {
      if (timedOut || offerSeq !== seq) {
        try {
          opened.getTracks().forEach((track) => track.stop());
        } catch {
          // ignore late stream cleanup
        }
      }
      return opened;
    });

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        const err = new Error(`SharedJSContext getUserMedia timed out after ${timeoutMs} ms`);
        (err as Error & { code?: string }).code = "sharedjs-mic-prompt-timeout";
        reject(err);
      }, timeoutMs);
    });

    try {
      return await Promise.race([streamPromise, timeoutPromise]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function handleOffer(offer: RTCSessionDescriptionInit): Promise<void> {
    if (parked) {
      // Muted or not in a voice channel: arm the relay instead of opening the
      // mic. The newest offer is replayed when the relay resumes.
      parkedOffer = offer;
      log("offer-parked", { sdpLength: offer.sdp?.length ?? 0 });
      return;
    }
    stop();
    const seq = offerSeq + 1;
    offerSeq = seq;
    log("offer-received", { sdpLength: offer.sdp?.length ?? 0 });

    void readSharedPermission().then((sharedJsPerm) => {
      if (offerSeq === seq) log("shared-permission", { sharedJsPerm });
    });

    const createPc =
      deps.createPeerConnection ??
      (typeof RTCPeerConnection !== "undefined" ? () => new RTCPeerConnection() : null);
    if (!createPc) {
      log("relay-failed", {
        code: "sharedjs-rtc-unavailable",
        message: "RTCPeerConnection unavailable in SharedJSContext",
      });
      return;
    }

    try {
      log("gum-start");
      const localStream = await openAudioStreamWithTimeout(seq);
      if (offerSeq !== seq) {
        localStream.getTracks().forEach((track) => track.stop());
        return;
      }
      log("gum-ok", { tracks: localStream.getTracks().length });
      stream = localStream;
      watchTracks(localStream);
      const chain = (deps.buildChain ?? ((source: MediaStream) => buildGainChain(source)))(localStream);
      gainChain = chain;
      const sendStream = chain ? chain.stream : localStream;
      log(chain ? "gain-chain" : "gain-unavailable");
      const peer = createPc();
      pc = peer;

      let gatherTimer: ReturnType<typeof setTimeout> | undefined;
      let finishGather!: () => void;
      const gatherPromise = new Promise<void>((resolve) => {
        let done = false;
        finishGather = () => {
          if (done) return;
          done = true;
          if (gatherTimer !== undefined) clearTimeout(gatherTimer);
          resolve();
        };
      });
      peer.onicecandidate = (ev) => {
        if (!ev || !ev.candidate) finishGather();
      };
      peer.onicegatheringstatechange = () => {
        if (peer.iceGatheringState === "complete") finishGather();
      };

      sendStream.getTracks().forEach((track) => peer.addTrack(track, sendStream));
      const remoteDesc =
        typeof RTCSessionDescription === "function" ? new RTCSessionDescription(offer) : offer;
      await peer.setRemoteDescription(remoteDesc);
      const answer = await peer.createAnswer();
      await peer.setLocalDescription(answer);
      if (peer.iceGatheringState !== "new" && peer.iceGatheringState !== "gathering") {
        finishGather();
      } else {
        gatherTimer = setTimeout(finishGather, deps.iceGatherTimeoutMs ?? DEFAULT_ICE_GATHER_TIMEOUT_MS);
      }
      await gatherPromise;
      if (offerSeq !== seq) return;

      const localDesc = peer.localDescription ?? answer;
      const answerPayload: RTCSessionDescriptionInit = {
        type: localDesc.type,
        sdp: localDesc.sdp,
      };
      log("answer-created", { sdpLength: answerPayload.sdp?.length ?? 0 });
      try {
        const result = await deps.sendAnswer(answerPayload);
        const reply = isRecord(result) ? result : {};
        log("answer-result", { ok: reply.ok ?? null, error: reply.error ?? null });
      } catch (error) {
        log("answer-failed", { error: String(error) });
      }
    } catch (error) {
      const message =
        error && typeof error === "object" && "message" in error
          ? String((error as { message: unknown }).message)
          : String(error);
      const code =
        error && typeof error === "object" && "code" in error && typeof (error as { code: unknown }).code === "string"
          ? (error as { code: string }).code
          : "sharedjs-mic-error";
      log("relay-failed", { code, message });
      stop();
    }
  }

  function handleStateEvent(data: unknown): boolean {
    if (!isRecord(data) || !isRecord(data.webrtc) || data.webrtc.offer === undefined) {
      return false;
    }
    const problem = webrtcOfferProblem(data.webrtc.offer);
    if (problem) {
      log("offer-rejected", { problem });
      return true;
    }
    void handleOffer(data.webrtc.offer as RTCSessionDescriptionInit);
    return true;
  }

  /**
   * Moves a live relay to the newly chosen mic by swapping the gain chain's
   * source. The track Discord holds is unchanged, so no new offer is needed.
   * Without a live chain there is nothing to switch: the next capture uses it.
   */
  async function switchInput(): Promise<boolean> {
    if (!stream || !gainChain) return false;
    const seq = offerSeq;
    let next: MediaStream;
    try {
      next = await openAudioStreamWithTimeout(seq);
    } catch (error) {
      log("input-switch-failed", { message: String(error) });
      return false;
    }
    if (offerSeq !== seq || !gainChain || !stream) {
      next.getTracks().forEach((track) => track.stop());
      return false;
    }
    gainChain.setSource(next);
    stream.getTracks().forEach((track) => track.stop());
    stream = next;
    watchTracks(next);
    log("input-switched");
    return true;
  }

  /**
   * A device change (Bluetooth earbuds connecting, a USB mic unplugged) can end
   * the capture track mid-call. Re-capture through the same swap path, so
   * Discord keeps its track; a chosen device that is gone falls back to the
   * default mic (openAudioStream's retry).
   */
  function watchTracks(watched: MediaStream): void {
    watched.getAudioTracks?.().forEach((track) =>
      track.addEventListener?.("ended", () => {
        if (stream !== watched) return; // replaced or stopped on purpose
        log("track-ended", { label: track.label });
        void switchInput();
      }),
    );
  }

  onInputDeviceChange(() => void switchInput());

  return { handleStateEvent, stop, suspend, switchInput };
}
