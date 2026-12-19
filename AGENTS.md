# Repository Guide & OpenCode Version Matrix

- **OpenCode Desktop `>= 2.6.0` (Rune / Psychoscript)**: active GUI implementation in `gui/` (`gui/plugin.toml`, `gui/init.js`, `gui/engine.js`, `gui/locales/*.json`). `package.json` `exports["./gui-experimental"]` points to `./gui/plugin.toml`.
  - Timeline mouse-selection API does not exist in Contract `1.22`; Desktop UX uses `session.message` context menu, `Composer.Selection()` + `System.ClipboardTextAsync()` via `mod+shift+t` / `/translate`, `mod+alt+t` for last assistant turn, and a floating `AddWindow` (or `Panel`/`Dialog`).
- **OpenCode Desktop `<= 2.5.1` (Electron / SolidJS)**: frozen legacy implementation preserved in `legacy/electron-plugin/`.
- **OpenCode TUI (`./tui`)**: active in `src/tui.tsx`, built via `node build-tui.mjs` → `dist/tui.js`.
