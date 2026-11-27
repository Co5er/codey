import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import {
  APPEARANCE_STORAGE_KEY, applyAppearance, installAppearanceWheel, loadAppearance,
  normalizeAppearance, saveAppearance, type AppearancePreferences,
} from "./appearance";

type AppearanceContextValue = {
  preferences: AppearancePreferences;
  setPreferences: (value: AppearancePreferences) => void;
  saved: boolean;
};
const AppearanceContext = createContext<AppearanceContextValue | null>(null);

export function AppearanceProvider({ scope = document.documentElement, children }: {
  scope?: HTMLElement;
  children: ReactNode;
}) {
  const [preferences, setPreferences] = useState(loadAppearance);
  const [saved, setSaved] = useState(true);

  useLayoutEffect(() => {
    applyAppearance(scope, preferences);
    setSaved(saveAppearance(preferences));
  }, [scope, preferences]);

  useEffect(() => {
    const stopWheel = installAppearanceWheel(scope, (direction) => {
      setPreferences((previous) => normalizeAppearance({ ...previous, fontSize: previous.fontSize + direction }));
    });
    const storage = (event: StorageEvent) => {
      if (event.key === APPEARANCE_STORAGE_KEY || event.key === null) setPreferences(loadAppearance());
    };
    window.addEventListener("storage", storage);
    return () => {
      stopWheel();
      window.removeEventListener("storage", storage);
      delete scope.dataset.codeyAppearance;
      delete scope.dataset.codeyFont;
      scope.style.removeProperty("--codey-ui-scale");
      scope.style.removeProperty("--codey-ui-font");
    };
  }, [scope]);

  const value = useMemo(() => ({
    preferences, saved,
    setPreferences: (next: AppearancePreferences) => setPreferences(normalizeAppearance(next)),
  }), [preferences, saved]);
  return <AppearanceContext.Provider value={value}>{children}</AppearanceContext.Provider>;
}

export function useAppearance() {
  const value = useContext(AppearanceContext);
  if (!value) throw new Error("useAppearance requires AppearanceProvider");
  return value;
}
