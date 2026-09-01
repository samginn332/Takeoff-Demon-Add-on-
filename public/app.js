// Shared page behavior: dark/light theme with persistence. Loaded by every
// page; injects its own fixed toggle button so pages need only the script
// tag. Vanilla JS, no framework — consistent with the rest of the app.
(function () {
  const KEY = "td-theme";

  function readStored() {
    try {
      return localStorage.getItem(KEY);
    } catch {
      return null;
    }
  }

  let theme = readStored();
  if (theme !== "light" && theme !== "dark") theme = "dark";
  document.documentElement.dataset.theme = theme;

  function label() {
    return theme === "dark" ? "☀ light" : "☾ dark";
  }

  function makeToggle() {
    const btn = document.createElement("button");
    btn.id = "themeToggle";
    btn.className = "theme-toggle";
    btn.type = "button";
    btn.setAttribute("aria-label", "Toggle light/dark theme");
    btn.textContent = label();
    btn.addEventListener("click", () => {
      theme = theme === "dark" ? "light" : "dark";
      document.documentElement.dataset.theme = theme;
      btn.textContent = label();
      try {
        localStorage.setItem(KEY, theme);
      } catch {}
    });
    document.body.appendChild(btn);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", makeToggle);
  } else {
    makeToggle();
  }
})();
