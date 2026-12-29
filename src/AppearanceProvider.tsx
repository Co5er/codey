import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import {
  ACCENT_STORAGE_KEY, APPEARANCE_STORAGE_KEY, applyAccent, applyAppearance,
  installAppearanceWheel, loadAccent, loadAppearance, normalizeAccent,
  normalizeAppearance, saveAccent, saveAppearance,
  type AppearancePreferences, type ConsoleAccent,
} from "./appearance";

type AppearanceContextValue = {
  preferences: AppearancePreferences;
  setPreferences: (value: AppearancePreferences) => void;
  saved: boolean;
  accent: ConsoleAccent;
  setAccent: (value: ConsoleAccent) => void;
};
const AppearanceContext = createContext<AppearanceContextValue | null>(null);

export function AppearanceProvider({ scope = document.documentElement, children }: {
  scope?: HTMLElement;
  children: ReactNode;
}) {
  const [preferences, setPreferences] = useState(loadAppearance);
  const [accent, setAccentState] = useState<ConsoleAccent>(loadAccent);
  const [saved, setSaved] = useState(true);

  useLayoutEffect(() => {
    applyAppearance(scope, preferences);
    setSaved(saveAppearance(preferences));
  }, [scope, preferences]);

  useLayoutEffect(() => {
    applyAccent(scope, accent);
    saveAccent(accent);
  }, [scope, accent]);

  useEffect(() => {
    const stopWheel = installAppearanceWheel(scope, (direction) => {
      setPreferences((previous) => normalizeAppearance({ ...previous, fontSize: previous.fontSize + direction }));
    });
    const storage = (event: StorageEvent) => {
      if (event.key === APPEARANCE_STORAGE_KEY || event.key === null) setPreferences(loadAppearance());
      if (event.key === ACCENT_STORAGE_KEY || event.key === null) setAccentState(loadAccent());
    };
    window.addEventListener("storage", storage);
    return () => {
      stopWheel();
      window.removeEventListener("storage", storage);
      delete scope.dataset.codeyAppearance;
      delete scope.dataset.codeyFont;
      delete scope.dataset.codeyAccent;
      scope.style.removeProperty("--codey-ui-scale");
      scope.style.removeProperty("--codey-ui-font");
    };
  }, [scope]);

  const value = useMemo(() => ({
    preferences, saved, accent,
    setPreferences: (next: AppearancePreferences) => setPreferences(normalizeAppearance(next)),
    setAccent: (next: ConsoleAccent) => setAccentState(normalizeAccent(next)),
  }), [preferences, saved, accent]);
  return <AppearanceContext.Provider value={value}>{children}</AppearanceContext.Provider>;
}

export function useAppearance() {
  const value = useContext(AppearanceContext);
  if (!value) throw new Error("useAppearance requires AppearanceProvider");
  return value;
}
