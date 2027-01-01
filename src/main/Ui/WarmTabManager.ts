import { NEW_PROJECT_TAB_URL } from "Const";
import { logger } from "../Logger";
import Tab from "./Tab";

/**
 * Narrow view of the owning Window that WarmTabManager needs — passed as
 * getters so Window stays the single owner of userId / theme color and no
 * circular import on Window is introduced.
 */
export interface WarmTabHost {
  getUserId(): string;
  getBgColor(): string;
  /**
   * Put a freshly created warm tab into the window's view tree, hidden. It
   * must load while already attached: a view that loads detached and is
   * attached later can stay invisible for good on Wayland with Electron 44
   * (see Window.swapTo), and the promoted tab is only ever shown via
   * setVisible.
   */
  attachHidden(tab: Tab): void;
  /** Take a warm tab that is about to be destroyed out of the view tree. */
  detach(tab: Tab): void;
  /** Optional gate to skip eager background pre-warming (e.g. on low-RAM machines). */
  shouldWarm?(): boolean;
}

/** Skip eager hidden new-file pre-warming on <=8 GiB machines (7.3–8.0 GiB reported). */
export const WARM_TAB_MIN_SYSTEM_MEMORY_BYTES = 9 * 1024 ** 3;

/**
 * WarmTabManager — the pre-warmed background "new file" tab state machine.
 *
 * Keeps a hidden, already-loaded new-file Tab ready so opening a new file is
 * instant. Owns the TTL/bootstrap/scheduling state extracted verbatim from
 * Window.ts (Phase A3 of the Window decomposition). Window keeps the public
 * methods (setUserId/newProject/setLoading/...) and delegates the warm-specific
 * logic here. No behavior change.
 */
export class WarmTabManager {
  private warmTab: Tab | null = null;
  private warmTabCreatedAt = 0;
  private warmTabScheduled = false;
  private warmTabBootstrapped = false;
  private warmTabTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;
  private static readonly WARM_TAB_TTL = 5 * 60 * 1000; // 5 minutes

  constructor(
    private windowId: number,
    private host: WarmTabHost,
  ) {}

  /** webContents id of the live warm tab, if any (for IPC routing). */
  get activeWebContentsId(): number | null {
    if (this.warmTab && !this.warmTab.view.webContents.isDestroyed()) {
      return this.warmTab.webContentsId;
    }
    return null;
  }

  /** @param webContentsId the real webContents id an IPC event arrived on (e.g. event.sender.id) — NOT the warm tab's logical `.id`, which is unrelated once tab identity is decoupled from webContents id (see Tab.ts). */
  isWarmTab(webContentsId: number): boolean {
    return (
      !!this.warmTab &&
      !this.warmTab.view.webContents.isDestroyed() &&
      webContentsId === this.warmTab.webContentsId
    );
  }

  /**
   * React to a user-id change: a warm tab baked the previous user's id into its
   * URL, so on an actual switch tear it down and reschedule. Always ensures a
   * warm tab is scheduled once a user id is known (first boot included).
   */
  onUserIdChanged(previousId: string | undefined, newId: string): void {
    if (this.destroyed) return;
    // Skip when previousId is undefined (first boot) or equal (the warm tab's
    // own setUser cascade after it bootstraps).
    if (previousId && previousId !== newId && this.warmTab) {
      this.discardWarmTab();
      this.warmTab = null;
      this.warmTabBootstrapped = false;
      if (this.warmTabTimer) {
        clearTimeout(this.warmTabTimer);
        this.warmTabTimer = null;
      }
      this.warmTabScheduled = false;
    }

    // Guard with warmTabScheduled to prevent cascade: the warm tab itself loads
    // Figma which sends setUser again, which would re-trigger this.
    if (!this.warmTab && !this.warmTabScheduled) {
      this.scheduleWarmTab(2000);
    }
  }

  /**
   * Track the warm tab's readiness signal (setLoading(false)). Returns true if
   * the event originated from the warm tab (and must not be forwarded).
   * @param webContentsId the real webContents id the setLoading event arrived on.
   */
  handleSetLoading(webContentsId: number, loading: boolean): boolean {
    if (
      this.warmTab &&
      !this.warmTab.view.webContents.isDestroyed() &&
      webContentsId === this.warmTab.webContentsId
    ) {
      if (loading === false) {
        this.warmTabBootstrapped = true;
      }
      return true;
    }
    return false;
  }

  /**
   * Hand off the live warm tab for promotion. Clears it, warms the next one,
   * and reports whether it had bootstrapped (so the caller can decide the
   * skeleton/loading flag). Returns null when no warm tab is ready.
   */
  takeWarmTab(): { tab: Tab; wasBootstrapped: boolean } | null {
    if (this.destroyed) return null;
    const warm = this.warmTab;
    if (warm && !warm.view.webContents.isDestroyed()) {
      const wasBootstrapped = this.warmTabBootstrapped;
      this.warmTab = null;
      this.warmTabBootstrapped = false;
      // Warm the next one for next time
      this.scheduleWarmTab(100);
      return { tab: warm, wasBootstrapped };
    }
    return null;
  }

  /** On window focus: re-warm if the tab died or aged past the TTL. */
  refreshIfStale(): void {
    if (this.destroyed) return;
    const isAlive = this.warmTab && !this.warmTab.view.webContents.isDestroyed();
    const isStale = Date.now() - this.warmTabCreatedAt > WarmTabManager.WARM_TAB_TTL;

    if (!isAlive || isStale) {
      this.scheduleWarmTab(0);
    }
  }

  destroy(): void {
    this.destroyed = true;
    if (this.warmTabTimer !== null) {
      clearTimeout(this.warmTabTimer);
      this.warmTabTimer = null;
    }
    this.warmTabScheduled = false;
    this.discardWarmTab();
    this.warmTab = null;
  }

  /** Detach and destroy the current warm tab, if any (idempotent). */
  private discardWarmTab(): void {
    const tab = this.warmTab;
    if (!tab) return;
    this.host.detach(tab);
    if (!tab.view.webContents.isDestroyed()) {
      tab.view.webContents.destroy();
    }
  }

  private scheduleWarmTab(delayMs: number): void {
    if (this.destroyed || this.warmTabScheduled) return;
    if (this.host.shouldWarm && !this.host.shouldWarm()) return;
    this.warmTabScheduled = true;
    this.warmTabTimer = setTimeout(() => {
      this.warmTabTimer = null;
      this.warmTabScheduled = false;
      if (!this.destroyed) {
        this.initWarmTab();
      }
    }, delayMs);
  }

  private initWarmTab(): void {
    if (this.destroyed) return;
    if (this.host.shouldWarm && !this.host.shouldWarm()) return;
    const userId = this.host.getUserId();
    if (!userId) return;

    // Destroy previous warm tab if still alive
    this.discardWarmTab();

    const tab = new Tab(this.windowId);
    tab.view.setBackgroundColor(this.host.getBgColor());
    this.host.attachHidden(tab);
    const url = new URL(NEW_PROJECT_TAB_URL);
    url.searchParams.set("fuid", userId);
    tab.loadUrl(url.toString());

    this.warmTab = tab;
    this.warmTabCreatedAt = Date.now();
    this.warmTabBootstrapped = false;
    logger.debug("WarmTab: initialized");
  }
}
