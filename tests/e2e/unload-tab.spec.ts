import { expect, test, type Page } from "@playwright/test";
import { expectShown, findPanelPage, openSettings, openTab, stripTabs } from "./helpers/app";
import { type AppHandle, closeApp, launchApp } from "./helpers/launch";

const KEYS = ["AAA111aaa", "BBB222bbb", "CCC333ccc"];
const fileUrl = (key: string) => `https://www.figma.com/design/${key}/unload-test`;

/** Three files open, the last one in front. */
async function start(app: Record<string, unknown> = {}) {
  const handle = await launchApp({ settings: { app } });
  const panel = await findPanelPage(handle.app);
  // A native menu can't be clicked under xvfb: keep the one the app pops up.
  await handle.app.evaluate(({ Menu }) => {
    Menu.prototype.popup = function (this: Electron.Menu) {
      (globalThis as any).__menu = this;
    };
  });
  for (const key of KEYS) {
    await openTab(handle.app, fileUrl(key));
    await expectShown(handle, key);
  }
  return { handle, panel, ids: (await stripTabs(panel)).map((t) => t.id) };
}

/** Right-click the tab in the strip and return whether "Unload Tab" is offered. */
async function openMenu(handle: AppHandle, panel: Page, id: number): Promise<boolean> {
  await handle.app.evaluate(() => {
    (globalThis as any).__menu = null;
  });
  await panel.locator(`[data-tab-id="${id}"] [data-drag-handle]`).click({ button: "right" });
  await expect.poll(() => handle.app.evaluate(() => !!(globalThis as any).__menu)).toBe(true);
  return handle.app.evaluate(
    () => (globalThis as any).__menu.getMenuItemById("unloadTab").enabled as boolean,
  );
}

async function unload(handle: AppHandle, panel: Page, id: number) {
  expect(await openMenu(handle, panel, id)).toBe(true);
  await handle.app.evaluate(({ BrowserWindow }) => {
    const item = (globalThis as any).__menu.getMenuItemById("unloadTab");
    item.click(undefined, BrowserWindow.getAllWindows()[0]);
  });
}

/** Files that have a page (and so a renderer) right now. */
const liveFiles = (handle: AppHandle) =>
  handle.app.evaluate(
    ({ webContents }, keys) =>
      keys.filter((key) =>
        webContents.getAllWebContents().some((wc) => wc.getURL().includes(`/design/${key}`)),
      ),
    KEYS,
  );

const drawnUnloaded = (panel: Page) =>
  panel.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("#panel [data-tab-id]")]
      .filter((el) => el.querySelector(".tab-discarded"))
      .map((el) => Number(el.dataset.tabId)),
  );

test.describe("Unload Tab", () => {
  test("a background tab loses its page, keeps its place, and loads again on click", async () => {
    const { handle, panel, ids } = await start();
    try {
      await unload(handle, panel, ids[0]);
      await expect.poll(() => liveFiles(handle)).toEqual([KEYS[1], KEYS[2]]);
      await expect.poll(() => drawnUnloaded(panel)).toEqual([ids[0]]);
      await expectShown(handle, KEYS[2]);
      expect((await stripTabs(panel)).map((t) => t.id)).toEqual(ids);
      // Nothing left to unload.
      expect(await openMenu(handle, panel, ids[0])).toBe(false);

      await panel.locator(`[data-tab-id="${ids[0]}"] [data-drag-handle]`).click();
      await expectShown(handle, KEYS[0]);
      await expect.poll(() => drawnUnloaded(panel)).toEqual([]);
      expect((await stripTabs(panel)).map((t) => t.id)).toEqual(ids);
    } finally {
      await closeApp(handle);
    }
  });

  test("the tab in front hands over to the nearest loaded tab, then to Home", async () => {
    const { handle, panel, ids } = await start();
    const active = async () => (await stripTabs(panel)).filter((t) => t.active).map((t) => t.id);
    try {
      await unload(handle, panel, ids[1]);
      await unload(handle, panel, ids[2]);
      // The direct neighbour is unloaded; showing it would load it again.
      await expectShown(handle, KEYS[0]);
      await expect.poll(active).toEqual([ids[0]]);
      expect(await liveFiles(handle)).toEqual([KEYS[0]]);

      await unload(handle, panel, ids[0]);
      await expect.poll(() => liveFiles(handle)).toEqual([]);
      await expect.poll(active).toEqual([]);
      const shown = await handle.app.evaluate(({ BrowserWindow }) =>
        (BrowserWindow.getAllWindows()[0].contentView.children as Electron.WebContentsView[])
          .filter((v) => v.getVisible())
          .map((v) => v.webContents.getURL()),
      );
      expect(shown).toHaveLength(1);
      expect(shown[0]).not.toContain("/design/");
      expect(await stripTabs(panel)).toHaveLength(3);
    } finally {
      await closeApp(handle);
    }
  });

  test("unloading the tab under Settings leaves Settings in front", async () => {
    const { handle, panel, ids } = await start();
    try {
      await openSettings(handle);
      await expectShown(handle, "settings.html");
      await unload(handle, panel, ids[2]);
      await expect.poll(() => liveFiles(handle)).toEqual([KEYS[0], KEYS[1]]);
      await expectShown(handle, "settings.html");
      await handle.app.evaluate(({ app, BrowserWindow }) => {
        app.emit("closeCurrentTab", BrowserWindow.getAllWindows()[0].id);
      });
      await expectShown(handle, KEYS[1]);
    } finally {
      await closeApp(handle);
    }
  });

  test("asks first when Figma says the file is not saved", async () => {
    const { handle, panel, ids } = await start();
    const answerWith = (response: number) =>
      handle.app.evaluate(({ dialog }, r) => {
        (globalThis as any).__asked = 0;
        (dialog as any).showMessageBox = async () => {
          (globalThis as any).__asked++;
          return { response: r, checkboxChecked: false };
        };
      }, response);
    const asked = () => handle.app.evaluate(() => (globalThis as any).__asked as number);
    try {
      // What the page's preload sends for Figma's setSaved({ saved: false }).
      await handle.app.evaluate(({ ipcMain, webContents }, key) => {
        const wc = webContents.getAllWebContents().find((w) => w.getURL().includes(key));
        ipcMain.emit("updateSaveStatus", { sender: wc }, false);
      }, KEYS[0]);

      await answerWith(1);
      await unload(handle, panel, ids[0]);
      await expect.poll(asked).toBe(1);
      expect(await liveFiles(handle)).toEqual(KEYS);

      await answerWith(0);
      await unload(handle, panel, ids[0]);
      await expect.poll(() => liveFiles(handle)).toEqual([KEYS[1], KEYS[2]]);
      expect(await asked()).toBe(1);
    } finally {
      await closeApp(handle);
    }
  });

  test("an unloaded tab comes back after a restart, at its place", async () => {
    const { handle, panel, ids } = await start({ saveLastOpenedTabs: true, lazyRestoreTabs: true });
    let second: AppHandle | undefined;
    try {
      await unload(handle, panel, ids[1]);
      await expect.poll(() => liveFiles(handle)).toEqual([KEYS[0], KEYS[2]]);
      const exited = handle.app.waitForEvent("close");
      await panel.getByRole("button", { name: "Close window" }).click();
      await exited;
      second = await launchApp({ userDataDir: handle.userDataDir });
      const panel2 = await findPanelPage(second.app);
      await expect.poll(async () => (await stripTabs(panel2)).length).toBe(3);
      const saved = (await stripTabs(panel2)).map((t) => t.id);
      await panel2.locator(`[data-tab-id="${saved[1]}"] [data-drag-handle]`).click();
      await expectShown(second, KEYS[1]);
    } finally {
      await closeApp(second ?? handle);
    }
  });
});
