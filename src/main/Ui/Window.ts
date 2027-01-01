import { randomUUID } from "node:crypto";
import os from "node:os";
import {
  app,
  BrowserWindow,
  type IpcMainEvent,
  type Rectangle,
  type Menu,
  type WebContents,
} from "electron";
import { storage } from "Main/Storage";
import { getResolvedFigmaTheme } from "Main/Theme";
import SettingsView from "./SettingsView";
import ChangelogView from "./ChangelogView";
import TabPreviewView from "./TabPreviewView";
import TabGroupPromptView from "./TabGroupPromptView";
import { ModalViewManager } from "./ModalViewManager";
import TabManager, { type DiscardedTab } from "./TabManager";
import { WARM_TAB_MIN_SYSTEM_MEMORY_BYTES, WarmTabManager } from "./WarmTabManager";
import { WindowGeometry } from "./WindowGeometry";
import { logger } from "../Logger";

import {
  CHROME_GPU,
  HOMEPAGE,
  TOPPANELHEIGHT,
  NEW_PROJECT_TAB_URL,
  NEW_FILE_TAB_TITLE,
  TAB_GROUP_COLORS,
} from "Const";
import { WINDOW_DEFAULT_OPTIONS } from "Const/window";

/** Cap on Window.recentlyPrunedGroups — deep enough for realistic undo,
 *  bounded so a long session cannot accumulate dead groups forever. */
const MAX_REMEMBERED_PRUNED_GROUPS = 20;
import {
  isDev,
  isCommunityUrl,
  isFileBrowserUrl,
  isFigmaRunUrl,
  isExportQueueUrl,
  parseURL,
  getTabDedupKey,
  withFuid,
  getNodeIdFromUrl,
  keepTabParams,
  isFigmaWebUrl,
} from "Utils/Common";
import { panelUrlDev, panelUrlProd, resolveFrameStyle, toggleDetachedDevTools } from "Utils/Main";
import { computeTabPreviewBounds, displayUrl, type PreviewAnchor } from "Utils/Main/tabPreview";
import { computeTabGroupPromptBounds } from "Utils/Main/tabGroupPrompt";
import Tab from "./Tab";
import type MainTab from "./MainTab";
import type { FigmaSessionState } from "./MainTab";
import type CommunityTab from "./CommunityTab";
import { SettingsTab } from "./SettingsTab";

/** Settle time after the export-queue page loads, before its view is attached. */
const EXPORT_QUEUE_ATTACH_DELAY_MS = 400;
/** Attach the export-queue tab regardless, so a failed load can't leave it hidden. */
const EXPORT_QUEUE_ATTACH_TIMEOUT_MS = 8000;
/** How long Figma gets to show a linked node before `handleUrl` is tried instead. */
const NODE_NAVIGATION_STEP_MS = 1500;

export default class Window {
  public readonly id: number;
  private window: BrowserWindow;
  private geometry: WindowGeometry;
  private tabManager: TabManager;
  private settingsView: SettingsView;
  private changelogView: ChangelogView;
  private modalViews: ModalViewManager;
  private settingsTab: SettingsTab;
  // Hover card for strip tabs; created on the first hover (app.tabHoverPreviews).
  private tabPreview: TabPreviewView | null = null;
  // "New Group with This Tab" popover; created on first use.
  private tabGroupPrompt: TabGroupPromptView | null = null;
  // Latest node link per tab: a newer one cancels an older one's follow-up (focusTabAtLink).
  private linkRuns = new WeakMap<Tab, number>();
  // Tab group metadata for this window, keyed by group id. Membership itself
  // lives on each live Tab (tab.groupId) — this map only holds label/color/
  // collapsed/order. Persisted as `tabGroups` in Types.WindowState.
  private tabGroups: Map<string, Types.TabGroup> = new Map();
  // Groups pruned for having lost their last tab, kept so reopening that tab
  // (Ctrl+Shift+T) puts it back into its group. Bounded — see rememberPrunedGroup.
  private recentlyPrunedGroups: Map<string, Types.TabGroup> = new Map();
  // Most-recently-focused tab ids in this window, most-recent-first, capped —
  // persisted as pathnames (see getState) so lazyRestoreTabs can eagerly
  // restore the last few tabs live instead of just the single active one.
  private recentTabIds: number[] = [];
  private static readonly RECENT_TAB_IDS_CAP = 20;
  private state: Types.WindowState;
  // Single-shot guard so the explicit pre-closeAll snapshot in close() is
  // not overwritten by the BrowserWindow `close` event firing later with
  // an already-cleared tabs map.
  private stateCached = false;
  // Idempotency guard for teardown() so both close() and BrowserWindow `closed`
  // can safely invoke it without double-destroying views.
  private tornDown = false;
  /** Settings' pending edit was written; the window may close (see flushSettings). */
  private settingsFlushed = false;
  /** The panel page has loaded; until then a link waits (see openUrl). */
  private panelLoaded = false;

  private _userId: string;
  private shown = false;
  private showFallbackTimer: ReturnType<typeof setTimeout> | undefined;
  // Saved tabs held back until figma.com accepts the session (restoreTabsUntilSession).
  private gatedRestore: {
    loadIds: number[];
    focusId?: number;
    frontAtRestore: number | undefined;
  } | null = null;
  private gatedRestoreTimer: ReturnType<typeof setTimeout> | undefined;
  // The home tab landed on the login page since the last session start.
  private sawSignedOut = false;
  private static readonly SESSION_VERDICT_TIMEOUT_MS =
    Number(process.env.FIGMA_SESSION_VERDICT_TIMEOUT_MS) || 10000;
  private static readonly SHOW_FALLBACK_MS = 3000;

  // Loading skeleton is cleared by the Figma SPA's setLoading(false) signal.
  // That signal is occasionally never delivered (dropped bridge message, a
  // navigation Figma doesn't re-signal), leaving a tab stuck in the skeleton
  // forever until a manual reload. The watchdog is a safety net: once the page
  // itself has finished loading, give the SPA a grace window to signal, then
  // force-clear. Override the grace with FIGMA_LOADING_WATCHDOG_MS (tests).
  private static readonly LOADING_WATCHDOG_MS =
    Number(process.env.FIGMA_LOADING_WATCHDOG_MS) || 8000;

  // Warm tab: a pre-loaded "new file" tab kept in background for instant opening.
  private warmTabs: WarmTabManager;

  constructor(state: Types.WindowState) {
    this.window = new BrowserWindow({
      ...WINDOW_DEFAULT_OPTIONS,
      ...state,
      webPreferences: WINDOW_DEFAULT_OPTIONS.webPreferences,
    });
    this.id = this.window.id;
    this.geometry = new WindowGeometry(this.window);
    this.tabManager = new TabManager(this.window.id);
    this.tabManager.mainTab.onSessionStateChange = (state) => this.onMainTabSessionState(state);
    this.settingsView = new SettingsView();
    this.changelogView = new ChangelogView();
    this.modalViews = new ModalViewManager(this.window, this.changelogView);
    this.attachHidden(this.settingsView.view);
    this.settingsTab = new SettingsTab({
      view: this.settingsView.view,
      bounds: () => this.calcBoundsForTabView(),
      hideCurrentTab: () => {
        const current = this.shownTab();
        if (!current) return;
        this.captureBeforeHiding(current);
        current.view.setVisible(false);
      },
      refocusCurrentTab: () => this.refocusShownTab(),
      notifyPanel: (channel, arg) => this.window.webContents.send(channel, arg),
    });
    this.warmTabs = new WarmTabManager(this.window.id, {
      getUserId: () => this._userId,
      getBgColor: () => this.figmaThemeBgColor,
      attachHidden: (tab) => this.attachHidden(tab.view),
      detach: (tab) => {
        if (this.window.isDestroyed()) return;
        try {
          this.window.contentView.removeChildView(tab.view);
        } catch {
          // never attached
        }
      },
      shouldWarm: () => os.totalmem() > WARM_TAB_MIN_SYSTEM_MEMORY_BYTES,
    });
    this.state = state;

    this.window.contentView.addChildView(this.tabManager.mainTab.view);
    this.updateTabsBounds();

    this.registerEvents();

    this.window.loadURL(isDev ? panelUrlDev : panelUrlProd);
    if (isDev) toggleDetachedDevTools(this.window.webContents);
    this.applyState();

    // Hide-until-ready: keep the BrowserWindow hidden until the Panel renderer
    // signals frontReady (see handleFrontReady). ready-to-show fires too early —
    // it lands on Vite's empty HTML before Svelte mounts, producing a flash of
    // a white top strip. The fallback timer guards against a broken renderer
    // leaving the window hidden forever.
    this.showFallbackTimer = setTimeout(() => this.revealIfHidden(), Window.SHOW_FALLBACK_MS);
  }

  private revealIfHidden() {
    if (this.shown || this.window.isDestroyed()) return;
    this.shown = true;
    this.window.show();
  }

  public get isDestroyed(): boolean {
    return this.window.isDestroyed();
  }
  public get webContentId(): number | undefined {
    if (this.window.isDestroyed()) return undefined;
    const wc = this.window.webContents;
    return wc && !wc.isDestroyed?.() ? wc.id : undefined;
  }
  public get settingsViewId(): number | undefined {
    const wc = this.settingsView.view.webContents;
    return wc && !wc.isDestroyed?.() ? wc.id : undefined;
  }
  public get changelogViewId(): number | undefined {
    const wc = this.changelogView.view.webContents;
    return wc && !wc.isDestroyed?.() ? wc.id : undefined;
  }
  public get mainTabInfo() {
    return {
      id: this.tabManager.mainTab.id,
      url: this.tabManager.mainTab.view.webContents.getURL(),
    };
  }
  public get communityTabInfo() {
    return {
      id: this.tabManager.communityTab ? this.tabManager.communityTab.id : -1,
      url: this.tabManager.communityTab
        ? this.tabManager.communityTab.view.webContents.getURL()
        : "",
    };
  }
  public get tabs() {
    return this.tabManager.getAll();
  }
  public get win() {
    return this.window;
  }
  public get allWebContentsIds(): number[] {
    if (this.window.isDestroyed()) return [];
    const ids = new Set<number>();
    const addIfAlive = (wc: WebContents | undefined | null) => {
      if (wc && !wc.isDestroyed?.()) {
        ids.add(wc.id);
      }
    };

    addIfAlive(this.window.webContents);
    addIfAlive(this.settingsView.view.webContents);
    addIfAlive(this.changelogView.view.webContents);
    addIfAlive(this.tabManager.mainTab.view.webContents);
    addIfAlive(this.tabManager.communityTab?.view.webContents);
    addIfAlive(this.tabPreview?.view.webContents);
    addIfAlive(this.tabGroupPrompt?.view.webContents);

    // Live tabs only — a tab's `.id` is a logical id, not its real
    // webContents id, and a lazily restored shell has no webContents at all,
    // so this can no longer just be `this.tabs.keys()` (see Tab.ts).
    for (const tab of this.tabs.values()) {
      if (tab instanceof Tab) {
        addIfAlive(tab.view.webContents);
      }
    }

    // Include warm tab so IPC messages from it can be routed to this window
    const warmId = this.warmTabs.activeWebContentsId;
    if (warmId !== null) {
      ids.add(warmId);
    }

    return [...ids];
  }

  public get userId(): string {
    return this._userId;
  }

  public setUserId(id: string, sourceWebContentsId?: number) {
    const previousId = this._userId;
    this._userId = id;
    this.tabManager.setUserId(id);

    // The warm tab bakes the user id into its URL, so an account switch
    // invalidates it. Tear down + reschedule (and schedule on first boot).
    this.warmTabs.onUserIdChanged(previousId, id);

    // Open project tabs also loaded under the previous account. Re-navigate
    // them with the new fuid on an actual switch (never on first boot).
    if (id && previousId && previousId !== id) {
      this.tabManager.reapplyUserId(id, sourceWebContentsId);
    }
  }
  public sortTabs(tabs: Types.TabFront[]) {
    this.tabManager.sortTabs(tabs);
    const previousGroupIds = new Set<string>();
    for (const t of tabs) {
      // getAll().get, not getById: the ids come from the renderer, and
      // getById falls back to mainTab for an unknown one.
      const tab = this.tabManager.getAll().get(t.id);
      if (tab instanceof Tab) {
        if (tab.groupId && tab.groupId !== t.groupId) {
          previousGroupIds.add(tab.groupId);
        }
        tab.groupId = t.groupId;
      }
    }
    for (const prevId of previousGroupIds) {
      this.pruneEmptyGroup(prevId);
    }
  }
  public getState(): Types.WindowState & { windowId: number } {
    // During close, cacheStateBeforeClose() snapshots state into this.state
    // BEFORE tabManager.closeAll() clears the tabs map. After closeAll,
    // reading the live this.tabs would return an empty list, persisting
    // tabs:[] and defeating saveLastOpenedTabs. isDestroyed() alone is not
    // enough — BrowserWindow.close() is async, so isDestroyed can still be
    // false while internal state is gone (getBounds throws).
    if (this.stateCached || this.window.isDestroyed()) {
      return { ...this.state, windowId: this.id };
    }

    const tabs: Types.SavedTab[] = [];

    for (const [_, tab] of this.tabs) {
      tabs.push({
        title: tab.title,
        url: tab instanceof Tab ? tab.sessionUrl : tab.url,
        groupId: tab.groupId,
      });
    }

    const bounds = this.window.getBounds();

    const savedIds = [...this.tabs.keys()];
    const recentTabIndices = this.recentTabIds
      .map((id) => savedIds.indexOf(id))
      .filter((index) => index >= 0);
    const recentTabPaths = recentTabIndices
      .map((index) => parseURL(tabs[index].url)?.pathname)
      .filter((pathname): pathname is string => !!pathname);

    return {
      ...bounds,
      isMaximized: this.window.isMaximized(),
      lastActiveTabPath: this.tabManager.getActiveTabPath(),
      recentTabPaths,
      recentTabIndices,
      lastActiveTabIndex: savedIds.indexOf(this.tabManager.lastFocusedTab),
      hasOpenedCommunityTab: this.tabManager.hasOpenedCommunityTab,
      windowId: this.id,
      userId: this._userId,
      tabs,
      tabGroups: this.getTabGroups(),
    };
  }

  /** This window's tab groups, sorted for display/persistence. */
  public getTabGroups(): Types.TabGroup[] {
    return [...this.tabGroups.values()].sort((a, b) => a.order - b.order);
  }

  private cacheStateBeforeClose() {
    if (this.stateCached) return;
    if (this.window.isDestroyed()) return;
    const { windowId: _, ...snapshot } = this.getState();
    this.state = snapshot;
    this.stateCached = true;
  }
  public restoreTabs(list?: Types.SavedTab[]) {
    const tabs =
      list ??
      (
        storage.settings.app.lastOpenedTabs as {
          [key: string]: Types.SavedTab[];
        }
      )[this.id];

    if (!tabs) {
      return;
    }

    // Without a session every file tab would load figma.com's signed-out page
    // and stay blank. Until the server has accepted the session (see
    // MainTab.sessionState), restore every saved tab as a discarded shell and
    // load them once it has (resumeGatedRestore).
    if (this.tabManager.mainTab.sessionState !== "signedIn") {
      setTimeout(() => this.restoreTabsUntilSession(tabs), 100);
      return;
    }

    if (!storage.settings.app.lazyRestoreTabs) {
      setTimeout(() => {
        if (this.window.isDestroyed()) return;
        tabs.forEach((tab, i) => {
          setTimeout(() => {
            if (this.window.isDestroyed()) return;
            this.addTab(tab.url, tab.title, tab.groupId);
            if (i + 1 === tabs.length) {
              this.setTabFocusByPath(this.state.lastActiveTabPath);
            }
          }, 300 * i);
        });
      }, 100);
      return;
    }

    // Lazy restore: only your `lazyRestoreEagerCount` most-recently-used tabs
    // get a real WebContentsView; every other saved tab is inserted directly
    // as a discarded shell (TabManager.addDiscardedShell) — title/group show
    // up in the strip immediately, but nothing loads until clicked.
    setTimeout(() => {
      if (this.window.isDestroyed() || tabs.length === 0) return;
      const { recentIndices, focusIndex, eagerIndices } = this.planLazyRestore(tabs);
      const restoredIds = new Map<number, number>();
      let tabToFocus: Tab | undefined;
      tabs.forEach((tab, i) => {
        if (eagerIndices.has(i)) {
          const created = this.addTab(tab.url, tab.title, tab.groupId);
          if (created) {
            restoredIds.set(i, created.id);
            if (i === focusIndex) tabToFocus = created;
          }
          return;
        }

        restoredIds.set(i, this.addRestoredShell(tab).id);
      });

      this.setRestoredRecents(recentIndices, restoredIds);
      if (tabToFocus) this.setTabFocus(tabToFocus.id);
    }, 100);
  }

  /** Which saved tabs a lazy restore loads, and which one it puts in front. */
  private planLazyRestore(tabs: Types.SavedTab[]) {
    const validIndex = (index: number) =>
      Number.isInteger(index) && index >= 0 && index < tabs.length;
    const findIndexByPath = (path: string, taken: Set<number>) =>
      tabs.findIndex((tab, i) => !taken.has(i) && parseURL(tab.url)?.pathname === path);
    const configuredCount = storage.settings.app.lazyRestoreEagerCount;
    const eagerCount = Number.isFinite(configuredCount)
      ? Math.max(1, Math.min(10, Math.floor(configuredCount)))
      : 3;
    const recentIndices = new Set<number>();
    if (this.state.recentTabIndices) {
      for (const index of this.state.recentTabIndices) {
        if (validIndex(index)) recentIndices.add(index);
      }
    } else {
      for (const path of this.state.recentTabPaths ?? [this.state.lastActiveTabPath]) {
        const index = findIndexByPath(path, recentIndices);
        if (index >= 0) recentIndices.add(index);
      }
    }
    let focusIndex = validIndex(this.state.lastActiveTabIndex)
      ? this.state.lastActiveTabIndex
      : findIndexByPath(this.state.lastActiveTabPath, new Set());
    // A saved -1 means Home/Community was active. Older profiles have only
    // the pathname, and keep the previous fallback to the most recent file.
    const keepHome = this.state.lastActiveTabIndex === -1;
    if (focusIndex < 0 && !keepHome) focusIndex = recentIndices.values().next().value ?? 0;
    const eagerIndices = new Set<number>();
    if (focusIndex >= 0) eagerIndices.add(focusIndex);
    for (const index of recentIndices) {
      if (eagerIndices.size >= eagerCount) break;
      eagerIndices.add(index);
    }
    return { recentIndices, focusIndex, eagerIndices };
  }

  /** Put a saved tab in the strip without loading it (see TabManager.addDiscardedShell). */
  private addRestoredShell(saved: Types.SavedTab): DiscardedTab {
    const discarded = this.tabManager.addDiscardedShell(saved);
    discarded.pendingUserId = this._userId;
    this.window.webContents.send("didTabAdd", {
      id: discarded.id,
      url: discarded.url,
      title: discarded.title,
      groupId: discarded.groupId,
      loading: false,
      discarded: true,
    });
    return discarded;
  }

  private setRestoredRecents(recentIndices: Set<number>, restoredIds: Map<number, number>) {
    this.recentTabIds = [...recentIndices]
      .map((index) => restoredIds.get(index))
      .filter((id): id is number => id !== undefined)
      .slice(0, Window.RECENT_TAB_IDS_CAP);
  }

  /**
   * Restore with no session yet: every saved tab goes into the strip as a
   * discarded shell. The ones a normal restore would have loaded are noted
   * and loaded when the session arrives (resumeGatedRestore). A click on a
   * shell still loads it at once — the user asked for it.
   */
  private restoreTabsUntilSession(tabs: Types.SavedTab[]) {
    if (this.window.isDestroyed() || tabs.length === 0) return;
    const lazy = storage.settings.app.lazyRestoreTabs;
    const plan = lazy ? this.planLazyRestore(tabs) : null;
    const focusIndex = plan
      ? plan.focusIndex
      : tabs.findIndex((tab) => parseURL(tab.url)?.pathname === this.state.lastActiveTabPath);
    const loadIndices = plan ? [...plan.eagerIndices] : tabs.map((_, i) => i);

    const restoredIds = new Map<number, number>();
    tabs.forEach((tab, i) => {
      restoredIds.set(i, this.addRestoredShell(tab).id);
    });
    if (plan) this.setRestoredRecents(plan.recentIndices, restoredIds);

    this.gatedRestore = {
      loadIds: loadIndices.map((i) => restoredIds.get(i)),
      focusId: focusIndex >= 0 ? restoredIds.get(focusIndex) : undefined,
      frontAtRestore: this.tabManager.lastFocusedTab,
    };
    logger.info(
      `[Window ${this.id}] figma session ${this.tabManager.mainTab.sessionState}: ${tabs.length} saved tabs wait for it`,
    );

    if (this.tabManager.mainTab.sessionState === "signedIn") {
      // The answer came in during the 100 ms delay.
      this.resumeGatedRestore();
    } else if (this.tabManager.mainTab.sessionState === "unknown") {
      // No answer at all (offline, figma.com down): restore as before rather
      // than keep the tabs unloaded forever.
      this.gatedRestoreTimer = setTimeout(() => {
        if (this.tabManager.mainTab.sessionState === "unknown") this.resumeGatedRestore();
      }, Window.SESSION_VERDICT_TIMEOUT_MS);
    }
  }

  /**
   * Load the tabs restoreTabsUntilSession held back. `refocus` puts the last
   * active file back in front, as a normal startup does — only if the user
   * has not moved meanwhile. Not after a sign-in: Home stays in front, that
   * is where the user just was.
   */
  private resumeGatedRestore(refocus = true) {
    const gated = this.gatedRestore;
    if (!gated) return;
    this.gatedRestore = null;
    clearTimeout(this.gatedRestoreTimer);
    if (this.window.isDestroyed()) return;

    // The tab that was in front goes first, then the rest a little apart, as
    // the non-lazy restore does — not N canvases booting in the same tick.
    const ids = [
      ...(gated.focusId !== undefined ? [gated.focusId] : []),
      ...gated.loadIds.filter((id) => id !== gated.focusId),
    ];
    ids.forEach((id, i) => {
      setTimeout(() => {
        if (this.window.isDestroyed()) return;
        const tab = this.tabManager.getAll().get(id);
        if (tab && "discarded" in tab) this.loadTabInBackground(id);
      }, 300 * i);
    });

    if (
      refocus &&
      gated.focusId !== undefined &&
      this.tabManager.lastFocusedTab === gated.frontAtRestore
    ) {
      this.setTabFocus(gated.focusId);
    }
  }

  /**
   * figma.com accepted a session: the home tab reached a signed-in page, or
   * a sign-in finished (AuthController.finishAppAuth). If the home tab had
   * been on the login page, every live file tab loaded without a session and
   * is loaded again; otherwise only the ones sitting on a login page
   * themselves (an add-account sign-in leaves the rest alone). Reloads run
   * before the held-back restore, so the tabs it creates do not load twice.
   * Safe to call repeatedly; never reloads the panel, which would empty the
   * strip.
   */
  public onSessionStarted() {
    const afterSignIn = this.sawSignedOut;
    this.sawSignedOut = false;
    this.tabManager.reloadForNewSession(afterSignIn);
    this.resumeGatedRestore(!afterSignIn);
  }

  private onMainTabSessionState(state: FigmaSessionState) {
    if (state === "signedOut") {
      this.sawSignedOut = true;
    } else if (state === "signedIn") {
      this.onSessionStarted();
    }
  }
  public calcBoundsForTabView(): Rectangle {
    return this.geometry.calcBoundsForTabView();
  }

  public handleUrl(path: string) {
    this.tabManager.handleUrl(path);
    this.setFocusToMainTab();
  }
  public handlePluginManageAction(type: string) {
    this.tabManager.mainTab.view.webContents.send("handlePluginMenuAction", { type });
    this.setFocusToMainTab();
  }
  public handlePluginMenuAction(pluginMenuAction: Menu.MenuAction) {
    this.tabManager.handlePluginMenuAction(pluginMenuAction);
  }
  public toggleDevTools() {
    toggleDetachedDevTools(this.window.webContents);
  }
  public toggleSettingsDevTools() {
    toggleDetachedDevTools(this.settingsView.view.webContents);
  }
  public toggleCurrentTabDevTools() {
    const tab = this.tabManager.getById(this.tabManager.lastFocusedTab);

    if (tab && !("discarded" in tab)) {
      toggleDetachedDevTools(tab.view.webContents);
    }
  }

  /** Find an already-open tab matching this URL's dedup key. Prototype and editor
   *  URLs for the same file have different dedup keys and therefore coexist.
   *
   *  With `app.allowDuplicateFileTabs` a document opens in a new tab even when it
   *  is already open (#66) — except when the request comes from that file's own
   *  tab. Prototypes and the export queue stay one tab each, or every Present
   *  click would add another. */
  private findTabForUrl(url: string, senderId?: number): Tab | DiscardedTab | undefined {
    const key = getTabDedupKey(url);
    if (!key) return undefined;
    const duplicates = storage.settings.app.allowDuplicateFileTabs && key.startsWith("doc:");
    for (const tab of this.tabManager.getAll().values()) {
      const storedKey = tab.url ? getTabDedupKey(tab.url) : null;
      const liveKey = tab instanceof Tab ? getTabDedupKey(tab.getUrl()) : null;
      if (storedKey !== key && liveKey !== key) continue;
      if (!duplicates || (tab instanceof Tab && tab.webContentsId === senderId)) return tab;
    }
    return undefined;
  }

  public openUrlFromCommunity(url: string) {
    const existing = this.findTabForUrl(url);
    if (existing) {
      this.setTabFocus(existing.id);
      return;
    }
    const tab = this.addTab(url);
    if (!tab) return;

    this.setTabFocus(tab.id);
  }

  public openUrl(url: string) {
    // A link that arrives while the window is still starting (a figma:// click
    // as the app launches) would open its tab under a panel that can't hear
    // about it yet — and the panel's load then puts Home in front of it. Wait;
    // this listener runs after webContentDidFinishLoad, so the file ends on top.
    if (!this.panelLoaded) {
      this.window.webContents.once("did-finish-load", () => this.openUrl(url));
      return;
    }
    if (isFileBrowserUrl(url)) {
      this.tabManager.loadUrlInMainTab(url);
      this.setFocusToMainTab();
      return;
    }
    if (isCommunityUrl(url)) {
      const parsed = parseURL(url);
      this.handleUrl(`${parsed.pathname}${parsed.search}`);
      this.setFocusToMainTab();
    } else if (/figma:\/\//.test(url)) {
      const httpUrl = url.replace(/figma:\//, HOMEPAGE);
      const existing = this.findTabForUrl(httpUrl);
      if (existing) {
        this.focusTabAtLink(existing, httpUrl);
        return;
      }
      const tab = this.addTab(httpUrl);
      if (tab) this.setTabFocus(tab.id);
    } else if (/https?:\/\//.test(url)) {
      // Reached from the clipboard shortcut and the command line, with any text
      // in it. A tab runs the desktop preload with contextIsolation off, so only
      // figma.com may load in one. Anything else is dropped, not opened anywhere.
      if (!isFigmaWebUrl(url)) {
        logger.warn("[openUrl] not a figma.com URL, not opening it in a tab:", url);
        return;
      }
      const existing = this.findTabForUrl(url);
      if (existing) {
        this.focusTabAtLink(existing, url);
        return;
      }
      const tab = this.addTab(url);
      if (!tab) return;

      if (isExportQueueUrl(url)) {
        this.focusTabWhenLoaded(tab);
      } else {
        this.setTabFocus(tab.id);
      }
    }
  }

  /**
   * A link to a file that is already open focuses its tab — and must also take
   * the tab to the frame the link names. Focusing alone left the file where it
   * was, so a link only worked while its file was closed.
   *
   * Figma's page moves within the open file on its own desktop messages, which
   * keeps the editor loaded: `handleUrlParams` applies a link's query to the
   * current view. If after NODE_NAVIGATION_STEP_MS the page's URL still shows
   * the node it showed before, `handleUrl` routes the whole path once more.
   *
   * Never a reload: it costs a large file its load time and its undo history.
   * The URL follows the selection, so a click on another layer, or a second
   * link, used to read as "nothing moved" and reloaded the tab back to the
   * first node. A newer link to the same tab cancels the older one's check.
   *
   * The tab's mode (`m=dev`) and account (`fuid`) carry over when the link
   * names none. A discarded tab is revived at the link.
   */
  private focusTabAtLink(existing: Tab | DiscardedTab, url: string) {
    const nodeId = getNodeIdFromUrl(url);
    if (nodeId && "discarded" in existing) existing.url = keepTabParams(url, existing.url);
    this.setTabFocus(existing.id);
    if (!nodeId || !(existing instanceof Tab)) return;

    const wc = existing.view.webContents;
    if (wc.isDestroyed()) return;
    const target = parseURL(keepTabParams(url, wc.getURL()));
    if (!target) return;

    const run = (this.linkRuns.get(existing) ?? 0) + 1;
    this.linkRuns.set(existing, run);
    const before = getNodeIdFromUrl(wc.getURL());

    wc.send("handleUrlParams", target.search, target.hash);
    setTimeout(() => {
      if (wc.isDestroyed() || this.linkRuns.get(existing) !== run) return;
      const now = getNodeIdFromUrl(wc.getURL());
      if (now === nodeId) {
        logger.debug("[openUrl] handleUrlParams moved open tab to node", nodeId);
      } else if (now === before) {
        logger.debug("[openUrl] handleUrlParams did not move the tab, trying handleUrl", nodeId);
        wc.send("handleUrl", target.pathname, target.search, target.hash);
      }
      // Anything else: the page moved somewhere on its own (the user selected
      // another layer). Leave it there.
    }, NODE_NAVIGATION_STEP_MS);
  }

  public focus() {
    if (this.window.isDestroyed()) return;
    // Reached from the tray as well, where the window may be minimised or
    // hidden — focus() alone does not un-minimise on any platform.
    if (this.window.isMinimized()) this.window.restore();
    if (!this.window.isVisible()) this.window.show();
    this.window.focus();
  }
  public showHandler(event: IpcMainEvent) {
    const scale = storage.settings.ui.scalePanel;

    this.updatePanelScale(event, scale);
  }

  public updatePanelScale(_: IpcMainEvent, scale: number) {
    const panelScale = +scale.toFixed(2);

    storage.settings.app.panelHeight = Math.floor(TOPPANELHEIGHT * panelScale);
    storage.settings.ui.scalePanel = panelScale;

    this.window.webContents.send("setPanelScale", panelScale, storage.settings.app.panelHeight);

    this.updateTabsBounds();
  }
  public updateFigmaUiScale(_: IpcMainEvent, scale: number) {
    this.tabManager.updateScaleAll(scale);
  }

  public setFrameStyle(style: Types.FrameStyle) {
    this.window.webContents.send("frameStyleChanged", style);
  }

  public setFigmaTheme(theme: Types.ResolvedTheme) {
    this.window.webContents.send("figmaThemeChanged", theme);
  }

  public getBounds() {
    return this.window.getBounds();
  }
  public updateTabsBounds() {
    const bounds = this.calcBoundsForTabView();
    this.tabManager.setBoundsForActiveTab(bounds);
    this.settingsTab.syncBounds();
    this.modalViews.syncBounds(this.window.getBounds());
    this.hideTabPreview();
    this.hideTabGroupPrompt();
  }

  public updateAllTabsBounds() {
    const bounds = this.calcBoundsForTabView();
    this.tabManager.setBoundsForAllTab(bounds);
    this.settingsTab.syncBounds();
    this.modalViews.syncBounds(this.window.getBounds());
  }
  public closeAllTab(_: IpcMainEvent) {
    const tabs = this.tabManager.getAll();

    for (const [_, tab] of tabs) {
      if (tab instanceof Tab) {
        this.window.contentView.removeChildView(tab.view);
      }
    }

    // Keep MainTab alive — logout calls loadLoginPageAllWindows() right after
    // this, and Close All Tabs should return focus to MainTab rather than
    // destroying it. Window teardown uses tabManager.closeAll().
    this.tabManager.closeFileTabs();
    this.tabGroups.clear();

    this.window.webContents.send("closeAllTabs");

    if (this.tabManager.hasOpenedCommunityTab || this.tabManager.communityTab) {
      this.closeCommunityTab();
    } else {
      this.setFocusToMainTab();
    }
  }
  public loadLoginPageAllWindows() {
    this.tabManager.loadLoginPage();
  }
  public newTabInGroup(groupId: string): void {
    if (this.tabManager.hasOpenedNewFileTab) {
      const existing = this.tabManager.getByTitle(NEW_FILE_TAB_TITLE);
      if (existing) {
        this.addTabToGroup(existing.id, groupId);
        this.setTabFocus(existing.id);
      }
      return;
    }
    this.newProject(groupId);
  }

  public newProject(groupId?: string) {
    if (this.tabManager.hasOpenedNewFileTab) {
      return;
    }

    const ready = this.warmTabs.takeWarmTab();
    if (ready) {
      // Promote the pre-warmed tab — instant, no loading delay
      this.tabManager.promoteWarmTab(ready.tab);
      if (groupId) {
        ready.tab.groupId = groupId;
      }
      this.window.webContents.send("didTabAdd", {
        id: ready.tab.id,
        url: ready.tab.url,
        title: NEW_FILE_TAB_TITLE,
        // If the SPA hasn't fired its readiness signal yet, render the
        // skeleton — the next setLoading(false) from the SPA clears it.
        // Without this flag, the renderer never paints a placeholder and
        // a not-yet-bootstrapped warm tab promotion shows a blank page.
        loading: !ready.wasBootstrapped,
        groupId: ready.tab.groupId,
      });
      this.setTabFocus(ready.tab.id);
    } else {
      // Fallback: warm tab not ready yet, create normally
      const tab = this.addTab(
        withFuid(NEW_PROJECT_TAB_URL, this._userId),
        NEW_FILE_TAB_TITLE,
        groupId,
      );
      if (tab) {
        this.setTabFocus(tab.id);
      }
    }

    this.window.webContents.send("newFileBtnVisible", false);
  }
  public createFile(args: WebApi.CreateFile) {
    const newFileTab = this.tabManager.getByTitle(NEW_FILE_TAB_TITLE);
    const tab = this.addTab(
      args.url,
      undefined,
      newFileTab instanceof Tab ? newFileTab.groupId : undefined,
    );
    if (!tab) return false;

    tab.loadUrl(args.url);
    // newFileTab may be absent (e.g. the file was opened without going through
    // the New-file tab); guard like closeNewFileTab() does — otherwise
    // newFileTab.id throws and the just-created tab is left unfocused.
    if (newFileTab) {
      this.closeTab(newFileTab.id);
      this.tabWasClosed(newFileTab.id);
    }

    this.window.webContents.send("newFileBtnVisible", true);

    this.setTabFocus(tab.id);

    return true;
  }
  /** Open `url` in a new tab shown in front, and return the tab (MCP create_new_file). */
  public openTabInFront(url: string): Tab | null {
    const tab = this.addTab(url);
    if (!tab) return null;
    this.setTabFocus(tab.id);
    return tab;
  }
  public openMainMenuCloseHandler() {
    setTimeout(() => {
      if (!this.window.isDestroyed() && !this.window.webContents.isDestroyed?.()) {
        this.window.webContents.send("isMainMenuOpen", false);
      }
    }, 150);
  }
  public hasWebContentId(webContentsId: number) {
    return !!this.tabManager.getByWebContentsId(webContentsId);
  }

  /**
   * Ask the panel for the triggering tab's on-screen rect (see ipc.svelte.ts's
   * "promptNewTabGroup" listener) — the popover itself only opens once that
   * rect comes back over "tabGroupPromptAnchor" (see showTabGroupPrompt).
   */
  public promptNewTabGroup(tabId: number) {
    if (!this.tabManager.getAll().has(tabId)) return;
    this.window.webContents.send("promptNewTabGroup", tabId);
  }

  /**
   * Show the "New Group with This Tab" popover anchored under `tabId`'s rect
   * in the panel. `anchor` comes from the panel's reply to `promptNewTabGroup`
   * (see WindowManager.tabGroupPromptAnchor) — the same hand-off tabHoverStart
   * uses for the preview card.
   */
  public showTabGroupPrompt(tabId: number, anchor: PreviewAnchor) {
    if (!this.tabManager.getAll().has(tabId)) return;
    this.showGroupPromptAt(anchor, {
      mode: "create",
      tabId,
      label: "",
      color: TAB_GROUP_COLORS[0],
      frame: resolveFrameStyle(storage.settings.app),
      theme: getResolvedFigmaTheme(),
    });
  }

  /**
   * Same hand-off as promptNewTabGroup, for renaming/recoloring an existing
   * group: main asks the panel for the group chip's rect, the panel answers
   * over "tabGroupEditAnchor", and only then does the popover open —
   * pre-filled with the group's current label and color.
   */
  public promptEditTabGroup(groupId: string) {
    if (!this.tabGroups.has(groupId)) return;
    this.window.webContents.send("promptEditTabGroup", groupId);
  }

  public showTabGroupEditPrompt(groupId: string, anchor: PreviewAnchor) {
    const group = this.tabGroups.get(groupId);
    if (!group) return;
    this.showGroupPromptAt(anchor, {
      mode: "edit",
      groupId,
      label: group.label,
      color: group.color,
      frame: resolveFrameStyle(storage.settings.app),
      theme: getResolvedFigmaTheme(),
    });
  }

  private showGroupPromptAt(anchor: PreviewAnchor, payload: Types.TabGroupPromptPayload) {
    if (this.window.isDestroyed()) return;

    const content = this.window.getContentBounds();
    const bounds = computeTabGroupPromptBounds({
      anchor,
      panelHeight: storage.settings.app.panelHeight || TOPPANELHEIGHT,
      contentWidth: content.width,
      contentHeight: content.height,
    });

    this.tabGroupPrompt ??= new TabGroupPromptView(this.window);
    this.tabGroupPrompt.show(bounds, payload);
  }

  /** Rename and/or recolor an existing group. */
  public updateTabGroup(groupId: string, label: string, color: string): void {
    const group = this.tabGroups.get(groupId);
    if (!group) return;
    const trimmed = label.trim();
    if (!trimmed) return;
    if (group.label === trimmed && group.color === color) return;

    group.label = trimmed;
    group.color = color;
    this.window.webContents.send("tabGroupsChanged", this.getTabGroups());
  }

  public hideTabGroupPrompt() {
    this.tabGroupPrompt?.hide();
  }

  public createTabGroupWithTab(tabId: number, label: string, color: string): void {
    if (!this.tabManager.getAll().has(tabId)) return;
    const trimmed = label.trim();
    if (!trimmed) return;

    const group: Types.TabGroup = {
      id: randomUUID(),
      label: trimmed,
      color,
      collapsed: false,
      order: this.tabGroups.size,
    };
    const previousGroupId = this.tabManager.getAll().get(tabId)?.groupId;
    this.tabGroups.set(group.id, group);
    this.tabManager.setGroupId(tabId, group.id);
    // Moving the tab can empty its old group, same as addTabToGroup.
    if (previousGroupId) this.pruneEmptyGroup(previousGroupId);

    // tabGroupsChanged first: the renderer clusters/reorders tabs on setTabGroup
    // using its local group list, which must already know about this new group.
    this.window.webContents.send("tabGroupsChanged", this.getTabGroups());
    this.window.webContents.send("setTabGroup", { id: tabId, groupId: group.id });
  }

  public addTabToGroup(tabId: number, groupId: string): void {
    const tab = this.tabManager.getAll().get(tabId);
    if (!tab || !this.tabGroups.has(groupId)) return;

    const previousGroupId = tab.groupId;
    this.tabManager.setGroupId(tabId, groupId);
    this.window.webContents.send("setTabGroup", { id: tabId, groupId });

    if (previousGroupId && previousGroupId !== groupId) {
      this.pruneEmptyGroup(previousGroupId);
    }
  }

  public removeTabFromGroup(tabId: number): void {
    const tab = this.tabManager.getAll().get(tabId);
    if (!tab?.groupId) return;

    const previousGroupId = tab.groupId;
    this.tabManager.setGroupId(tabId, undefined);
    this.window.webContents.send("setTabGroup", { id: tabId, groupId: undefined });
    this.pruneEmptyGroup(previousGroupId);
  }

  public setTabGroupCollapsed(groupId: string, collapsed: boolean): void {
    const group = this.tabGroups.get(groupId);
    if (!group || group.collapsed === collapsed) return;
    group.collapsed = collapsed;
  }

  /** Chrome/Figma-style auto-cleanup: a group with no member tabs left disappears. */
  private pruneEmptyGroup(groupId: string): void {
    const stillUsed = [...this.tabManager.getAll().values()].some((t) => t.groupId === groupId);
    if (stillUsed) return;

    const group = this.tabGroups.get(groupId);
    if (group) {
      this.rememberPrunedGroup(group);
    }
    this.tabGroups.delete(groupId);
    this.window.webContents.send("tabGroupsChanged", this.getTabGroups());
  }

  /** Remember a pruned group for a possible reopen, oldest entry out first —
   *  unbounded, this map grew for the whole life of the window. */
  private rememberPrunedGroup(group: Types.TabGroup): void {
    // Re-inserting moves the key to the end of the Map's insertion order,
    // which is what makes the eviction below least-recently-pruned.
    this.recentlyPrunedGroups.delete(group.id);
    this.recentlyPrunedGroups.set(group.id, group);
    while (this.recentlyPrunedGroups.size > MAX_REMEMBERED_PRUNED_GROUPS) {
      const oldest = this.recentlyPrunedGroups.keys().next();
      if (oldest.done) break;
      this.recentlyPrunedGroups.delete(oldest.value);
    }
  }

  public ungroup(groupId: string): void {
    for (const tab of this.tabManager.getAll().values()) {
      if (tab.groupId === groupId) {
        tab.groupId = undefined;
        this.window.webContents.send("setTabGroup", { id: tab.id, groupId: undefined });
      }
    }
    this.tabGroups.delete(groupId);
    this.window.webContents.send("tabGroupsChanged", this.getTabGroups());
  }

  /**
   * Close every tab of a group. Each tab goes through `closeOne`, which must
   * also tell the panel (`tabWasClosed`) — `closeTab` alone only tears down the
   * view, and the strip would keep the closed tabs as dead entries.
   * WindowManager passes its handleCloseTab so the tabs also land in the
   * closed-tab history for Ctrl+Shift+T.
   */
  public closeTabGroup(
    groupId: string,
    closeOne: (tabId: number) => void = (tabId) => {
      this.closeTab(tabId);
      this.tabWasClosed(tabId);
    },
  ): void {
    const toClose: number[] = [];
    for (const tab of this.tabManager.getAll().values()) {
      if (tab.groupId === groupId) {
        toClose.push(tab.id);
      }
    }
    for (const tabId of toClose) {
      closeOne(tabId);
    }
    this.tabGroups.delete(groupId);
    this.window.webContents.send("tabGroupsChanged", this.getTabGroups());
  }

  public getTabInfo(tabId: number) {
    const tab = this.tabManager.getById(tabId);
    if (!tab) {
      return {
        id: tabId,
        title: "",
        url: "",
      };
    }

    const url = tab instanceof Tab ? tab.getUrl() : "discarded" in tab ? tab.url : "";
    // Live Tab or discarded shell — both carry title/groupId; mainTab/communityTab don't.
    const trackedTab = tab instanceof Tab || "discarded" in tab ? tab : undefined;

    return {
      id: tabId,
      title: trackedTab?.title ?? "",
      url,
      groupId: trackedTab?.groupId,
    };
  }

  public addTab(url: string, title?: string, groupId?: string) {
    const parsedUrl = parseURL(url);
    if (!parsedUrl) {
      logger.warn(`addTab: invalid URL "${url}", skipping`);
      return null;
    }
    const isChromeGpu = parsedUrl.protocol === "chrome:" && parsedUrl.hostname === "gpu";
    if (!isFigmaWebUrl(parsedUrl.toString()) && !isChromeGpu) {
      logger.warn(`addTab: blocked non-Figma URL "${url}"`);
      return null;
    }
    const targetUrl = isChromeGpu ? CHROME_GPU : withFuid(parsedUrl.toString(), this._userId);
    const tab = this.tabManager.addTab(targetUrl, title);
    if (groupId) {
      if (!this.tabGroups.has(groupId) && this.recentlyPrunedGroups.has(groupId)) {
        const group = this.recentlyPrunedGroups.get(groupId)!;
        this.tabGroups.set(groupId, group);
        this.recentlyPrunedGroups.delete(groupId);
        this.window.webContents.send("tabGroupsChanged", this.getTabGroups());
      }
      if (this.tabGroups.has(groupId)) {
        tab.groupId = groupId;
      }
    }
    tab.view.setBackgroundColor(this.figmaThemeBgColor);
    this.attachHidden(tab.view);

    // Non-Figma tabs (chrome://gpu, about:*) don't run figmaApi, so Figma's
    // setLoading IPC never arrives. Without this flag the renderer skeleton
    // covers the real title forever. For Figma URLs leave loading default-true;
    // setLoading(false) clears it once the canvas is ready.
    const isFigma = isFigmaRunUrl(url);
    this.window.webContents.send("didTabAdd", {
      id: tab.id,
      url,
      title,
      editorType: tab.editorType,
      loading: isFigma,
      groupId: tab.groupId,
    });

    if (isFigma) {
      this.armLoadingWatchdog(tab);
    }

    return tab;
  }

  /**
   * Figma's video-export queue never joins the file when its tab is attached
   * before the page loads: it renders "Your rendering queue is empty" and stays
   * that way, while the render is in fact queued and progressing. Switching
   * tabs away and back is the only thing that fixes it — reload, resize,
   * maximise and window focus all fail, and a CDP session shows nothing that
   * distinguishes the stuck page from a working one (visibilityState stays
   * "visible" with no event fired, the size is identical across the switch,
   * requestAnimationFrame runs at 60fps, and the preload bridge is installed).
   *
   * What that manual switch really does is let the page finish loading while
   * detached, then attach it. So instead of attaching immediately and nudging
   * afterwards, hold the tab back: it loads in the background at 0x0 exactly
   * like a warm tab, and gets attached once it is ready. The tab strip still
   * shows it right away — addTab already sent didTabAdd — only the view is
   * deferred.
   *
   * The timer is a fallback: if did-finish-load never arrives (offline, a
   * redirect loop), the tab must still become visible rather than hang unseen.
   */
  private focusTabWhenLoaded(tab: Tab) {
    const wc = tab.view.webContents;
    let shown = false;

    const show = () => {
      if (shown || wc.isDestroyed()) return;
      shown = true;
      this.setTabFocus(tab.id);
    };

    wc.once("did-finish-load", () => setTimeout(show, EXPORT_QUEUE_ATTACH_DELAY_MS));
    setTimeout(show, EXPORT_QUEUE_ATTACH_TIMEOUT_MS);
  }

  /**
   * Safety net for a stuck loading skeleton: when the tab's page finishes
   * loading, give the Figma SPA a grace window to fire its own
   * setLoading(false); if it never does, force-clear the skeleton so the tab
   * can't stay in the loading state forever. Idempotent — a redundant
   * setLoading(false) after the SPA already cleared it is harmless. Re-arms on
   * every full load (e.g. a reload), and the destroyed-guard makes a pending
   * timer a no-op once the tab is gone.
   */
  private armLoadingWatchdog(tab: Tab) {
    const wc = tab.view.webContents;
    let timer: ReturnType<typeof setTimeout> | null = null;
    wc.on("did-finish-load", () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        // The window can be closed during the grace window; guard both the tab
        // WebContents and the window before sending, or the send() throws.
        if (!wc.isDestroyed() && !this.window.isDestroyed()) {
          this.window.webContents.send("setLoading", tab.id, false);
        }
      }, Window.LOADING_WATCHDOG_MS);
    });
  }

  /** Open Settings as a tab, or bring it to the front if it already is one. */
  public openSettingsView() {
    // Same race as openUrl: opened while the window starts (tray → Settings),
    // the panel's load would put Home in front of it and miss settingsTabOpened.
    if (!this.panelLoaded) {
      this.window.webContents.once("did-finish-load", () => this.openSettingsView());
      return;
    }
    this.hideTabPreview();
    this.hideTabGroupPrompt();
    this.settingsTab.show();
    if (isDev) toggleDetachedDevTools(this.settingsView.view.webContents);
    app.emit("needUpdateMenu", this.id, null, { "close-tab": true });
  }
  public closeSettingsView() {
    this.settingsView.closeDevTools();
    this.settingsTab.close();
  }
  public get isSettingsTabShown() {
    return this.settingsTab.isShown;
  }

  /**
   * Write an edit still waiting in Settings' autosave delay. The page dies
   * with the window, and with it a save timer that hasn't fired yet — so
   * everything that closes the window or quits the app awaits this first.
   * Bounded: a hung renderer must not keep the window open.
   */
  public async flushSettings(): Promise<void> {
    const wc = this.settingsView.view.webContents;
    if (!wc.isDestroyed()) {
      await Promise.race([
        wc.executeJavaScript("window.__flushSettings?.()").catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
    }
    this.settingsFlushed = true;
  }

  public openChangelogView() {
    this.modalViews.openChangelogView();
  }
  public closeChangelogView() {
    this.modalViews.closeChangelogView();
  }
  public get isChangelogViewOpen() {
    return this.modalViews.isChangelogViewOpen;
  }
  public toggleFullScreen() {
    if (this.window.isFullScreen()) {
      this.window.setFullScreen(false);
    } else {
      this.window.setFullScreen(true);
    }
  }
  private onEnterFullScreen() {
    const tab = this.tabManager.getById(this.tabManager.lastFocusedTab);

    if (tab && !("discarded" in tab)) {
      tab.view.webContents.send("handleSetFullScreen", true);
    }
  }
  private onLeaveFullScreen() {
    const tab = this.tabManager.getById(this.tabManager.lastFocusedTab);

    if (tab && !("discarded" in tab)) {
      tab.view.webContents.send("handleSetFullScreen", false);
    }
  }
  private applyState() {
    const { x, y, height, width, userId, tabs, tabGroups, isMaximized } = this.state;
    if (userId) this.setUserId(userId);

    if (storage.settings.app.saveLastOpenedTabs) {
      for (const group of tabGroups ?? []) {
        this.tabGroups.set(group.id, group);
      }

      if (tabs && tabs.length > 0) {
        this.window.webContents.once("did-finish-load", () => this.restoreTabs(tabs));
      }
    }

    this.win.setBounds({ x, y, width, height });

    if (isMaximized) {
      this.win.maximize();
    }
  }

  public setLoading(event: IpcMainEvent, args: WebApi.SetLoading) {
    const webContentsId = event.sender.id;

    // Warm tab signals readiness via setLoading(false). Track it so the
    // promoter knows whether to show the skeleton placeholder — promoting
    // a not-yet-bootstrapped warm tab without the skeleton lands the user
    // on a blank black page until the SPA finally renders.
    if (this.warmTabs.handleSetLoading(webContentsId, args.loading)) {
      return;
    }

    const tab = this.tabManager.getByWebContentsId(webContentsId);

    if (!tab) {
      return;
    }

    // The renderer's tab store keys off the logical id (TabFront.id), not
    // the real webContents id this event arrived on (see Tab.ts).
    this.window.webContents.send("setLoading", tab.id, args.loading);
  }
  public windowMinimize(_: IpcMainEvent) {
    this.window.minimize();
  }
  public windowMaximize(_event: IpcMainEvent) {
    if (!this.window || this.window.isDestroyed()) {
      return;
    }

    if (this.window.isMaximized()) {
      this.window.restore();
    } else {
      this.window.maximize();
    }
  }
  private webContentDidFinishLoad() {
    if (this.state.hasOpenedCommunityTab) {
      this.openCommunity({
        path: "/@figma_linux",
        userId: this._userId,
      });
    }

    this.setFocusToMainTab();
    this.panelLoaded = true;
  }
  public setMenu(menu: Menu) {
    if (!this.window.isDestroyed()) {
      this.window.setMenu(menu);
    }
  }
  public closeNewFileTab() {
    const newFileTab = this.tabManager.getByTitle(NEW_FILE_TAB_TITLE);

    if (!newFileTab) {
      return;
    }

    this.closeTab(newFileTab.id);
    this.tabWasClosed(newFileTab.id);
    this.window.webContents.send("newFileBtnVisible", true);
  }

  public setIsInVoiceCall(tabId: number, isInVoiceCall: boolean) {
    this.window.webContents.send("setIsInVoiceCall", { id: tabId, isInVoiceCall });
  }
  public setUsingMicrophone(tabId: number, isUsingMicrophone: boolean) {
    this.window.webContents.send("setUsingMicrophone", { id: tabId, isUsingMicrophone });
  }
  public reloadTab(tabId: number) {
    this.tabManager.reloadTab(tabId);
  }
  /** A file tab with a page to unload; the New File page has nothing to come back to. */
  public canUnloadTab(tabId: number): boolean {
    return (
      this.tabManager.getAll().get(tabId) instanceof Tab && !this.tabManager.isNewFileTab(tabId)
    );
  }

  /**
   * Free a tab's memory without closing it ("Unload Tab"): its page is
   * destroyed and the strip keeps an unloaded tab that loads again on click,
   * like one restored lazily. If it was in front, the nearest *loaded* tab
   * takes over, or Home — never another unloaded one, which would load it.
   */
  public unloadTab(tabId: number): boolean {
    const tab = this.tabManager.getAll().get(tabId);
    if (!(tab instanceof Tab) || !this.canUnloadTab(tabId)) return false;

    this.hideTabPreview();
    this.hideTabGroupPrompt();

    if (this.tabManager.lastFocusedTab === tabId) {
      const nextId = this.tabManager.getNearestLiveTabId(tabId);
      if (this.settingsTab.isShown) {
        // Settings stays in front; only the tab underneath changes.
        if (nextId !== undefined) this.tabManager.focusTab(nextId);
        else this.tabManager.focusMainTab();
      } else if (nextId !== undefined) {
        this.setTabFocus(nextId);
      } else {
        this.setFocusToMainTab();
      }
    }

    this.window.contentView.removeChildView(tab.view);
    this.tabManager.discardTab(tab);
    // Not a tab the next lazy start should load ahead of time.
    this.recentTabIds = this.recentTabIds.filter((id) => id !== tabId);

    this.window.webContents.send("setTabDiscarded", tabId, true);
    this.window.webContents.send("setLoading", tabId, false);
    this.setUsingMicrophone(tabId, false);
    this.setIsInVoiceCall(tabId, false);
    return true;
  }
  public closeTab(tabId: number) {
    // Guard: reject IDs that are not in the active tab list. The renderer sends
    // closeTab after setFocusToMainTab has already closed the tab internally
    // (intentional double-close), so a stale ID is routine here.
    if (!this.tabManager.getAll().has(tabId)) {
      return;
    }

    const tab = this.tabManager.getById(tabId);

    if (!tab) {
      return;
    }

    const isNewFileTab = this.tabManager.isNewFileTab(tabId);
    const groupId = tab instanceof Tab ? tab.groupId : undefined;

    this.hideTabPreview();
    this.hideTabGroupPrompt();
    if (tab instanceof Tab) {
      this.window.contentView.removeChildView(tab.view);
    }

    const nextTabId = this.tabManager.close(tabId);

    if (groupId) this.pruneEmptyGroup(groupId);

    if (this.tabManager.lastFocusedTab === tabId && this.settingsTab.isShown) {
      // The tab under Settings closed. Settings stays in front; the neighbour
      // becomes the tab underneath and comes back when Settings closes.
      if (!isNewFileTab) this.tabManager.focusTab(nextTabId);
      else if (this.tabManager.hasOpenedCommunityTab) this.tabManager.focusCommunityTab();
      else this.tabManager.focusMainTab();
    } else if (this.tabManager.lastFocusedTab === tabId) {
      if (isNewFileTab) {
        if (this.tabManager.hasOpenedCommunityTab) {
          this.setFocusToCommunityTab();
        } else {
          this.setFocusToMainTab();
        }
      } else {
        this.tabManager.focusTab(nextTabId);
        this.window.webContents.send("focusTab", nextTabId);

        switch (nextTabId) {
          case "mainTab": {
            this.setFocusToMainTab();
            break;
          }
          case "communityTab": {
            this.setFocusToCommunityTab();
            break;
          }
          default: {
            this.setTabFocus(nextTabId);
          }
        }
      }
    }

    if (!this.tabManager.hasOpenedNewFileTab) {
      this.window.webContents.send("newFileBtnVisible", true);
    }
  }
  public getLatestFocusedTabId() {
    return this.tabManager.lastFocusedTab;
  }

  /** Menu context for whichever view is currently shown in this window. */
  public getMenuTarget(): { tabId?: number; closeTabEnabled: boolean } {
    if (this.settingsTab.isShown) {
      return { closeTabEnabled: true };
    }
    const id = this.tabManager.lastFocusedTab;
    if (!id || id === this.tabManager.mainTab.id) {
      return { closeTabEnabled: false };
    }
    if (this.tabManager.communityTab && id === this.tabManager.communityTab.id) {
      return { closeTabEnabled: true };
    }
    return { tabId: id, closeTabEnabled: true };
  }

  /**
   * Translate a real webContents id (e.g. `event.sender.id`) to the logical
   * tab id it currently belongs to. A no-op for ids that are already logical
   * (mainTab/communityTab, or any id with no live-tab match), since those
   * never diverge from their webContents id.
   */
  private resolveTabId(webContentsId: number): number {
    return this.tabManager.getByWebContentsId(webContentsId)?.id ?? webContentsId;
  }

  /** Resolve a live Tab from the real webContents id an IPC event arrived on. */
  public getTabByWebContentsId(webContentsId: number): Tab | undefined {
    return this.tabManager.getByWebContentsId(webContentsId);
  }

  /** True when `webContentsId` belongs to the tab currently shown in this window. */
  public isFocusedTab(webContentsId: number): boolean {
    return this.resolveTabId(webContentsId) === this.tabManager.lastFocusedTab;
  }

  /** Execute arbitrary JS from within the active Figma WebContentsView context. */
  public executeInBrowserView(script: string): Promise<unknown> {
    const wc = this.getActiveWebContents();
    if (!wc) return Promise.resolve(undefined);
    return wc.executeJavaScript(script);
  }

  /** The active tab's webContents, or null when it is a lazily restored tab with no view yet. */
  public getActiveWebContents(): WebContents | null {
    const tab = this.tabManager.getById(this.tabManager.lastFocusedTab);
    if (!tab || "discarded" in tab) return null;
    return tab.view.webContents;
  }

  /** Execute a fetch from within the active Figma WebContentsView context.
   *  Uses relative paths on www.figma.com so session cookies are sent automatically.
   *  @param path - relative path, e.g. "/api/files/{key}/nodes?ids=..." */
  public figmaApiFetch(path: string): Promise<unknown> {
    return this.executeInBrowserView(`
      fetch(${JSON.stringify(path)})
        .then(r => r.ok ? r.json() : r.text().then(t => ({ error: r.status + ": " + t })))
        .catch(e => ({ error: e.message }))
    `);
  }
  public tabWasClosed(tabId: number) {
    this.window.webContents.send("tabWasClosed", tabId);
  }
  public setFocusToMainTab() {
    const mainTab = this.tabManager.mainTab;

    this.swapTo(mainTab);
    this.tabManager.focusMainTab();
    this.closeNewFileTab();
    this.window.webContents.send("focusTab", "mainTab");

    app.emit("needUpdateMenu", this.id, null, { "close-tab": false });
  }
  public setFocusToCommunityTab() {
    const communityTab = this.tabManager.communityTab;
    if (!communityTab) return;

    const bounds = this.calcBoundsForTabView();

    this.swapTo(communityTab);
    this.tabManager.focusCommunityTab();
    this.closeNewFileTab();
    communityTab.setBounds(bounds);
    this.window.webContents.send("focusTab", "communityTab");

    app.emit("needUpdateMenu", this.id, null, { "close-tab": true });
  }
  public setTabFocusByPath(path: string) {
    const tab = this.tabManager.getByPath(path);

    if (tab) {
      this.setTabFocus(tab.id);
    } else {
      if (/recents/.test(path)) {
        this.setFocusToMainTab();
        this.tabManager.loadUrlInMainTab(`${HOMEPAGE}${path}`);
      }
      if (/community/.test(path)) {
        this.setFocusToCommunityTab();
        this.tabManager.loadUrlInCommunityTab(`${HOMEPAGE}${path}`);
      }
    }
  }
  public loadUrlMainTab(url: string) {
    this.tabManager.mainTab.loadUrl(url);
  }
  public completeFigmaAuthInMainTab(gSecret: string, path?: string) {
    // Forward the g_secret to MainTab's renderer; the page-side handler
    // completes the redeem in-place so multi-user state survives. `path`
    // stays undefined when the auth flow stayed on MainTab — the page may
    // concatenate HOMEPAGE+path on completion, and passing "" or null
    // produces "https://www.figma.comnull/" → empty screen.
    this.tabManager.mainTab.view.webContents.send("figma:complete-auth", gSecret, path);
  }
  /** Give a lazily restored tab its page back: build the view, attach it hidden, start loading. */
  private reviveDiscarded(discarded: DiscardedTab): Tab {
    const revived = this.tabManager.reviveTab(discarded);
    revived.view.setBackgroundColor(this.figmaThemeBgColor);
    this.attachHidden(revived.view);
    this.window.webContents.send("setTabDiscarded", revived.id, false);
    // Reuse the existing loading-skeleton machinery — a revive is,
    // functionally, "open this tab's URL again from scratch."
    this.window.webContents.send("setLoading", revived.id, true);
    this.armLoadingWatchdog(revived);
    return revived;
  }

  /**
   * Load a lazily restored tab without showing it or changing which tab is in
   * front: an MCP tool was asked for that file (issue #90). The strip stops
   * drawing it as unloaded; everything else stays as the user left it.
   */
  public loadTabInBackground(tabId: number): Tab | undefined {
    const tab = this.tabManager.getById(tabId);
    if (!tab) return undefined;
    if (tab instanceof Tab) return tab;
    return "discarded" in tab ? this.reviveDiscarded(tab) : undefined;
  }

  public setTabFocus(tabId: number) {
    let tab = this.tabManager.getById(tabId);
    if (!tab) return;

    if ("discarded" in tab) tab = this.reviveDiscarded(tab);

    const bounds = this.calcBoundsForTabView();

    this.hideTabPreview();
    this.hideTabGroupPrompt();
    this.swapTo(tab);

    // Catch up a tab whose account-switch refresh was deferred while it was
    // in the background (see TabManager.reapplyUserId) — a no-op otherwise.
    // Applied AFTER swapTo, not before: navigating a WebContentsView while
    // it's still hidden and only then calling setVisible can leave it
    // unpainted until another visibility toggle on Wayland/Electron 44 (the
    // "Child views are attached once" gotcha).
    this.tabManager.applyPendingUserId(tabId);

    this.tabManager.focusTab(tabId);
    this.tabManager.setBounds(tabId, bounds);
    this.window.webContents.send("focusTab", tabId);

    this.touchRecentTab(tabId);

    app.emit("needUpdateMenu", this.id, tabId, { "close-tab": true });
  }

  /** Move `tabId` to the front of this window's recency list (see recentTabIds). */
  private touchRecentTab(tabId: number) {
    this.recentTabIds = [tabId, ...this.recentTabIds.filter((id) => id !== tabId)];
    if (this.recentTabIds.length > Window.RECENT_TAB_IDS_CAP) {
      this.recentTabIds.length = Window.RECENT_TAB_IDS_CAP;
    }
  }

  public focusNextTab() {
    const nextId = this.tabManager.getNextTabId(this.tabManager.lastFocusedTab);
    if (nextId !== undefined) this.setTabFocus(nextId);
  }
  public focusPrevTab() {
    const prevId = this.tabManager.getPrevTabId(this.tabManager.lastFocusedTab);
    if (prevId !== undefined) this.setTabFocus(prevId);
  }
  public setTabTitle(event: IpcMainEvent, title: string) {
    // Ignore title updates from the warm tab (not yet promoted to active tab)
    if (this.warmTabs.isWarmTab(event.sender.id)) return;

    const tab = this.tabManager.getByWebContentsId(event.sender.id);

    if (!tab || tab.title === NEW_FILE_TAB_TITLE) {
      return;
    }

    this.tabManager.setTitle(tab.id, title);
    // The renderer keys tabs by the logical id, not the real webContents id
    // this event arrived on (see Tab.ts).
    this.window.webContents.send("setTitle", { id: tab.id, title });
  }
  public openFile(event: IpcMainEvent, ...args: string[]) {
    let url = `${HOMEPAGE}${args[0]}`;

    if (args[2]) {
      url = `${url}${args[2]}`;
    }

    if (event?.sender?.id === this.tabManager.mainTabWebContentId && isFileBrowserUrl(url)) {
      this.loadUrlMainTab(url);
      this.setFocusToMainTab();
      return;
    }

    const newFileTab = this.tabManager.getByTitle(NEW_FILE_TAB_TITLE);
    const targetGroupId = newFileTab instanceof Tab ? newFileTab.groupId : undefined;

    const existing = this.findTabForUrl(url, event?.sender?.id);
    if (existing) {
      if (targetGroupId && !existing.groupId) {
        this.addTabToGroup(existing.id, targetGroupId);
      }
      this.closeNewFileTab();
      this.setTabFocus(existing.id);
      return;
    }

    const tab = this.addTab(url, undefined, targetGroupId);
    if (tab) {
      this.closeNewFileTab();
      this.setTabFocus(tab.id);
    }
  }
  public closeCommunityTab() {
    if (this.tabManager.communityTab) {
      this.window.contentView.removeChildView(this.tabManager.communityTab.view);
    }
    this.tabManager.closeCommunityTab();
    this.setFocusToMainTab();

    this.tabManager.hasOpenedCommunityTab = false;
    this.window.webContents.send("communityTabWasClose");
  }
  public openCommunity(args: WebApi.OpenCommunity) {
    const alreadyOpen =
      this.tabManager.hasOpenedCommunityTab && Boolean(this.tabManager.communityTab);
    const bounds = this.calcBoundsForTabView();
    const url = withFuid(`${HOMEPAGE}${args.path}`, args.userId);

    if (!alreadyOpen) {
      this.tabManager.addCommunityTab();
      this.tabManager.communityTab.userId = args.userId;
      this.tabManager.communityTab.loadUrl(url);
    }

    // setFocusToCommunityTab() below attaches the view (once) and shows it.
    this.tabManager.communityTab.setBounds(bounds);

    this.window.webContents.send("openCommunity");
    this.tabManager.hasOpenedCommunityTab = true;

    this.setFocusToCommunityTab();
  }
  public handleCallbackForTab(webContentsId: number, cbId: number, args: unknown) {
    this.tabManager.handleCallbackForTab(webContentsId, cbId, args);
  }

  /**
   * Hover card for a strip tab (app.tabHoverPreviews). `anchor` is the tab's
   * rect in the panel; the card is laid out just under the strip, left-aligned
   * with the tab. The active tab gets title/URL only — its page is on screen.
   */
  public showTabPreview(tabId: number, anchor: PreviewAnchor) {
    if (!storage.settings.app.tabHoverPreviews || this.window.isDestroyed()) return;
    const tab = this.tabManager.getAll().get(tabId);
    if (!tab) return;

    const active = this.tabManager.lastFocusedTab === tab.id;
    // Figma's server thumbnail is shown for any file tab, active included —
    // that is what the official app does. The screenshot is the fallback for
    // tabs Figma sent nothing for (community, non-file pages) and is only
    // useful for background tabs: the active one is already on screen.
    // An unloaded tab shows what its page left behind; a lazily restored one
    // that was never focused has none of this yet.
    const preview = tab.previewData ?? null;
    const image = active ? null : (tab.thumbnail ?? null);
    const content = this.window.getContentBounds();
    const payload: Types.TabPreviewPayload = {
      id: tab.id,
      title: tab.title ?? "",
      url: displayUrl(tab.url ?? (tab instanceof Tab ? tab.getUrl() : "")),
      editorType: tab.editorType,
      isLibrary: tab.isLibrary,
      preview,
      image,
      active,
      frame: resolveFrameStyle(storage.settings.app),
      theme: getResolvedFigmaTheme(),
    };
    const bounds = computeTabPreviewBounds({
      anchor,
      panelHeight: storage.settings.app.panelHeight || TOPPANELHEIGHT,
      contentWidth: content.width,
      contentHeight: content.height,
      hasImage: !!(preview || image),
    });

    this.tabPreview ??= new TabPreviewView(this.window);
    this.tabPreview.show(bounds, payload);
  }

  public hideTabPreview() {
    this.tabPreview?.hide();
  }

  public pushSettingsToPanel() {
    this.window.webContents.send("loadSettings", storage.getPublicSettings());
  }

  public handleFrontReady() {
    this.pushSettingsToPanel();
    this.setFigmaTheme(getResolvedFigmaTheme());
    this.showHandler(null);
    this.revealIfHidden();
    this.window.webContents.send("tabGroupsChanged", this.getTabGroups());
  }

  /**
   * Release every child WebContentsView, listener and pending timer owned by
   * this window. Idempotent — called both from close() (app-driven close) and
   * from BrowserWindow's `closed` event (WM-driven close such as Alt+F4 or
   * Hyprland killactive, which bypasses close()). Electron does not destroy
   * child WebContentsViews when their host BrowserWindow closes, so skipping
   * this leaks every tab, overlay and IPC listener.
   */
  public teardown() {
    if (this.tornDown) return;
    this.tornDown = true;

    clearTimeout(this.showFallbackTimer);
    clearTimeout(this.gatedRestoreTimer);
    this.warmTabs.destroy();
    this.modalViews.destroy();
    this.settingsView.destroy();
    this.tabPreview?.destroy();
    this.tabGroupPrompt?.destroy();
    this.tabManager.closeAll();
  }

  public close() {
    // Snapshot state while tabs are still alive. tabManager.closeAll()
    // inside teardown() clears the tabs map; without this explicit call the
    // snapshot taken by the `close` event handler would see tabs:[] and
    // overwrite any previously persisted "saveLastOpenedTabs" payload with an
    // empty list. The stateCached guard then makes the event-driven call a no-op.
    this.cacheStateBeforeClose();
    this.teardown();
    if (!this.window.isDestroyed()) {
      this.window.close();
    }
  }

  private get figmaThemeBgColor(): string {
    return getResolvedFigmaTheme() === "light" ? "#ffffff" : "#1e1e1e";
  }

  private registerEvents() {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (this.window as any).on("show", this.showHandler.bind(this));
    this.window.on("close", (event) => {
      // Closed by the window manager (Alt+F4, the dock): nothing awaited the
      // flush yet. Hold the close until Settings has written its last edit.
      if (!this.settingsFlushed) {
        event.preventDefault();
        void this.flushSettings().finally(() => {
          if (!this.window.isDestroyed()) this.window.close();
        });
        return;
      }
      this.cacheStateBeforeClose();
    });
    this.window.on("closed", () => {
      this.teardown();
    });
    this.window.on("resize", this.updateTabsBounds.bind(this));
    this.window.on("maximize", () =>
      setTimeout(() => {
        if (!this.window.isDestroyed()) this.updateAllTabsBounds();
      }, 100),
    );
    this.window.on("unmaximize", () =>
      setTimeout(() => {
        if (!this.window.isDestroyed()) this.updateAllTabsBounds();
      }, 100),
    );
    this.window.on("move", () =>
      setTimeout(() => {
        if (!this.window.isDestroyed()) this.updateTabsBounds();
      }, 100),
    );
    this.window.on("focus", () => {
      if (this.window.isDestroyed()) return;
      app.emit("windowFocus", this.id);
      this.warmTabs.refreshIfStale();
    });
    this.window.on("blur", () => {
      this.hideTabPreview();
      this.hideTabGroupPrompt();
    });
    this.window.on("enter-full-screen", this.onEnterFullScreen.bind(this));
    this.window.on("leave-full-screen", this.onLeaveFullScreen.bind(this));
    this.window.webContents.on("did-finish-load", this.webContentDidFinishLoad.bind(this));
  }

  /** The tab on screen (last focused), if any. A discarded tab is never left
   *  as lastFocusedTab (setTabFocus revives before focusing) — this filters
   *  it out defensively rather than trusting that invariant blindly. */
  private shownTab(): Tab | MainTab | CommunityTab | undefined {
    const id = this.tabManager.lastFocusedTab;
    if (!id) return undefined;
    const tab = this.tabManager.getById(id);
    return tab && !("discarded" in tab) ? tab : undefined;
  }

  /**
   * Put `next` on screen and take the current tab off it. Tab views are
   * attached to the window once and stay attached until the tab closes;
   * switching only toggles visibility. Detaching and re-attaching is not an
   * option: on Wayland with Electron 44 a re-attached WebContentsView never
   * becomes visible again — document.visibilityState stays "hidden", nothing
   * paints and the tab shows white until a relayout — whereas setVisible
   * round-trips reliably (verified 2026-09-07, GNOME 50; Electron 43 was fine
   * either way). Hidden views neither paint nor occlude, so their z-order is
   * irrelevant; overlays raise themselves on show (see TabPreviewView).
   * The outgoing tab's hover-preview snapshot is fired before it is hidden.
   */
  private swapTo(next: Tab | MainTab | CommunityTab) {
    // A Settings tab in front covers `previous`, which is already hidden —
    // and a hidden view has nothing to capture.
    const coveredBySettings = this.settingsTab.isShown;
    this.settingsTab.hide();

    const previous = this.shownTab();
    if (previous && previous !== next) {
      if (!coveredBySettings) this.captureBeforeHiding(previous);
      previous.view.setVisible(false);
    }
    if (!this.window.contentView.children.includes(next.view)) {
      this.window.contentView.addChildView(next.view);
    }
    next.view.setBounds(this.calcBoundsForTabView());
    next.view.setVisible(true);
  }

  /** Hover-card snapshot of a tab about to leave the screen (see swapTo). */
  private captureBeforeHiding(tab: Tab | MainTab | CommunityTab) {
    if (
      tab instanceof Tab &&
      storage.settings.app.tabHoverPreviews &&
      this.tabManager.getAll().has(tab.id)
    ) {
      void tab.captureThumbnail();
    }
  }

  /**
   * Back to the Figma tab that was under a closed Settings tab. Not via
   * setFocusToMainTab: that also closes the New file tab, which is not what
   * closing Settings means.
   */
  private refocusShownTab() {
    const tab = this.shownTab();
    if (!tab) {
      this.setFocusToMainTab();
      return;
    }
    this.swapTo(tab);
    const id = this.tabManager.lastFocusedTab;
    const isMain = id === this.tabManager.mainTab.id;
    const isCommunity = !!this.tabManager.communityTab && id === this.tabManager.communityTab.id;
    this.window.webContents.send(
      "focusTab",
      isMain ? "mainTab" : isCommunity ? "communityTab" : id,
    );
    app.emit("needUpdateMenu", this.id, isMain ? null : (id ?? null), { "close-tab": !isMain });
  }

  /**
   * Put a tab view into the window's view tree without showing it. Every tab
   * view is attached the moment it exists — before its page loads — and only
   * ever toggled with setVisible afterwards (see swapTo).
   */
  private attachHidden(view: Tab["view"]) {
    view.setVisible(false);
    view.setBounds(this.calcBoundsForTabView());
    if (!this.window.contentView.children.includes(view)) {
      this.window.contentView.addChildView(view);
    }
  }
}
