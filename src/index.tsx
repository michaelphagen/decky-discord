import {
  ButtonItem,
  DialogButton,
  DropdownItem,
  Field,
  Navigation,
  PanelSection,
  PanelSectionRow,
  ProgressBarItem,
  SliderField,
  staticClasses,
  ToggleField,
} from "@decky/ui";
import { definePlugin, routerHook, toaster } from "@decky/api";
import { useEffect, useRef, useState } from "react";
import { FaDiscord } from "react-icons/fa";

import {
  ActionResult,
  AudioResult,
  leaveVoice,
  answerCall,
  declineCall,
  OwnStatus,
  PluginSettings,
  setOutputDevice,
  setOutputVolume,
  setSettings,
  setStatus,
  setVoiceSetting,
  toggleDeafen,
  toggleMute,
} from "./backend";
import {
  getInputDeviceId,
  getInputGainPercent,
  MicMeterSession,
  setInputDeviceId,
  setInputGainPercent,
  startMicMeter,
} from "./micInput";
import { BACK_BUTTONS, buttonLabel, getPtt, pttHint } from "./ptt";
import { getHotkey } from "./hotkey";
import { startGameActivity } from "./gameActivity";
import {
  levelPercent,
  micTestLabel,
  sensitivityEditable,
  sensitivityShown,
  voiceToggleTarget,
  VoiceFlagKey,
} from "./voiceState";
import {
  ControllerState,
  hideDiscord,
  toggleDiscord,
  openDiscord,
  retryOpen,
  setRouteMounted,
  showDiscord,
  startController,
  stopController,
  sync,
  TAB_ROUTE,
  useController,
} from "./controller";

const DEFAULT_SETTINGS: PluginSettings = { enabled: true, autoStart: true, showGameActivity: true };

const OWN_STATUS_OPTIONS: { data: OwnStatus; label: string }[] = [
  { data: "online", label: "Online" },
  { data: "idle", label: "Idle" },
  { data: "dnd", label: "Do Not Disturb" },
  { data: "invisible", label: "Invisible" },
];

function describeSession({ backend }: ControllerState): string {
  if (!backend) return "Starting…";
  if (backend.settings?.enabled === false) return "Discord is disabled";
  if (backend.tab !== "attached") return backend.error ?? "Opening the Discord tab…";
  const snapshot = backend.snapshot;
  if (!snapshot) return backend.error ?? "Loading Discord…";
  if (snapshot.loggedIn) return `Logged in as ${snapshot.user?.displayName ?? "?"}`;
  if (snapshot.path.startsWith("/login")) return "Not logged in";
  return snapshot.ready ? "Connecting to Discord…" : "Loading Discord…";
}

function Content() {
  const state = useController();
  const [muteBusy, setMuteBusy] = useState(false);
  const [muteError, setMuteError] = useState<string | null>(null);
  const [audioBusy, setAudioBusy] = useState(false);
  const [outputVolumeDraft, setOutputVolumeDraft] = useState(100);
  const [inputGain, setInputGain] = useState(getInputGainPercent());
  const [inputDevice, setInputDevice] = useState<string>(getInputDeviceId() ?? "");
  const [inputDevices, setInputDevices] = useState<{ data: string; label: string }[]>([]);
  useEffect(() => {
    // SharedJSContext holds the mic permission, so device labels are filled in.
    navigator.mediaDevices
      ?.enumerateDevices()
      .then((devices) =>
        setInputDevices(
          devices
            .filter((d) => d.kind === "audioinput" && d.deviceId && d.deviceId !== "default")
            .map((d, i) => ({ data: d.deviceId, label: d.label || `Microphone ${i + 1}` })),
        ),
      )
      .catch(() => setInputDevices([]));
  }, []);
  const [ptt, setPtt] = useState(getPtt().getSettings());
  const [bindingPtt, setBindingPtt] = useState(false);
  useEffect(() => () => getPtt().cancelLearn(), []);
  const [hotkey, setHotkey] = useState(getHotkey(toggleDiscord).getButton());
  const [bindingHotkey, setBindingHotkey] = useState(false);
  useEffect(() => () => getHotkey(toggleDiscord).cancelLearn(), []);
  const [sensitivityDraft, setSensitivityDraft] = useState<number | null>(null);
  // Level in 0-1 while the mic test runs; null when it is not running.
  const [micLevel, setMicLevel] = useState<number | null>(null);
  const micTestRef = useRef<MicMeterSession | null>(null);
  useEffect(() => () => micTestRef.current?.stop(), []);
  const snapshot = state.backend?.snapshot ?? null;
  const voice = snapshot?.diag.audio.voice ?? null;
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [statusBusy, setStatusBusy] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const settings = state.backend?.settings ?? DEFAULT_SETTINGS;
  const discordEnabled = settings.enabled !== false;
  const loggedIn = snapshot?.loggedIn ?? false;
  const micBlocked =
    snapshot?.diag.micSource === "blocked" ||
    snapshot?.diag.micRelay === "sharedjs-prompt-timeout" ||
    muteError === "no-mic-access" ||
    snapshot?.diag.lastMute?.error === "no-mic-access";

  const onToggleMute = async () => {
    setMuteBusy(true);
    try {
      const result = await toggleMute();
      if (!result.ok) {
        setMuteError(result.error);
        const body =
          result.error === "no-mic-access"
            ? "Cannot unmute: Discord has no microphone access."
            : `Mute toggle failed: ${result.error}`;
        toaster.toast({ title: "Decky Discord", body });
      } else {
        setMuteError(null);
      }
      await sync();
    } finally {
      setMuteBusy(false);
    }
  };

  const runAudio = async (label: string, action: () => Promise<AudioResult>) => {
    setAudioBusy(true);
    try {
      const result = await action();
      if (!result.ok) toaster.toast({ title: "Decky Discord", body: `${label} failed: ${result.error}` });
      await sync();
    } finally {
      setAudioBusy(false);
    }
  };

  const onMicTest = () => {
    if (micTestRef.current) {
      micTestRef.current.stop();
      return;
    }
    setMicLevel(0);
    micTestRef.current = startMicMeter({
      getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
      onLevel: setMicLevel,
      onEnd: (reason) => {
        micTestRef.current = null;
        setMicLevel(null);
        if (reason === "no-mic-access" || reason === "meter-error") {
          toaster.toast({ title: "Decky Discord", body: `Microphone test failed: ${reason}` });
        }
      },
    });
  };

  const onVoiceToggle = (key: VoiceFlagKey, label: string) => {
    const target = voiceToggleTarget(voice, key);
    if (target === null) return;
    runAudio(label, () => setVoiceSetting(key, target));
  };

  const deviceOptions = (snapshot?.diag.audio.outputDevices ?? []).map((d) => ({
    data: d.id,
    label: d.name,
  }));

  // Join and leave report ok only after the backend read the channel back; sync() then shows that state.
  const runVoiceAction = async (run: () => Promise<ActionResult>) => {
    setVoiceBusy(true);
    try {
      const result = await run();
      if (!result.ok) toaster.toast({ title: "Decky Discord", body: `Voice action failed: ${result.error}` });
      await sync();
    } finally {
      setVoiceBusy(false);
    }
  };

  const onSetStatus = async (status: OwnStatus) => {
    setStatusBusy(true);
    try {
      const result = await setStatus(status);
      if (!result.ok) toaster.toast({ title: "Decky Discord", body: `Status change failed: ${result.error}` });
      await sync();
    } finally {
      setStatusBusy(false);
    }
  };

  const updateSettings = async (patch: Partial<PluginSettings>) => {
    setSettingsBusy(true);
    try {
      await setSettings({ ...settings, ...patch });
      await sync();
    } finally {
      setSettingsBusy(false);
    }
  };

  let muteDescription: string | undefined;
  if (micBlocked && snapshot?.voice.mute === true) {
    const reason =
      snapshot?.diag.micRelay === "sharedjs-prompt-timeout"
        ? "Cannot unmute: SharedJSContext mic prompt timed out"
        : "Cannot unmute: no microphone access";
    muteDescription = snapshot.voice.deaf ? `Deafened — ${reason}` : reason;
  } else if (snapshot?.voice.deaf) {
    muteDescription = "Deafened";
  }

  const call = state.call ?? null;

  return (
    <>
      {call && (
        <PanelSection title={`Incoming call: ${call.caller || "Discord"}`}>
          <PanelSectionRow>
            <ButtonItem layout="below" disabled={voiceBusy} onClick={() => void runVoiceAction(() => answerCall(call.channelId))}>
              Accept
            </ButtonItem>
          </PanelSectionRow>
          <PanelSectionRow>
            <ButtonItem layout="below" disabled={voiceBusy} onClick={() => void runVoiceAction(() => declineCall(call.channelId))}>
              Decline
            </ButtonItem>
          </PanelSectionRow>
        </PanelSection>
      )}
      <PanelSection title="Discord tab">
        <PanelSectionRow>
          <Field label={describeSession(state)} focusable={false} />
        </PanelSectionRow>
        <PanelSectionRow>
          {state.visible ? (
            <ButtonItem layout="below" onClick={hideDiscord}>
              Hide Discord tab
            </ButtonItem>
          ) : discordEnabled && state.backend?.tab === "attached" ? (
            <ButtonItem
              layout="below"
              onClick={showDiscord}
            >
              {loggedIn ? "Open Discord" : "Open Discord to log in"}
            </ButtonItem>
          ) : discordEnabled ? (
            <ButtonItem layout="below" onClick={openDiscord}>
              Open Discord
            </ButtonItem>
          ) : null}
        </PanelSectionRow>
        <PanelSectionRow>
          <ButtonItem
            layout="below"
            description={
              hotkey === null
                ? "No button bound"
                : `${buttonLabel(hotkey)} opens or hides Discord${BACK_BUTTONS.includes(hotkey) ? "" : ". It still acts in games."}`
            }
            onClick={() => {
              const hk = getHotkey(toggleDiscord);
              if (bindingHotkey) {
                hk.cancelLearn();
                setBindingHotkey(false);
                return;
              }
              setBindingHotkey(true);
              void hk.learn().then((b) => {
                setBindingHotkey(false);
                setHotkey(b);
              });
            }}
          >
            {bindingHotkey ? "Press the button to use (tap to cancel)" : "Bind open-Discord button"}
          </ButtonItem>
        </PanelSectionRow>
        {hotkey !== null && !bindingHotkey && (
          <PanelSectionRow>
            <ButtonItem
              layout="below"
              onClick={() => {
                getHotkey(toggleDiscord).clear();
                setHotkey(null);
              }}
            >
              Clear open-Discord button
            </ButtonItem>
          </PanelSectionRow>
        )}
        <PanelSectionRow>
          <ToggleField
            label="Discord enabled"
            description="When off, the Discord tab and voice relay fully close."
            checked={discordEnabled}
            disabled={settingsBusy}
            onChange={(value) => void updateSettings({ enabled: value })}
          />
        </PanelSectionRow>
        <PanelSectionRow>
          <ToggleField
            label="Start Discord automatically"
            description="Open the Discord tab when the plugin loads."
            checked={settings.autoStart !== false}
            disabled={settingsBusy || !discordEnabled}
            onChange={(value) => void updateSettings({ autoStart: value })}
          />
        </PanelSectionRow>
        {loggedIn && snapshot && (
          <PanelSectionRow>
            <DropdownItem
              label="Status"
              rgOptions={OWN_STATUS_OPTIONS}
              selectedOption={snapshot.status}
              disabled={statusBusy || snapshot.status === null}
              onChange={(option) => void onSetStatus(option.data as OwnStatus)}
            />
          </PanelSectionRow>
        )}
        <PanelSectionRow>
          <ToggleField
            label="Show game activity"
            description={'Show the running game as "Playing" in Discord.'}
            checked={settings.showGameActivity !== false}
            disabled={settingsBusy || !discordEnabled}
            onChange={(value) => void updateSettings({ showGameActivity: value })}
          />
        </PanelSectionRow>
      </PanelSection>

      {loggedIn && snapshot && (
        <PanelSection title="Voice">
          <PanelSectionRow>
            <ToggleField
              label="Mute microphone"
              description={muteDescription}
              checked={snapshot.voice.mute === true}
              disabled={muteBusy || snapshot.voice.mute === null}
              onChange={onToggleMute}
            />
          </PanelSectionRow>
          <PanelSectionRow>
            <ToggleField
              label="Deafen"
              checked={snapshot.voice.deaf === true}
              disabled={audioBusy || snapshot.voice.deaf === null}
              onChange={() => runAudio("Deafen", toggleDeafen)}
            />
          </PanelSectionRow>
          <PanelSectionRow>
            <ToggleField
              label="Push to talk"
              description={pttHint(ptt.button)}
              checked={ptt.enabled}
              disabled={ptt.button === null}
              onChange={(on) => {
                getPtt().setEnabled(on);
                setPtt(getPtt().getSettings());
              }}
            />
          </PanelSectionRow>
          <PanelSectionRow>
            <ButtonItem
              layout="below"
              onClick={() => {
                if (bindingPtt) {
                  getPtt().cancelLearn();
                  setBindingPtt(false);
                  return;
                }
                setBindingPtt(true);
                void getPtt()
                  .learn()
                  .then(() => {
                    setBindingPtt(false);
                    setPtt(getPtt().getSettings());
                  });
              }}
            >
              {bindingPtt ? "Press the button to use (tap to cancel)" : "Bind push-to-talk button"}
            </ButtonItem>
          </PanelSectionRow>
          <PanelSectionRow>
            <Field
              label={
                snapshot.voiceChannel.id
                  ? `Connected: ${snapshot.voiceChannel.name || "voice channel"}`
                  : "Not in a voice channel"
              }
              focusable={false}
            />
          </PanelSectionRow>
          {snapshot.voiceChannel.id && (
            <PanelSectionRow>
              <ButtonItem layout="below" disabled={voiceBusy} onClick={() => void runVoiceAction(leaveVoice)}>
                Leave voice channel
              </ButtonItem>
            </PanelSectionRow>
          )}
        </PanelSection>
      )}

      {loggedIn && snapshot && (
        <PanelSection title="Microphone">
          <PanelSectionRow>
            <ButtonItem layout="below" onClick={onMicTest}>
              {micTestLabel(micLevel)}
            </ButtonItem>
          </PanelSectionRow>
          {micLevel !== null && (
            <PanelSectionRow>
              <ProgressBarItem
                nProgress={levelPercent(micLevel)}
                sOperationText={`Input level ${levelPercent(micLevel)}%`}
              />
            </PanelSectionRow>
          )}
          <PanelSectionRow>
            <DropdownItem
              label="Input device"
              rgOptions={[{ data: "", label: "Default" }, ...inputDevices]}
              selectedOption={inputDevice}
              onChange={(option) => {
                setInputDevice(String(option.data));
                setInputDeviceId(String(option.data) || null);
              }}
            />
          </PanelSectionRow>
          <PanelSectionRow>
            <SliderField
              label="Input volume"
              description="Lowers the mic sent to Discord (plugin gain)"
              value={inputGain}
              min={0}
              max={200}
              step={1}
              showValue
              onChange={(value) => {
                setInputGain(value);
                setInputGainPercent(value);
              }}
            />
          </PanelSectionRow>
          <PanelSectionRow>
            <ToggleField
              label="Automatic input sensitivity"
              checked={voice?.autoSensitivity === true}
              disabled={audioBusy || voice?.autoSensitivity == null}
              onChange={() => onVoiceToggle("autoSensitivity", "Automatic sensitivity")}
            />
          </PanelSectionRow>
          <PanelSectionRow>
            <SliderField
              label="Input sensitivity"
              description="Voice-activity threshold in dB; used when automatic is off"
              value={sensitivityShown(sensitivityDraft, voice)}
              min={-100}
              max={0}
              step={1}
              showValue
              disabled={audioBusy || !sensitivityEditable(voice)}
              onChange={setSensitivityDraft}
            />
          </PanelSectionRow>
          <PanelSectionRow>
            <ButtonItem
              layout="below"
              disabled={audioBusy || !sensitivityEditable(voice)}
              onClick={() =>
                runAudio("Input sensitivity", () =>
                  setVoiceSetting("sensitivity", sensitivityShown(sensitivityDraft, voice)),
                )
              }
            >
              Apply input sensitivity
            </ButtonItem>
          </PanelSectionRow>
        </PanelSection>
      )}

      {loggedIn && snapshot && (
        <PanelSection title="Output">
          <PanelSectionRow>
            {deviceOptions.length > 0 ? (
              <DropdownItem
                label="Output device"
                rgOptions={deviceOptions}
                selectedOption={snapshot.diag.audio.outputDeviceId ?? undefined}
                disabled={audioBusy}
                onChange={(option) =>
                  runAudio("Output device", () => setOutputDevice(String(option.data)))
                }
              />
            ) : (
              <Field label="No output devices reported" focusable={false} />
            )}
          </PanelSectionRow>
          <PanelSectionRow>
            <SliderField
              label="Output volume"
              value={outputVolumeDraft}
              min={0}
              max={200}
              step={1}
              showValue
              onChange={setOutputVolumeDraft}
            />
          </PanelSectionRow>
          <PanelSectionRow>
            <ButtonItem
              layout="below"
              disabled={audioBusy}
              onClick={() => runAudio("Output volume", () => setOutputVolume(outputVolumeDraft))}
            >
              Apply output volume
            </ButtonItem>
          </PanelSectionRow>
        </PanelSection>
      )}
    </>
  );
}

/**
 * Full-screen route for logging in. The Discord tab is drawn over it while it
 * is mounted and goes back to hidden when the user leaves, or automatically
 * once a login that started here completes.
 */
function DiscordTabRoute() {
  const state = useController();
  const sawLoggedOut = useRef(false);
  const snapshot = state.backend?.snapshot ?? null;

  useEffect(() => {
    setRouteMounted(true);
    return () => setRouteMounted(false);
  }, []);

  useEffect(() => {
    if (!snapshot) return;
    if (!snapshot.loggedIn) {
      sawLoggedOut.current = true;
    } else if (sawLoggedOut.current) {
      sawLoggedOut.current = false;
      toaster.toast({ title: "Decky Discord", body: "Logged in. The Discord tab is hidden again." });
      Navigation.NavigateBack();
    }
  }, [snapshot?.loggedIn]);

  return (
    <div style={{ marginTop: "40px", padding: "24px", fontSize: "14px", opacity: 0.8 }}>
      {state.visible ? (
        "Discord is shown on top of this page."
      ) : state.openError ? (
        <>
          <div>{state.openError}</div>
          <DialogButton style={{ marginTop: "16px", width: "200px" }} onClick={retryOpen}>
            Retry
          </DialogButton>
        </>
      ) : (
        `Opening Discord: ${describeSession(state)}${state.waitingS ? ` (${state.waitingS} s)` : ""}`
      )}{" "}
      To hide it, open the Quick Access Menu, then Decky Discord, then Hide Discord tab.
    </div>
  );
}

export default definePlugin(() => {
  routerHook.addRoute(TAB_ROUTE, DiscordTabRoute, { exact: true });
  let disposed = false;
  let stopGameActivity: (() => void) | null = null;
  // Defer controller startup past definePlugin's return so Decky's importPlugin
  // finishes registering the plugin before any BrowserView or backend calls run.
  const startTimer = setTimeout(() => {
    if (!disposed) {
      startController();
      getPtt().start();
      getHotkey(toggleDiscord).start();
      stopGameActivity = startGameActivity();
    }
  }, 0);

  return {
    name: "Decky Discord",
    titleView: <div className={staticClasses.Title}>Decky Discord</div>,
    content: <Content />,
    icon: <FaDiscord />,
    onDismount() {
      disposed = true;
      clearTimeout(startTimer);
      stopGameActivity?.();
      routerHook.removeRoute(TAB_ROUTE);
      stopController();
      getPtt().stop();
      getHotkey(toggleDiscord).stop();
    },
  };
});
