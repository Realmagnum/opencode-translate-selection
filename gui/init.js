"use strict";

var plugin = require("@opencode/plugin");
var ui = require("@opencode/ui");
var eng = require("./engine");

var GOOGLE_ENDPOINT = "https://translate.googleapis.com/translate_a/single";
var USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko)";

module.exports = plugin.defineWindow(function (ctx) {
  var Http = ctx.GetService("Http");
  var Server = ctx.GetService("Server");
  var Sessions = ctx.GetService("Sessions");
  var Timeline = ctx.GetService("Timeline");
  var Composer = ctx.GetService("Composer");
  var Store = ctx.GetService("Store");
  var System = ctx.GetService("System");
  var Windows = ctx.GetService("Windows");
  var Layout = ctx.GetService("Layout");
  var Dialog = ctx.GetService("Dialog");
  var Toast = ctx.GetService("Toast");
  var I18n = ctx.GetService("I18n");

  /** @type {StoreValue<any>} */
  var settingsStore = Store.Value("settings", eng.DEFAULT_SETTINGS);
  var changed = ctx.CreateSignal();
  var cache = eng.createCache(500);

  var reqSeq = 0;
  var loading = false;
  var truncated = false;
  var detected = "";
  /** @type {{ lang: string, text: string, engineUsed?: string, error?: string }[]} */
  var results = [];
  var copiedLang = "";

  var sourceEditor = ctx.CreateEditor("");
  var targetsEditor = ctx.CreateEditor(eng.normalizeSettings(settingsStore.Get()).targets);

  function getSettings() {
    return eng.normalizeSettings(settingsStore.Get());
  }

  /**
   * @param {Record<string, any>} patch
   */
  function updateSettings(patch) {
    settingsStore.Set(eng.normalizeSettings(Object.assign({}, getSettings(), patch)));
    changed.Fire();
  }

  targetsEditor.Changed.Connect(function () {
    updateSettings({ targets: targetsEditor.Text() });
  });

  function openSurface() {
    var mode = getSettings().displayMode;
    if (mode === "panel") {
      Layout.OpenPanel("translator");
    } else if (mode === "dialog") {
      Dialog.Open("translator");
    } else {
      Windows.Open("translator");
    }
  }

  function isSurfaceOpen() {
    var mode = getSettings().displayMode;
    if (mode === "panel") return Layout.PanelState("translator") === "visible";
    if (mode === "dialog") return Dialog.IsOpen("translator");
    return Windows.IsOpen("translator");
  }

  /**
   * @param {string} url
   */
  async function fetchJson(url) {
    var res = await Http.FetchAsync({
      url: url,
      method: "GET",
      headers: { accept: "application/json", "user-agent": USER_AGENT },
      timeout: 6,
    });
    if (!res.ok) throw new Error(res.error || "HTTP " + res.status);
    return res.json !== undefined ? res.json : JSON.parse(res.text || "{}");
  }

  /**
   * @param {string} text
   * @param {string} to
   * @param {string} clientName
   */
  async function fetchGoogle(text, to, clientName) {
    var url =
      GOOGLE_ENDPOINT +
      "?client=" + encodeURIComponent(clientName) +
      "&sl=auto&tl=" + encodeURIComponent(to) +
      "&dt=t&q=" + encodeURIComponent(text);
    var body = await fetchJson(url);
    return eng.parseGoogleResponse(body, clientName);
  }

  /**
   * @param {string} text
   * @param {string} to
   */
  async function fetchMyMemory(text, to) {
    var url =
      "https://api.mymemory.translated.net/get?q=" +
      encodeURIComponent(text) +
      "&langpair=autodetect|" + encodeURIComponent(to);
    var body = await fetchJson(url);
    return eng.parseMyMemoryResponse(body, text);
  }

  /**
   * @param {string} text
   * @param {string} to
   */
  async function translateMt(text, to) {
    var key = "mt\0" + to + "\0" + text;
    var hit = cache.get(key);
    if (hit) return hit;

    try {
      var g1 = await fetchGoogle(text, to, "gtx");
      cache.set(key, g1);
      return g1;
    } catch (_e1) {}

    try {
      var g2 = await fetchGoogle(text, to, "dict-chrome-ex");
      cache.set(key, g2);
      return g2;
    } catch (_e2) {}

    var mm = await fetchMyMemory(text, to);
    cache.set(key, mm);
    return mm;
  }

  /**
   * @param {string} text
   * @param {string} targetLang
   * @param {number} timeoutMs
   */
  async function translateLlm(text, targetLang, timeoutMs) {
    var key = "llm\0" + targetLang + "\0" + text;
    var hit = cache.get(key);
    if (hit) return hit;

    var prompt = eng.buildLlmPrompt(text, targetLang);
    var routed = Sessions.Routed();
    var timeoutSec = Math.max(1, Math.round(timeoutMs / 1000));
    var res;
    if (routed && routed.id) {
      res = await Server.RequestAsync(
        "POST",
        "/api/session/" + Server.EncodeUri(routed.id) + "/generate",
        { prompt: prompt },
        { timeout: timeoutSec }
      );
    } else {
      res = await Server.RequestAsync(
        "POST",
        "/api/experimental/generate/text",
        { prompt: prompt },
        { timeout: timeoutSec }
      );
    }
    if (!res.ok) throw new Error(res.error || "HTTP " + res.status);
    var raw =
      (res.json && typeof res.json.text === "string" && res.json.text) ||
      (res.json && res.json.data && typeof res.json.data.text === "string" && res.json.data.text) ||
      "";
    if (!raw.trim()) throw new Error("LLM returned empty translation");
    var entry = { text: eng.cleanLlmOutput(raw, text), detected: eng.detectScriptLanguage(text), engineUsed: "llm" };
    cache.set(key, entry);
    return entry;
  }

  /**
   * @param {string} rawText
   * @param {"auto" | "fast" | "llm" | null} overrideMode
   */
  async function runTranslate(rawText, overrideMode) {
    var s = getSettings();
    var cut = eng.truncateText(rawText, s.maxChars);
    if (!cut.text) return;

    var mySeq = ++reqSeq;
    loading = true;
    truncated = cut.truncated;
    detected = "";
    results = [];
    copiedLang = "";
    if (sourceEditor.Text() !== cut.text) {
      sourceEditor.SetText(cut.text);
    }
    openSurface();
    changed.Fire();

    var targets = eng.normalizeTargets(s.targets);
    var mode = overrideMode || s.engineMode;
    var tryLlm = mode === "llm" || (mode === "auto" && eng.isComplexFormattedText(cut.text));

    if (tryLlm) {
      try {
        var detSrc = eng.detectScriptLanguage(cut.text);
        var activeTargets = eng.selectActiveTargets(targets, detSrc, s.dropSourceLang);
        var llmSettled = await Promise.all(
          activeTargets.map(function (lang) {
            return translateLlm(cut.text, lang, s.llmTimeoutMs)
              .then(function (r) { return /** @type {{ lang: string, text: string, engineUsed?: string, error?: string }} */ ({ lang: lang, text: r.text, engineUsed: "llm" }); })
              .catch(function (err) { return /** @type {{ lang: string, text: string, engineUsed?: string, error?: string }} */ ({ lang: lang, text: "", error: String(err) }); });
          })
        );
        if (mySeq !== reqSeq) return;
        if (llmSettled.some(function (r) { return !r.error; })) {
          detected = detSrc;
          results = llmSettled;
          loading = false;
          changed.Fire();
          return;
        }
        if (mode === "llm") {
          detected = detSrc;
          results = llmSettled;
          loading = false;
          changed.Fire();
          return;
        }
      } catch (err) {
        if (mySeq !== reqSeq) return;
        if (mode === "llm") {
          results = targets.map(function (lang) { return { lang: lang, text: "", error: String(err) }; });
          loading = false;
          changed.Fire();
          return;
        }
      }
    }

    var sh = eng.shieldTokens(cut.text);
    var mtSettled = await Promise.all(
      targets.map(function (lang) {
        return translateMt(sh.shielded, lang)
          .then(function (r) {
            return /** @type {{ lang: string, text: string, engineUsed?: string, error?: string, detected?: string }} */ ({ lang: lang, text: eng.unshieldTokens(r.text, sh.tokens), engineUsed: r.engineUsed, detected: r.detected });
          })
          .catch(function (err) {
            return /** @type {{ lang: string, text: string, engineUsed?: string, error?: string, detected?: string }} */ ({ lang: lang, text: "", error: String(err), detected: "" });
          });
      })
    );
    if (mySeq !== reqSeq) return;

    var foundDet = "";
    for (var i = 0; i < mtSettled.length; i++) {
      if (mtSettled[i].detected) {
        foundDet = mtSettled[i].detected || "";
        break;
      }
    }
    detected = foundDet;
    var active = s.dropSourceLang && foundDet ? eng.selectActiveTargets(targets, foundDet, true) : targets;
    results = mtSettled.filter(function (r) {
      return active.indexOf(r.lang) >= 0 || Boolean(r.error);
    });
    if (results.length === 0) results = mtSettled;
    loading = false;
    changed.Fire();
  }

  /**
   * @param {View} view
   */
  function renderTranslatorBody(view) {
    return view.Memo(
      "ts-body",
      [
        changed.Version(),
        sourceEditor.Version(),
        loading ? "1" : "0",
        copiedLang,
        results.length,
      ].join(":"),
      function () {
        var children = [];

        children.push(
          ui.col({ w: "full", gap: 6 }, [
            ui.field({
              w: "full",
              editor: sourceEditor,
              placeholder: I18n.T("ui.inputPlaceholder"),
            }),
            ui.row({ w: "full", gap: 6, align: "center" }, [
              ui.button({
                text: I18n.T("ui.translateBtn"),
                variant: "primary",
                size: "small",
                disabled: loading || !sourceEditor.Text().trim(),
                onPress: view.Handler(function () {
                  task.spawn(function () { return runTranslate(sourceEditor.Text(), null); });
                }),
              }),
              ui.button({
                text: I18n.T("ui.retranslateLlm"),
                variant: "outline",
                size: "small",
                disabled: loading || !sourceEditor.Text().trim(),
                onPress: view.Handler(function () {
                  task.spawn(function () { return runTranslate(sourceEditor.Text(), "llm"); });
                }),
              }),
              ui.button({
                text: I18n.T("ui.retranslateFast"),
                variant: "outline",
                size: "small",
                disabled: loading || !sourceEditor.Text().trim(),
                onPress: view.Handler(function () {
                  task.spawn(function () { return runTranslate(sourceEditor.Text(), "fast"); });
                }),
              }),
              ui.spacer(),
              detected ? ui.badge({ text: I18n.T("ui.detected", { lang: detected }), variant: "neutral" }) : null,
              truncated ? ui.badge({ text: I18n.T("ui.truncated"), variant: "warning" }) : null,
            ]),
          ])
        );

        if (loading) {
          children.push(
            ui.row({ w: "full", gap: 8, align: "center", pad: 8 }, [
              ui.loader({}),
              ui.text(I18n.T("ui.loading"), { size: 12, color: "text-weak" }),
            ])
          );
        } else if (results.length === 0) {
          children.push(
            ui.box({ w: "full", pad: 12, radius: 8, fill: "surface-1" }, [
              ui.text(I18n.T("ui.empty"), { size: 12, color: "text-weak", wrap: true }),
            ])
          );
        } else {
          for (var i = 0; i < results.length; i++) {
            (function (item) {
              children.push(
                ui.frame({ w: "full", pad: 10, radius: 8, fill: "surface-1", border: "border-weak", gap: 6 }, [
                  ui.row({ w: "full", justify: "between", align: "center" }, [
                    ui.row({ gap: 6, align: "center" }, [
                      ui.badge({ text: item.lang.toUpperCase(), variant: "accent" }),
                      item.engineUsed ? ui.badge({ text: item.engineUsed, variant: "neutral" }) : null,
                    ]),
                    !item.error
                      ? ui.row({ gap: 4, align: "center" }, [
                          ui.iconButton({
                            icon: copiedLang === item.lang ? "check" : "copy",
                            label: copiedLang === item.lang ? I18n.T("ui.copied") : I18n.T("ui.copy"),
                            help: copiedLang === item.lang ? I18n.T("ui.copied") : I18n.T("ui.copy"),
                            size: "small",
                            onPress: view.Handler(function () {
                              System.CopyText(item.text);
                              copiedLang = item.lang;
                              changed.Fire();
                            }),
                          }),
                          ui.iconButton({
                            icon: "enter",
                            label: I18n.T("ui.insertComposer"),
                            help: I18n.T("ui.insertComposer"),
                            size: "small",
                            onPress: view.Handler(function () {
                              Composer.InsertText(item.text);
                            }),
                          }),
                        ])
                      : null,
                  ]),
                  item.error
                    ? ui.text(item.error, { size: 12, color: "status-danger", wrap: true })
                    : ui.markdown({ source: item.text }),
                ])
              );
            })(results[i]);
          }
        }

        children.push(ui.text(I18n.T("ui.tipClipboard"), { size: 11, color: "text-weaker", wrap: true }));
        return ui.col({ w: "full", pad: 12, gap: 10 }, children);
      }
    );
  }

  ctx.AddMenuItem({
    id: "translate-message",
    menu: "session.message",
    title: I18n.T("menu.translateMessage"),
    icon: "globe",
    when: function (_id, ctxMsg) {
      return Boolean(getSettings().enabled && ctxMsg && ctxMsg.text && ctxMsg.text.trim());
    },
    run: function (_id, ctxMsg) {
      if (ctxMsg && ctxMsg.text) {
        task.spawn(function () { return runTranslate(ctxMsg.text, null); });
      }
    },
  });

  ctx.AddCommand({
    id: "translate",
    title: I18n.T("cmd.translateSmart"),
    section: "general",
    bind: "mod+shift+t",
    slash: { name: "translate" },
    run: function (input) {
      if (typeof input === "string" && input.trim()) {
        task.spawn(function () { return runTranslate(input, null); });
        return;
      }
      if (Composer.Focused()) {
        var selText = eng.extractComposerSelection(Composer.Text(), Composer.Selection());
        if (selText) {
          task.spawn(function () { return runTranslate(selText, null); });
          return;
        }
      }
      task.spawn(async function () {
        var clip = await System.ClipboardTextAsync();
        if (clip && clip.trim()) {
          await runTranslate(clip, null);
        } else {
          Toast.Info(I18n.T("ui.clipboardEmpty"));
          openSurface();
        }
      });
    },
  });

  ctx.AddCommand({
    id: "translate-last-turn",
    title: I18n.T("cmd.translateLastTurn"),
    section: "session",
    bind: "mod+alt+t",
    run: function () {
      var turns = Timeline.Turns();
      for (var i = turns.length - 1; i >= 0; i--) {
        if (turns[i].role === "assistant" && turns[i].text && turns[i].text.trim()) {
          var txt = turns[i].text;
          task.spawn(function () { return runTranslate(txt, null); });
          return;
        }
      }
      Toast.Info(I18n.T("ui.noAssistantTurn"));
    },
  });

  ctx.AddCommand({
    id: "open-translator",
    title: I18n.T("cmd.openTranslator"),
    section: "general",
    run: function () {
      openSurface();
    },
  });

  ctx.AddTitlebarItem({
    id: "translator",
    alwaysInTitlebar: true,
    show: function () {
      if (!getSettings().enabled) return null;
      return {
        label: "",
        title: I18n.T("titlebar.tooltip"),
        icon: "globe",
        pressed: isSurfaceOpen(),
      };
    },
    run: function () {
      openSurface();
    },
  });

  ctx.AddWindow({
    id: "translator",
    title: I18n.T("ui.title"),
    width: 480,
    height: 420,
    minWidth: 320,
    minHeight: 260,
    alwaysOnTop: true,
    render: function (view) {
      return renderTranslatorBody(view);
    },
  });

  ctx.AddPanel({
    id: "translator",
    title: I18n.T("ui.title"),
    icon: "globe",
    render: function (view) {
      return renderTranslatorBody(view);
    },
  });

  ctx.AddDialog({
    id: "translator",
    title: I18n.T("ui.title"),
    size: "medium",
    render: function (view) {
      return renderTranslatorBody(view);
    },
  });

  ctx.AddSettingsPage({
    id: "translate-selection",
    title: I18n.T("settings.title"),
    description: I18n.T("settings.description"),
    icon: "globe",
    render: function (view) {
      return view.Memo(
        "ts-settings",
        [settingsStore.Version(), targetsEditor.Version(), changed.Version()].join(":"),
        function () {
          var s = getSettings();
          return ui.col({ w: "full", gap: 14 }, [
            ui.box({ w: "full", pad: 10, radius: 8, fill: "surface-1" }, [
              ui.text(I18n.T("settings.hintTimeline"), { size: 12, color: "text-weak", wrap: true }),
            ]),
            ui.settingsList({}, [
              ui.settingsRow(
                { id: "ts-enabled", title: I18n.T("settings.enabled") },
                ui.switch({
                  checked: s.enabled,
                  onChange: view.Handler(function (ev) {
                    updateSettings({ enabled: Boolean(ev.checked) });
                  }),
                })
              ),
              ui.settingsRow(
                { id: "ts-engine", title: I18n.T("settings.engineMode") },
                ui.select({
                  value: s.engineMode,
                  options: [
                    { value: "auto", label: I18n.T("settings.engineMode.auto") },
                    { value: "fast", label: I18n.T("settings.engineMode.fast") },
                    { value: "llm", label: I18n.T("settings.engineMode.llm") },
                  ],
                  onChange: view.Handler(function (ev) {
                    if (ev.value) updateSettings({ engineMode: ev.value });
                  }),
                })
              ),
              ui.settingsRow(
                { id: "ts-display", title: I18n.T("settings.displayMode") },
                ui.select({
                  value: s.displayMode,
                  options: [
                    { value: "window", label: I18n.T("settings.displayMode.window") },
                    { value: "panel", label: I18n.T("settings.displayMode.panel") },
                    { value: "dialog", label: I18n.T("settings.displayMode.dialog") },
                  ],
                  onChange: view.Handler(function (ev) {
                    if (ev.value) updateSettings({ displayMode: ev.value });
                  }),
                })
              ),
              ui.settingsRow(
                { id: "ts-targets", title: I18n.T("settings.targets"), description: I18n.T("settings.targetsHint") },
                ui.field({ w: 180, editor: targetsEditor, placeholder: "ru, en" })
              ),
              ui.settingsRow(
                { id: "ts-timeout", title: I18n.T("settings.llmTimeout") },
                ui.select({
                  value: String(s.llmTimeoutMs),
                  options: [
                    { value: "2000", label: "2000 ms" },
                    { value: "3500", label: "3500 ms" },
                    { value: "5000", label: "5000 ms" },
                    { value: "8000", label: "8000 ms" },
                    { value: "15000", label: "15000 ms" },
                  ],
                  onChange: view.Handler(function (ev) {
                    if (ev.value) updateSettings({ llmTimeoutMs: Number(ev.value) });
                  }),
                })
              ),
              ui.settingsRow(
                { id: "ts-max-chars", title: I18n.T("settings.maxChars") },
                ui.select({
                  value: String(s.maxChars),
                  options: [
                    { value: "500", label: "500" },
                    { value: "1500", label: "1500" },
                    { value: "2000", label: "2000" },
                    { value: "4000", label: "4000" },
                    { value: "6000", label: "6000" },
                  ],
                  onChange: view.Handler(function (ev) {
                    if (ev.value) updateSettings({ maxChars: Number(ev.value) });
                  }),
                })
              ),
              ui.settingsRow(
                { id: "ts-drop-src", title: I18n.T("settings.dropSourceLang") },
                ui.switch({
                  checked: s.dropSourceLang,
                  onChange: view.Handler(function (ev) {
                    updateSettings({ dropSourceLang: Boolean(ev.checked) });
                  }),
                })
              ),
            ]),
            ui.row({ w: "full", justify: "end" }, [
              ui.button({
                text: I18n.T("settings.reset"),
                variant: "outline",
                size: "small",
                onPress: view.Handler(function () {
                  settingsStore.Set(eng.DEFAULT_SETTINGS);
                  targetsEditor.SetText(eng.DEFAULT_SETTINGS.targets);
                  changed.Fire();
                }),
              }),
            ]),
          ]);
        }
      );
    },
  });
});
