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

  // Scroll-triggered reveals for elements marked data-reveal. The hidden
  // initial state is gated on html.js-reveal so content can never be lost
  // when scripts fail, and reduced-motion users get everything immediately.
  function initReveals() {
    const targets = document.querySelectorAll("[data-reveal]");
    if (targets.length === 0) return;
    const reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced || typeof IntersectionObserver !== "function") {
      targets.forEach((el) => el.classList.add("revealed"));
      return;
    }
    document.documentElement.classList.add("js-reveal");
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            entry.target.classList.add("revealed");
            observer.unobserve(entry.target); // reveal once; never re-hide
          }
        }
      },
      // Threshold only, no negative margin: an element near the very bottom
      // of a short page must still be able to reveal.
      { threshold: 0.08 }
    );
    targets.forEach((el) => observer.observe(el));
    // Safety net: observer callbacks can be suspended (hidden/embedded
    // documents) — content must never be able to stay invisible forever.
    setTimeout(() => {
      targets.forEach((el) => el.classList.add("revealed"));
      observer.disconnect();
    }, 2500);
  }

  function init() {
    makeToggle();
    initReveals();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
