import {
  app,
  shell,
  clipboard,
  Menu,
  type MenuItemConstructorOptions,
  type BrowserWindow,
} from "electron";

import { storage } from "Main/Storage";
import { LINKS } from "Const";
import { mainMenuPosition } from "Utils/Main/menuPosition";
import { logger } from "Main/Logger";

type MICO = MenuItemConstructorOptions;

export default class MenuManager {
  private menu: Menu | undefined;
  /** Per-window built Menu + serialized signature of the rendered inputs, so
   *  each window pops up its own menu and redundant updateFullscreenMenuState
   *  IPC (~150/min while zooming/editing) does not rebuild native GTK menus. */
  private windowMenus: Map<number, { menu: Menu; key: string }> = new Map();
  /** Per-window -> per-tab pluginMenuData (the only field from Figma's
   *  updateFullscreenMenuState that getMenu() renders). */
  private tabMenus: Map<number, Map<number, Menu.MenuItem[] | undefined>> = new Map();

  private menuSignature(state?: Menu.State): string {
    return JSON.stringify({
      closeTab: Boolean(state?.actionCheckedState?.["close-tab"]),
      recent: (state?.recentClosedTabsMenuData ?? []).map((t) => [
        t.title ?? "",
        t.url ?? "",
        t.groupId ?? "",
      ]),
      plugins: state?.pluginMenuData ?? null,
    });
  }

  /**
   * Build and cache a window's menu only when its rendered inputs changed.
   * Returns null when the existing menu for `windowId` is already identical.
   */
  public getMenuIfChanged(windowId: number, state?: Menu.State): Menu | null {
    const key = this.menuSignature(state);
    if (this.windowMenus.get(windowId)?.key === key) {
      return null;
    }
    const menu = this.getMenu(state);
    this.windowMenus.set(windowId, { menu, key });
    return menu;
  }

  public getMenu(state?: Menu.State): Menu {
    const template: MICO[] = [
      this.item("New Window", "newWindow", "Ctrl+N"),
      this.item("New Tab", "newFile", "Ctrl+T"),
      this.item("Open File Browser", "openFileBrowser", "Ctrl+O"),
      // Not Ctrl+Shift+O (Figma: Show outlines) or Ctrl+Alt+O (Figma: Outline
      // stroke) — a menu accelerator takes the key before the editor sees it.
      // No Alt+Shift either: that combo switches keyboard layout on many
      // Linux setups (grp:alt_shift_toggle), so Ctrl+Alt+Shift+… never arrives.
      this.item("Open File URL from Clipboard", "openFileUrlClipboard", "Ctrl+Alt+U"),
      { type: "separator" },
      this.item("Close Window", "closeCurrentWindow", "Ctrl+Shift+W"),
      this.item("Close Tab", "closeCurrentTab", "Ctrl+W", state?.actionCheckedState?.["close-tab"]),
      this.item("Reopen Closed Tab", "reopenClosedTab", "Ctrl+Shift+T"),
      // hidden items
      this.item("Fullscreen", "toggleWindowFullscreen", "F11", true, false),
      this.item("Next Tab", "focusNextTab", "Ctrl+Tab", true, false),
      this.item("Previous Tab", "focusPrevTab", "Ctrl+Shift+Tab", true, false),
    ];

    if (state?.recentClosedTabsMenuData?.length > 0) {
      template.push({
        type: "submenu",
        label: "Recently Closed Tabs",
        submenu: state.recentClosedTabsMenuData.map((data) => ({
          type: "normal",
          label: data.title,
          click: (_, window) => {
            app.emit("restoreClosedTab", window?.id, data.title, data.url, data.groupId);
          },
        })),
      });
    }

    template.push({ type: "separator" });

    if (state?.pluginMenuData?.length > 0) {
      template.push({
        label: "Plugins",
        submenu: this.parseFigmaMenu(state.pluginMenuData),
      });
    } else {
      template.push(this.pluginsMenu());
    }

    template.push({ type: "separator" });

    template.push(this.item("Settings", "openSettingsView"));
    template.push(this.helpMenu());

    template.push({ type: "separator" });

    template.push(this.item("Quit", "quitApp", "Ctrl+Alt+Q"));

    this.menu = Menu.buildFromTemplate(template);

    return this.menu;
  }

  /**
   * Open the main menu under the panel's "…" button. `anchor` is the button
   * rect from the renderer; without it (old panel, tests) the menu is placed
   * from the window width, which Wayland reports stale in fullscreen.
   */
  public openMainMenuHandler(
    window: BrowserWindow,
    anchor: Types.MenuAnchor | null,
    callback?: () => void,
  ) {
    if (window.isDestroyed()) return;
    const menu = this.windowMenus.get(window.id)?.menu ?? this.menu;
    if (!menu) return;
    const position = mainMenuPosition(
      anchor,
      window.getBounds().width,
      storage.settings.app.panelHeight,
    );
    menu.popup({ callback, window, ...position });
  }

  public openMainTabMenuHandler(window: BrowserWindow, tabId: number, url: string) {
    const context: MenuItemConstructorOptions[] = [
      {
        id: "copyUrl",
        label: "Copy Url",
        click: (): void => {
          void clipboard.writeText(encodeURI(url));
        },
      },
      {
        id: "reload",
        label: "Reload",
        visible: true,
        click: () => {
          app.emit("reloadTab", tabId);
        },
      },
    ];

    const menu = Menu.buildFromTemplate(context);

    menu.popup({
      window,
    });
  }
  public openCommunityTabMenuHandler(window: BrowserWindow, tabId: number, url: string) {
    const context: MenuItemConstructorOptions[] = [
      {
        id: "copyUrl",
        label: "Copy Url",
        click: (): void => {
          void clipboard.writeText(encodeURI(url));
        },
      },
      { type: "separator" },
      {
        id: "openInBrowser",
        label: "Open in Browser",
        click: (): void => {
          shell.openExternal(url);
        },
      },
      { type: "separator" },
      {
        id: "reload",
        label: "Reload",
        visible: true,
        click: () => {
          app.emit("reloadTab", tabId);
        },
      },
      { type: "separator" },
      {
        id: "close",
        label: "Close",
        visible: true,
        click: () => {
          app.emit("closeCommunityTab");
        },
      },
    ];

    const menu = Menu.buildFromTemplate(context);

    menu.popup({
      window,
    });
  }
  public openTabMenuHandler(
    window: BrowserWindow,
    tabId: number,
    url: string,
    groups: Types.TabGroup[] = [],
    currentGroupId?: string,
    canUnload = false,
  ) {
    const context: MenuItemConstructorOptions[] = [
      {
        id: "copyUrl",
        label: "Copy Url",
        click: (): void => {
          void clipboard.writeText(encodeURI(url));
        },
      },
      { type: "separator" },
      {
        id: "openInBrowser",
        label: "Open in Browser",
        click: (): void => {
          shell.openExternal(url);
        },
      },
      { type: "separator" },
      {
        id: "reload",
        label: "Reload",
        visible: true,
        click: () => {
          app.emit("reloadTab", tabId);
        },
      },
      { type: "separator" },
      {
        id: "newTabGroup",
        label: "New Group with This Tab",
        click: (_, window) => {
          app.emit("promptNewTabGroup", window?.id, tabId);
        },
      },
    ];

    // Offer every *other* group — adding to the tab's own current group is a no-op.
    const otherGroups = groups.filter((g) => g.id !== currentGroupId);
    if (otherGroups.length > 0) {
      context.push({
        id: "addToTabGroup",
        label: "Add to Group",
        submenu: otherGroups.map((g) => ({
          id: `addToTabGroup-${g.id}`,
          label: g.label,
          click: (_, window) => {
            app.emit("addTabToGroup", window?.id, tabId, g.id);
          },
        })),
      });
    }

    if (currentGroupId) {
      context.push({
        id: "removeFromTabGroup",
        label: "Remove from Group",
        click: (_, window) => {
          app.emit("removeTabFromGroup", window?.id, tabId);
        },
      });
    }

    context.push(
      { type: "separator" },
      {
        id: "unloadTab",
        label: "Unload Tab",
        enabled: canUnload,
        click: (_, window) => {
          app.emit("unloadTab", window?.id, tabId);
        },
      },
      {
        id: "close",
        label: "Close",
        visible: true,
        click: (_, window) => {
          app.emit("closeTab", window?.id, tabId);
        },
      },
    );

    const menu = Menu.buildFromTemplate(context);

    menu.popup({
      window,
    });
  }

  public openTabGroupMenuHandler(window: BrowserWindow, groupId: string) {
    const context: MenuItemConstructorOptions[] = [
      {
        id: "editTabGroup",
        label: "Edit Group…",
        click: (_, window) => {
          app.emit("promptEditTabGroup", window?.id, groupId);
        },
      },
      {
        id: "newTabInGroup",
        label: "New Tab in Group",
        click: (_, window) => {
          app.emit("newTabInGroup", window?.id, groupId);
        },
      },
      { type: "separator" },
      {
        id: "ungroup",
        label: "Ungroup",
        click: (_, window) => {
          app.emit("ungroupTabGroup", window?.id, groupId);
        },
      },
      {
        id: "closeGroup",
        label: "Close Group",
        click: (_, window) => {
          app.emit("closeTabGroup", window?.id, groupId);
        },
      },
    ];

    const menu = Menu.buildFromTemplate(context);

    menu.popup({
      window,
    });
  }

  public getTabMenu(
    windowId: number,
    tabId: number,
  ): Pick<Menu.State, "pluginMenuData"> | undefined {
    const pluginMenuData = this.tabMenus.get(windowId)?.get(tabId);
    return pluginMenuData !== undefined ? { pluginMenuData } : undefined;
  }
  public setTabMenu(windowId: number, tabId: number, menu: Menu.State) {
    if (!menu || !("pluginMenuData" in menu)) return;
    let byTab = this.tabMenus.get(windowId);
    if (!byTab) {
      byTab = new Map();
      this.tabMenus.set(windowId, byTab);
    }
    byTab.set(tabId, menu.pluginMenuData);
  }
  public deleteTabMenu(windowId: number, tabId: number) {
    this.tabMenus.get(windowId)?.delete(tabId);
  }
  public clearTabMenus(windowId: number) {
    this.tabMenus.delete(windowId);
  }
  public deleteWindow(windowId: number) {
    this.windowMenus.delete(windowId);
    this.tabMenus.delete(windowId);
  }

  private item(
    label: string,
    id: string,
    accelerator?: string,
    enabled: boolean = true,
    visible = true,
  ) {
    const props: MenuItemConstructorOptions = {
      label,
      enabled,
      visible,
      id,
      click: (_, window) => app.emit(id, window?.id),
    };

    if (accelerator) {
      props.accelerator = accelerator;
    }

    return props;
  }
  private openExternal(label: string, url: string) {
    return {
      label: `${label} ↗`,
      click() {
        shell.openExternal(url);
      },
    };
  }

  private parseFigmaMenuItemName(itemName: Menu.MenuItemName): string {
    if (typeof itemName === "string") {
      return itemName;
    }

    switch (itemName.type) {
      case "plugin-name": {
        return itemName.plugin;
      }
      case "string-key": {
        return itemName.string;
      }
      default: {
        const msg = `Invalid name type item: ${JSON.stringify(itemName)}`;
        logger.warn(msg);
        return msg;
      }
    }
  }

  private parseFigmaMenu(figmaMenu: Menu.MenuItem[]): MICO[] {
    const template: MICO[] = [];

    for (const item of figmaMenu) {
      if (item.type === "separator") {
        template.push({ type: "separator" });
        continue;
      }

      const menuItem: MICO = {
        type: typeof item.propertyValue === "boolean" ? "checkbox" : "normal",
        enabled: !item.disabled,
        checked: !!item.propertyValue, // the figma doesn't send the false value for checkbox items :(
        label: this.parseFigmaMenuItemName(item.name),
      };

      if (item.submenu) {
        menuItem.type = "submenu";
        menuItem.submenu = this.parseFigmaMenu(item.submenu);
      } else {
        menuItem.click = (_, window) => {
          app.emit("handlePluginMenuAction", window?.id, item.menuAction);
        };
      }

      template.push(menuItem);
    }

    return template;
  }

  private pluginsMenu(): MenuItemConstructorOptions {
    return {
      label: "Plugins",
      submenu: [
        {
          label: "Manage plugins...",
          click() {
            app.emit("handlePluginManageAction");
          },
        },
      ],
    };
  }
  private helpMenu(): MenuItemConstructorOptions {
    return {
      role: "help",
      submenu: [
        this.openExternal("Help Page", LINKS.HELP_PAGE),
        this.openExternal("Plugins documentation", LINKS.PLUGINS_DOCS),
        this.openExternal("GitHub Discussions", LINKS.FIGMA_LINUX_COMMUNITY_FORUM),
        this.openExternal("Video Tutorials", LINKS.VIDEO_TUTORIALS),
        this.item("Release Notes", "openChangelogView"),
        this.openExternal("Legal Summary", LINKS.LEGAL_SUMMARY),
        { type: "separator" },
        this.item("Sign Out", "signOut"),
        { type: "separator" },
        this.item("Toggle Developer Tools", "toggleCurrentTabDevTools", "Ctrl+Alt+I"),
        this.item(
          "Toggle Window Developer Tools",
          "toggleCurrentWindowDevTools",
          "Shift+Ctrl+Alt+I",
        ),
        this.item(
          "Toggle Settings View Developer Tools",
          "toggleSettingsDeveloperTools",
          "Shift+Ctrl+Alt+S",
        ),
        this.item("GPU", "chromeGpu"),
      ],
    };
  }
}
