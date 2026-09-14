// Shared theme control: a 3-way segmented switch between "light",
// "dark" (graphite), and "oled" (true black) — all sharing the same
// Google 4-color accent identity, just adapted per background. Used by
// both index.html and login.html.
"use strict";

(function () {
  const THEMES = ["light", "dark", "oled"];
  const THEME_COLOR = { light: "#f8f9fa", dark: "#131417", oled: "#000000" };

  function currentTheme() {
    const attr = document.documentElement.getAttribute("data-theme");
    return THEMES.includes(attr) ? attr : "light";
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    try {
      localStorage.setItem("theme", theme);
    } catch (e) {
      /* private browsing / storage disabled — theme just won't persist */
    }
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = THEME_COLOR[theme] || THEME_COLOR.light;

    const group = document.getElementById("themeSwitch");
    if (!group) return;
    group.querySelectorAll(".theme-option").forEach((btn) => {
      const active = btn.dataset.themeValue === theme;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-checked", active ? "true" : "false");
    });
  }

  function init() {
    applyTheme(currentTheme());
    const group = document.getElementById("themeSwitch");
    if (!group) return;
    group.querySelectorAll(".theme-option").forEach((btn) => {
      btn.addEventListener("click", () => applyTheme(btn.dataset.themeValue));
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
