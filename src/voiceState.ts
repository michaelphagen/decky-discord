// Pure decisions behind the Microphone section, kept out of the component so
// they can be unit tested. Values come from the backend's diag.audio.voice.

export interface VoiceFlags {
  noiseSuppression: boolean | null;
  echoCancellation: boolean | null;
  autoSensitivity: boolean | null;
  sensitivity: number | null;
}

export type VoiceFlagKey = "noiseSuppression" | "echoCancellation" | "autoSensitivity";

export const DEFAULT_SENSITIVITY_DB = -60;

/** The value a toggle asks for, or null when the current value is unknown. */
export function voiceToggleTarget(voice: VoiceFlags | null, key: VoiceFlagKey): boolean | null {
  const current = voice ? voice[key] : null;
  return current === null ? null : !current;
}

/** The slider only matters in manual mode; unknown counts as not editable. */
export function sensitivityEditable(voice: VoiceFlags | null): boolean {
  return voice?.autoSensitivity === false;
}

/** What the threshold slider shows: the user's draft, else Discord's value. */
export function sensitivityShown(draft: number | null, voice: VoiceFlags | null): number {
  return draft ?? voice?.sensitivity ?? DEFAULT_SENSITIVITY_DB;
}

export function micTestLabel(level: number | null): string {
  return level === null ? "Test microphone" : "Stop microphone test";
}

/** Meter position as a whole percent, clamped to 0-100. */
export function levelPercent(level: number): number {
  if (!Number.isFinite(level)) return 0;
  return Math.min(100, Math.max(0, Math.round(level * 100)));
}
