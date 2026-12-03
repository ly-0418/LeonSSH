import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SmoothMoveMode } from "./lib/terminal/cursor";

import { FileManager } from "./components/file-manager/FileManager";
import { ForwardPanel } from "./components/ForwardPanel";
import { NewSessionDialog } from "./components/NewSessionDialog";
import { SessionForm } from "./components/SessionForm";
import { SettingsDrawer } from "./components/SettingsDrawer";
import { StatusBar } from "./components/StatusBar";
import { TabBar, type TabItem } from "./components/TabBar";
import { SettingsIcon, TransferIcon } from "./components/icons";
import { TerminalTab } from "./components/TerminalTab";
import { ConfirmDialog } from "./components/dialogs";
import { setBroadcastHandler } from "./lib/terminal/TerminalSession";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listTransfers, setTransferLimit as setTransferLimitBytes } from "./lib/ipc/transfers";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { startAllForwards } from "./lib/ipc/forwards";
import { toUserMessage } from "./lib/ipc/errors";
import { closeTerminal, writeTerminal } from "./lib/ipc/session";
import { deleteSession, listSessions } from "./lib/ipc/sessions";
import type { SessionSummary, TerminalStatus } from "./lib/ipc/types";
import type { ThemeMode } from "./lib/terminal/theme";
import { appVersion, openExternalUrl } from "./lib/ipc/app";
import { checkForUpdate, downloadInstaller, type UpdateInfo } from "./lib/update";
import { getAvailableUpdate, setAvailableUpdate } from "./lib/updateStore";

const INITIAL_STATUS: TerminalStatus = {
  terminalId: null,
  renderer: "pending",
  cols: 0,
  rows: 0,
  state: "connecting",
};

type WorkspaceView = "terminal" | "files";

interface SessionDialogState {
  creating: boolean;
  selectedId: number | null;
}

const THEME_KEY = "leonssh.theme";

function initialTheme(): ThemeMode {
  return localStorage.getItem(THEME_KEY) === "light" ? "light" : "dark";
}

export default function App() {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [tabs, setTabs] = useState<TabItem[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [mode, setMode] = useState<"terminal" | "form">("terminal");
  const [editing, setEditing] = useState<SessionSummary | null>(null);
  const [view, setView] = useState<WorkspaceView>(() =>
    new URLSearchParams(window.location.search).get("view") === "files" ? "files" : "terminal",
  );
  const [filesExiting, setFilesExiting] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** Tabs whose saved forward rules were already auto-started. */
  const [forwardOpen, setForwardOpen] = useState(false);
  const [fontFamily, setFontFamily] = useState<string>(
    () => localStorage.getItem("leonssh.fontFamily") ?? "Cascadia Mono, Consolas, monospace",
  );
  // Settings → 配置参数: both action buttons are hidden by default.
  const [showBroadcast, setShowBroadcast] = useState<boolean>(
    () => localStorage.getItem("leonssh.showBroadcast") === "1",
  );
  const [showForward, setShowForward] = useState<boolean>(
    () => localStorage.getItem("leonssh.showForward") === "1",
  );
  const [cursorStyle, setCursorStyle] = useState<"bar" | "underline">(
    () => (localStorage.getItem("leonssh.cursorStyle") === "underline" ? "underline" : "bar"),
  );
  const [cursorWidth, setCursorWidth] = useState<number>(() => {
    const stored = Number.parseInt(localStorage.getItem("leonssh.cursorWidth") ?? "", 10);
    return Number.isFinite(stored) && stored >= 1 && stored <= 6 ? stored : 2;
  });

  // Smooth caret animations (IntelliJ-style); additive to the shape settings.
  const [closeBehavior, setCloseBehavior] = useState<"ask" | "quit" | "tray">(() => {
    const stored = localStorage.getItem("leonssh.closeBehavior");
    return stored === "quit" || stored === "tray" ? stored : "ask";
  });
  const [closeChoice, setCloseChoice] = useState(false);
  const [rememberCloseChoice, setRememberCloseChoice] = useState(false);

  const [transferLimit, setTransferLimit] = useState<number>(() => {
    const stored = Number.parseInt(localStorage.getItem("leonssh.transferLimitMBps") ?? "0", 10);
    return Number.isFinite(stored) && stored > 0 ? stored : 0;
  });

  // Apply the saved cap once the backend is reachable.
  useEffect(() => {
    if (transferLimit > 0) {
      void setTransferLimitBytes(transferLimit * 1024 * 1024);
    }
  }, [transferLimit]);

  const [completionEnabled, setCompletionEnabled] = useState<boolean>(
    () => localStorage.getItem("leonssh.completionEnabled") !== "0",
  );

  const [smoothBlink, setSmoothBlink] = useState<boolean>(
    () => localStorage.getItem("leonssh.cursorSmoothBlink") === "1",
  );
  const [blinkRadius, setBlinkRadius] = useState<number>(() => {
    const stored = Number.parseInt(localStorage.getItem("leonssh.cursorBlinkRadius") ?? "", 10);
    return Number.isFinite(stored) && stored >= 0 && stored <= 8 ? stored : 2;
  });
  const [smoothMove, setSmoothMove] = useState<SmoothMoveMode>(() => {
    const stored = localStorage.getItem("leonssh.cursorSmoothMove");
    return stored === "snappy" || stored === "gliding" ? stored : "off";
  });

  // Stable identity: a new object every render would re-create the terminal
  // session and drop the SSH connection immediately after opening it.
  const cursorSmooth = useMemo(
    () => ({ smoothBlink, blinkRadius, smoothMove }),
    [smoothBlink, blinkRadius, smoothMove],
  );

  /** Incremented per tab to re-open its SSH session without remounting xterm. */
  const [reconnectTicks, setReconnectTicks] = useState<Record<string, number>>({});
  const [broadcast, setBroadcast] = useState<boolean>(
    () => localStorage.getItem("leonssh.broadcast") === "1",
  );
  const [forwardClosing, setForwardClosing] = useState(false);
  const [settingsClosing, setSettingsClosing] = useState(false);
  const [fontSize, setFontSize] = useState<number>(() => {
    const stored = Number.parseInt(localStorage.getItem("leonssh.fontSize") ?? "", 10);
    return Number.isFinite(stored) && stored >= 11 && stored <= 20 ? stored : 16;
  });

  useEffect(() => {
    localStorage.setItem("leonssh.fontSize", String(fontSize));
  }, [fontSize]);
  const [error, setError] = useState<string | null>(null);
  const [theme, setTheme] = useState<ThemeMode>(initialTheme);
  const [sessionDialog, setSessionDialog] = useState<SessionDialogState | null>(null);

  const [pendingDelete, setPendingDelete] = useState<SessionSummary | null>(null);
  const [closeRequested, setCloseRequested] = useState(false);
  /** Why the window is closing: plain quit, or install the downloaded update. */
  const [closeReason, setCloseReason] = useState<"quit" | "install">("quit");
  const forceClose = useRef(false);
  const [pendingClose, setPendingClose] = useState<{ key: string; count: number; finish: () => void } | null>(null);
  const [pendingSessionClose, setPendingSessionClose] = useState<string | null>(null);
  /** Newer release found by the silent startup check. */
  const [updateNotice, setUpdateNotice] = useState<UpdateInfo | null>(null);
  type UpdatePhase = "idle" | "downloading" | "ready" | "error";
  const [updatePhase, setUpdatePhase] = useState<UpdatePhase>("idle");
  const [updateProgress, setUpdateProgress] = useState<{ received: number; total: number | null }>({
    received: 0,
    total: null,
  });
  const [installerPath, setInstallerPath] = useState<string | null>(null);
  const [installError, setInstallError] = useState("");
  const confirmedSessionClose = useRef<Set<string>>(new Set());
  // Dialogs and drawers steal focus; hand it back to the active terminal.
  useEffect(() => {
    if (settingsOpen || sessionDialog !== null || pendingDelete !== null || view !== "terminal") {
      return;
    }
    const target = document.querySelector<HTMLElement>(
      '.terminal-pane[data-visible="true"] .xterm-helper-textarea',
    );
    target?.focus();
  }, [settingsOpen, sessionDialog, pendingDelete, view]);

  /** Version currently being downloaded, so parallel checks cannot race. */
  const downloadInFlight = useRef<string | null>(null);

  /** Downloads the installer quietly; the dialog only shows after a click. */
  const startUpdateDownload = useCallback(async (info: UpdateInfo) => {
    if (downloadInFlight.current === info.version) {
      return;
    }
    downloadInFlight.current = info.version;
    setUpdatePhase("downloading");
    setInstallError("");
    setUpdateProgress({ received: 0, total: null });
    try {
      const path = await downloadInstaller(info, setUpdateProgress);
      setInstallerPath(path);
      setUpdatePhase("ready");
    } catch (error) {
      setInstallError(error instanceof Error ? error.message : String(error));
      setUpdatePhase("error");
    } finally {
      downloadInFlight.current = null;
    }
  }, []);

  // Check for updates as soon as the UI is up. A hit only shows the badge in the
  // status bar; the dialog opens when the user clicks it. The found version is
  // remembered so the badge survives a restart even if the next check fails.
  useEffect(() => {
    let cancelled = false;
    let retryTimer = 0;

    const remember = (info: UpdateInfo | null) => {
      try {
        if (info === null) {
          localStorage.removeItem("leonssh.pendingUpdate");
        } else {
          localStorage.setItem("leonssh.pendingUpdate", JSON.stringify(info));
        }
      } catch {
        // storage is optional
      }
    };

    const attempt = async (retriesLeft: number) => {
      try {
        const current = await appVersion();
        // Ignore the 30-minute cache: a restart should always re-validate, and
        // the mirrors keep us far below the GitHub rate limit.
        const result = await checkForUpdate(current, { force: true });
        if (cancelled) {
          return;
        }
        if (result.kind === "update") {
          remember(result.info);
          setAvailableUpdate(result.info);
          // Downloading starts only when the user asks for it.
          return;
        }
        if (result.kind === "current") {
          remember(null);
          setAvailableUpdate(null);
          return;
        }
        // All endpoints failed (offline / rate limited): keep the badge from a
        // previous run and try again later.
        if (retriesLeft > 0) {
          retryTimer = window.setTimeout(() => void attempt(retriesLeft - 1), 60_000);
        }
      } catch {
        if (retriesLeft > 0) {
          retryTimer = window.setTimeout(() => void attempt(retriesLeft - 1), 60_000);
        }
      }
    };

    // Show the badge immediately from the previous run, then re-validate.
    try {
      const stored = localStorage.getItem("leonssh.pendingUpdate");
      if (stored !== null) {
        const info = JSON.parse(stored) as UpdateInfo;
        if (typeof info.version === "string" && info.version.length > 0) {
          setAvailableUpdate(info);
        }
      }
    } catch {
      // malformed cache: ignore
    }

    // Re-check every 30 minutes while the app stays open.
    const interval = window.setInterval(() => void attempt(0), 30 * 60 * 1000);
    void attempt(2);
    return () => {
      cancelled = true;
      window.clearTimeout(retryTimer);
      window.clearInterval(interval);
    };
  }, []);

  // The badge and the settings tab ask for the dialog explicitly.
  useEffect(() => {
    const open = () => {
      const info = getAvailableUpdate();
      if (info === null) {
        return;
      }
      setUpdateNotice(info);
    };
    window.addEventListener("leonssh:open-update", open);
    return () => window.removeEventListener("leonssh:open-update", open);
  }, []);

  // Only live connections block the window close: closed/failed tabs do not.
  const liveSessionCount = tabs.filter(
    (tab) => tab.status.state === "ready" || tab.status.state === "connecting",
  ).length;

  const persistCloseBehavior = useCallback((behavior: "ask" | "quit" | "tray") => {
    setCloseBehavior(behavior);
    localStorage.setItem("leonssh.closeBehavior", behavior);
  }, []);

  const hideToTray = useCallback(() => {
    setCloseChoice(false);
    setCloseRequested(false);
    void invoke("hide_to_tray").catch(() => undefined);
  }, []);

  const executeQuit = useCallback(() => {
    if (liveSessionCount === 0) {
      forceClose.current = true;
      void invoke("quit_app");
      return;
    }
    setCloseReason("quit");
    setCloseRequested(true);
  }, [liveSessionCount]);

  /** Window ✕: tray, quit, or ask, depending on the configured behavior. */
  const handleCloseRequest = useCallback(() => {
    if (closeBehavior === "tray") {
      hideToTray();
      return;
    }
    if (closeBehavior === "ask") {
      setRememberCloseChoice(false);
      setCloseChoice(true);
      return;
    }
    executeQuit();
  }, [closeBehavior, executeQuit, hideToTray]);

  // Native close is always intercepted unless the app is already exiting.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void getCurrentWindow()
      .onCloseRequested((event) => {
        if (forceClose.current) {
          return;
        }
        event.preventDefault();
        handleCloseRequest();
      })
      .then((dispose) => {
        unlisten = dispose;
      });
    return () => unlisten?.();
  }, [handleCloseRequest]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem(THEME_KEY, theme);
  }, [theme]);

  const refreshSessions = useCallback(async (): Promise<SessionSummary[]> => {
    try {
      const list = await listSessions();
      setSessions(list);
      if (list.length === 0) {
        setMode("form");
      }
      return list;
    } catch (err) {
      setError(toUserMessage(err));
      return [];
    }
  }, []);

  useEffect(() => {
    void refreshSessions();
  }, [refreshSessions]);

  // The WebView's built-in context menu (reload / inspect / print ...) is not
  // wanted; the tab bar draws its own menu instead.
  useEffect(() => {
    const block = (event: MouseEvent) => event.preventDefault();
    document.addEventListener("contextmenu", block);
    return () => document.removeEventListener("contextmenu", block);
  }, []);

  const activeTab = useMemo(
    () => tabs.find((tab) => tab.key === activeKey) ?? null,
    [tabs, activeKey],
  );

  const openTab = useCallback(
    (session: SessionSummary, force = false) => {
      const existing = force ? undefined : tabs.find((tab) => tab.sessionId === session.id);
      if (existing) {
        setActiveKey(existing.key);
        setMode("terminal");
        return;
      }
      const key = `tab-${session.id}-${Date.now()}`;
      setTabs((prev) => [
        ...prev,
        { key, sessionId: session.id, title: session.name, status: { ...INITIAL_STATUS } },
      ]);
      setActiveKey(key);
      setMode("terminal");
    },
    [tabs],
  );

  // Deep link: `?connect=<session id>` opens (and therefore connects) a session
  // on startup. Used by scripts/smoke tests; harmless in normal launches.
  const autoConnectId = useMemo(() => {
    const raw = new URLSearchParams(window.location.search).get("connect");
    const parsed = raw === null ? Number.NaN : Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : null;
  }, []);
  const autoConnectedRef = useRef(false);

  useEffect(() => {
    if (autoConnectedRef.current || autoConnectId === null) {
      return;
    }
    const session = sessions.find((item) => item.id === autoConnectId);
    if (session === undefined) {
      return;
    }
    autoConnectedRef.current = true;
    openTab(session);
  }, [autoConnectId, sessions, openTab]);

  // Duplicate a tab: same saved session, brand new SSH connection, title gets
  // a ` | 复制 N` suffix (N increments per source session).
  const duplicateTab = useCallback(
    (key: string) => {
      const source = tabs.find((tab) => tab.key === key);
      if (source === undefined) {
        return;
      }
      const base = source.title.replace(/ \| 复制 \d+$/, "");
      const prefix = `${base} | 复制 `;
      const copies = tabs.filter((tab) => tab.title.startsWith(prefix)).length;
      const newKey = `tab-${source.sessionId}-${Date.now()}`;
      setTabs((prev) => [
        ...prev,
        {
          key: newKey,
          sessionId: source.sessionId,
          title: `${prefix}${copies + 1}`,
          status: { ...INITIAL_STATUS },
        },
      ]);
      setActiveKey(newKey);
    },
    [tabs],
  );

  // Runs once the close confirmation (if any) has passed: either install the
  // downloaded update or simply quit. Installing keeps the same session check
  // as closing the window, so an update never silently drops connections.
  const executeClose = useCallback(() => {
    const installing = closeReason === "install" && installerPath !== null;
    setCloseRequested(false);
    forceClose.current = true;
    if (installing) {
      void invoke("apply_update", { path: installerPath }).catch((error: unknown) => {
        forceClose.current = false;
        setInstallError(error instanceof Error ? error.message : String(error));
        setUpdatePhase("error");
        setUpdateNotice((info) => info);
      });
      return;
    }
    void invoke("quit_app");
  }, [closeReason, installerPath]);

  // The caption ✕ goes through the configured close behavior.
  const requestClose = useCallback(() => {
    handleCloseRequest();
  }, [handleCloseRequest]);

  const closeTab = useCallback(
    (key: string) => {
      const tab = tabs.find((item) => item.key === key);
      const live =
        tab !== undefined &&
        (tab.status.state === "ready" || tab.status.state === "connecting");
      // A live connection asks first; disconnected/failed tabs close silently.
      if (live && !confirmedSessionClose.current.has(key)) {
        setPendingSessionClose(key);
        return;
      }
      const finish = () => {
        confirmedSessionClose.current.delete(key);
        const next = tabs.filter((item) => item.key !== key);
        setTabs(next);
        if (activeKey === key) {
          setActiveKey(next.length > 0 ? next[next.length - 1].key : null);
        }
        if (next.length === 0) {
          setView("terminal");
          if (sessions.length === 0) {
            setMode("form");
          }
        }
      };
      const terminalId = tab?.status.terminalId ?? null;
      if (terminalId === null) {
        finish();
        return;
      }
      void listTransfers()
        .then((tasks) => {
          const active = tasks.filter(
            (task) =>
              task.terminalId === terminalId &&
              (task.status === "running" || task.status === "queued"),
          );
          if (active.length === 0) {
            finish();
            return;
          }
          setPendingClose({ key, count: active.length, finish });
        })
        .catch(() => finish());
    },
    [tabs, activeKey, sessions.length],
  );

  /** Moves a dragged tab to the drop position (order only, no reconnect). */
  const reorderTabs = useCallback((fromKey: string, toKey: string) => {
    setTabs((current) => {
      const from = current.findIndex((tab) => tab.key === fromKey);
      const to = current.findIndex((tab) => tab.key === toKey);
      if (from < 0 || to < 0 || from === to) {
        return current;
      }
      const next = [...current];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    });
  }, []);

  const makeStatusHandler = useCallback(
    (key: string) => (patch: Partial<TerminalStatus>) => {
      setTabs((prev) => {
        const next = prev.map((tab) =>
          tab.key === key ? { ...tab, status: { ...tab.status, ...patch } } : tab,
        );
        // Re-arm forwarding on every transition into "ready": a reconnect
        // produces a new terminal id, so the previous rebind is stale.
        const wasReady = prev.find((item) => item.key === key)?.status.state === "ready";
        if (patch.state === "ready" && !wasReady) {
          const tab = next.find((item) => item.key === key);
          if (tab !== undefined && tab.status.terminalId !== null) {
            void startAllForwards(tab.status.terminalId, tab.sessionId).catch(() => undefined);
          }
        }
        return next;
      })
    },
    [],
  );

  async function handleSaved(session: SessionSummary) {
    setEditing(null);
    setError(null);
    setSessionDialog(null);
    const list = await refreshSessions();
    const saved = list.find((item) => item.id === session.id) ?? session;
    openTab(saved);
  }

  async function handleDelete(session: SessionSummary) {
    setPendingDelete(null);
    try {
      await deleteSession(session.id);
      const tab = tabs.find((item) => item.sessionId === session.id);
      if (tab) {
        closeTab(tab.key);
      }
      const list = await refreshSessions();
      if (list.length === 0) {
        setMode("form");
      }
      // Keep the connection dialog open and select the next session.
      setSessionDialog((current) =>
        current === null
          ? null
          : { creating: list.length === 0, selectedId: list[0]?.id ?? null },
      );
    } catch (err) {
      setError(toUserMessage(err));
    }
  }

  /** Slide the file manager out (it stays mounted until the animation ends). */
  const closeFiles = useCallback(() => {
    setFilesExiting(true);
    setView("terminal");
    window.setTimeout(() => setFilesExiting(false), 380);
  }, []);

  // A live session dying (network drop, remote reboot, ...) while the file
  // manager is open would leave it on the "no SSH session" placeholder, so
  // slide back to the terminal instead. Only the same tab losing its
  // connection counts: opening the file manager without a session (local
  // browsing, `?view=files`) must keep working.
  const previousSession = useRef<{ key: string | null; terminalId: string | null }>({
    key: null,
    terminalId: null,
  });
  useEffect(() => {
    const key = activeTab?.key ?? null;
    const terminalId = activeTab?.status.terminalId ?? null;
    const previous = previousSession.current;
    previousSession.current = { key, terminalId };
    if (view !== "files" || previous.key !== key || previous.terminalId === null) {
      return;
    }
    if (terminalId === null) {
      closeFiles();
    }
  }, [activeTab, closeFiles, view]);

  /** Slides the settings drawer out before unmounting it. */
  const closeSettings = useCallback(() => {
    setSettingsClosing(true);
    window.setTimeout(() => {
      setSettingsOpen(false);
      setSettingsClosing(false);
    }, 400);
  }, []);

  /** Slides the forward sheet out to the right. */
  const toggleForward = useCallback(() => {
    if (forwardOpen) {
      setForwardClosing(true);
      window.setTimeout(() => {
        setForwardOpen(false);
        setForwardClosing(false);
    }, 400);
    } else {
      setForwardClosing(false);
      setForwardOpen(true);
    }
  }, [forwardOpen]);

  /** Re-opens a dropped tab with the same saved profile. */
  /** Re-opens the session inside the existing tab (scrollback is preserved). */
  const reconnectTab = useCallback((tab: TabItem) => {
    setReconnectTicks((prev) => ({ ...prev, [tab.key]: (prev[tab.key] ?? 0) + 1 }));
  }, []);

  /** Closes the SSH channel of one tab and leaves the tab in the "closed" state. */
  const disconnectTab = useCallback(
    (key: string) => {
      const tab = tabs.find((item) => item.key === key);
      if (tab === undefined || tab.status.terminalId === null) {
        return;
      }
      const terminalId = tab.status.terminalId;
      setTabs((prev) =>
        prev.map((item) =>
          item.key === key
            ? { ...item, status: { ...item.status, terminalId: null, state: "closed" } }
            : item,
        ),
      );
      void closeTerminal(terminalId).catch(() => undefined);
    },
    [tabs],
  );

  const openFiles = useCallback(() => {
    setFilesExiting(false);
    setView("files");
  }, []);

  /** Close the file manager and cd into the selected remote folder. */
  const openInTerminal = useCallback(
    (remotePath: string) => {
      const terminalId = activeTab?.status.terminalId ?? null;
      closeFiles();
      if (terminalId === null) {
        return;
      }
      const escaped = remotePath.replace(/'/g, "'\\''");
      void writeTerminal(terminalId, new TextEncoder().encode(`cd -- '${escaped}'\n`)).catch(
        (err) => setError(toUserMessage(err)),
      );
    },
    [activeTab, closeFiles],
  );
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void listen<string>("terminal-closed", (event) => {
      const terminalId = event.payload;
      setTabs((prev) =>
        prev.map((tab) =>
          tab.status.terminalId === terminalId
            ? { ...tab, status: { ...tab.status, terminalId: null, state: "closed" } }
            : tab,
        ),
      );
    }).then((fn) => {
      unlisten = fn;
    });
    return () => unlisten?.();
  }, []);

  useEffect(() => {
    if (!broadcast) {
      setBroadcastHandler(null);
      return;
    }
    setBroadcastHandler((data) => {
      const bytes = new TextEncoder().encode(data);
      for (const tab of tabs) {
        if (tab.key !== activeKey && tab.status.terminalId !== null) {
          void writeTerminal(tab.status.terminalId, bytes);
        }
      }
    });
    return () => setBroadcastHandler(null);
  }, [broadcast, tabs, activeKey]);

  return (
    <div className="app">
      <header className="app-header" data-tauri-drag-region>
        <div className="app-header__title" data-tauri-drag-region>
          LeonSSH
        </div>
        <div className="app-header__actions">
          <button
            type="button"
            className={`header-action header-action--icon${view === "files" ? " header-action--active" : ""}`}
            title="文件传输"
            aria-label="文件传输"
            onClick={() => (view === "files" ? closeFiles() : openFiles())}
          >
            <TransferIcon />
          </button>
          <button
            type="button"
            className={`header-action header-action--icon${settingsOpen ? " header-action--active" : ""}`}
            title="设置"
            aria-label="设置"
            onClick={() => setSettingsOpen((open) => !open)}
          >
            <SettingsIcon />
          </button>
          <span className="app-header__divider" />
          <div className="traffic-lights">
            <button
              type="button"
              className="traffic traffic--min"
              title="最小化"
              aria-label="最小化"
              onClick={() => void getCurrentWindow().minimize()}
            />
            <button
              type="button"
              className="traffic traffic--max"
              title="最大化 / 还原"
              aria-label="最大化或还原"
              onClick={() => void getCurrentWindow().toggleMaximize()}
            />
            <button
              type="button"
              className="traffic traffic--close"
              title="关闭"
              aria-label="关闭"
              onClick={requestClose}
            />
          </div>
        </div>
      </header>

      {error !== null && (
        <div className="boot-error" onClick={() => setError(null)} role="presentation">
          {error}（点击关闭）
        </div>
      )}

      <div className="app-body">
        <main className="workspace">
          <TabBar
            showBroadcast={showBroadcast}
            showForward={showForward}
            tabs={tabs}
            activeKey={activeKey}
            onActivate={setActiveKey}
            onClose={closeTab}
            onNewSession={() =>
              setSessionDialog({
      creating: true,
                selectedId: sessions[0]?.id ?? null,
              })
            }
            onDuplicate={duplicateTab}
            onReorder={reorderTabs}
            forwardOpen={forwardOpen}
            onToggleForward={toggleForward}
            broadcast={broadcast}
            onReconnect={(key) => {
              const tab = tabs.find((item) => item.key === key);
              if (tab !== undefined) {
                reconnectTab(tab);
              }
            }}
            onDisconnect={disconnectTab}
            onToggleBroadcast={() => {
              setBroadcast((current) => {
                localStorage.setItem("leonssh.broadcast", current ? "0" : "1");
                return !current;
              });
            }}

          />

          {mode === "form" && sessions.length === 0 && (
            <div className="workspace__form">
              <SessionForm
                initial={editing}
                onboarding={sessions.length === 0}
                onSaved={(session) => void handleSaved(session)}
                onSavedAndConnect={(session) => void handleSaved(session)}
              />
            </div>
          )}

          <div className="workspace__content">
            {/* Terminals stay mounted and keep their layout while the file
                manager is open: `visibility` (not `display`) avoids resizing
                xterm to zero, which used to misplace the cursor/IME anchor. */}
            <div className={`terminals${view === "files" ? " terminals--hidden" : ""}`}>
              {tabs.map((tab) => (
                <div
                  key={tab.key}
                  className={`terminal-slot${tab.key === activeKey ? " terminal-slot--active" : ""}`}
                >
                  <TerminalTab
                    state={tab.status.state}
                    terminalId={tab.status.terminalId ?? undefined}
                    reconnectAt={reconnectTicks[tab.key] ?? 0}
                    onReconnect={() => reconnectTab(tab)}
                    sessionId={tab.sessionId}
                    title={tab.title}
                    visible={tab.key === activeKey}
                    theme={theme}
                    fontSize={fontSize}
                    fontFamily={fontFamily}
                    cursorStyle={cursorStyle}
                    cursorWidth={cursorWidth}
                    cursorSmooth={cursorSmooth}
                    completionEnabled={completionEnabled}
                    onStatus={makeStatusHandler(tab.key)}
                  />
                </div>
              ))}
              {(forwardOpen || forwardClosing) && activeTab?.status.terminalId != null && (
                <div className={`sftp-overlay sftp-overlay--forward${forwardClosing ? " sftp-overlay--leave" : ""}`}>
                  <div className="sftp-sheet">
                    <ForwardPanel
                      terminalId={activeTab.status.terminalId}
                      sessionId={activeTab.sessionId}
                      title={activeTab.title}
                    />
                  </div>
                </div>
              )}
              {tabs.length === 0 && mode !== "form" && (
                <div className="workspace__empty">
                  <p>点右上角「＋」新建连接，或从左侧选择一个会话。</p>
                </div>
              )}

            </div>

            {(view === "files" || filesExiting) && (
              <FileManager
                terminalId={activeTab?.status.terminalId ?? null}
                sessionTitle={activeTab?.title ?? null}
                exiting={filesExiting}
                onOpenInTerminal={openInTerminal}
              />
            )}
          </div>
        </main>
      </div>

      <StatusBar
        endpoint={activeTab?.status.endpoint ?? null}
        sessionName={activeTab?.title ?? null}
        state={activeTab?.status.state ?? "closed"}
      />

      {sessionDialog !== null && (
        <NewSessionDialog
          sessions={sessions}
          creating={sessionDialog.creating}
          selected={
            sessionDialog.creating
              ? null
              : (sessions.find((item) => item.id === sessionDialog.selectedId) ?? null)
          }
          onSelect={(session) => setSessionDialog({ creating: false, selectedId: session.id })}
          onCreate={() => setSessionDialog({ creating: true, selectedId: null })}
          onDelete={(session) => setPendingDelete(session)}
          onConnect={(session) => {
            setSessionDialog(null);
            openTab(session);
          }}

          onSaved={() => {
            setSessionDialog(null);
            void refreshSessions();
            setError(null);
          }}
          onSavedAndConnect={(session) => void handleSaved(session)}
          onClose={() => setSessionDialog(null)}
        />
      )}

      {closeChoice && (
        <div className="modal-backdrop" role="presentation">
          <div className="modal" role="dialog" aria-modal="true" aria-labelledby="close-choice-title">
            <h2 className="modal__title" id="close-choice-title">
              关闭窗口
            </h2>
            <p className="modal__body">
              选择关闭窗口时的行为。最小化到系统托盘会保持当前连接与传输，程序继续在后台运行。
            </p>
            <label className="setting-toggle">
              <input
                type="checkbox"
                checked={rememberCloseChoice}
                onChange={(event) => setRememberCloseChoice(event.target.checked)}
              />
              <span>记住我的选择，下次不再询问</span>
            </label>
            <p className="modal__hint">之后可在 设置 → 配置参数 → 关闭方式 中修改。</p>
            <div className="modal__actions">
              <button
                type="button"
                className="button button--primary"
                onClick={() => {
                  if (rememberCloseChoice) {
                    persistCloseBehavior("tray");
                  }
                  hideToTray();
                }}
              >
                最小化到系统托盘
              </button>
              <button
                type="button"
                className="button button--danger"
                onClick={() => {
                  if (rememberCloseChoice) {
                    persistCloseBehavior("quit");
                  }
                  setCloseChoice(false);
                  executeQuit();
                }}
              >
                直接退出
              </button>
              <button
                type="button"
                className="button button--ghost"
                onClick={() => setCloseChoice(false)}
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {closeRequested && (
        <ConfirmDialog
          title={closeReason === "install" ? "安装更新并关闭 LeonSSH" : "关闭 LeonSSH"}
          message={
            closeReason === "install"
              ? `当前有 ${liveSessionCount} 个会话正在进行，安装更新会关闭窗口并断开连接。确认继续吗？`
              : `当前有 ${liveSessionCount} 个会话正在进行，关闭后连接会被断开。确认关闭吗？`
          }
          confirmLabel={closeReason === "install" ? "安装并关闭" : "关闭"}
          onConfirm={executeClose}
          onCancel={() => setCloseRequested(false)}
        />
      )}

      {pendingSessionClose !== null && (
        <ConfirmDialog
          title="关闭会话"
          message={`会话「${tabs.find((item) => item.key === pendingSessionClose)?.title ?? ""}」正在连接中，关闭后将断开连接。确认关闭吗？`}
          confirmLabel="关闭"
          onConfirm={() => {
            const key = pendingSessionClose;
            setPendingSessionClose(null);
            confirmedSessionClose.current.add(key);
            closeTab(key);
          }}
          onCancel={() => setPendingSessionClose(null)}
        />
      )}

      {updateNotice !== null && (
        <div className="modal-backdrop" role="presentation">
          <div className="modal" role="dialog" aria-modal="true" onClick={(event) => event.stopPropagation()}>
            <h2 className="modal__title">发现新版本 v{updateNotice.version}</h2>

            {updatePhase === "idle" && (
              <p className="modal__body">
                新版本已就绪，点击「立即下载」获取安装包；下载完成前不会关闭当前窗口。
              </p>
            )}
            {updatePhase === "downloading" && (
              <p className="modal__body">
                正在下载安装包
                {updateProgress.total !== null && updateProgress.total > 0
                  ? `（${Math.min(100, Math.round((updateProgress.received / updateProgress.total) * 100))}%）`
                  : "…"}
                ，下载完成后可直接安装。
              </p>
            )}
            {updatePhase === "ready" && (
              <p className="modal__body">安装包已下载完成。点击「立即安装」将关闭当前窗口并自动安装新版本。</p>
            )}
            {updatePhase === "error" && (
              <p className="modal__body">
                自动下载失败：{installError.length > 0 ? installError : "网络异常"}。可以打开发布页手动下载安装包。
              </p>
            )}
            {updatePhase === "downloading" && updateProgress.total !== null && updateProgress.total > 0 && (
              <div className="fm-progress__track" style={{ margin: "6px 0 2px" }}>
                <div
                  className="fm-progress__fill"
                  style={{
                    width: `${Math.min(100, Math.round((updateProgress.received / updateProgress.total) * 100))}%`,
                  }}
                />
              </div>
            )}

            <pre className="update-notes">{updateNotice.notes}</pre>
            <div className="modal__actions">
              {updatePhase === "idle" && (
                <button
                  type="button"
                  className="button button--primary"
                  onClick={() => void startUpdateDownload(updateNotice)}
                >
                  立即下载
                </button>
              )}
              {updatePhase === "error" && (
                <button
                  type="button"
                  className="button button--primary"
                  onClick={() => void startUpdateDownload(updateNotice)}
                >
                  重试下载
                </button>
              )}
              {updatePhase === "ready" && installerPath !== null && (
                <button
                  type="button"
                  className="button button--primary"
                  onClick={() => {
                    setCloseReason("install");
                    if (liveSessionCount === 0) {
                      setCloseRequested(false);
                      forceClose.current = true;
                      void invoke("apply_update", { path: installerPath }).catch(
                        (error: unknown) => {
                          forceClose.current = false;
                          setInstallError(error instanceof Error ? error.message : String(error));
                          setUpdatePhase("error");
                        },
                      );
                      return;
                    }
                    setCloseRequested(true);
                  }}
                >
                  立即安装
                </button>
              )}
              <button
                type="button"
                className="button button--ghost"
                onClick={() => {
                  void openExternalUrl(updateNotice.url).catch(() => undefined);
                }}
              >
                打开发布页
              </button>
              <button
                type="button"
                className="button button--ghost"
                onClick={() => {
                  setUpdateNotice(null);
                }}
              >
                稍后
              </button>
            </div>
          </div>
        </div>
      )}

      {pendingClose !== null && (
        <ConfirmDialog
          title="关闭会话"
          message={`该会话有 ${pendingClose.count} 个传输正在进行，关闭会中断它们。确认关闭吗？`}
          confirmLabel="关闭"
          onConfirm={() => {
            const action = pendingClose.finish;
            setPendingClose(null);
            action();
          }}
          onCancel={() => setPendingClose(null)}
        />
      )}

      {pendingDelete !== null && (
        <ConfirmDialog
          title="删除会话"
          message={`确定删除「${pendingDelete.name}」吗？对应的密码也会从凭据管理器移除。`}
          confirmLabel="删除"
          onConfirm={() => void handleDelete(pendingDelete)}
          onCancel={() => setPendingDelete(null)}
        />
      )}

      {(settingsOpen || settingsClosing) && (
        <SettingsDrawer
          exiting={settingsClosing}
          theme={theme}
          onChangeTheme={setTheme}
          fontSize={fontSize}
          fontFamily={fontFamily}
          onChangeFontFamily={(value) => {
            setFontFamily(value);
            localStorage.setItem("leonssh.fontFamily", value);
          }}
          onChangeFontSize={setFontSize}
          cursorStyle={cursorStyle}
          cursorWidth={cursorWidth}
          onChangeCursorStyle={(style, width) => {
            setCursorStyle(style);
            setCursorWidth(width);
            localStorage.setItem("leonssh.cursorStyle", style);
            localStorage.setItem("leonssh.cursorWidth", String(width));
          }}
          completionEnabled={completionEnabled}
          onChangeCompletion={(value) => {
            setCompletionEnabled(value);
            localStorage.setItem("leonssh.completionEnabled", value ? "1" : "0");
          }}
          closeBehavior={closeBehavior}
          onChangeCloseBehavior={persistCloseBehavior}
          transferLimit={transferLimit}
          onChangeTransferLimit={(value) => {
            setTransferLimit(value);
            localStorage.setItem("leonssh.transferLimitMBps", String(value));
            void setTransferLimitBytes(value * 1024 * 1024);
          }}
          smoothBlink={smoothBlink}
          blinkRadius={blinkRadius}
          smoothMove={smoothMove}
          onChangeSmoothBlink={(value) => {
            setSmoothBlink(value);
            localStorage.setItem("leonssh.cursorSmoothBlink", value ? "1" : "0");
          }}
          onChangeBlinkRadius={(value) => {
            setBlinkRadius(value);
            localStorage.setItem("leonssh.cursorBlinkRadius", String(value));
          }}
          onChangeSmoothMove={(value) => {
            setSmoothMove(value);
            localStorage.setItem("leonssh.cursorSmoothMove", value);
          }}
          showBroadcast={showBroadcast}
          showForward={showForward}
          onChangeTabVisibility={(kind, visible) => {
            if (kind === "broadcast") {
              setShowBroadcast(visible);
              localStorage.setItem("leonssh.showBroadcast", visible ? "1" : "0");
            } else {
              setShowForward(visible);
              localStorage.setItem("leonssh.showForward", visible ? "1" : "0");
            }
          }}
          onClose={closeSettings}
        />
      )}
    </div>
  );
}
