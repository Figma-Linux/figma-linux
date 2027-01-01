import os from "node:os";
import { describe, expect, test, mock, beforeEach, afterEach, afterAll, spyOn } from "bun:test";

// Mock dependencies before anything else
mock.module("electron-log/main", () => ({
  default: { initialize: mock(), error: mock(), warn: mock(), info: mock(), debug: mock() },
}));

mock.module("../Logger", () => ({
  logger: { error: mock(), warn: mock(), info: mock(), debug: mock() },
}));

mock.module("Main/Storage", () => ({
  storage: {
    settings: {
      app: { panelHeight: 40, saveLastOpenedTabs: false, figmaTheme: "dark" },
      ui: { scalePanel: 1 },
    },
  },
}));

mock.module("Main/Dialogs", () => ({
  dialogs: { showMessageBoxSync: mock() },
}));

mock.module("./SettingsView", () => ({
  default: class {
    view = { webContents: { id: 500 }, setVisible: mock(), setBounds: mock() };
    updateProps = mock();
    closeDevTools = mock();
    destroy = mock();
  },
}));

// Provide a mock that includes the exact exports used by the dependency tree
mock.module("electron", () => {
  return {
    app: {
      getPath: () => "/tmp",
      emit: mock(),
      getVersion: () => "0.0.0",
      getName: () => "test",
      on: mock(),
    },
    net: { request: mock() },
    session: { defaultSession: { webRequest: { onHeadersReceived: mock() } } },
    protocol: { registerSchemesAsPrivileged: mock() },
    ipcMain: { on: mock(), off: mock(), handle: mock(), removeHandler: mock() },
    dialog: { showMessageBoxSync: mock(), showOpenDialogSync: mock() },
    BrowserWindow: class {
      static fromId = (): undefined => undefined;
      id = 1;
      webContents = {
        id: 2,
        send: mock(),
        on: mock(),
        once: mock(),
        getURL: () => "http://figma.com",
      };
      contentView = { addChildView: mock(), removeChildView: mock(), children: [] as unknown[] };
      loadURL = mock();
      getBounds = () => ({ x: 0, y: 0, width: 800, height: 600 });
      getContentBounds = () => ({ x: 0, y: 0, width: 800, height: 600 });
      isMaximized = () => false;
      isFullScreen = () => false;
      isDestroyed = () => false;
      isVisible = () => true;
      show = mock();
      hide = mock();
      maximize = mock();
      focus = mock();
      on = mock();
      close = mock();
      setMenu = mock();
      setBounds = mock();
    },
    WebContentsView: class {
      setVisible = mock();
      getVisible = () => true;
      webContents = {
        id: Math.random(),
        send: mock(),
        isDestroyed: () => false,
        destroy: mock(),
        getURL: () => "https://figma.com",
        executeJavaScript: mock(),
        setWindowOpenHandler: mock(),
        loadURL: mock(),
        on: mock(),
        once: mock(),
        session: {
          webRequest: {
            onHeadersReceived: mock(),
            onBeforeSendHeaders: mock(),
          },
          setPermissionRequestHandler: mock(),
          setDevicePermissionHandler: mock(),
        },
      };
      setBackgroundColor = mock();
      setBounds = mock();
    },
    Menu: class {},
  };
});

import type { IpcMainEvent } from "electron";
import { storage } from "Main/Storage";
import Tab from "Main/Ui/Tab";
import TabGroupPromptView from "Main/Ui/TabGroupPromptView";
import Window from "Main/Ui/Window";
import { WarmTabManager } from "Main/Ui/WarmTabManager";
import { NEW_FILE_TAB_TITLE } from "Const";

// Most tests here never tear their Window down, so a warm-tab timer can still be pending when
// the file ends. Since bun 1.5 module mocks no longer outlive their test file: the timer then
// fires in the next file against the real, uninitialised storage and fails a test there.
const scheduledWarmTabs = new Set<WarmTabManager>();
const scheduleWarmTab = (WarmTabManager.prototype as any).scheduleWarmTab;
(WarmTabManager.prototype as any).scheduleWarmTab = function (
  this: WarmTabManager,
  delayMs: number,
) {
  scheduledWarmTabs.add(this);
  return scheduleWarmTab.call(this, delayMs);
};
afterAll(() => {
  for (const warmTabs of scheduledWarmTabs) warmTabs.destroy();
  (WarmTabManager.prototype as any).scheduleWarmTab = scheduleWarmTab;
});

/** The home tab landed on `url` — how figma.com tells the app whether it has a session. */
function homeLandsOn(w: Window, url: string) {
  (w as any).tabManager.mainTab.updateSessionState(url, true);
}
/** figma.com accepted the session (a normal signed-in start). */
function signIn(w: Window) {
  homeLandsOn(w, "https://www.figma.com/files/recents");
}

describe("Window Tab Routing", () => {
  let windowInstance: Window;
  let mockEvent: IpcMainEvent;

  beforeEach(() => {
    windowInstance = new Window({} as any);
    windowInstance.setUserId("test-user");
    mockEvent = {
      sender: { id: 999 },
      reply: mock(),
    } as unknown as IpcMainEvent;
  });

  describe("Bug 1: Team switch opened an infinite-loading new tab", () => {
    test("openFile called with a team URL from mainTab navigates mainTab, no new tab created", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const mainTabWebContentsId = tabManager.mainTabWebContentId;
      (mockEvent.sender as any).id = mainTabWebContentsId;

      const addTabSpy = spyOn(windowInstance, "addTab").mockReturnValue({ id: 999 } as any);
      const loadUrlMainTabSpy = spyOn(windowInstance, "loadUrlMainTab");

      windowInstance.openFile(mockEvent, "/files/team/1234");

      expect(addTabSpy).not.toHaveBeenCalled();
      expect(loadUrlMainTabSpy).toHaveBeenCalled();
    });

    test("openFile called with a design URL from mainTab opens a new tab (not in home tab)", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const mainTabWebContentsId = tabManager.mainTabWebContentId;
      (mockEvent.sender as any).id = mainTabWebContentsId;

      const addTabSpy = spyOn(windowInstance, "addTab").mockReturnValue({ id: 999 } as any);
      const loadUrlMainTabSpy = spyOn(windowInstance, "loadUrlMainTab");

      windowInstance.openFile(mockEvent, "/design/abc123/My-File");

      expect(loadUrlMainTabSpy).not.toHaveBeenCalled();
      expect(addTabSpy).toHaveBeenCalled();
    });

    test("openFile called from regular tab -> new tab opens as before", () => {
      (mockEvent.sender as any).id = 12345; // Regular tab ID
      const addTabSpy = spyOn(windowInstance, "addTab").mockReturnValue({ id: 999 } as any);
      windowInstance.openFile(mockEvent, "/files/abc/1234");
      expect(addTabSpy).toHaveBeenCalled();
    });
  });

  describe("A link that arrives while the window is still loading", () => {
    // The panel's load shows Home (webContentDidFinishLoad). A figma:// link
    // clicked as the app starts used to open its tab first — the panel, not
    // loaded yet, never heard of it, and Home then covered it.
    const panelLoadHandlers = () => {
      const wc = (windowInstance as any).window.webContents;
      const pick = (fn: any) =>
        fn.mock.calls.filter((c: any[]) => c[0] === "did-finish-load").map((c: any[]) => c[1]);
      return [...pick(wc.on), ...pick(wc.once)]; // on: registered at construction, runs first
    };

    test("waits for the panel and ends up in front of Home", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      windowInstance.openUrl("https://www.figma.com/design/abc123/My-file");
      expect(tabManager.getAll().size).toBe(0);

      for (const handler of panelLoadHandlers()) handler();

      expect(tabManager.getAll().size).toBe(1);
      const [tab] = tabManager.getAll().values();
      expect(tabManager.lastFocusedTab).toBe(tab.id);
    });

    test("opens at once after the panel has loaded", () => {
      for (const handler of panelLoadHandlers()) handler();
      const tabManager: any = (windowInstance as any).tabManager;

      windowInstance.openUrl("https://www.figma.com/design/abc123/My-file");

      expect(tabManager.getAll().size).toBe(1);
    });
  });

  describe("Bug 2: New File tab remained open after opening an existing file", () => {
    // State, not calls: closeNewFileTab runs on every openFile, so "it was
    // called" passes whether or not the New File tab actually went away.
    const openTitles = () =>
      [...(windowInstance as any).tabManager.getAll().values()].map((t: any) => t.title);

    test("opening a file from the New File tab closes the New File tab", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const newFile = tabManager.addTab("https://www.figma.com/design/new", NEW_FILE_TAB_TITLE);

      windowInstance.openFile(mockEvent, "/design/abc123/My-file");

      expect(tabManager.getAll().has(newFile.id)).toBe(false);
      expect(openTitles()).not.toContain(NEW_FILE_TAB_TITLE);
      expect(tabManager.getAll().size).toBe(1); // the opened file
    });

    test("opening an already open file from the New File tab switches to it and closes New File", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const file = tabManager.addTab("https://www.figma.com/design/abc123/My-file", "My file");
      const newFile = tabManager.addTab("https://www.figma.com/design/new", NEW_FILE_TAB_TITLE);

      windowInstance.openFile(mockEvent, "/design/abc123/My-file");

      expect(tabManager.getAll().has(newFile.id)).toBe(false);
      expect([...tabManager.getAll().keys()]).toEqual([file.id]); // no duplicate
      expect(tabManager.lastFocusedTab).toBe(file.id);
    });

    describe("with app.allowDuplicateFileTabs on (#66)", () => {
      beforeEach(() => {
        storage.settings.app.allowDuplicateFileTabs = true;
      });
      afterEach(() => {
        storage.settings.app.allowDuplicateFileTabs = false;
      });

      test("an already open file opens again in a second tab", () => {
        const tabManager: any = (windowInstance as any).tabManager;
        const file = tabManager.addTab("https://www.figma.com/design/abc123/My-file", "My file");

        windowInstance.openFile(mockEvent, "/design/abc123/My-file", "My file", "?node-id=2-0");

        const ids = [...tabManager.getAll().keys()];
        expect(ids).toHaveLength(2);
        expect(tabManager.lastFocusedTab).not.toBe(file.id);
      });

      test("Present twice still gives one prototype tab", () => {
        const tabManager: any = (windowInstance as any).tabManager;
        const proto = tabManager.addTab("https://www.figma.com/proto/abc123/My-file", "Proto");

        windowInstance.openFile(mockEvent, "/proto/abc123", "Proto", "?node-id=1-2");

        expect([...tabManager.getAll().keys()]).toEqual([proto.id]);
        expect(tabManager.lastFocusedTab).toBe(proto.id);
      });

      test("a file asking to open itself does not clone its own tab", () => {
        const tabManager: any = (windowInstance as any).tabManager;
        const file = tabManager.addTab("https://www.figma.com/design/abc123/My-file", "My file");
        const fromItself = { sender: { id: file.webContentsId }, reply: mock() } as any;

        windowInstance.openFile(fromItself, "/design/abc123/My-file");

        expect([...tabManager.getAll().keys()]).toEqual([file.id]);
      });
    });

    test("opening a file with no New File tab closes nothing", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const other = tabManager.addTab("https://www.figma.com/design/xyz/Other", "Other");

      windowInstance.openFile(mockEvent, "/design/abc123/My-file");

      expect(tabManager.getAll().has(other.id)).toBe(true);
      expect(tabManager.getAll().size).toBe(2);
    });

    test("createFile still closes the New File tab (existing behavior, explicit assertion)", () => {
      const closeTabSpy = spyOn(windowInstance, "closeTab");
      spyOn(windowInstance, "addTab").mockReturnValue({
        id: 999,
        loadUrl: mock(),
      } as any);

      const tabManager: any = (windowInstance as any).tabManager;
      spyOn(tabManager, "getByTitle").mockReturnValue({ id: 123 }); // ID of the New File tab

      windowInstance.createFile({ url: "/files/new" } as any);

      expect(closeTabSpy).toHaveBeenCalledWith(123); // Closes the new file tab
    });
  });

  describe("Account switch: deferred tab refresh applied on focus", () => {
    test("setTabFocus applies a deferred fuid update before showing the tab", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      spyOn(tabManager, "getById").mockReturnValue({ id: 42, setBounds: mock() });
      const applySpy = spyOn(tabManager, "applyPendingUserId");
      spyOn(windowInstance, "calcBoundsForTabView").mockReturnValue({
        x: 0,
        y: 0,
        width: 0,
        height: 0,
      });
      spyOn(windowInstance, "hideTabPreview").mockReturnValue(undefined);
      spyOn(windowInstance as any, "swapTo").mockReturnValue(undefined);

      windowInstance.setTabFocus(42);

      expect(applySpy).toHaveBeenCalledWith(42);
    });
  });

  describe("openUrl loads only figma.com in a tab", () => {
    // Ctrl+Alt+U opens whatever text is on the clipboard, and a tab runs the
    // desktop preload with contextIsolation off.
    for (const url of [
      "https://figma.com.evil.net/design/abc/A",
      "https://evil.net/design/abc/A",
      "https://www.figma.com.evil.net/files/recents",
    ]) {
      test(`${url} opens nothing`, () => {
        (windowInstance as any).panelLoaded = true;
        const tabManager: any = (windowInstance as any).tabManager;
        const before = tabManager.getAll().size;
        const mainLoad = spyOn(tabManager, "loadUrlInMainTab");

        windowInstance.openUrl(url);

        expect(tabManager.getAll().size).toBe(before);
        expect(mainLoad).not.toHaveBeenCalled();
      });
    }

    test("a figma.com file still opens", () => {
      (windowInstance as any).panelLoaded = true;
      const tabManager: any = (windowInstance as any).tabManager;
      const before = tabManager.getAll().size;
      spyOn(windowInstance, "setTabFocus").mockReturnValue(undefined);

      windowInstance.openUrl("https://www.figma.com/design/abc/A");

      expect(tabManager.getAll().size).toBe(before + 1);
    });
  });

  describe("A link to a frame in a file that is already open", () => {
    // Focusing the open tab used to be all a link did, so a node-id only took
    // effect while the file was closed.
    const FILE = "https://www.figma.com/design/abc/A";
    const LINK = `${FILE}?node-id=4-6&t=x`;
    let timers: (() => void)[];
    const runTimer = () => timers.shift()?.();

    const openFile = (at = `${FILE}?node-id=1-2`) => {
      const tabManager: any = (windowInstance as any).tabManager;
      const tab = tabManager.addTab(FILE, "File A");
      tab.view.webContents.getURL = () => at;
      tab.view.webContents.send = mock();
      tab.view.webContents.loadURL = mock();
      return tab;
    };

    beforeEach(() => {
      (windowInstance as any).panelLoaded = true;
      spyOn(windowInstance, "setTabFocus").mockReturnValue(undefined);
      timers = [];
      spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => {
        timers.push(fn);
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout);
    });

    afterEach(() => {
      (globalThis.setTimeout as any).mockRestore?.();
    });

    const sends = (tab: any) => (tab.view.webContents.send as any).mock.calls;

    test("applies the link's query to the open editor, without a reload", () => {
      const tab = openFile();

      windowInstance.openUrl(LINK);

      expect(windowInstance.setTabFocus).toHaveBeenCalledWith(tab.id);
      expect(sends(tab)).toEqual([["handleUrlParams", "?node-id=4-6&t=x", ""]]);
      tab.view.webContents.getURL = () => `${FILE}?node-id=4-6`;
      runTimer();
      expect(sends(tab)).toHaveLength(1);
      expect(tab.view.webContents.loadURL).not.toHaveBeenCalled();
    });

    test("routes the whole path when the query alone did not move it", () => {
      const tab = openFile();

      windowInstance.openUrl(LINK);
      runTimer();

      expect(sends(tab).at(-1)).toEqual(["handleUrl", "/design/abc/A", "?node-id=4-6&t=x", ""]);
    });

    test("never reloads the file, even when neither message moved it", () => {
      const tab = openFile();

      windowInstance.openUrl("figma://design/abc/A?node-id=4:6");
      runTimer();
      runTimer();

      expect(timers).toHaveLength(0);
      expect(tab.view.webContents.loadURL).not.toHaveBeenCalled();
    });

    test("a second link before the check does not send the tab back to the first", () => {
      const tab = openFile();

      windowInstance.openUrl(LINK);
      windowInstance.openUrl(`${FILE}?node-id=7-8`);
      // The page went to 7-8, as the second link asked.
      tab.view.webContents.getURL = () => `${FILE}?node-id=7-8`;
      runTimer();
      runTimer();

      expect(sends(tab).map((c: any[]) => c[0])).toEqual(["handleUrlParams", "handleUrlParams"]);
      expect(tab.view.webContents.loadURL).not.toHaveBeenCalled();
    });

    test("a layer selected right after the jump is left alone", () => {
      const tab = openFile();

      windowInstance.openUrl(LINK);
      // Figma went to 4-6, then the user clicked layer 9-9; the URL follows the selection.
      tab.view.webContents.getURL = () => `${FILE}?node-id=9-9`;
      runTimer();

      expect(sends(tab)).toHaveLength(1);
      expect(tab.view.webContents.loadURL).not.toHaveBeenCalled();
    });

    test("keeps Dev Mode when the link names no mode", () => {
      const tab = openFile(`${FILE}?node-id=1-2&m=dev`);

      windowInstance.openUrl(LINK);

      expect(sends(tab)[0]).toEqual(["handleUrlParams", "?node-id=4-6&t=x&m=dev", ""]);
    });

    test("a link without a node-id is only focused", () => {
      const tab = openFile();

      windowInstance.openUrl(FILE);

      expect(windowInstance.setTabFocus).toHaveBeenCalledWith(tab.id);
      expect(tab.view.webContents.send).not.toHaveBeenCalled();
      expect(timers).toHaveLength(0);
    });

    test("a discarded tab is revived at the link, in its mode", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const shell = tabManager.addDiscardedShell({ url: `${FILE}?m=dev`, title: "File A" });

      windowInstance.openUrl(LINK);

      expect(shell.url).toBe(`${LINK}&m=dev`);
      expect(windowInstance.setTabFocus).toHaveBeenCalledWith(shell.id);
    });

    test("a discarded tab is revived under its own account", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const shell = tabManager.addDiscardedShell({ url: `${FILE}?fuid=42`, title: "File A" });

      windowInstance.openUrl(LINK);

      expect(new URL(shell.url).searchParams.get("fuid")).toBe("42");
    });
  });

  describe("Saved session keeps the page and viewport Figma moved to (#72)", () => {
    test("getState saves the URL the page shows now, not the one it was opened with", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const tab = tabManager.addTab("https://www.figma.com/design/abc/A?m=auto", "File A");
      // Figma rewrites its own URL with history.replaceState as you move around.
      const moved = "https://www.figma.com/design/abc/A?node-id=4-6&p=f&viewport=641%2C553%2C1";
      tab.view.webContents.getURL = () => moved;

      expect(windowInstance.getState().tabs[0].url).toBe(moved);
    });

    test("a page that left the file (login, error page) keeps the file URL", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const tab = tabManager.addTab("https://www.figma.com/design/abc/A", "File A");
      tab.view.webContents.getURL = () => "chrome-error://chromewebdata/";

      expect(windowInstance.getState().tabs[0].url).toBe("https://www.figma.com/design/abc/A");
    });
  });

  describe("Bug 3: saveLastOpenedTabs persisted empty tabs after closeAll", () => {
    test("getState returns cached snapshot after cacheStateBeforeClose, even when live tabs map has been cleared", () => {
      const tabManager: any = (windowInstance as any).tabManager;

      // Seed live tabs the same way TabManager would
      tabManager.tabs.set(101, { title: "File A", url: "https://www.figma.com/design/abc/A" });
      tabManager.tabs.set(102, { title: "File B", url: "https://www.figma.com/design/def/B" });

      // Snapshot state before tabManager.closeAll() clears the map (mimics Window.close())
      (windowInstance as any).cacheStateBeforeClose();

      // Simulate closeAll wiping the live tabs map
      tabManager.tabs.clear();

      // getState must return the cached snapshot, not an empty list — otherwise
      // WindowManager.saveState() would persist windowsState[id].tabs:[] and the
      // next launch would start with a fresh session.
      const state = windowInstance.getState();
      expect(state.tabs.length).toBe(2);
      expect(state.tabs[0].url).toBe("https://www.figma.com/design/abc/A");
      expect(state.tabs[1].url).toBe("https://www.figma.com/design/def/B");
    });
  });

  describe("Tab groups (Phase 1: metadata + membership, no drag-and-drop)", () => {
    test("createTabGroupWithTab assigns the tab and broadcasts the new group", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const tab = tabManager.addTab("https://figma.com/file/abc", "File A");
      const send: any = windowInstance.win.webContents.send;
      send.mockClear();

      windowInstance.createTabGroupWithTab(tab.id, "  Design  ", "#4285f4");

      const groups = windowInstance.getTabGroups();
      expect(groups.length).toBe(1);
      expect(groups[0].label).toBe("Design"); // trimmed
      expect(groups[0].color).toBe("#4285f4");
      expect(groups[0].collapsed).toBe(false);
      expect(tab.groupId).toBe(groups[0].id);

      const setTabGroupCall = send.mock.calls.find((c: any[]) => c[0] === "setTabGroup");
      expect(setTabGroupCall?.[1]).toEqual({ id: tab.id, groupId: groups[0].id });
      expect(send.mock.calls.some((c: any[]) => c[0] === "tabGroupsChanged")).toBe(true);
    });

    test("createTabGroupWithTab ignores a blank label", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const tab = tabManager.addTab("https://figma.com/file/abc", "File A");

      windowInstance.createTabGroupWithTab(tab.id, "   ", "#4285f4");

      expect(windowInstance.getTabGroups().length).toBe(0);
      expect(tab.groupId).toBeUndefined();
    });

    test("addTabToGroup moves a tab into another group and prunes the one it left empty", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const tabA = tabManager.addTab("https://figma.com/file/a", "A");
      const tabB = tabManager.addTab("https://figma.com/file/b", "B");

      windowInstance.createTabGroupWithTab(tabA.id, "Group A", "#4285f4");
      const groupAId = windowInstance.getTabGroups()[0].id;
      windowInstance.createTabGroupWithTab(tabB.id, "Group B", "#ea4335");
      const groupBId = windowInstance.getTabGroups().find((g) => g.id !== groupAId)!.id;

      windowInstance.addTabToGroup(tabA.id, groupBId);

      expect(tabA.groupId).toBe(groupBId);
      const groups = windowInstance.getTabGroups();
      expect(groups.length).toBe(1);
      expect(groups[0].id).toBe(groupBId);
    });

    test("removeTabFromGroup clears membership and deletes a now-empty group", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const tab = tabManager.addTab("https://figma.com/file/a", "A");
      windowInstance.createTabGroupWithTab(tab.id, "Design", "#4285f4");

      windowInstance.removeTabFromGroup(tab.id);

      expect(tab.groupId).toBeUndefined();
      expect(windowInstance.getTabGroups().length).toBe(0);
    });

    test("removeTabFromGroup keeps the group while another tab is still a member", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const tabA = tabManager.addTab("https://figma.com/file/a", "A");
      const tabB = tabManager.addTab("https://figma.com/file/b", "B");
      windowInstance.createTabGroupWithTab(tabA.id, "Design", "#4285f4");
      const groupId = windowInstance.getTabGroups()[0].id;
      windowInstance.addTabToGroup(tabB.id, groupId);

      windowInstance.removeTabFromGroup(tabA.id);

      expect(tabA.groupId).toBeUndefined();
      expect(windowInstance.getTabGroups().length).toBe(1);
      expect(tabB.groupId).toBe(groupId);
    });

    test("setTabGroupCollapsed toggles the group's collapsed flag", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const tab = tabManager.addTab("https://figma.com/file/a", "A");
      windowInstance.createTabGroupWithTab(tab.id, "Design", "#4285f4");
      const groupId = windowInstance.getTabGroups()[0].id;

      windowInstance.setTabGroupCollapsed(groupId, true);
      expect(windowInstance.getTabGroups()[0].collapsed).toBe(true);

      windowInstance.setTabGroupCollapsed(groupId, false);
      expect(windowInstance.getTabGroups()[0].collapsed).toBe(false);
    });

    test("closing a group's last tab prunes the group", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const tab = tabManager.addTab("https://figma.com/file/a", "A");
      windowInstance.createTabGroupWithTab(tab.id, "Design", "#4285f4");

      windowInstance.closeTab(tab.id);

      expect(windowInstance.getTabGroups().length).toBe(0);
    });

    test("ungroup clears groupId on member tabs and deletes the group", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const tabA = tabManager.addTab("https://figma.com/file/a", "A");
      const tabB = tabManager.addTab("https://figma.com/file/b", "B");
      windowInstance.createTabGroupWithTab(tabA.id, "Group", "#4285f4");
      const groupId = windowInstance.getTabGroups()[0].id;
      windowInstance.addTabToGroup(tabB.id, groupId);

      windowInstance.ungroup(groupId);

      expect(windowInstance.getTabGroups().length).toBe(0);
      expect(tabA.groupId).toBeUndefined();
      expect(tabB.groupId).toBeUndefined();
    });

    test("closeTabGroup closes all member tabs and removes the group", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const tabA = tabManager.addTab("https://figma.com/file/a", "A");
      const tabB = tabManager.addTab("https://figma.com/file/b", "B");
      const tabC = tabManager.addTab("https://figma.com/file/c", "C");
      windowInstance.createTabGroupWithTab(tabA.id, "Group", "#4285f4");
      const groupId = windowInstance.getTabGroups()[0].id;
      windowInstance.addTabToGroup(tabB.id, groupId);

      windowInstance.closeTabGroup(groupId);

      expect(windowInstance.getTabGroups().length).toBe(0);
      expect(tabManager.getAll().has(tabA.id)).toBe(false);
      expect(tabManager.getAll().has(tabB.id)).toBe(false);
      expect(tabManager.getAll().has(tabC.id)).toBe(true);
    });

    test("closeTabGroup tells the panel about every closed tab", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const tabA = tabManager.addTab("https://figma.com/file/a", "A");
      const tabB = tabManager.addTab("https://figma.com/file/b", "B");
      windowInstance.createTabGroupWithTab(tabA.id, "Group", "#4285f4");
      const groupId = windowInstance.getTabGroups()[0].id;
      windowInstance.addTabToGroup(tabB.id, groupId);
      const tabWasClosed = spyOn(windowInstance, "tabWasClosed");

      windowInstance.closeTabGroup(groupId);

      expect(tabWasClosed.mock.calls.map(([id]) => id).sort()).toEqual([tabA.id, tabB.id].sort());
    });

    test("closeTabGroup hands each member to the caller's closer", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const tabA = tabManager.addTab("https://figma.com/file/a", "A");
      windowInstance.createTabGroupWithTab(tabA.id, "Group", "#4285f4");
      const groupId = windowInstance.getTabGroups()[0].id;
      const closeOne = mock();

      windowInstance.closeTabGroup(groupId, closeOne);

      expect(closeOne).toHaveBeenCalledWith(tabA.id);
    });

    test("moving a tab into a new group prunes the group it emptied", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const tab = tabManager.addTab("https://figma.com/file/a", "A");
      windowInstance.createTabGroupWithTab(tab.id, "First", "#4285f4");

      windowInstance.createTabGroupWithTab(tab.id, "Second", "#ea4335");

      expect(windowInstance.getTabGroups().map((g) => g.label)).toEqual(["Second"]);
    });

    test("newTabInGroup creates a new project tab in group and focuses it", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const tabA = tabManager.addTab("https://figma.com/file/a", "A");
      windowInstance.createTabGroupWithTab(tabA.id, "Group", "#4285f4");
      const groupId = windowInstance.getTabGroups()[0].id;

      const setTabFocusSpy = spyOn(windowInstance, "setTabFocus").mockReturnValue(undefined as any);
      windowInstance.newTabInGroup(groupId);

      const allTabs = [...tabManager.getAll().values()];
      const newTab = allTabs.find((t: any) => t.groupId === groupId && t.id !== tabA.id);
      expect(newTab).toBeDefined();
      expect(newTab?.title).toBe(NEW_FILE_TAB_TITLE);
      expect(setTabFocusSpy).toHaveBeenCalledWith(newTab?.id);
    });

    test("sortTabs syncs tab groupId and prunes empty groups", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const tabA = tabManager.addTab("https://figma.com/file/a", "A");
      const tabB = tabManager.addTab("https://figma.com/file/b", "B");
      windowInstance.createTabGroupWithTab(tabA.id, "Group", "#4285f4");
      const groupId = windowInstance.getTabGroups()[0].id;

      windowInstance.sortTabs([
        { id: tabA.id, groupId: undefined } as any,
        { id: tabB.id, groupId } as any,
      ]);

      expect(tabA.groupId).toBeUndefined();
      expect(tabB.groupId).toBe(groupId);
      expect(windowInstance.getTabGroups().length).toBe(1);

      windowInstance.sortTabs([
        { id: tabB.id, groupId: undefined } as any,
        { id: tabA.id, groupId: undefined } as any,
      ]);

      expect(tabB.groupId).toBeUndefined();
      expect(windowInstance.getTabGroups().length).toBe(0);
    });

    test("createTabGroupWithTab does not get deleted when sortTabs is called with existing group", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const tabA = tabManager.addTab("https://figma.com/file/a", "A");
      windowInstance.createTabGroupWithTab(tabA.id, "Group", "#4285f4");
      const groupId = windowInstance.getTabGroups()[0].id;

      windowInstance.sortTabs([{ id: tabA.id, groupId: tabA.groupId } as any]);

      expect(windowInstance.getTabGroups().length).toBe(1);
      expect(windowInstance.getTabGroups()[0].id).toBe(groupId);
    });

    test("openFile inherits groupId from New File tab opened in a group", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const tabA = tabManager.addTab("https://figma.com/file/a", "A");
      windowInstance.createTabGroupWithTab(tabA.id, "Group", "#4285f4");
      const groupId = windowInstance.getTabGroups()[0].id;

      windowInstance.newTabInGroup(groupId);
      const newFileTab = tabManager.getByTitle(NEW_FILE_TAB_TITLE);
      expect(newFileTab?.groupId).toBe(groupId);

      windowInstance.openFile(null as any, "/file/new-item");

      const openedTab =
        tabManager.getByTitle("new-item") ??
        [...tabManager.getAll().values()].find((t: any) => t.url.includes("/file/new-item"));
      expect(openedTab).toBeDefined();
      expect(openedTab?.groupId).toBe(groupId);
      expect(tabManager.getByTitle(NEW_FILE_TAB_TITLE)).toBeUndefined();
    });

    test("addTab restores a recently pruned group when reopening a closed tab", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const tabA = tabManager.addTab("https://figma.com/file/a", "A");
      windowInstance.createTabGroupWithTab(tabA.id, "Group", "#4285f4");
      const groupId = windowInstance.getTabGroups()[0].id;

      windowInstance.closeTab(tabA.id);
      expect(windowInstance.getTabGroups().length).toBe(0);

      const restored = windowInstance.addTab("https://figma.com/file/a", "A", groupId);
      expect(windowInstance.getTabGroups().length).toBe(1);
      expect(windowInstance.getTabGroups()[0].id).toBe(groupId);
      expect(restored?.groupId).toBe(groupId);
    });

    test("getState persists each tab's groupId alongside the group metadata", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const tab = tabManager.addTab("https://www.figma.com/design/abc/A", "File A");
      windowInstance.createTabGroupWithTab(tab.id, "Design", "#4285f4");

      const state = windowInstance.getState();

      expect(state.tabs[0].groupId).toBe(state.tabGroups[0].id);
      expect(state.tabGroups[0]).toEqual({
        id: state.tabGroups[0].id,
        label: "Design",
        color: "#4285f4",
        collapsed: false,
        order: 0,
      });
    });

    test("applyState pre-populates groups from persisted state, and restoreTabs restores groupId", () => {
      const originalSaveTabs = storage.settings.app.saveLastOpenedTabs;
      storage.settings.app.saveLastOpenedTabs = true;

      try {
        const persisted: any = {
          x: 0,
          y: 0,
          width: 800,
          height: 600,
          isMaximized: false,
          lastActiveTabPath: "",
          hasOpenedCommunityTab: false,
          userId: "",
          tabs: [],
          tabGroups: [{ id: "g1", label: "Design", color: "#4285f4", collapsed: false, order: 0 }],
        };

        const restored = new Window(persisted);

        // applyState() runs synchronously in the constructor.
        expect(restored.getTabGroups()).toEqual([
          { id: "g1", label: "Design", color: "#4285f4", collapsed: false, order: 0 },
        ]);

        const scheduled: Array<() => void> = [];
        const setTimeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
          fn: () => void,
        ) => {
          scheduled.push(fn);
          return 0 as unknown as ReturnType<typeof setTimeout>;
        }) as typeof setTimeout);
        const addTabSpy = spyOn(restored, "addTab").mockReturnValue({ id: 1 } as any);

        signIn(restored);

        restored.restoreTabs([
          { title: "File A", url: "https://www.figma.com/design/abc/A", groupId: "g1" },
        ]);
        while (scheduled.length) scheduled.shift()!();

        expect(addTabSpy).toHaveBeenCalledWith(
          "https://www.figma.com/design/abc/A",
          "File A",
          "g1",
        );

        setTimeoutSpy.mockRestore();
      } finally {
        storage.settings.app.saveLastOpenedTabs = originalSaveTabs;
      }
    });
  });

  describe("Lazy tab restore (app.lazyRestoreTabs)", () => {
    test("only the previously-active tab is restored live; the rest become discarded shells", () => {
      const originalSaveTabs = storage.settings.app.saveLastOpenedTabs;
      const originalLazy = storage.settings.app.lazyRestoreTabs;
      storage.settings.app.saveLastOpenedTabs = true;
      storage.settings.app.lazyRestoreTabs = true;

      try {
        const persisted: any = {
          x: 0,
          y: 0,
          width: 800,
          height: 600,
          isMaximized: false,
          lastActiveTabPath: "/design/abc/B",
          hasOpenedCommunityTab: false,
          userId: "",
          tabs: [],
          tabGroups: [],
        };

        const restored = new Window(persisted);

        const scheduled: Array<() => void> = [];
        const setTimeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
          fn: () => void,
        ) => {
          scheduled.push(fn);
          return 0 as unknown as ReturnType<typeof setTimeout>;
        }) as typeof setTimeout);
        const addTabSpy = spyOn(restored, "addTab");
        const setTabFocusSpy = spyOn(restored, "setTabFocus").mockReturnValue(undefined as any);

        signIn(restored);

        restored.restoreTabs([
          { title: "File A", url: "https://www.figma.com/design/abc/A" },
          { title: "File B", url: "https://www.figma.com/design/abc/B" },
          { title: "File C", url: "https://www.figma.com/design/abc/C" },
        ]);
        while (scheduled.length) scheduled.shift()!();

        // Only the tab matching lastActiveTabPath gets a real WebContentsView.
        expect(addTabSpy.mock.calls.length).toBe(1);
        expect(addTabSpy).toHaveBeenCalledWith(
          "https://www.figma.com/design/abc/B",
          "File B",
          undefined,
        );
        expect(setTabFocusSpy).toHaveBeenCalled();

        // The other two are present (title/url known) but never got a view.
        const tabManager: any = (restored as any).tabManager;
        const allTabs = [...tabManager.getAll().values()];
        const discardedTitles = allTabs
          .filter((t: any) => t.discarded)
          .map((t: any) => t.title)
          .sort();
        expect(discardedTitles).toEqual(["File A", "File C"]);

        setTimeoutSpy.mockRestore();
      } finally {
        storage.settings.app.saveLastOpenedTabs = originalSaveTabs;
        storage.settings.app.lazyRestoreTabs = originalLazy;
      }
    });

    test("restores the N most-recently-focused tabs live, not just the active one", () => {
      const originalSaveTabs = storage.settings.app.saveLastOpenedTabs;
      const originalLazy = storage.settings.app.lazyRestoreTabs;
      const originalEagerCount = storage.settings.app.lazyRestoreEagerCount;
      storage.settings.app.saveLastOpenedTabs = true;
      storage.settings.app.lazyRestoreTabs = true;
      storage.settings.app.lazyRestoreEagerCount = 2;

      try {
        const persisted: any = {
          x: 0,
          y: 0,
          width: 800,
          height: 600,
          isMaximized: false,
          lastActiveTabPath: "/design/abc/B",
          // Most-recent-first; B and C were focused more recently than A.
          recentTabPaths: ["/design/abc/B", "/design/abc/C", "/design/abc/A"],
          hasOpenedCommunityTab: false,
          userId: "",
          tabs: [],
          tabGroups: [],
        };

        const restored = new Window(persisted);

        const scheduled: Array<() => void> = [];
        const setTimeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
          fn: () => void,
        ) => {
          scheduled.push(fn);
          return 0 as unknown as ReturnType<typeof setTimeout>;
        }) as typeof setTimeout);
        const addTabSpy = spyOn(restored, "addTab");
        const setTabFocusSpy = spyOn(restored, "setTabFocus").mockReturnValue(undefined as any);

        signIn(restored);

        restored.restoreTabs([
          { title: "File A", url: "https://www.figma.com/design/abc/A" },
          { title: "File B", url: "https://www.figma.com/design/abc/B" },
          { title: "File C", url: "https://www.figma.com/design/abc/C" },
        ]);
        while (scheduled.length) scheduled.shift()!();

        // Top 2 of recentTabPaths (B, C) restore live — A doesn't, even
        // though it's a saved tab, because it's third in recency and the
        // budget is 2.
        expect(addTabSpy.mock.calls.length).toBe(2);
        const restoredTitles = addTabSpy.mock.calls.map((call: any[]) => call[1]).sort();
        expect(restoredTitles).toEqual(["File B", "File C"]);
        expect(setTabFocusSpy).toHaveBeenCalled();

        const tabManager: any = (restored as any).tabManager;
        const allTabs = [...tabManager.getAll().values()];
        const discardedTitles = allTabs.filter((t: any) => t.discarded).map((t: any) => t.title);
        expect(discardedTitles).toEqual(["File A"]);

        setTimeoutSpy.mockRestore();
      } finally {
        storage.settings.app.saveLastOpenedTabs = originalSaveTabs;
        storage.settings.app.lazyRestoreTabs = originalLazy;
        storage.settings.app.lazyRestoreEagerCount = originalEagerCount;
      }
    });
  });

  describe("New Group popover (TabGroupPromptView)", () => {
    test("promptNewTabGroup only asks the panel for an anchor when the tab is known", () => {
      const send: any = windowInstance.win.webContents.send;
      send.mockClear();

      windowInstance.promptNewTabGroup(99999);
      expect(send).not.toHaveBeenCalledWith("promptNewTabGroup", 99999);

      const tabManager: any = (windowInstance as any).tabManager;
      const tab = tabManager.addTab("https://figma.com/file/abc", "File A");
      windowInstance.promptNewTabGroup(tab.id);
      expect(send).toHaveBeenCalledWith("promptNewTabGroup", tab.id);
    });

    test("showTabGroupPrompt ignores an unknown tab and never creates a view", () => {
      windowInstance.showTabGroupPrompt(99999, { left: 10, width: 40 });
      expect((windowInstance as any).tabGroupPrompt).toBeNull();
    });

    test("showTabGroupPrompt anchors the popover under the tab, just below the panel", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const tab = tabManager.addTab("https://figma.com/file/abc", "File A");
      const showSpy = spyOn(TabGroupPromptView.prototype, "show");

      windowInstance.showTabGroupPrompt(tab.id, { left: 120, width: 60 });

      expect(showSpy.mock.calls.length).toBe(1);
      const [bounds, payload] = showSpy.mock.calls[0] as [any, Types.TabGroupPromptPayload];
      expect(payload.tabId).toBe(tab.id);
      // storage.settings.app.panelHeight is mocked to 40 above.
      expect(bounds.y).toBe(40);

      showSpy.mockRestore();
    });

    test("hideTabGroupPrompt hides an open popover", () => {
      const tabManager: any = (windowInstance as any).tabManager;
      const tab = tabManager.addTab("https://figma.com/file/abc", "File A");
      windowInstance.showTabGroupPrompt(tab.id, { left: 0, width: 40 });

      const hideSpy = spyOn(TabGroupPromptView.prototype, "hide");
      windowInstance.hideTabGroupPrompt();

      expect(hideSpy.mock.calls.length).toBe(1);
      hideSpy.mockRestore();
    });
  });

  describe("Editing an existing group (rename / recolor)", () => {
    function seedGroup(label = "Design", color = "#4285f4") {
      const tabManager: any = (windowInstance as any).tabManager;
      const tab = tabManager.addTab("https://figma.com/file/abc", "File A");
      windowInstance.createTabGroupWithTab(tab.id, label, color);
      return { tab, group: windowInstance.getTabGroups()[0] };
    }

    test("promptEditTabGroup only asks the panel for an anchor for a known group", () => {
      const send: any = windowInstance.win.webContents.send;
      send.mockClear();

      windowInstance.promptEditTabGroup("no-such-group");
      expect(send).not.toHaveBeenCalledWith("promptEditTabGroup", "no-such-group");

      const { group } = seedGroup();
      windowInstance.promptEditTabGroup(group.id);
      expect(send).toHaveBeenCalledWith("promptEditTabGroup", group.id);
    });

    test("showTabGroupEditPrompt pre-fills the popover with the group's current values", () => {
      const { group } = seedGroup("Design", "#4285f4");
      const showSpy = spyOn(TabGroupPromptView.prototype, "show");

      windowInstance.showTabGroupEditPrompt(group.id, { left: 120, width: 60 });

      expect(showSpy.mock.calls.length).toBe(1);
      const [, payload] = showSpy.mock.calls[0] as [any, Types.TabGroupPromptPayload];
      expect(payload.mode).toBe("edit");
      expect(payload.groupId).toBe(group.id);
      expect(payload.label).toBe("Design");
      expect(payload.color).toBe("#4285f4");

      showSpy.mockRestore();
    });

    test("showTabGroupEditPrompt ignores an unknown group and never creates a view", () => {
      windowInstance.showTabGroupEditPrompt("no-such-group", { left: 10, width: 40 });
      expect((windowInstance as any).tabGroupPrompt).toBeNull();
    });

    test("updateTabGroup renames, recolors and broadcasts", () => {
      const { group } = seedGroup("Design", "#4285f4");
      const send: any = windowInstance.win.webContents.send;
      send.mockClear();

      windowInstance.updateTabGroup(group.id, "  Research  ", "#34a853");

      const updated = windowInstance.getTabGroups()[0];
      expect(updated.label).toBe("Research"); // trimmed
      expect(updated.color).toBe("#34a853");
      expect(send.mock.calls.some((c: any[]) => c[0] === "tabGroupsChanged")).toBe(true);
    });

    test("updateTabGroup ignores a blank label and an unknown group", () => {
      const { group } = seedGroup("Design", "#4285f4");

      windowInstance.updateTabGroup(group.id, "   ", "#34a853");
      windowInstance.updateTabGroup("no-such-group", "Whatever", "#34a853");

      const unchanged = windowInstance.getTabGroups()[0];
      expect(unchanged.label).toBe("Design");
      expect(unchanged.color).toBe("#4285f4");
    });

    test("updateTabGroup does not broadcast when nothing actually changed", () => {
      const { group } = seedGroup("Design", "#4285f4");
      const send: any = windowInstance.win.webContents.send;
      send.mockClear();

      windowInstance.updateTabGroup(group.id, "Design", "#4285f4");

      expect(send.mock.calls.some((c: any[]) => c[0] === "tabGroupsChanged")).toBe(false);
    });
  });

  describe("Pruned-group memory is bounded", () => {
    test("only the most recent 20 pruned groups are kept for reopen", () => {
      const tabManager: any = (windowInstance as any).tabManager;

      // Create and immediately empty 25 groups; each prune remembers one.
      for (let i = 0; i < 25; i++) {
        const tab = tabManager.addTab(`https://figma.com/file/${i}`, `File ${i}`);
        windowInstance.createTabGroupWithTab(tab.id, `Group ${i}`, "#4285f4");
        windowInstance.removeTabFromGroup(tab.id);
      }

      const remembered: Map<string, Types.TabGroup> = (windowInstance as any).recentlyPrunedGroups;
      expect(remembered.size).toBe(20);
      // The survivors are the last 20 pruned, i.e. groups 5..24.
      const labels = [...remembered.values()].map((g) => g.label);
      expect(labels).toContain("Group 24");
      expect(labels).not.toContain("Group 4");
    });
  });
});

/**
 * Characterization tests for the warm-tab state machine (TTL / bootstrap /
 * promotion). Written BEFORE extracting WarmTabManager so the extraction is
 * verified behaviorally.
 *
 * Seams are deliberately behavior-level and stable across the extraction:
 *   - `setTimeout` is spied to capture/flush the scheduler (the warm scheduler
 *     calls `setTimeout(fn, delay)` whether it lives on Window or WarmTabManager).
 *   - `Tab.prototype.loadUrl` is spied to capture the warm Tab instance created
 *     by initWarmTab (still `new Tab(...); tab.loadUrl(...)` after extraction).
 * Assertions are on public methods + injected collaborators (tabManager,
 * window.webContents.send), never on private warm-tab fields.
 */
describe("Warm tab lifecycle", () => {
  let w: Window;
  let scheduled: Array<{ fn: () => void; delay: number }>;
  let setTimeoutSpy: any;
  let loadUrlSpy: any;
  let totalmemSpy: any;
  let lastWarmTab: any;

  /** Find the args of the most recent send(channel, ...) call, or undefined. */
  function lastSend(send: any, channel: string): any[] | undefined {
    const calls = send.mock.calls.filter((c: any[]) => c[0] === channel);
    return calls.length ? calls[calls.length - 1] : undefined;
  }

  beforeEach(() => {
    totalmemSpy = spyOn(os, "totalmem").mockReturnValue(16 * 1024 ** 3);
    scheduled = [];
    setTimeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: () => void,
      delay: number,
    ) => {
      scheduled.push({ fn, delay });
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);

    lastWarmTab = undefined;
    loadUrlSpy = spyOn(Tab.prototype, "loadUrl").mockImplementation(function (this: any) {
      lastWarmTab = this;
    });

    w = new Window({} as any);
  });

  afterEach(() => {
    totalmemSpy.mockRestore();
    setTimeoutSpy.mockRestore();
    loadUrlSpy.mockRestore();
  });

  /** Fire every currently-scheduled timer callback once (nested schedules queue). */
  function flushTimers() {
    const snapshot = scheduled.slice();
    scheduled.length = 0;
    for (const t of snapshot) t.fn();
  }

  test("first setUserId schedules a warm tab (2000ms)", () => {
    w.setUserId("user-1");
    expect(scheduled.some((t) => t.delay === 2000)).toBe(true);
  });

  test("skips scheduling a warm tab on low-memory systems (<= 9 GiB)", () => {
    totalmemSpy.mockReturnValue(8 * 1024 ** 3);
    w.setUserId("user-1");
    expect(scheduled.some((t) => t.delay === 2000)).toBe(false);
  });

  test("does not double-schedule while one is already pending", () => {
    w.setUserId("user-1");
    const countAfterFirst = scheduled.length;
    // A re-entrant setUserId (e.g. the warm tab's own setUser cascade) must not
    // queue a second warm tab while one is scheduled.
    w.setUserId("user-1");
    expect(scheduled.length).toBe(countAfterFirst);
  });

  test("newProject promotes the warm tab instead of creating one", () => {
    w.setUserId("user-1");
    flushTimers(); // initWarmTab → warm tab created (captured in lastWarmTab)
    expect(lastWarmTab).toBeDefined();

    const tabManager: any = (w as any).tabManager;
    const promoteSpy = spyOn(tabManager, "promoteWarmTab");
    const addTabSpy = spyOn(w, "addTab");
    spyOn(w, "setTabFocus").mockReturnValue(undefined as any);
    const send: any = w.win.webContents.send;

    w.newProject();

    expect(promoteSpy.mock.calls.length).toBe(1);
    expect(addTabSpy).not.toHaveBeenCalled();
    expect(lastSend(send, "didTabAdd")?.[1]?.loading).toBe(true);
    // Next warm tab warmed for next time
    expect(scheduled.some((t) => t.delay === 100)).toBe(true);
  });

  test("promotion clears the skeleton flag once the warm tab has bootstrapped", () => {
    w.setUserId("user-1");
    flushTimers();
    // event.sender.id is always the real webContents id — the warm tab's
    // logical `.id` (from the counter, see Tab.ts) is a different number.
    const warmWebContentsId = lastWarmTab.webContentsId;

    // Warm tab signals readiness via setLoading(false) from its own webContents.
    w.setLoading({ sender: { id: warmWebContentsId } } as any, { loading: false } as any);

    const tabManager: any = (w as any).tabManager;
    spyOn(tabManager, "promoteWarmTab");
    spyOn(w, "setTabFocus").mockReturnValue(undefined as any);
    const send: any = w.win.webContents.send;

    w.newProject();

    expect(lastSend(send, "didTabAdd")?.[1]?.loading).toBe(false);
  });

  test("setLoading from the warm tab is swallowed (not forwarded to the panel)", () => {
    w.setUserId("user-1");
    flushTimers();
    const warmWebContentsId = lastWarmTab.webContentsId;
    const send: any = w.win.webContents.send;
    send.mockClear?.();

    w.setLoading({ sender: { id: warmWebContentsId } } as any, { loading: true } as any);

    const forwarded = send.mock.calls.some(
      (c: any[]) => c[0] === "setLoading" && c[1] === warmWebContentsId,
    );
    expect(forwarded).toBe(false);
  });

  test("newProject falls back to addTab when no warm tab is ready", () => {
    w.setUserId("user-1"); // scheduled but NOT flushed → no warm tab yet
    const tabManager: any = (w as any).tabManager;
    const promoteSpy = spyOn(tabManager, "promoteWarmTab");
    const addTabSpy = spyOn(w, "addTab").mockReturnValue({ id: 1 } as any);

    w.newProject();

    expect(addTabSpy).toHaveBeenCalled();
    expect(promoteSpy).not.toHaveBeenCalled();
  });

  test("newProject is a no-op when a New File tab is already open", () => {
    w.setUserId("user-1");
    flushTimers();
    const tabManager: any = (w as any).tabManager;
    tabManager.hasOpenedNewFileTab = true;
    const promoteSpy = spyOn(tabManager, "promoteWarmTab");
    const addTabSpy = spyOn(w, "addTab");

    w.newProject();

    expect(promoteSpy).not.toHaveBeenCalled();
    expect(addTabSpy).not.toHaveBeenCalled();
  });

  test("switching user tears down the stale warm tab and reschedules", () => {
    w.setUserId("user-1");
    flushTimers(); // warm tab for user-1 created
    const staleWarm = lastWarmTab;
    const destroySpy = spyOn(staleWarm.view.webContents, "destroy");

    w.setUserId("user-2");

    // Stale warm tab destroyed and a fresh schedule queued for the new user.
    expect(destroySpy).toHaveBeenCalled();
    expect(scheduled.some((t) => t.delay === 2000)).toBe(true);
  });

  test("switching user re-navigates open project tabs with the new fuid", () => {
    w.setUserId("user-1"); // first boot — no previous id yet

    const tabManager: any = (w as any).tabManager;
    const reapplySpy = spyOn(tabManager, "reapplyUserId");

    w.setUserId("user-2", 77);

    expect(reapplySpy).toHaveBeenCalledWith("user-2", 77);
  });

  test("a tab opened before any user is known carries no fuid=undefined", () => {
    const tabManager: any = (w as any).tabManager;
    const addSpy = spyOn(tabManager, "addTab");

    w.addTab("https://www.figma.com/design/abc123/My-file", "My file");
    expect(addSpy.mock.calls[0][0]).toBe("https://www.figma.com/design/abc123/My-file");

    w.setUserId("user-1");
    w.addTab("https://www.figma.com/design/abc123/My-file", "My file");
    expect(addSpy.mock.calls[1][0]).toBe("https://www.figma.com/design/abc123/My-file?fuid=user-1");
  });

  test("an empty user id never re-navigates project tabs", () => {
    w.setUserId("user-1");

    const tabManager: any = (w as any).tabManager;
    const reapplySpy = spyOn(tabManager, "reapplyUserId");

    w.setUserId("");

    expect(reapplySpy).not.toHaveBeenCalled();
  });

  test("first setUserId does not re-navigate project tabs", () => {
    const tabManager: any = (w as any).tabManager;
    const reapplySpy = spyOn(tabManager, "reapplyUserId");

    w.setUserId("user-1");

    expect(reapplySpy).not.toHaveBeenCalled();
  });

  test("re-entrant setUserId with the same id does not re-navigate project tabs", () => {
    w.setUserId("user-1");

    const tabManager: any = (w as any).tabManager;
    const reapplySpy = spyOn(tabManager, "reapplyUserId");

    w.setUserId("user-1");

    expect(reapplySpy).not.toHaveBeenCalled();
  });
});

describe("lazy restore boundaries and duplicate tabs", () => {
  let previous: any;
  beforeEach(() => {
    previous = { ...storage.settings.app };
    storage.settings.app.lazyRestoreTabs = true;
    storage.settings.app.lazyRestoreEagerCount = 2;
  });
  afterEach(() => {
    Object.assign(storage.settings.app, previous);
  });
  function restore(state: any, tabs: Types.SavedTab[]) {
    const w = new Window({ lastActiveTabPath: "", ...state } as any);
    const scheduled: (() => void)[] = [];
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => {
      scheduled.push(fn);
      return 0;
    }) as any);
    try {
      signIn(w);
      w.restoreTabs(tabs);
      while (scheduled.length) scheduled.shift()!();
    } finally {
      timer.mockRestore();
    }
    return w;
  }
  const tabs = ["a", "b", "c"].map((key) => ({
    title: key,
    url: `https://www.figma.com/design/${key}`,
  }));
  test("active tab counts toward the eager limit even when recency is stale", () => {
    const w = restore(
      { lastActiveTabPath: "/design/c", recentTabPaths: ["/design/a", "/design/b"] },
      tabs,
    );
    expect(
      [...w.tabs.values()].filter((tab) => tab instanceof Tab).map((tab) => tab.title),
    ).toEqual(["a", "c"]);
    expect(w.tabs.get(w.getLatestFocusedTabId())?.title).toBe("c");
  });
  test("exact paths do not confuse one file key with a prefix of another", () => {
    storage.settings.app.lazyRestoreEagerCount = 1;
    const w = restore({ lastActiveTabPath: "/design/abc" }, [
      { title: "prefix", url: "https://www.figma.com/design/a" },
      { title: "exact", url: "https://www.figma.com/design/abc" },
    ]);
    expect(w.tabs.get(w.getLatestFocusedTabId())?.title).toBe("exact");
    expect([...w.tabs.values()].filter((tab) => tab instanceof Tab)).toHaveLength(1);
  });
  test("saved indices identify duplicate file tabs and retain recency across restarts", () => {
    storage.settings.app.lazyRestoreEagerCount = 1;
    const duplicates = [
      { title: "page1", url: "https://www.figma.com/design/a?page-id=1" },
      { title: "page2", url: "https://www.figma.com/design/a?page-id=2" },
      tabs[2],
    ];
    const w = restore({ lastActiveTabIndex: 1, recentTabIndices: [1, 2, 0] }, duplicates);
    expect(w.tabs.get(w.getLatestFocusedTabId())?.title).toBe("page2");
    const saved = w.getState();
    expect(saved.lastActiveTabIndex).toBe(1);
    expect(saved.recentTabIndices).toEqual([1, 2, 0]);
    const next = restore(saved, saved.tabs);
    expect(next.tabs.get(next.getLatestFocusedTabId())?.title).toBe("page2");
    expect(next.getState().recentTabIndices).toEqual([1, 2, 0]);
  });
  // Issue #90: an MCP call that names a lazily restored file loads its tab
  // where it is. The user's tab stays in front and the strip order is kept.
  test("loadTabInBackground loads an unloaded tab without bringing it to the front", () => {
    storage.settings.app.lazyRestoreEagerCount = 1;
    const w = restore({ lastActiveTabPath: "/design/c" }, tabs);
    const inFront = w.getLatestFocusedTabId();
    const shell = [...w.tabs.values()].find((tab) => tab.title === "a")!;
    expect(shell instanceof Tab).toBe(false);

    const loaded = w.loadTabInBackground(shell.id);

    expect(loaded instanceof Tab).toBe(true);
    expect(loaded!.id).toBe(shell.id);
    expect(w.tabs.get(shell.id)).toBe(loaded!);
    expect(w.getLatestFocusedTabId()).toBe(inFront);
    expect([...w.tabs.values()].map((tab) => tab.title)).toEqual(["a", "b", "c"]);
    // Hidden, not shown: only swapTo may show a view.
    expect((loaded!.view.setVisible as any).mock.calls.every((c: any[]) => c[0] === false)).toBe(
      true,
    );
    // Asking again returns the same live tab instead of loading it twice.
    expect(w.loadTabInBackground(shell.id)).toBe(loaded!);
    expect(w.loadTabInBackground(987654)).toBeUndefined();
  });
  test("unloaded tabs keep their title, group and saved order", () => {
    storage.settings.app.lazyRestoreEagerCount = 1;
    const grouped = [
      { title: "a", url: "https://www.figma.com/design/a", groupId: "g1" },
      { title: "b", url: "https://www.figma.com/design/b" },
      { title: "c", url: "https://www.figma.com/design/c", groupId: "g1" },
    ];
    const w = restore({ lastActiveTabIndex: 1 }, grouped);
    const restored = [...w.tabs.values()];
    expect(restored.map((tab) => tab.title)).toEqual(["a", "b", "c"]);
    expect(restored.map((tab) => tab.groupId)).toEqual(["g1", undefined, "g1"]);
    expect(restored.map((tab) => tab instanceof Tab)).toEqual([false, true, false]);

    const added = (w.win.webContents.send as any).mock.calls
      .filter(([channel]: [string]) => channel === "didTabAdd")
      .map(([, info]: [string, any]) => info);
    const shells = added.filter((info: any) => info.discarded);
    expect(shells.map((info: any) => [info.id, info.title, info.groupId])).toEqual([
      [restored[0].id, "a", "g1"],
      [restored[2].id, "c", "g1"],
    ]);
  });
  test("an unloaded tab loads on first focus, in place", () => {
    storage.settings.app.lazyRestoreEagerCount = 1;
    const w = restore({ lastActiveTabIndex: 0 }, [
      tabs[0],
      { title: "b", url: "https://www.figma.com/design/b", groupId: "g1" },
      tabs[2],
    ]);
    const order = [...w.tabs.keys()];
    const shellId = order[1];
    expect(w.tabs.get(shellId)).not.toBeInstanceOf(Tab);
    const send = w.win.webContents.send as any;
    const addChildView = w.win.contentView.addChildView as any;
    send.mockClear();
    addChildView.mockClear();

    w.setTabFocus(shellId);

    const live = w.tabs.get(shellId) as Tab;
    expect(live).toBeInstanceOf(Tab);
    expect(live.title).toBe("b");
    expect(live.groupId).toBe("g1");
    expect(live.view.webContents.loadURL).toHaveBeenCalledWith("https://www.figma.com/design/b");
    expect(addChildView).toHaveBeenCalledWith(live.view);
    expect(send).toHaveBeenCalledWith("setTabDiscarded", shellId, false);
    expect(send).toHaveBeenCalledWith("focusTab", shellId);
    expect(w.getLatestFocusedTabId()).toBe(shellId);
    expect([...w.tabs.keys()]).toEqual(order);

    // Events from the new webContents reach the same strip entry.
    w.setTabTitle({ sender: { id: live.webContentsId } } as any, "renamed");
    expect(send).toHaveBeenCalledWith("setTitle", { id: shellId, title: "renamed" });

    // Focusing it again reuses the loaded view.
    w.setTabFocus(order[0]);
    w.setTabFocus(shellId);
    expect(w.tabs.get(shellId)).toBe(live);
  });
  test("empty sessions create no views", () => {
    expect(restore({}, []).tabs.size).toBe(0);
  });
  test("saved Home focus does not force a file to the front", () => {
    const w = restore({ lastActiveTabIndex: -1, recentTabIndices: [1] }, tabs);
    expect(w.tabs.has(w.getLatestFocusedTabId())).toBe(false);
    expect(
      [...w.tabs.values()].filter((tab) => tab instanceof Tab).map((tab) => tab.title),
    ).toEqual(["b"]);
  });
});

describe("restore before figma.com accepts the session", () => {
  let previous: any;
  let scheduled: (() => void)[];
  let timer: { mockRestore(): void };
  beforeEach(() => {
    previous = { ...storage.settings.app };
    storage.settings.app.lazyRestoreTabs = false;
    scheduled = [];
    timer = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => {
      scheduled.push(fn);
      return 0;
    }) as any);
  });
  afterEach(() => {
    timer.mockRestore();
    Object.assign(storage.settings.app, previous);
  });
  const run = () => {
    while (scheduled.length) scheduled.shift()!();
  };
  const saved = ["a", "b", "c"].map((key) => ({
    title: key,
    url: `https://www.figma.com/design/${key}`,
  }));
  const live = (w: Window) =>
    [...w.tabs.values()].filter((tab) => tab instanceof Tab).map((tab) => tab.title);

  test("signed out: every saved tab waits unloaded, sign-in loads them and Home stays in front", () => {
    const w = new Window({ lastActiveTabPath: "/design/b" } as any);
    homeLandsOn(w, "https://www.figma.com/login");
    w.restoreTabs(saved);
    run();
    expect([...w.tabs.values()].map((tab) => tab.title)).toEqual(["a", "b", "c"]);
    expect(live(w)).toEqual([]);

    homeLandsOn(w, "https://www.figma.com/files/recents?fuid=1");
    run();
    expect(live(w)).toEqual(["a", "b", "c"]);
    expect(w.getLatestFocusedTabId()).toBe((w as any).tabManager.mainTab.id);
  });

  test("no answer yet: tabs wait, a signed-in answer loads them and brings back the last one", () => {
    const w = new Window({ lastActiveTabPath: "/design/b" } as any);
    w.restoreTabs(saved);
    scheduled.shift()!(); // the 100 ms restore delay only
    expect(live(w)).toEqual([]);
    signIn(w);
    run();
    expect(live(w)).toEqual(["a", "b", "c"]);
    expect(w.tabs.get(w.getLatestFocusedTabId())?.title).toBe("b");
  });

  test("no answer at all: the timeout restores as before", () => {
    const w = new Window({ lastActiveTabPath: "/design/c" } as any);
    w.restoreTabs(saved);
    run();
    expect(live(w)).toEqual(["a", "b", "c"]);
    expect(w.tabs.get(w.getLatestFocusedTabId())?.title).toBe("c");
  });

  test("a file tab opened while signed out is loaded again once the session starts", () => {
    const w = new Window({} as any);
    homeLandsOn(w, "https://www.figma.com/login");
    const tab = w.addTab("https://www.figma.com/design/a/x")!;
    const load = spyOn(tab, "loadUrl");
    w.onSessionStarted();
    // Not in front: it reloads when next focused, not now.
    expect(load).not.toHaveBeenCalled();
    w.setTabFocus(tab.id);
    expect(load.mock.calls.length).toBe(1);
    expect(load.mock.calls[0][0]).toContain("/design/a/x");
  });

  test("an add-account sign-in leaves tabs that loaded with a session alone", () => {
    const w = new Window({} as any);
    signIn(w);
    const tab = w.addTab("https://www.figma.com/design/a/x")!;
    w.onSessionStarted();
    expect(tab.pendingSessionReload).toBe(false);
  });
});

describe("Issue #103: Window destroyed-state guards and closed teardown", () => {
  test("allWebContentsIds returns [] when BrowserWindow is destroyed and skips destroyed child views", () => {
    const w = new Window({} as any);
    const tab = w.addTab("https://www.figma.com/design/abc/A")!;

    // Initially includes panel, settings, changelog, mainTab, and the file tab
    expect(w.allWebContentsIds).toContain(tab.webContentsId);

    // Individually destroyed tab webContents is omitted without throwing
    tab.view.webContents.isDestroyed = () => true;
    Object.defineProperty(tab.view.webContents, "id", {
      get() {
        throw new TypeError("Object has been destroyed");
      },
    });
    expect(w.allWebContentsIds).not.toContain(tab.webContentsId);

    // Destroyed BrowserWindow returns [] without touching win.webContents
    const bw = (w as any).window;
    bw.isDestroyed = () => true;
    Object.defineProperty(bw, "webContents", {
      get() {
        throw new TypeError("Object has been destroyed");
      },
    });
    expect(w.allWebContentsIds).toEqual([]);
    // Cached id remains readable for getState() even after BrowserWindow destruction
    expect(w.id).toBe(1);
    expect(w.getState().windowId).toBe(1);
  });

  test("BrowserWindow closed event tears down child views and cancels pending warm tab timer", () => {
    const timers: Array<{ fn: () => void; cleared: boolean }> = [];
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const setSpy = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => {
      const entry = { fn, cleared: false };
      timers.push(entry);
      return entry as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    const clearSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((handle: any) => {
      if (handle && typeof handle === "object") handle.cleared = true;
    }) as typeof clearTimeout);

    try {
      const w = new Window({} as any);
      const settingsDestroy = spyOn((w as any).settingsView, "destroy");
      w.setUserId("user-1"); // schedules a warm tab timer
      const tab = w.addTab("https://www.figma.com/design/abc/A")!;

      const bwOnCalls = ((w as any).window.on as ReturnType<typeof mock>).mock.calls;
      const closedHandler = bwOnCalls.find((c: any[]) => c[0] === "closed")?.[1];
      expect(typeof closedHandler).toBe("function");

      // Simulate WM-driven BrowserWindow destruction (skips Window.close())
      closedHandler();

      expect(settingsDestroy).toHaveBeenCalledTimes(1);
      expect(tab.view.webContents.destroy).toHaveBeenCalledTimes(1);
      expect((w as any).tabManager.mainTab.view.webContents.destroy).toHaveBeenCalledTimes(1);

      // Firing any remaining timers must not recreate a warm tab after teardown
      const warmInit = spyOn((w as any).warmTabs, "initWarmTab");
      for (const t of timers) {
        if (!t.cleared) t.fn();
      }
      expect(warmInit).not.toHaveBeenCalled();

      // Calling teardown a second time is a no-op
      w.teardown();
      expect(settingsDestroy).toHaveBeenCalledTimes(1);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });
});
