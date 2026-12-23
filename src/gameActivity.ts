import { Router } from "@decky/ui";

import { BackendState, setActivity } from "./backend";
import { subscribeController, sync } from "./controller";

/**
 * The "Playing" name to send so the tab matches the running game and the
 * setting, or undefined when the tab already shows it (or cannot be told).
 */
export function activityChange(backend: BackendState | null, game: string | null): string | null | undefined {
  const snapshot = backend?.snapshot;
  if (backend?.tab !== "attached" || !snapshot?.loggedIn) return undefined;
  const want = backend.settings?.showGameActivity === false ? null : game;
  return (snapshot.activity ?? null) === want ? undefined : want;
}

/**
 * Keeps Discord's "Playing" activity on the game in front, Steam or non-Steam.
 * Each controller state is compared, so a rebuilt tab, which forgets
 * the activity, gets it back on the next sync.
 */
export function startGameActivity(): () => void {
  let backend: BackendState | null = null;
  let sending = false;
  const check = () => {
    const name = activityChange(backend, Router.MainRunningApp?.display_name || null);
    if (name === undefined || sending) return;
    sending = true;
    setActivity(name)
      .catch(() => undefined)
      .then(() => sync())
      .finally(() => {
        sending = false;
      });
  };
  const unsubscribe = subscribeController((state) => {
    backend = state.backend;
    check();
  });
  // Steam updates MainRunningApp a moment after the lifetime event.
  const lifetime = SteamClient.GameSessions.RegisterForAppLifetimeNotifications(() => setTimeout(check, 1000));
  return () => {
    unsubscribe();
    lifetime.unregister();
  };
}
