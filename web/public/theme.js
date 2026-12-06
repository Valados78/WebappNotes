(() => {
  const key = "notelib-theme";
  function apply(value) {
    const dark = value === "dark";
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute("content", dark ? "#111827" : "#f5f7fb");
    const button = document.getElementById("theme-toggle");
    if (button) {
      const label = dark ? "Включить светлую тему" : "Включить тёмную тему";
      button.setAttribute("aria-label", label);
      button.setAttribute("aria-pressed", String(dark));
      button.title = label;
    }
  }
  let saved = "light";
  try {
    saved = localStorage.getItem(key) || "light";
  } catch {}
  apply(saved);
  document.addEventListener("DOMContentLoaded", () => {
    apply(document.documentElement.dataset.theme);
    document.getElementById("theme-toggle").addEventListener("click", () => {
      const next =
        document.documentElement.dataset.theme === "dark" ? "light" : "dark";
      apply(next);
      try {
        localStorage.setItem(key, next);
      } catch {}
    });
  });
  window.addEventListener("storage", (event) => {
    if (event.key === key) apply(event.newValue);
  });
})();
