import {
  app,
  type Event,
  type Rectangle,
  type WebContents,
  WebContentsView,
  BrowserWindow,
  type HandlerDetails,
  type DidCreateWindowDetails,
} from "electron";

import { openInBrowser } from "Main/openInBrowser";
import { preloadScriptPathDev, preloadScriptPathProd } from "Utils/Main";
import {
  isDev,
  isFigmaRunUrl,
  isFigmaWebUrl,
  isAppAuthRedeem,
  isFigmaDocLink,
  isFileBrowserUrl,
  isExternallyOpenableUrl,
  parseURL,
  getEditorTypeFromUrl,
} from "Utils/Common";
import { NEW_FILE_TAB_TITLE } from "Const";
import { logger } from "Main/Logger";

/** Thumbnail width in device pixels: the card is 280 CSS px wide, so this stays crisp at 2×. */
const THUMBNAIL_WIDTH = 560;
const THUMBNAIL_JPEG_QUALITY = 72;

/**
 * Logical tab ids are allocated from this counter instead of reusing
 * `webContents.id` directly. A lazily restored tab (see TabManager's
 * DiscardedTab) holds a slot in the strip before it has any webContents, and
 * on first focus gets a brand-new WebContentsView with an unpredictable
 * webContents id — but the tab's identity in the tab strip, its group
 * membership, and the user's click target must survive that swap unchanged. Starting well above any realistic webContents id keeps the two
 * id spaces visually distinguishable in logs without requiring every caller
 * that only wants "the real OS-level webContents id" to change — those use
 * the new `webContentsId` getter below instead.
 */
let nextLogicalTabId = 1_000_000_000;

/**
 * Allocate a fresh logical tab id without constructing a Tab (and therefore
 * without spinning up a WebContentsView/renderer process) — used to insert a
 * tab directly in the discarded state, e.g. lazily restoring a saved session
 * (see Window.restoreTabs / TabManager.addDiscardedShell).
 */
export function allocateLogicalTabId(): number {
  return nextLogicalTabId++;
}

export default class Tab {
  public id: number;
  public title?: string;
  public url?: string;
  public moves?: boolean;
  public fileKey?: string;
  public isUsingMicrophone?: boolean;
  public isInVoiceCall?: boolean;
  /** Tab group this tab belongs to, if any. Set/cleared by TabManager.setGroupId. */
  public groupId?: string;
  public view: WebContentsView;
  /** Last snapshot of the page as a JPEG data URL, for the hover preview card. */
  public thumbnail?: string;
  /** Figma's own preview for the file (setTabPreviewData); the card prefers it over `thumbnail`. */
  public previewData: Types.TabPreviewData | null = null;
  /**
   * Set by TabManager.reapplyUserId when this tab is in the background during
   * an account switch: the fuid refresh is deferred until the tab is actually
   * focused (TabManager.applyPendingUserId), instead of reloading every open
   * tab at once.
   */
  public pendingUserId?: string;
  /** Set by TabManager.reloadForNewSession: reload on next focus, the page loaded signed out. */
  public pendingSessionReload = false;
  /** Figma said (setSaved) that this file has edits its server does not have yet. */
  public hasUnsavedChanges = false;

  private _editorType: Types.EditorType | undefined;
  private _isLibrary = false;
  private _webContentsId: number;

  constructor(private windowId: number) {
    this.initTab();
    this.registerEvents();
  }

  /** The real, live webContents id — distinct from `id` (see nextLogicalTabId above). */
  public get webContentsId() {
    return this._webContentsId;
  }

  public get editorType() {
    return this._editorType;
  }
  public get isLibrary() {
    return this._isLibrary;
  }

  public setEditorType(t: Types.EditorType) {
    if (this._editorType === t) return;
    this._editorType = t;
    this.sendTabTypeToPanel();
  }
  public updateUrlAndDeriveType(newUrl: string) {
    if (this.url === newUrl) return;
    this.url = newUrl;
    const derived = getEditorTypeFromUrl(newUrl);
    if (derived) this.setEditorType(derived);
  }
  public setIsLibrary(b: boolean) {
    if (this._isLibrary === b) return;
    this._isLibrary = b;
    this.sendTabTypeToPanel();
  }

  private sendTabTypeToPanel() {
    const win = BrowserWindow.fromId(this.windowId);
    if (!win || win.isDestroyed()) return;
    win.webContents.send("setTabType", {
      id: this.id,
      editorType: this._editorType,
      isLibrary: this._isLibrary,
    });
  }

  public loadUrl(url: string) {
    this.url = url;
    const derived = getEditorTypeFromUrl(url);
    if (derived) this.setEditorType(derived);
    this.view.webContents.loadURL(url);
  }
  public getUrl() {
    return this.view.webContents.getURL();
  }
  /**
   * The file as the page shows it now, for the saved session. Figma rewrites
   * its own URL (page, selection, `viewport=x,y,zoom`) with
   * history.replaceState, which never reaches `url`, so a restart used to reopen
   * the file where it was first loaded (#72). Falls back to `url` when the page
   * is somewhere a restore should not return to (login, an error page).
   */
  public get sessionUrl(): string {
    const wc = this.view.webContents;
    const live = wc.isDestroyed() ? "" : wc.getURL();
    return isFigmaRunUrl(live) ? live : this.url;
  }

  public setBounds(bounds: Rectangle) {
    this.view.setBounds(bounds);
  }

  /**
   * Snapshot the page for the hover preview. Must be *called* while the view
   * is still visible: a hidden or detached WebContentsView has no compositor
   * surface to copy from (capturePage rejects with UnknownVizError). The call
   * queues a copy of the surface that exists right now, so Window fires it and
   * hides the view in the same tick (see Window.swapTo). Nothing waits on the
   * result — a stalled capture only means a stale thumbnail.
   */
  public async captureThumbnail(): Promise<void> {
    const wc = this.view.webContents;
    if (wc.isDestroyed()) return;
    try {
      const image = await wc.capturePage();
      if (image.isEmpty()) {
        logger.debug(`[Tab ${this.id}] thumbnail capture returned an empty image`);
        return;
      }
      const { width } = image.getSize();
      const thumb = width > THUMBNAIL_WIDTH ? image.resize({ width: THUMBNAIL_WIDTH }) : image;
      this.thumbnail = `data:image/jpeg;base64,${thumb.toJPEG(THUMBNAIL_JPEG_QUALITY).toString("base64")}`;
    } catch (error) {
      // Window hidden/minimised mid-switch, view already gone — keep the previous thumbnail.
      logger.debug(`[Tab ${this.id}] thumbnail capture skipped:`, error);
    }
  }

  private initTab() {
    this.view = new WebContentsView({
      webPreferences: {
        nodeIntegration: false,
        webgl: true,
        contextIsolation: false,
        zoomFactor: 1,
        preload: isDev ? preloadScriptPathDev : preloadScriptPathProd,
      },
    });
    this.id = allocateLogicalTabId();
    this._webContentsId = this.view.webContents.id;

    app.emit("requestBoundsForTabView", this.windowId);
  }

  public updateScale(scale: number) {
    this.view.webContents.setZoomFactor(scale);
  }
  private onDomReady(_event: Event) {}
  private onDidNavigateInPage(_event: Event, newUrl: string, isMainFrame: boolean) {
    if (!isMainFrame) return;
    // Figma performs SPA navigations via history.pushState which bypass
    // will-navigate. If a non-MainTab tab ends up at a /files/ URL (the home
    // file browser), route it to MainTab — those URLs belong on MainTab,
    // and rendering them inside a design-file Tab leaves the page stuck in
    // a skeleton state.
    if (isFileBrowserUrl(newUrl)) {
      app.emit("openUrlInNewTab", newUrl);
    }
  }
  private onMainWindowWillNavigate(event: Event & { sender?: WebContents }, newUrl: string) {
    if (!event.sender || event.sender.isDestroyed()) return;
    const currentUrl = event.sender.getURL();

    if (isAppAuthRedeem(newUrl)) {
      return;
    }

    if (newUrl === currentUrl) {
      event.preventDefault();
      return;
    }

    if (this.title === NEW_FILE_TAB_TITLE && isFigmaRunUrl(newUrl)) {
      app.emit("openUrlInNewTab", newUrl);
      event.preventDefault();
      return;
    }

    if (isFigmaDocLink(newUrl)) {
      void openInBrowser(newUrl, "Tab");

      event.preventDefault();
      return;
    }

    const from = parseURL(currentUrl);
    const to = parseURL(newUrl);

    if (from?.pathname === "/login") {
      event.preventDefault();
      return;
    }

    if (to?.pathname === "/logout") {
      app.emit("signOut");
    }

    if (to?.search?.match(/[?&]redirected=1/)) {
      event.preventDefault();
      return;
    }

    if (!isFigmaWebUrl(newUrl)) {
      logger.warn(
        `[Tab ${this.id}] non-figma will-navigate: ${to ? `${to.origin}${to.pathname}` : newUrl}`,
      );
    }
  }
  private onWillRedirect(_event: Event, newUrl: string) {
    if (!isFigmaWebUrl(newUrl)) {
      const to = parseURL(newUrl);
      logger.warn(
        `[Tab ${this.id}] non-figma will-redirect: ${to ? `${to.origin}${to.pathname}` : newUrl}`,
      );
    }
  }
  private onNewWindow(window: BrowserWindow, details: DidCreateWindowDetails) {
    const url = details.url;
    logger.debug("newWindow, url: ", url);

    if (/start_google_sso/.test(url)) return;

    window.close();

    if (isFigmaRunUrl(url)) {
      app.emit("openUrlInNewTab", url);
      return;
    }

    if (isExternallyOpenableUrl(url)) {
      void openInBrowser(url, "Tab");
    }
  }

  private windowOpenHandler(details: HandlerDetails) {
    const { url } = details;

    logger.debug(
      `[Tab ${this.id}] window.open url="${url}" frameName="${details.frameName}" disposition="${details.disposition}" features="${details.features}"`,
    );

    if (isFigmaRunUrl(url)) {
      app.emit("openUrlInNewTab", url);
      return { action: "deny" as const };
    }

    if (isExternallyOpenableUrl(url)) {
      void openInBrowser(url, "Tab");
    } else {
      logger.warn(`[Tab ${this.id}] window.open blocked, unsupported scheme: ${url}`);
    }

    return { action: "deny" as const };
  }

  private registerEvents() {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (this.view.webContents as any).setWindowOpenHandler(this.windowOpenHandler.bind(this));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (this.view.webContents as any).on("will-navigate", this.onMainWindowWillNavigate.bind(this));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (this.view.webContents as any).on("will-redirect", this.onWillRedirect.bind(this));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (this.view.webContents as any).on("did-navigate-in-page", this.onDidNavigateInPage.bind(this));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (this.view.webContents as any).on("dom-ready", this.onDomReady.bind(this));
    this.view.webContents.on("did-create-window", this.onNewWindow.bind(this));
    // A new document starts clean and reports its own state.
    this.view.webContents.on("did-navigate", () => {
      this.hasUnsavedChanges = false;
    });
  }
}
