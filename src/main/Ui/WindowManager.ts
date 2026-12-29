import {
  app,
  clipboard,
  nativeTheme,
  webContents,
  type IpcMainEvent,
  type WebContents,
} from "electron";

import Window from "./Window";
import Tab from "./Tab";
import MenuManager from "./MenuManager";
import { storage } from "Main/Storage";
import { dialogs } from "Main/Dialogs";
import { refreshSystemTheme, getResolvedFigmaTheme, isFigmaThemePreference } from "Main/Theme";
import { CHROME_GPU, HOMEPAGE, NEW_FILE_TAB_TITLE } from "Const";
import { WINDOW_DEFAULT_OPTIONS } from "Const/window";
import { normalizeUrl, isAppAuthRedeem } from "Utils/Common";
import { isPreviewAnchor } from "Utils/Main/tabPreview";
import type { TrackpadTuning } from "Utils/Common/trackpad";
import { isMenuAnchor } from "Utils/Main/menuPosition";
import { ipcRegistry } from "Main/controllers/registry";
import { logger } from "Main/Logger";

export default class WindowManager {
  private menuManager: MenuManager;

  private lastFocusedwindowId: number;
  /** Windows waiting on flushSettings before they close; a second close is ignored. */
  private closing = new Set<number>();
  private windows: Map<number, Window> = new Map();
  // Set by TrayManager: with a tray icon the process outlives its last window.
  private keepAliveWithoutWindows = false;
  // Set when App is quitting/relaunching so per-window `closed` teardowns do
  // not overwrite the multi-window windowsState snapshot with the last window.
  private quitting = false;
  private closedTabs: Map<string, Types.SavedTab> = new Map();

  constructor() {
    this.menuManager = new MenuManager();

    this.restoreData();
    this.registerAppEvents();
  }

  // ── Public API (used by controllers) ──────────────────────────────

  public get closedTabsForMenu() {
    const list = [...this.closedTabs.values()].reverse();

    if (list.length > 10) {
      list.length = 10;
    }

    return list;
  }

  public openUrl(url: string): void {
    const window = this.windows.get(this.lastFocusedwindowId);
    if (window) {
      window.openUrl(url);
    }
  }

  public getWindowByWebContentsId(webContentsId: number): Window | undefined {
    for (const [_, window] of this.windows) {
      if (window.isDestroyed) continue;
      if (window.allWebContentsIds.includes(webContentsId)) {
        return window;
      }
    }
  }

  public getLastFocusedWindow(): Window | undefined {
    return this.windows.get(this.lastFocusedwindowId);
  }

  /**
   * The open tab showing the Figma file `fileKey`, for MCP tools that name a
   * file instead of acting on the active tab. Searches the last focused window
   * first, so a file open twice resolves to the one the user just worked in.
   * `discarded` marks a tab that is in the strip but not loaded (lazy restore):
   * it has no page to run a script in until `load()` gives it one, which
   * neither shows the tab nor changes which one is in front.
   */
  public findFileTab(
    fileKey: string,
    matches: (url: string, fileKey: string) => boolean,
  ): { tab: Tab } | { discarded: true; title?: string; load: () => Tab | undefined } | undefined {
    const last = this.windows.get(this.lastFocusedwindowId);
    const ordered = last
      ? [last, ...[...this.windows.values()].filter((w) => w !== last)]
      : [...this.windows.values()];
    let discarded: { discarded: true; title?: string; load: () => Tab | undefined } | undefined;
    for (const window of ordered) {
      for (const tab of window.tabs.values()) {
        if (tab instanceof Tab) {
          if (!tab.view.webContents.isDestroyed() && matches(tab.getUrl(), fileKey)) return { tab };
        } else if ("discarded" in tab && matches(tab.url, fileKey)) {
          const id = tab.id;
          discarded ??= {
            discarded: true,
            title: tab.title,
            load: () => window.loadTabInBackground(id),
          };
        }
      }
    }
    return discarded;
  }

  /** Close the Settings tab of the window `webContentsId` belongs to (panel or Settings). */
  public closeSettingsViewFor(webContentsId?: number) {
    const window =
      (webContentsId !== undefined ? this.getWindowByWebContentsId(webContentsId) : undefined) ??
      this.windows.get(this.lastFocusedwindowId);
    window?.closeSettingsView();
  }

  public openChangelogViewForLastWindow() {
    const window = this.windows.get(this.lastFocusedwindowId) ?? this.windows.values().next().value;
    if (window) {
      window.openChangelogView();
    }
  }

  public closeChangelogViewForLastWindow() {
    const window = this.windows.get(this.lastFocusedwindowId);
    if (window) {
      window.closeChangelogView();
    }
  }

  public updatePanelScaleAllWindows(scale: number) {
    for (const [_, window] of this.windows) {
      window.updatePanelScale(null, scale);
    }
  }

  public updateFigmaUiScaleAllWindows(scale: number) {
    for (const [_, window] of this.windows) {
      window.updateFigmaUiScale(null, scale);
    }
  }

  public setFrameStyleAllWindows(style: Types.FrameStyle) {
    for (const [_, window] of this.windows) {
      window.setFrameStyle(style);
    }
  }

  public broadcastSettingsToPanels() {
    for (const [_, window] of this.windows) {
      window.pushSettingsToPanel();
    }
  }

  /** New trackpad tuning for every loaded figma.com page (tabs, the warm tab). Shells pick it up on load. */
  public broadcastTrackpadSpeeds(speeds: TrackpadTuning) {
    for (const wc of webContents.getAllWebContents()) {
      if (!wc.isDestroyed() && wc.getURL().startsWith("https://www.figma.com/")) {
        wc.send("trackpadSpeedsChanged", speeds);
      }
    }
  }

  public closeTabOnAllWindows() {
    for (const [_, window] of this.windows) {
      if (window.isDestroyed) continue;
      window.closeAllTab(null);
      this.menuManager.clearTabMenus(window.id);
    }
  }

  public loadLoginPageAllWindows() {
    for (const [_, window] of this.windows) {
      window.loadLoginPageAllWindows();
    }
  }

  /** Figma user ids signed in here: the stored one plus whatever each window runs as. */
  public getKnownUserIds(): string[] {
    const ids = new Set<string>();
    if (storage.settings.userId) ids.add(String(storage.settings.userId));
    for (const window of this.windows.values()) {
      if (window.userId) ids.add(String(window.userId));
    }
    return [...ids];
  }

  public setUserIdOnAllWindows(userId: string, sourceWebContentsId?: number) {
    for (const [_, window] of this.windows) {
      window.setUserId(userId, sourceWebContentsId);
    }
  }

  public handleUrl(urlPath: string) {
    const window = this.windows.get(this.lastFocusedwindowId);
    if (window) {
      window.handleUrl(urlPath);
    }
  }

  /** A sign-in finished: see Window.onSessionStarted. */
  public sessionStartedOnAllWindows() {
    for (const [_, window] of this.windows) {
      window.onSessionStarted();
    }
  }

  public tryHandleAppAuthRedeemUrl = (url: string): boolean => {
    if (!isAppAuthRedeem(url)) return false;

    const window = this.windows.get(this.lastFocusedwindowId) ?? this.windows.values().next().value;
    if (!window) return false;

    // Hand the g_secret off to MainTab's renderer instead of navigating to
    // /app_auth/redeem at the top level. Navigation only refreshes
    // figma.session and silently drops a second user from the account
    // switcher; the in-page handler completes the redeem with the full
    // session/CSRF context that the multi-user state requires. When the
    // page bridge isn't established (e.g., MainTab on /login during a fresh
    // sign-in), the renderer-side handler falls back to a top-level
    // navigation so the server still mints a session.
    const normalized = normalizeUrl(url);
    // Base URL guards against AuthController.finishAppAuth passing a relative
    // path (e.g. /app_auth/redeem?g_secret=…), which `new URL()` would throw
    // on without a base.
    const gSecret = new URL(normalized, HOMEPAGE).searchParams.get("g_secret");
    if (!gSecret) return false;

    window.completeFigmaAuthInMainTab(gSecret);
    return true;
  };

  public setKeepAliveWithoutWindows(keep: boolean) {
    this.keepAliveWithoutWindows = keep;
  }

  public markQuitting() {
    this.quitting = true;
  }

  public isQuitting(): boolean {
    return this.quitting;
  }

  public hasWindows(): boolean {
    for (const window of this.windows.values()) {
      if (!window.isDestroyed) return true;
    }
    return false;
  }

  public focusLastWindow() {
    const window = this.windows.get(this.lastFocusedwindowId);

    if (window) {
      window.focus();
    }
  }

  public saveState() {
    if (this.windows.size === 0) {
      // Nothing to snapshot. Preserve whatever was last persisted —
      // windowClose() snapshots the closing window's state before
      // removing it from the map, and we must not wipe that with an
      // empty reset on the follow-up call from quitApp / window-all-closed.
      return;
    }
    storage.settings.app.windowsState = {};
    const keepTabs = storage.settings.app.saveLastOpenedTabs;

    for (const [_, window] of this.windows) {
      try {
        const { windowId, ...state } = window.getState();

        if (!keepTabs) {
          state.tabs = [];
          state.tabGroups = [];
        }

        storage.settings.app.windowsState[windowId] = state;
      } catch (error) {
        // A single dead window must not abort the rest of state save or
        // prevent app.quit() in the window-all-closed path.
        logger.warn("saveState: failed to snapshot window, skipping", error);
      }
    }
  }

  // ── State Management ──────────────────────────────────────────────

  public newWindowFromMenu(_windowId: number) {
    this.newWindow();
  }

  public newWindow(windowState: Types.WindowState = WINDOW_DEFAULT_OPTIONS) {
    const window = new Window(windowState);

    this.lastFocusedwindowId = window.id;
    this.windows.set(window.id, window);
    // Catch WM-initiated closes (Alt+F4, Hyprland killactive, dock) which
    // bypass windowClose() and would otherwise leave a destroyed Window in
    // this.windows and its child WebContentsViews alive in memory.
    window.win.once("closed", () => this.onWindowClosed(window.id));
    app.emit("windowsChanged");

    // Force initial bounds update now that the window is registered
    window.updateTabsBounds();

    if (windowState.x === -1 || windowState.y === -1) {
      window.win.center();
      const bounds = window.win.getBounds();
      windowState.x = bounds.x;
      windowState.y = bounds.y;
    }

    const menuState: Menu.State = {
      recentClosedTabsMenuData: this.closedTabsForMenu,
      actionCheckedState: {
        "close-tab": false,
      },
    };
    const menu =
      this.menuManager.getMenuIfChanged(window.id, menuState) ??
      this.menuManager.getMenu(menuState);

    window.focus();
    window.setMenu(menu);
  }

  public restoreState() {
    if (
      !storage.settings.app.windowsState ||
      Object.keys(storage.settings.app.windowsState).length === 0
    ) {
      this.newWindow();
      return;
    }

    const windowsStates = Object.values(storage.settings.app.windowsState);

    for (const state of windowsStates) {
      this.newWindow(state);
    }
  }

  // ── IPC Registration (via IpcRegistry) ────────────────────────────

  public registerIpcHandlers() {
    // Window/tab operations
    ipcRegistry.on("frontReady", this.handleFrontReady.bind(this), "WindowManager");
    ipcRegistry.on("windowClose", this.handlerWindowClose.bind(this), "WindowManager");
    ipcRegistry.on("reorderTabs", this.reorderTabs.bind(this), "WindowManager");
    ipcRegistry.on("windowMinimize", this.windowMinimize.bind(this), "WindowManager");
    ipcRegistry.on("windowMaximize", this.windowMaximize.bind(this), "WindowManager");
    ipcRegistry.on("setFocusToMainTab", this.setFocusToMainTab.bind(this), "WindowManager");
    ipcRegistry.on("newProject", this.newProject.bind(this), "WindowManager");
    ipcRegistry.on("closeTab", this.closeTab.bind(this), "WindowManager");
    ipcRegistry.on("setTabFocus", this.setTabFocus.bind(this), "WindowManager");
    ipcRegistry.on("closeAllTab", this.closeAllTab.bind(this), "WindowManager");
    ipcRegistry.on("setLoading", this.setLoading.bind(this), "WindowManager");
    ipcRegistry.on("openSettingsView", this.openSettingsView.bind(this), "WindowManager");
    ipcRegistry.on("openChangelogView", this.openChangelogView.bind(this), "WindowManager");

    // Tab hover previews (panel → main)
    ipcRegistry.on("tabHoverStart", this.tabHoverStart.bind(this), "WindowManager");
    ipcRegistry.on("tabHoverEnd", this.tabHoverEnd.bind(this), "WindowManager");

    // Community tab
    ipcRegistry.on("closeCommunityTab", this.closeCommunityTab.bind(this), "WindowManager");
    ipcRegistry.on(
      "setFocusToCommunityTab",
      this.setFocusToCommunityTab.bind(this),
      "WindowManager",
    );

    // Tab groups (Phase 1: metadata + membership, no drag-and-drop)
    ipcRegistry.on("createTabGroupWithTab", this.createTabGroupWithTab.bind(this), "WindowManager");
    ipcRegistry.on("updateTabGroup", this.updateTabGroupHandler.bind(this), "WindowManager");
    ipcRegistry.on(
      "setTabGroupCollapsed",
      this.setTabGroupCollapsedHandler.bind(this),
      "WindowManager",
    );
    // "New Group with This Tab" popover (panel → main → TabGroupPromptView)
    ipcRegistry.on("tabGroupPromptAnchor", this.tabGroupPromptAnchor.bind(this), "WindowManager");
    ipcRegistry.on("tabGroupEditAnchor", this.tabGroupEditAnchor.bind(this), "WindowManager");
    ipcRegistry.on(
      "closeTabGroupPrompt",
      this.closeTabGroupPromptHandler.bind(this),
      "WindowManager",
    );

    // Menu operations
    ipcRegistry.on("openMainMenu", this.openMainMenuHandler.bind(this), "WindowManager");
    ipcRegistry.on("openTabMenu", this.openTabMenuHandler.bind(this), "WindowManager");
    ipcRegistry.on("openTabGroupMenu", this.openTabGroupMenuHandler.bind(this), "WindowManager");
    ipcRegistry.on("openMainTabMenu", this.openMainTabMenuHandler.bind(this), "WindowManager");
    ipcRegistry.on(
      "openCommunityTabMenu",
      this.openCommunityTabMenuHandler.bind(this),
      "WindowManager",
    );

    // Tab content events (from Figma web app via DesktopAPI)
    ipcRegistry.on("setFigmaTheme", this.setFigmaTheme.bind(this), "WindowManager");
    ipcRegistry.on("figmaThemeObserved", this.figmaThemeObserved.bind(this), "WindowManager");
    ipcRegistry.on("setTitle", this.setTabTitle.bind(this), "WindowManager");
    ipcRegistry.on("setTabEditorType", this.setTabEditorType.bind(this), "WindowManager");
    ipcRegistry.on("setTabIsLibrary", this.setTabIsLibrary.bind(this), "WindowManager");
    ipcRegistry.on("setTabPreviewData", this.setTabPreviewData.bind(this), "WindowManager");
    ipcRegistry.on("setTabUrl", this.setTabUrl.bind(this), "WindowManager");
    ipcRegistry.on("openFile", this.openFile.bind(this), "WindowManager");
    ipcRegistry.on("openCommunity", this.openCommunity.bind(this), "WindowManager");
    ipcRegistry.on(
      "updateFullscreenMenuState",
      this.updateFullscreenMenuState.bind(this),
      "WindowManager",
    );
    ipcRegistry.on(
      "toggleCurrentWindowFullscreen",
      this.toggleCurrentWindowFullscreen.bind(this),
      "WindowManager",
    );

    // Voice call
    ipcRegistry.on("setUsingMicrophone", this.setUsingMicrophone.bind(this), "WindowManager");
    ipcRegistry.on("setIsInVoiceCall", this.setIsInVoiceCall.bind(this), "WindowManager");
    ipcRegistry.on("updateSaveStatus", this.updateSaveStatus.bind(this), "WindowManager");

    // Dev tools
    ipcRegistry.on("openDevTools", this.openDevTools.bind(this), "WindowManager");

    // Settings - moved to SettingsController:
    // "closeSettingsView", "selectExportDirectory", "updatePanelScale",
    // "updateFigmaUiScale", "themesIsDisabled", "isDevToolsOpened"

    // Auth - moved to AuthController:
    // "startAppAuth", "finishAppAuth", "setInitialOptions", "setUser", "setAuthedUsers"

    // Files - moved to FileController:
    // "writeFiles", "createFile"
  }

  // ── Private Handlers ──────────────────────────────────────────────

  private restoreData() {
    const recentlyClosedTabs = storage.settings.app.recentlyClosedTabs;

    if (recentlyClosedTabs?.length > 0) {
      for (const tabInfo of [...recentlyClosedTabs].reverse()) {
        this.closedTabs.set(tabInfo.title, {
          title: tabInfo.title,
          url: tabInfo.url,
        });
      }
    }
  }

  private openUrlInNewTab(url: string) {
    const window = this.windows.get(this.lastFocusedwindowId);
    window?.openUrl(url);
  }
  private openUrlFromCommunity(url: string) {
    const window = this.windows.get(this.lastFocusedwindowId);
    window?.openUrlFromCommunity(url);
  }
  private sendWindowBoundsToTabs(windowId: number) {
    for (const [id, window] of this.windows) {
      if (id === windowId && !window.isDestroyed) {
        window.updateTabsBounds();
      }
    }
  }

  private newFile(_: WebContents) {
    const window = this.windows.get(this.lastFocusedwindowId);
    window?.newProject();
  }
  private reloadTabFromMenu(tabId: number) {
    const window = this.windows.get(this.lastFocusedwindowId);
    window?.reloadTab(tabId);
  }
  private closeTabFromMenu(windowId: number, tabId: number) {
    const window = this.windows.get(windowId || this.lastFocusedwindowId);
    if (!window) return;
    this.handleCloseTab(window, tabId);
  }
  private async unloadTabFromMenu(windowId: number, tabId: number) {
    const window = this.windows.get(windowId || this.lastFocusedwindowId);
    const tab = window?.tabs.get(tabId);
    if (!window || !(tab instanceof Tab)) return;

    if (tab.hasUnsavedChanges) {
      const answer = await dialogs.showMessageBox({
        type: "question",
        title: "Figma",
        message: `“${tab.title || "This file"}” has changes that are not saved yet.`,
        detail: "Unloading the tab now may lose them.",
        textOkButton: "Unload Anyway",
        textCancelButton: "Cancel",
        defaultFocusedButton: "Cancel",
      });
      // Closed or unloaded some other way while the question was up.
      if (answer !== 0 || window.isDestroyed || window.tabs.get(tabId) !== tab) return;
    }

    if (!window.unloadTab(tabId)) return;
    this.menuManager.deleteTabMenu(window.id, tabId);
    this.refreshMenusAllWindows();
  }
  private focusNextTabFromMenu(windowId: number) {
    const window = this.windows.get(windowId || this.lastFocusedwindowId);
    window?.focusNextTab();
  }
  private focusPrevTabFromMenu(windowId: number) {
    const window = this.windows.get(windowId || this.lastFocusedwindowId);
    window?.focusPrevTab();
  }
  private closeCurrentTabFromMenu(windowId: number) {
    const window = this.windows.get(windowId || this.lastFocusedwindowId);
    if (!window) return;
    // Ctrl+W on the Settings tab closes Settings, not the file under it.
    if (window.isSettingsTabShown) {
      window.closeSettingsView();
      return;
    }
    const tabId = window.getLatestFocusedTabId();

    if (tabId) {
      this.handleCloseTab(window, tabId);
    }
  }
  private closeCurrentWindowFromMenu(windowId: number) {
    const targetId = windowId || this.lastFocusedwindowId;
    if (targetId !== undefined) {
      void this.windowClose(targetId);
    }
  }
  private toggleCurrentWindowFullscreen(event: IpcMainEvent) {
    const window = this.getWindowByWebContentsId(event.sender.id);
    window?.toggleFullScreen();
  }
  private toggleCurrentWindowFullscreenFromMenu(windowId: number) {
    const window = this.windows.get(windowId || this.lastFocusedwindowId);
    window?.toggleFullScreen();
  }
  private reopenClosedTabFromMenu(windowId: number) {
    const window = this.windows.get(windowId || this.lastFocusedwindowId);
    if (!window) return;

    // Ctrl+Shift+T reopens only the most recently closed tab (LIFO), like a browser.
    // Pop it off the history so a subsequent press reopens the next-most-recent one.
    const last = [...this.closedTabs.keys()].at(-1);
    if (last === undefined) return;

    const tabInfo = this.closedTabs.get(last)!;
    this.closedTabs.delete(last);
    storage.settings.app.recentlyClosedTabs = this.closedTabsForMenu;
    this.refreshMenusAllWindows();

    window.addTab(tabInfo.url, tabInfo.title, tabInfo.groupId);
  }
  private handleCloseTab(window: Window, tabId: number) {
    if (!window) return;
    const tabInfo = window.getTabInfo(tabId);

    if (tabInfo?.title && tabInfo.url && tabInfo.title !== NEW_FILE_TAB_TITLE) {
      this.closedTabs.delete(tabInfo.title);
      this.closedTabs.set(tabInfo.title, {
        title: tabInfo.title,
        url: tabInfo.url,
        groupId: tabInfo.groupId,
      });
      while (this.closedTabs.size > 50) {
        const oldest = this.closedTabs.keys().next().value;
        if (oldest === undefined) break;
        this.closedTabs.delete(oldest);
      }
    }

    storage.settings.app.recentlyClosedTabs = this.closedTabsForMenu;

    this.menuManager.deleteTabMenu(window.id, tabId);
    window.closeTab(tabId);
    window.tabWasClosed(tabId);
    this.refreshMenusAllWindows();
  }

  private chromeGpu(windowId: number) {
    const window = this.windows.get(windowId || this.lastFocusedwindowId);
    window?.addTab(CHROME_GPU, CHROME_GPU);
  }
  private async openFileUrlClipboard() {
    const window = this.windows.get(this.lastFocusedwindowId);
    const uri = await clipboard.readText();

    window?.openUrl(uri);
  }
  private openFileBrowser() {
    const window = this.windows.get(this.lastFocusedwindowId);
    window?.setFocusToMainTab();
  }
  private restoreClosedTab(windowId: number, title: string, uri: string, groupId?: string) {
    const window = this.windows.get(windowId || this.lastFocusedwindowId);
    window?.addTab(uri, title, groupId);
  }
  private openDevTools(event: IpcMainEvent, mode: "right" | "bottom" | "undocked" | "detach") {
    if (event.sender) {
      event.sender.openDevTools({ mode });
    }
  }

  private closeTab(_: IpcMainEvent, tabId: number) {
    const window = this.windows.get(this.lastFocusedwindowId);
    if (!window) return;
    this.handleCloseTab(window, tabId);
  }
  private closeCommunityTab(_: IpcMainEvent) {
    const window = this.windows.get(this.lastFocusedwindowId);
    window?.closeCommunityTab();
  }
  private setFocusToCommunityTab(_: IpcMainEvent) {
    const window = this.windows.get(this.lastFocusedwindowId);
    window?.setFocusToCommunityTab();
  }
  private setTabFocus(_: IpcMainEvent, tabId: number) {
    const window = this.windows.get(this.lastFocusedwindowId);
    window?.setTabFocus(tabId);
  }

  private tabHoverStart(event: IpcMainEvent, tabId: unknown, anchor: unknown) {
    if (typeof tabId !== "number" || !isPreviewAnchor(anchor)) return;
    this.getWindowByWebContentsId(event.sender.id)?.showTabPreview(tabId, anchor);
  }
  private tabHoverEnd(event: IpcMainEvent) {
    this.getWindowByWebContentsId(event.sender.id)?.hideTabPreview();
  }

  // The panel replies with the triggering tab's rect once it gets
  // "promptNewTabGroup" (see Window.promptNewTabGroup / ipc.svelte.ts) —
  // only then does the popover actually show, anchored to that rect.
  private tabGroupPromptAnchor(event: IpcMainEvent, tabId: unknown, anchor: unknown) {
    if (typeof tabId !== "number" || !isPreviewAnchor(anchor)) return;
    this.getWindowByWebContentsId(event.sender.id)?.showTabGroupPrompt(tabId, anchor);
  }
  // The same reply, for "Edit Group…" — the anchor is the group's chip rather
  // than a tab (see Window.promptEditTabGroup / ipc.svelte.ts).
  private tabGroupEditAnchor(event: IpcMainEvent, groupId: unknown, anchor: unknown) {
    if (typeof groupId !== "string" || !isPreviewAnchor(anchor)) return;
    this.getWindowByWebContentsId(event.sender.id)?.showTabGroupEditPrompt(groupId, anchor);
  }
  // Sent by the popover itself (renderer/GroupPrompt) on Cancel, Escape or a
  // successful Create.
  private closeTabGroupPromptHandler(event: IpcMainEvent) {
    this.getWindowByWebContentsId(event.sender.id)?.hideTabGroupPrompt();
  }

  private windowFocus(windowId: number) {
    this.lastFocusedwindowId = windowId;
  }
  private handlerWindowClose(event: IpcMainEvent, tabs: Types.TabFront[]) {
    const window = this.getWindowByWebContentsId(event.sender.id);
    if (!window) return;
    window.sortTabs(tabs);
    void this.windowClose(window.id);
  }
  private sortTabs(windowId: number, tabs: Types.TabFront[]) {
    const window = this.windows.get(windowId);
    window?.sortTabs(tabs);
  }

  // Live drag reorder from the panel: reorder this window's tab Map immediately
  // so tab cycling (Ctrl+(Shift+)Tab) and the next state snapshot follow the
  // visual order, instead of waiting for window close.
  private reorderTabs(event: IpcMainEvent, tabs: Types.TabFront[]) {
    const window = this.getWindowByWebContentsId(event.sender.id);
    if (window) {
      window.sortTabs(tabs);
    }
  }

  private createTabGroupWithTab(
    event: IpcMainEvent,
    args: { tabId: number; label: string; color: string },
  ) {
    const window = this.getWindowByWebContentsId(event.sender.id);
    window?.createTabGroupWithTab(args.tabId, args.label, args.color);
  }
  private updateTabGroupHandler(
    event: IpcMainEvent,
    args: { groupId: string; label: string; color: string },
  ) {
    const window = this.getWindowByWebContentsId(event.sender.id);
    window?.updateTabGroup(args.groupId, args.label, args.color);
  }
  private setTabGroupCollapsedHandler(
    event: IpcMainEvent,
    args: { groupId: string; collapsed: boolean },
  ) {
    const window = this.getWindowByWebContentsId(event.sender.id);
    window?.setTabGroupCollapsed(args.groupId, args.collapsed);
  }
  private promptNewTabGroupFromMenu(windowId: number, tabId: number) {
    const window = this.windows.get(windowId || this.lastFocusedwindowId);
    window?.promptNewTabGroup(tabId);
  }
  private promptEditTabGroupFromMenu(windowId: number, groupId: string) {
    const window = this.windows.get(windowId || this.lastFocusedwindowId);
    window?.promptEditTabGroup(groupId);
  }
  private addTabToGroupFromMenu(windowId: number, tabId: number, groupId: string) {
    const window = this.windows.get(windowId || this.lastFocusedwindowId);
    window?.addTabToGroup(tabId, groupId);
  }
  private removeTabFromGroupFromMenu(windowId: number, tabId: number) {
    const window = this.windows.get(windowId || this.lastFocusedwindowId);
    window?.removeTabFromGroup(tabId);
  }
  private openTabGroupMenuHandler(event: IpcMainEvent, groupId: string) {
    const window = this.getWindowByWebContentsId(event.sender.id);
    if (!window) return;
    this.menuManager.openTabGroupMenuHandler(window.win, groupId);
  }
  private newTabInGroupFromMenu(windowId: number, groupId: string) {
    const window = this.windows.get(windowId || this.lastFocusedwindowId);
    window?.newTabInGroup(groupId);
  }
  private ungroupTabGroupFromMenu(windowId: number, groupId: string) {
    const window = this.windows.get(windowId || this.lastFocusedwindowId);
    window?.ungroup(groupId);
  }
  private closeTabGroupFromMenu(windowId: number, groupId: string) {
    const window = this.windows.get(windowId || this.lastFocusedwindowId);
    if (!window) return;
    window.closeTabGroup(groupId, (tabId) => this.handleCloseTab(window, tabId));
  }

  /** See Window.flushSettings — before anything that quits the app. */
  public async flushSettings(): Promise<void> {
    await Promise.all([...this.windows.values()].map((w) => w.flushSettings()));
  }

  private async windowClose(windowId: number) {
    const window = this.windows.get(windowId);
    if (!window || this.closing.has(windowId)) return;

    this.closing.add(windowId);
    await window.flushSettings();
    this.closing.delete(windowId);

    this.finalizeWindowClose(windowId, { closeBrowserWindow: true });
  }

  /**
   * Called from BrowserWindow's `closed` event. No-op when windowClose()
   * already removed this window; otherwise handles WM-initiated closes
   * (Alt+F4, Hyprland killactive, dock) so child WebContentsViews are torn
   * down, the last window's state is snapshotted, and the dead Window never
   * lingers in `this.windows`.
   */
  private onWindowClosed(windowId: number) {
    this.finalizeWindowClose(windowId, { closeBrowserWindow: false });
  }

  private finalizeWindowClose(windowId: number, options: { closeBrowserWindow: boolean }) {
    const window = this.windows.get(windowId);
    if (!window) return;

    if (options.closeBrowserWindow) {
      window.close();
    } else {
      window.teardown();
    }

    if (this.windows.size === 1 && !this.quitting) {
      // Snapshot state while the closing window is still in the map.
      // app.emit("quitApp") / window-all-closed below runs saveState(),
      // which iterates this.windows; if we deleted first, the only
      // window would be gone and windowsState would persist as {},
      // defeating the "saveLastOpenedTabs" setting.
      this.saveState();
    }

    this.windows.delete(windowId);
    this.menuManager.deleteWindow(windowId);

    if (this.lastFocusedwindowId === windowId) {
      this.lastFocusedwindowId = [...this.windows.keys()].at(-1);
    }

    app.emit("windowsChanged");

    if (
      options.closeBrowserWindow &&
      this.windows.size === 0 &&
      !this.keepAliveWithoutWindows &&
      !this.quitting
    ) {
      app.emit("quitApp");
    }
  }
  private setFocusToMainTab(_: IpcMainEvent) {
    const window = this.windows.get(this.lastFocusedwindowId);
    window?.setFocusToMainTab();
  }
  private openTabMenuHandler(_: IpcMainEvent, tabId: number) {
    const window = this.windows.get(this.lastFocusedwindowId);
    if (!window) return;
    const tabInfo = window.getTabInfo(tabId);
    if (!tabInfo) return;

    const tab = window.tabs.get(tabId);
    // groupId lives on both a live Tab and a discarded shell — a discarded
    // tab's group membership is still real, just not currently rendered.
    const currentGroupId = tab?.groupId;

    this.menuManager.openTabMenuHandler(
      window.win,
      tabId,
      tabInfo.url,
      window.getTabGroups(),
      currentGroupId,
      window.canUnloadTab(tabId),
    );
  }
  private openMainTabMenuHandler(_: IpcMainEvent) {
    const window = this.windows.get(this.lastFocusedwindowId);
    if (!window) return;
    const mainTabInfo = window.mainTabInfo;

    this.menuManager.openMainTabMenuHandler(window.win, mainTabInfo.id, mainTabInfo.url);
  }
  private openCommunityTabMenuHandler(_: IpcMainEvent) {
    const window = this.windows.get(this.lastFocusedwindowId);
    if (!window) return;
    const communityTabInfo = window.communityTabInfo;

    this.menuManager.openCommunityTabMenuHandler(
      window.win,
      communityTabInfo.id,
      communityTabInfo.url,
    );
  }
  private needUpdateMenu(
    windowId: number,
    tabId?: number,
    actionCheckedState: { [key: string]: boolean } = {},
  ) {
    const window = this.windows.get(windowId || this.lastFocusedwindowId);
    if (!window || window.isDestroyed) return;

    let state: Menu.State = {
      recentClosedTabsMenuData: this.closedTabsForMenu,
      actionCheckedState,
    };

    if (tabId) {
      const tabMenuState = this.menuManager.getTabMenu(window.id, tabId);
      state = {
        ...state,
        ...tabMenuState,
        actionCheckedState: {
          ...(state?.actionCheckedState ?? {}),
          "close-tab": true,
        },
      };
    }

    const menu = this.menuManager.getMenuIfChanged(window.id, state);
    if (menu) {
      window.setMenu(menu);
    }
  }
  private refreshMenusAllWindows() {
    for (const [id, window] of this.windows) {
      if (window.isDestroyed) continue;
      const target = window.getMenuTarget();
      this.needUpdateMenu(id, target.tabId, { "close-tab": target.closeTabEnabled });
    }
  }
  private newProject(_: IpcMainEvent) {
    const window = this.windows.get(this.lastFocusedwindowId);
    window?.newProject();
  }
  private closeAllTab() {
    const window = this.windows.get(this.lastFocusedwindowId);
    if (window) {
      window.closeAllTab(null);
      this.menuManager.clearTabMenus(window.id);
    }
  }

  private handlePluginManageAction() {
    const window = this.windows.get(this.lastFocusedwindowId);
    window?.handlePluginManageAction("manage");
  }
  private handleWidgetManageAction() {
    const window = this.windows.get(this.lastFocusedwindowId);
    window?.handlePluginManageAction("manage-widgets");
  }
  private handlePluginMenuAction(windowId: number, pluginMenuAction: Menu.MenuAction) {
    const window = this.windows.get(windowId ?? this.lastFocusedwindowId);
    window?.handlePluginMenuAction(pluginMenuAction);
  }
  private toggleSettingsDevTools(windowId: number, _webContentId: number) {
    const window = this.windows.get(windowId || this.lastFocusedwindowId);
    window?.toggleSettingsDevTools();
  }
  private toggleCurrentTabDevTools(windowId: number, _webContentsId: number) {
    const window = this.windows.get(windowId || this.lastFocusedwindowId);
    window?.toggleCurrentTabDevTools();
  }
  private toggleCurrentWindowDevTools(windowId: number, _webContentId: number) {
    const window = this.windows.get(windowId || this.lastFocusedwindowId);
    window?.toggleDevTools();
  }
  private updateFullscreenMenuState(event: IpcMainEvent, state: Menu.State) {
    const window = this.getWindowByWebContentsId(event.sender.id);
    if (!window) return;
    // Menu/panel state is keyed by the logical tab id, not the real
    // webContents id this event arrived on (see Tab.ts). Ignore senders that
    // aren't a live file tab (e.g. warm tab or closing view).
    const tab = window.getTabByWebContentsId(event.sender.id);
    if (!tab) return;

    this.menuManager.setTabMenu(window.id, tab.id, state);

    if (window.isFocusedTab(event.sender.id)) {
      this.needUpdateMenu(window.id, tab.id);
    }
  }

  private setIsInVoiceCall(event: IpcMainEvent, isInVoiceCall: boolean) {
    const window = this.getWindowByWebContentsId(event.sender.id);
    const tabId = window?.getTabByWebContentsId(event.sender.id)?.id;
    if (!window || tabId === undefined) return;

    window.setIsInVoiceCall(tabId, isInVoiceCall);
  }
  /** Figma's own "is everything saved" flag; the renderer is Figma's page, so only a real `false` counts. */
  private updateSaveStatus(event: IpcMainEvent, saved: unknown) {
    const tab = this.getWindowByWebContentsId(event.sender.id)?.getTabByWebContentsId(
      event.sender.id,
    );
    if (tab) tab.hasUnsavedChanges = saved === false;
  }
  private setUsingMicrophone(event: IpcMainEvent, isUsingMicrophone: boolean) {
    const window = this.getWindowByWebContentsId(event.sender.id);
    const tabId = window?.getTabByWebContentsId(event.sender.id)?.id;
    if (!window || tabId === undefined) return;

    window.setUsingMicrophone(tabId, isUsingMicrophone);
  }

  private setFigmaTheme(_: IpcMainEvent, theme: unknown) {
    logger.debug("[theme] Figma preference:", theme);
    if (!isFigmaThemePreference(theme)) return;
    if (storage.settings.app.figmaTheme === theme) return;
    storage.settings.app.figmaTheme = theme;
    storage.save();
    this.broadcastFigmaTheme();
  }
  /**
   * The focused tab measured what Figma actually paints. That beats the stored
   * preference, which Figma only re-sends when the user touches its Theme menu.
   * Persisted as the concrete scheme so the next launch starts right; a later
   * `setFigmaTheme("system")` from Figma switches back to OS tracking.
   */
  private figmaThemeObserved(event: IpcMainEvent, theme: unknown) {
    logger.debug("[theme] observed in tab", event.sender.id, ":", theme);
    if (theme !== "dark" && theme !== "light") return;
    const window = this.getWindowByWebContentsId(event.sender.id);
    if (!window?.isFocusedTab(event.sender.id)) return;
    if (storage.settings.app.figmaTheme === theme) return;
    storage.settings.app.figmaTheme = theme;
    storage.save();
    this.broadcastFigmaTheme();
  }
  /** Push the resolved colour scheme to every panel (dark/light, never "system"). */
  public broadcastFigmaTheme() {
    const theme = getResolvedFigmaTheme();
    for (const [_, window] of this.windows) {
      window.setFigmaTheme(theme);
    }
  }
  private setTabTitle(event: IpcMainEvent, title: string) {
    const window = this.getWindowByWebContentsId(event.sender.id);
    if (!window) return;
    window.setTabTitle(event, title);
  }
  private setTabEditorType(event: IpcMainEvent, type: Types.EditorType) {
    const window = this.getWindowByWebContentsId(event.sender.id);
    if (!window) return;
    const tab = window.getTabByWebContentsId(event.sender.id);
    if (tab) {
      logger.info(`[editor-type] tab ${tab.id} url=${tab.url ?? "?"} type=${type}`);
      tab.setEditorType(type);
    }
  }
  private setTabIsLibrary(event: IpcMainEvent, isLibrary: boolean) {
    const window = this.getWindowByWebContentsId(event.sender.id);
    if (!window) return;
    const tab = window.getTabByWebContentsId(event.sender.id);
    if (tab) tab.setIsLibrary(isLibrary);
  }
  private setTabPreviewData(event: IpcMainEvent, data: unknown) {
    const window = this.getWindowByWebContentsId(event.sender.id);
    if (!window) return;
    const tab = window.getTabByWebContentsId(event.sender.id);
    if (!tab) return;
    // Re-validated here: the renderer is Figma's page and could send anything.
    const d = data as Types.TabPreviewData | null;
    tab.previewData =
      d && typeof d.thumbnailUrl === "string" && /^https:\/\//i.test(d.thumbnailUrl) ? d : null;
  }
  private setTabUrl(event: IpcMainEvent, url: string) {
    const window = this.getWindowByWebContentsId(event.sender.id);
    if (!window) return;
    const tab = window.getTabByWebContentsId(event.sender.id);
    if (tab) tab.updateUrlAndDeriveType(url);
  }
  private openFile(event: IpcMainEvent, ...args: string[]) {
    const window = this.getWindowByWebContentsId(event.sender.id);
    window?.openFile(event, ...args);
  }
  private openCommunity(event: IpcMainEvent, args: WebApi.OpenCommunity) {
    const window = this.getWindowByWebContentsId(event.sender.id);
    window?.openCommunity(args);
  }

  private handleFrontReady(event: IpcMainEvent) {
    const window = this.getWindowByWebContentsId(event.sender.id);
    window?.handleFrontReady();
  }
  private openMainMenuHandler(event: IpcMainEvent, anchor?: unknown) {
    const window = this.getWindowByWebContentsId(event.sender.id);
    if (!window) return;

    this.menuManager.openMainMenuHandler(
      window.win,
      isMenuAnchor(anchor) ? anchor : null,
      window.openMainMenuCloseHandler.bind(window),
    );
  }
  public openSettingsView() {
    const window = this.windows.get(this.lastFocusedwindowId);

    window?.openSettingsView();
  }
  private openChangelogView() {
    this.openChangelogViewForLastWindow();
  }
  private handleCallbackForTab(webContentsId: number, cbId: number, args: unknown) {
    const window = this.getWindowByWebContentsId(webContentsId);
    window?.handleCallbackForTab(webContentsId, cbId, args);
  }
  private windowMinimize(event: IpcMainEvent) {
    const window = this.getWindowByWebContentsId(event.sender.id);

    if (window) {
      window.windowMinimize(event);
    }
  }
  private windowMaximize(event: IpcMainEvent) {
    const window = this.getWindowByWebContentsId(event.sender.id);

    if (window) {
      window.windowMaximize(event);
    }
  }
  private setLoading(event: IpcMainEvent, args: WebApi.SetLoading) {
    const window = this.getWindowByWebContentsId(event.sender.id);
    window?.setLoading(event, args);
  }

  // ── App-level Events (menu actions, window lifecycle) ─────────────

  private registerAppEvents() {
    // Figma's "System theme" resolves against the OS preference; when that
    // flips (GNOME dark-mode toggle, Plasma colour scheme) the panel follows.
    nativeTheme.on("updated", () => {
      if (storage.settings.app.figmaTheme === "system") this.broadcastFigmaTheme();
    });
    // The portal preference has no push channel here; re-read it on start and
    // whenever a window regains focus (the user was just in Settings).
    const syncSystemTheme = (): void => {
      void refreshSystemTheme().then((changed) => {
        if (changed && storage.settings.app.figmaTheme === "system") this.broadcastFigmaTheme();
      });
    };
    syncSystemTheme();
    app.on("windowFocus", syncSystemTheme);
    // Events from main menu
    app.on("newFile", this.newFile.bind(this));
    app.on("newWindow", this.newWindowFromMenu.bind(this));
    app.on("reloadTab", this.reloadTabFromMenu.bind(this));
    app.on("closeTab", this.closeTabFromMenu.bind(this));
    app.on("unloadTab", this.unloadTabFromMenu.bind(this));
    app.on("focusNextTab", this.focusNextTabFromMenu.bind(this));
    app.on("focusPrevTab", this.focusPrevTabFromMenu.bind(this));
    app.on("closeCurrentTab", this.closeCurrentTabFromMenu.bind(this));
    app.on("reopenClosedTab", this.reopenClosedTabFromMenu.bind(this));
    app.on("closeCurrentWindow", this.closeCurrentWindowFromMenu.bind(this));
    app.on("toggleWindowFullscreen", this.toggleCurrentWindowFullscreenFromMenu.bind(this));
    app.on("closeCommunityTab", this.closeCommunityTab.bind(this));
    app.on("closeAllTab", this.closeAllTab.bind(this));
    app.on("chromeGpu", this.chromeGpu.bind(this));
    app.on("openFileUrlClipboard", this.openFileUrlClipboard.bind(this));
    app.on("openFileBrowser", this.openFileBrowser.bind(this));
    app.on("restoreClosedTab", this.restoreClosedTab.bind(this));
    app.on("openSettingsView", this.openSettingsView.bind(this));
    app.on("openChangelogView", this.openChangelogView.bind(this));
    // End events from main menu

    // Tab group actions from the tab's context menu (MenuManager)
    app.on("promptNewTabGroup", this.promptNewTabGroupFromMenu.bind(this));
    app.on("promptEditTabGroup", this.promptEditTabGroupFromMenu.bind(this));
    app.on("addTabToGroup", this.addTabToGroupFromMenu.bind(this));
    app.on("removeTabFromGroup", this.removeTabFromGroupFromMenu.bind(this));
    app.on("newTabInGroup", this.newTabInGroupFromMenu.bind(this));
    app.on("ungroupTabGroup", this.ungroupTabGroupFromMenu.bind(this));
    app.on("closeTabGroup", this.closeTabGroupFromMenu.bind(this));

    app.on("focusLastWindow", this.focusLastWindow.bind(this));
    app.on("requestBoundsForTabView", this.sendWindowBoundsToTabs.bind(this));
    app.on("openUrlInNewTab", this.openUrlInNewTab.bind(this));
    app.on("openUrlFromCommunity", this.openUrlFromCommunity.bind(this));
    app.on("windowFocus", this.windowFocus.bind(this));
    app.on("windowClose", this.windowClose.bind(this));
    app.on("handleUrl", this.handleUrl.bind(this));
    app.on("handlePluginManageAction", this.handlePluginManageAction.bind(this));
    app.on("handleWidgetManageAction", this.handleWidgetManageAction.bind(this));
    app.on("handlePluginMenuAction", this.handlePluginMenuAction.bind(this));
    app.on("toggleCurrentWindowDevTools", this.toggleCurrentWindowDevTools.bind(this));
    app.on("toggleSettingsDeveloperTools", this.toggleSettingsDevTools.bind(this));
    app.on("toggleCurrentTabDevTools", this.toggleCurrentTabDevTools.bind(this));
    app.on("needUpdateMenu", this.needUpdateMenu.bind(this));
    app.on("handleCallbackForTab", this.handleCallbackForTab.bind(this));
  }
}
