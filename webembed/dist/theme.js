(() => {
  const storageKey = "runwake.theme";
  const root = document.documentElement;
  const themeColor = document.querySelector('meta[name="theme-color"]');
  const systemTheme = window.matchMedia?.("(prefers-color-scheme: dark)");
  const isTheme = theme => theme === "light" || theme === "dark";
  let preference;

  try {
    const saved = window.localStorage.getItem(storageKey);
    if (isTheme(saved)) preference = saved;
  } catch {
    // The system preference is still available when storage is blocked.
  }

  function applyTheme() {
    const theme = preference || (systemTheme?.matches ? "dark" : "light");
    if (root.dataset.theme === theme) return;
    root.dataset.theme = theme;
    if (themeColor) themeColor.content = theme === "dark" ? "#10192b" : "#f2f5fa";
    window.dispatchEvent(new Event("runwake-themechange"));
  }

  window.setRunwakeTheme = theme => {
    if (!isTheme(theme)) return;
    preference = theme;
    try {
      window.localStorage.setItem(storageKey, theme);
    } catch {
      // Apply the choice for this page even when it cannot be saved.
    }
    applyTheme();
  };

  systemTheme?.addEventListener?.("change", applyTheme);
  applyTheme();
})();
