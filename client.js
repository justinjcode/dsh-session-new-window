/**
 * Client half of dsh-session-window.
 *
 * In the main window this contributes one Session context-menu action. In a
 * helper window (identified by the URL hash) it hides the left sidebar and
 * activates the requested Session in the stock conversation view.
 */
window.__ModuleLoader__.load({
  id: "dsh-session-window",
  factory(require) {
    const React = require("react");
    const h = React.createElement;
    const ENDPOINT = "/dsh-session-window/open";
    const CONFIRM_HEADER = "x-dsh-session-window";
    const SESSION_ID_PATTERN = /^[A-Za-z0-9._:@+-]{1,160}$/;
    const WINDOW_HASH = "#dsh-session-window=";
    const ROOT_ATTR = "data-dsh-session-window";
    const LOCALE_NAMESPACE = "sessionWindow";
    const ICON_KEY = "dsh-session-window.open";

    const ZH = {
      open: "在新窗口打开",
      openFailed: "无法打开系统窗口。请确认正在使用 macOS 版 DSH 桌面端后重试。",
      unsupportedPlatform: "系统窗口仅支持 macOS 版 DSH 桌面端。",
      desktopOnly: "系统窗口需要在 DSH 桌面端中打开。",
      authFailed: "DSH 无法为系统窗口准备已认证的页面地址。",
    };
    const EN = {
      open: "Open in new window",
      openFailed: "Could not open the system window. Check that you are using DSH Desktop for macOS and try again.",
      unsupportedPlatform: "System windows are only supported in DSH Desktop for macOS.",
      desktopOnly: "System windows can only be opened from the DSH desktop app.",
      authFailed: "DSH could not prepare an authenticated page URL for the system window.",
    };

    const WINDOW_CSS = `
html[${ROOT_ATTR}="1"] [data-slot="sidebar"],
html[${ROOT_ATTR}="1"] [data-side="sidebar"],
html[${ROOT_ATTR}="1"] [data-shell-leading],
html[${ROOT_ATTR}="1"] [data-sidebar-mask] {
  display: none !important;
}
`;

    function translateOrFallback(ctx) {
      let bound = null;
      try { bound = ctx.locale.bind(LOCALE_NAMESPACE); } catch {}
      return (key) => {
        try {
          const value = bound === null ? "" : bound(key);
          if (typeof value === "string" && value !== "" && value !== key) return value;
        } catch {}
        return EN[key] !== undefined ? EN[key] : key;
      };
    }

    function OpenWindowIcon() {
      return h(
        "svg",
        {
          viewBox: "0 0 16 16",
          width: 15,
          height: 15,
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.4,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          "aria-hidden": "true",
        },
        h("path", {
          d: "M9.3 3H4.3A2.3 2.3 0 0 0 2 5.3v6.4A2.3 2.3 0 0 0 4.3 14h6.4A2.3 2.3 0 0 0 13 11.7V6.7",
        }),
        h("path", { d: "M9.4 6.6 14 2" }),
        h("path", { d: "M10.4 2H14v3.6" }),
      );
    }

    function readWindowSessionId() {
      try {
        const hash = String(window.location.hash || "");
        if (!hash.startsWith(WINDOW_HASH)) return null;
        const value = decodeURIComponent(hash.slice(WINDOW_HASH.length).split("&")[0] || "");
        return SESSION_ID_PATTERN.test(value) ? value : null;
      } catch {
        return null;
      }
    }

    function activeSessionId(ctx) {
      try {
        const snapshot = ctx.sessions.list.getSnapshot();
        if (snapshot === null || snapshot === undefined) return null;
        if (typeof snapshot.current === "string" && snapshot.current !== "") return snapshot.current;
        const byId = snapshot.byId;
        if (byId === null || typeof byId !== "object") return null;
        for (const id of Object.keys(byId)) {
          const retainedBy = byId[id] === null || byId[id] === undefined ? undefined : byId[id].retainedBy;
          const mainView = retainedBy === null || retainedBy === undefined ? undefined : retainedBy.mainView;
          if (typeof mainView === "number" && mainView > 0) return id;
        }
      } catch {}
      return null;
    }

    /**
     * The frame writes its grid columns as an inline React style, so hiding the
     * sidebar element is not enough: rewrite the first track to 0px whenever
     * React writes a new track list. The other columns stay untouched.
     */
    function zeroSidebarTrack() {
      try {
        const root = document.querySelector('[data-slot="root"]');
        if (root === null || root === undefined) return false;
        for (const element of root.querySelectorAll("div[style]")) {
          const value = String(element.style.gridTemplateColumns || "");
          if (value === "") continue;
          if (!value.startsWith("0px ")) {
            const rest = value.replace(/^\s*\S+\s+/, "");
            if (rest !== value) element.style.gridTemplateColumns = "0px " + rest;
          }
          return true;
        }
      } catch {}
      return false;
    }

    function installWindowChrome() {
      document.documentElement.setAttribute(ROOT_ATTR, "1");
      const style = document.createElement("style");
      style.dataset.plugin = "dsh-session-window";
      style.dataset.pluginCss = "system-window";
      style.textContent = WINDOW_CSS;
      document.head.appendChild(style);

      let observer = null;
      let retryTimer = 0;
      const attach = () => {
        const root = document.querySelector('[data-slot="root"]');
        if (root === null || root === undefined) return false;
        try {
          observer = new MutationObserver(() => { zeroSidebarTrack(); });
          observer.observe(root, {
            attributes: true,
            subtree: true,
            attributeFilter: ["style"],
          });
        } catch {
          observer = null;
          return false;
        }
        zeroSidebarTrack();
        return true;
      };
      if (!attach()) {
        let tries = 0;
        retryTimer = window.setInterval(() => {
          tries += 1;
          if (attach() || tries >= 40) {
            window.clearInterval(retryTimer);
            retryTimer = 0;
          }
        }, 250);
      }

      return () => {
        if (observer !== null) {
          try { observer.disconnect(); } catch {}
        }
        if (retryTimer !== 0) {
          try { window.clearInterval(retryTimer); } catch {}
        }
        style.remove();
        document.documentElement.removeAttribute(ROOT_ATTR);
      };
    }

    function activateWindowSession(ctx, sessionId) {
      let attempts = 0;
      let timer = 0;
      let stopped = false;
      const attempt = () => {
        timer = 0;
        if (stopped) return;
        if (activeSessionId(ctx) === sessionId) return;
        attempts += 1;
        try { ctx.uiWorkspace.openSession(sessionId); } catch {}
        if (attempts < 30) timer = window.setTimeout(attempt, 250);
      };
      timer = window.setTimeout(attempt, 150);
      return () => {
        stopped = true;
        if (timer !== 0) {
          try { window.clearTimeout(timer); } catch {}
        }
      };
    }

    function bootSystemWindow(ctx) {
      const sessionId = readWindowSessionId();
      if (sessionId === null) return () => {};
      const restoreChrome = installWindowChrome();
      const stopActivation = activateWindowSession(ctx, sessionId);
      return () => {
        stopActivation();
        restoreChrome();
      };
    }

    async function requestSystemWindow(ctx, sessionId, t) {
      let response;
      try {
        response = await fetch(ENDPOINT, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [CONFIRM_HEADER]: "1",
          },
          body: JSON.stringify({ sessionId }),
          cache: "no-store",
        });
      } catch {
        throw new Error(t("openFailed"));
      }
      let payload = null;
      try { payload = await response.json(); } catch {}
      if (response.ok && payload !== null && payload !== undefined && payload.ok === true) return;
      const code = payload !== null && payload !== undefined ? payload.error : undefined;
      const key = code === "unsupported-platform"
        ? "unsupportedPlatform"
        : code === "not-desktop"
          ? "desktopOnly"
          : code === "auth"
            ? "authFailed"
            : "openFailed";
      throw new Error(t(key));
    }

    const inject = ["contextMenus", "locale", "sessions", "slots", "uiWorkspace"];

    function apply(ctx) {
      ctx.effect(
        () => ctx.locale.register(LOCALE_NAMESPACE, {
          en: EN,
          zh: ZH,
          "zh-CN": ZH,
        }),
        "dsh-session-window: dictionaries",
      );
      const t = translateOrFallback(ctx);

      ctx.effect(() => bootSystemWindow(ctx), "dsh-session-window: window surface");

      ctx.slots.inject("contextMenu.icon", () =>
        ctx.slots.register({
          name: "contextMenu.icon",
          key: ICON_KEY,
        }, OpenWindowIcon),
      );

      ctx.effect(
        () => ctx.contextMenus.register({
          id: "dsh-session-window.session",
          target: "session",
          order: 350,
          observe: () => [ctx.locale],
          resolve: (target) => {
            const sessionId = target === null || target === undefined ? undefined : target.sessionId;
            if (typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId)) return [];
            return [{
              id: "open-in-system-window",
              label: t("open"),
              icon: { key: ICON_KEY },
              run: () => requestSystemWindow(ctx, sessionId, t),
              failureLabel: t("openFailed"),
            }];
          },
        }),
        "dsh-session-window: session menu",
      );
    }

    return { inject, apply };
  },
});
