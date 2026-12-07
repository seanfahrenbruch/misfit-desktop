const { app, BrowserWindow, Notification, dialog, ipcMain, shell, Menu, Tray, net, nativeImage } = require("electron");
const path = require("path");
const fs = require("fs");
const updater = require("./updater");

const LOG = path.join(app.getPath("userData"), "desktop.log");
function log(...parts) {
  try {
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${parts.join(" ")}\n`);
  } catch {}
}

// Only an unpackaged dev run may point at another portal (a local test server).
const PORTAL = !app.isPackaged && process.env.MISFIT_PORTAL ? process.env.MISFIT_PORTAL : "https://portal.misfitcreatives.site";
const TRUSTED_ORIGINS = new Set([new URL(PORTAL).origin, "https://txzzuflocnjypdbcvjox.supabase.co"]);
const OFFLINE_PAGE = path.join(__dirname, "offline.html");
const LOADING_PAGE = path.join(__dirname, "loading.html");

// Compared by origin, not by string prefix: "https://portal.misfitcreatives.site.evil.com" and
// "https://portal.misfitcreatives.site@evil.com" both start with the portal address.
function isTrustedUrl(url) {
  try {
    return TRUSTED_ORIGINS.has(new URL(url).origin);
  } catch {
    return false;
  }
}
function isPortalUrl(url) {
  try {
    return new URL(url).origin === new URL(PORTAL).origin;
  } catch {
    return false;
  }
}
// Sign-in pages for connecting social accounts (Facebook / Instagram / Threads, TikTok, YouTube). These stay inside the app window so
// the whole sign-in finishes where the portal's one-time sign-in cookie lives. If a sign-in page was sent to the normal browser, the
// browser finished the flow without that cookie and the portal said "try connecting again". Used ONLY to decide where a page opens;
// it never makes these sites "trusted" (see isTrustedUrl, which gates the window buttons).
const OAUTH_HOSTS = ["facebook.com", "instagram.com", "threads.net", "threads.com", "accounts.google.com", "tiktok.com"];
function isOAuthUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:") return false;
    return OAUTH_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith("." + h));
  } catch {
    return false;
  }
}
const ICON = path.join(__dirname, "icon.png");

let win = null;
let quitting = false;
let warnedBlocked = false;

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: "Misfit Creatives",
    icon: ICON,
    // A frameless, see-through window: the page draws its own big rounded corners (macOS only allows its fixed corner radius
    // on a normal window), and the close / minimise / zoom buttons are drawn inside the glass sidebar (see below).
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: true,
    roundedCorners: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      // Let Chromium throttle the page while the window is hidden. Alerts still
      // arrive: the Realtime socket stays open and the portal polls as a backup.
      backgroundThrottling: true,
    },
  });
  // Open the connections to the portal and its database now, in parallel with the window appearing, so the first request
  // doesn't also pay for DNS, TCP and TLS set-up (the slowest part on a weak connection).
  for (const origin of TRUSTED_ORIGINS) win.webContents.session.preconnect({ url: origin, numSockets: 4 });
  // Show a local "opening" page at once (instead of an empty window) and load the portal behind it.
  win.loadFile(LOADING_PAGE).catch(() => {}).finally(() => { if (win && !win.isDestroyed()) win.loadURL(PORTAL); });
  // No connection (or the portal is down): show a friendly page instead of a blank blue window, and keep
  // trying in the background so it recovers by itself.
  let retryTimer = null;
  win.webContents.on("did-fail-load", (_e, code, description, _url, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3 = a navigation that was cancelled on purpose
    log("load failed:", String(code), description);
    win.loadFile(OFFLINE_PAGE, { query: { portal: PORTAL } });
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      if (win && !win.isDestroyed() && win.webContents.getURL().startsWith("file:")) win.loadURL(PORTAL);
    }, 15000);
  });
  // Newer Electron passes one event object (with .message); older versions pass (event, level, message).
  win.webContents.on("console-message", (e, _level, legacyMessage) => {
    const message = typeof legacyMessage === "string" ? legacyMessage : e && e.message;
    if (typeof message === "string" && message.startsWith("[desktop-alerts]")) log(message);
  });

  // Desktop-only look, injected here so the shared web portal stays untouched: big rounded window corners, an invisible
  // strip along the top for dragging the window, room at the top of the sidebar for the window buttons, and the buttons.
  const WINDOW_CSS = `
    /* The page's white must be painted by the body (not the canvas) so the rounded clip cuts it too. A browser hands the body's
       background to the whole window unless the root has a background of its own, so the root gets an invisible gradient; the
       body then becomes its own layer group so the tinted background layers sit above its white, as before. */
    html { background: transparent !important; background-image: linear-gradient(transparent, transparent) !important; clip-path: inset(0 round 28px); }
    body { isolation: isolate; }
    html[data-md-full] { clip-path: none; }
    html::before { content: ""; position: fixed; top: 0; left: 0; right: 0; height: 34px; z-index: -1; -webkit-app-region: drag; background: none; }
    /* A title strip above the whole app: the window buttons sit here, so they never overlay the sidebar. */
    html:not([data-md-full]) body { padding-top: 34px; box-sizing: border-box; }
    #md-lights { position: fixed; left: 18px; top: 16px; z-index: 100; display: flex; gap: 7px; -webkit-app-region: no-drag; }
    html[data-md-full] #md-lights { display: none; }
    #md-lights button { all: unset; box-sizing: border-box; width: 14px; height: 14px; border-radius: 50%; position: relative; cursor: default;
      box-shadow: inset 0 0 0 0.5px rgba(0,0,0,0.2); }
    /* A larger invisible hit area around each dot (about 20px), so they are easy to hit. */
    #md-lights button::before { content: ""; position: absolute; inset: -3px; border-radius: 50%; }
    /* The symbols are drawn as images centred in the dot, so they are exactly in the middle. */
    #md-lights button::after { content: ""; position: absolute; inset: 0; background: center / 14px 14px no-repeat; opacity: 0; transition: opacity 80ms; }
    #md-lights:hover button::after { opacity: 1; }
    #md-lights button:focus-visible { outline: 2px solid rgba(0,66,255,0.8); outline-offset: 2px; }
    #md-lights [data-a="close"] { background: #ff5f57; }
    #md-lights [data-a="close"]::after { background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 14 14'%3E%3Cpath d='M4.6 4.6l4.8 4.8M9.4 4.6l-4.8 4.8' stroke='%234d0000' stroke-width='1.4' stroke-linecap='round' fill='none'/%3E%3C/svg%3E"); }
    #md-lights [data-a="minimize"] { background: #febc2e; }
    #md-lights [data-a="minimize"]::after { background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 14 14'%3E%3Cpath d='M4 7h6' stroke='%23995700' stroke-width='1.4' stroke-linecap='round' fill='none'/%3E%3C/svg%3E"); }
    #md-lights [data-a="zoom"] { background: #28c840; }
    #md-lights [data-a="zoom"]::after { background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 14 14'%3E%3Cpath d='M4 7h6M7 4v6' stroke='%23006500' stroke-width='1.4' stroke-linecap='round' fill='none'/%3E%3C/svg%3E"); }
    html[data-md-blur] #md-lights button { background: rgba(120,120,128,0.45); }
  `;
  const WINDOW_JS = `(() => {
    if (!window.misfitDesktop || !window.misfitDesktop.windowControl || document.getElementById("md-lights")) return;
    const box = document.createElement("div");
    box.id = "md-lights";
    box.innerHTML = '<button data-a="close" aria-label="Close"></button><button data-a="minimize" aria-label="Minimise"></button><button data-a="zoom" aria-label="Zoom"></button>';
    box.addEventListener("click", (e) => { const a = e.target.closest("button")?.dataset.a; if (a) window.misfitDesktop.windowControl(a); });
    document.body.appendChild(box);
  })()`;
  const setFlag = (name, on) =>
    win.webContents.executeJavaScript(`document.documentElement.toggleAttribute(${JSON.stringify(name)}, ${on})`).catch(() => {});
  win.webContents.on("did-finish-load", () => {
    win.webContents.insertCSS(WINDOW_CSS);
    win.webContents.executeJavaScript(WINDOW_JS).catch(() => {});
    setFlag("data-md-full", win.isFullScreen());
    setFlag("data-md-blur", !win.isFocused());
  });
  // The see-through window's shadow follows its painted shape; ask macOS to redraw it so it hugs the rounded corners
  // instead of staying a square.
  const reshadow = () => { if (win && !win.isDestroyed()) { win.invalidateShadow(); setTimeout(() => win && !win.isDestroyed() && win.invalidateShadow(), 150); } };
  win.webContents.on("did-finish-load", reshadow);
  win.on("resize", reshadow);
  win.on("focus", reshadow);
  win.on("blur", reshadow);
  win.on("enter-full-screen", () => setFlag("data-md-full", true));
  win.on("leave-full-screen", () => setFlag("data-md-full", false));
  win.on("focus", () => setFlag("data-md-blur", false));
  win.on("blur", () => setFlag("data-md-blur", true));

  // Links to other sites open in the normal browser; the portal stays in the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isPortalUrl(url)) return { action: "allow" };
    // A sign-in page opens in the sign-in window (see openSignIn), not the browser.
    if (isOAuthUrl(url)) {
      openSignIn(url);
      return { action: "deny" };
    }
    // Only web and mail links are handed to the system; any other kind of address (a file or app link) is dropped.
    if (/^(https?:|mailto:)/i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    // The offline page (a local file) sends people back to the portal.
    if (url.startsWith("file:")) return;
    if (isOAuthUrl(url)) {
      event.preventDefault();
      openSignIn(url);
    } else if (!isTrustedUrl(url)) {
      event.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    }
  });

  // The portal's "Connect" link answers with a redirect to Facebook (etc.). Catch that redirect and show the sign-in in its own window.
  // The portal's one-time sign-in cookie is already saved by then, and the sign-in window shares this window's cookies.
  win.webContents.on("will-redirect", (event, url) => {
    if (isOAuthUrl(url)) {
      event.preventDefault();
      openSignIn(url);
    }
  });

  // Closing the window hides it; the app keeps running so alerts still arrive.
  win.on("close", (event) => {
    if (!quitting) {
      event.preventDefault();
      win.hide();
    }
  });
}

// Where a social account is connected: a normal, solid window (Facebook and others don't draw properly inside the see-through
// app window), sharing the app's cookies so the portal recognises the sign-in when it finishes. When the sign-in lands back on the
// portal, that page is opened in the main window and this one closes. Closing it by hand cancels the connection.
let signInWin = null;
function openSignIn(url) {
  if (signInWin && !signInWin.isDestroyed()) {
    signInWin.loadURL(url);
    signInWin.focus();
    return;
  }
  signInWin = new BrowserWindow({
    width: 560,
    height: 780,
    title: "Sign in to connect",
    backgroundColor: "#ffffff",
    parent: win && !win.isDestroyed() ? win : undefined,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  const w = signInWin;
  const route = (event, target) => {
    if (isPortalUrl(target)) {
      event.preventDefault();
      if (win && !win.isDestroyed()) {
        win.show();
        win.loadURL(target);
      }
      w.destroy();
    } else if (!isOAuthUrl(target)) {
      event.preventDefault();
      if (/^https?:/i.test(target)) shell.openExternal(target);
    }
  };
  w.webContents.on("will-redirect", route);
  w.webContents.on("will-navigate", route);
  w.webContents.setWindowOpenHandler(({ url: target }) => {
    if (isOAuthUrl(target)) w.loadURL(target);
    else if (/^https?:/i.test(target)) shell.openExternal(target);
    return { action: "deny" };
  });
  w.on("closed", () => {
    if (signInWin === w) signInWin = null;
  });
  w.loadURL(url);
}

function showWindow(url) {
  if (!win) createWindow();
  win.show();
  win.focus();
  if (url) {
    const target = new URL(url, PORTAL).href;
    if (isPortalUrl(target)) win.loadURL(target);
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => showWindow());
  app.on("before-quit", () => {
    quitting = true;
  });
  app.on("activate", () => showWindow());

  app.whenReady().then(() => {
    // Packaged builds use the bundle icon so macOS can switch it for light/dark/tinted.
    if (process.platform === "darwin" && !app.isPackaged) app.dock.setIcon(ICON);
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        { role: "appMenu" },
        { role: "editMenu" },
        {
          label: "View",
          submenu: [{ role: "reload" }, { role: "forceReload" }, { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { role: "togglefullscreen" }],
        },
        { role: "windowMenu" },
        { label: "Help", submenu: [{ label: "Check for Updates…", click: () => updater.check({ manual: true, win }) }] },
      ]),
    );
    createWindow();
    updater.init({ logger: log, getWindow: () => win });
    // First launch only: sending one notification makes macOS show its
    // "Allow notifications?" prompt and lists the app in System Settings.
    const firstRun = path.join(app.getPath("userData"), ".notified");
    if (!fs.existsSync(firstRun)) {
      const hello = new Notification({
        title: "Misfit Creatives",
        body: "You'll get alerts here for mentions, comments, and approvals.",
      });
      hello.on("show", () => log("first-run notification shown"));
      hello.on("failed", (_e, err) => log("first-run notification failed:", String(err)));
      hello.show();
      try {
        fs.writeFileSync(firstRun, "1");
      } catch {}
    }
  });

  // Dock badge + menu-bar icon: unread count and the latest unread items.
  let tray = null;
  // The window buttons drawn in the page (the window has no native frame). Only our own pages may use them.
  ipcMain.on("window-control", (event, action) => {
    const w = BrowserWindow.fromWebContents(event.sender);
    const url = (event.senderFrame && event.senderFrame.url) || "";
    if (!w || !(isTrustedUrl(url) || url.startsWith("file:"))) return;
    if (action === "close") w.close(); // hides the window; the app keeps running for alerts
    else if (action === "minimize") w.minimize();
    else if (action === "zoom") (w.isMaximized() ? w.unmaximize() : w.maximize());
  });
  ipcMain.on("unread", (_event, state) => {
    const count = Math.max(0, Number(state && state.count) || 0);
    const items = Array.isArray(state && state.items) ? state.items.slice(0, 8) : [];
    if (process.platform === "darwin") app.dock.setBadge(count > 0 ? String(count) : "");
    if (!tray) {
      tray = new Tray(path.join(__dirname, "trayTemplate.png"));
      tray.setToolTip("Misfit Creatives");
    }
    tray.setTitle(count > 0 ? ` ${count}` : "");
    const clip = (t, n) => (String(t).length > n ? `${String(t).slice(0, n - 1)}…` : String(t));
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: count > 0 ? `${count} unread` : "You're all caught up", enabled: false },
        ...(items.length ? [{ type: "separator" }] : []),
        ...items.map((i) => ({ label: `${clip(i.title, 38)} — ${clip(i.body, 34)}`, click: () => showWindow("/inbox") })),
        { type: "separator" },
        { label: "Open Inbox", click: () => showWindow("/inbox") },
        { label: "Open Misfit Creatives", click: () => showWindow() },
        { type: "separator" },
        { label: "Quit", role: "quit" },
      ]),
    );
  });

  // Right-hand notification image = the workspace icon the portal sends (if any).
  async function fetchIcon(url) {
    if (typeof url !== "string" || !/^https:\/\//.test(url)) return undefined;
    try {
      const res = await Promise.race([
        net.fetch(url),
        new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 5000)),
      ]);
      if (!res.ok) {
        log("icon fetch status:", String(res.status));
        return undefined;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      const img = nativeImage.createFromBuffer(buf);
      log("icon fetched:", String(buf.length), "bytes, empty:", String(img.isEmpty()));
      if (img.isEmpty()) return undefined;
      // Saved as a PNG file: macOS attaches notification images from disk.
      const file = path.join(app.getPath("temp"), `misfit-icon-${Date.now()}.png`);
      fs.writeFileSync(file, img.resize({ width: 128, height: 128 }).toPNG());
      return file;
    } catch (err) {
      log("icon fetch failed:", String(err));
      return undefined;
    }
  }

  ipcMain.on("notify", async (_event, alert) => {
    if (!alert || typeof alert.title !== "string") return;
    log("notify received:", alert.title);
    const icon = await fetchIcon(alert.icon);
    const n = new Notification({ title: alert.title, body: String(alert.body || ""), ...(icon ? { icon } : {}) });
    n.on("show", () => log("notify shown", icon ? "(with workspace icon)" : "(no icon)"));
    n.on("failed", (_e, err) => {
      log("notify failed:", String(err));
      // "UNErrorDomain error 1" = macOS has notifications switched off for this app. Say so once per launch, with a button that opens the
      // right System Settings page, instead of failing silently (the alert reached the app; only the banner was blocked).
      if (/UNErrorDomain/.test(String(err)) && !warnedBlocked) {
        warnedBlocked = true;
        dialog
          .showMessageBox({
            type: "info",
            message: "macOS is blocking Misfit Creatives notifications",
            detail: "Alerts (new mail, mentions, approvals) reach the app but can't be shown. Turn on Allow Notifications for Misfit Creatives in System Settings.",
            buttons: ["Open Notification Settings", "Not now"],
            defaultId: 0,
          })
          .then((r) => { if (r.response === 0) shell.openExternal("x-apple.systempreferences:com.apple.Notifications-Settings.extension"); })
          .catch(() => {});
      }
    });
    n.on("click", () => showWindow(typeof alert.url === "string" ? alert.url : "/"));
    n.show();
  });
}
