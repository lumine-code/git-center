const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { CompositeDisposable, Disposable } = require("lumine");
const newWindowModifier = process.platform === "darwin" ? { metaKey: true } : { ctrlKey: true };

describe("Git Center worktree file gestures", () => {
  let view, directory, item, leases, external;

  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "worktree-picker-")));
    const main = (await lumine.packages.activatePackage("git-center")).mainModule;
    external = (await lumine.packages.activatePackage("open-external")).mainModule;
    view = main.getWorktreeListView();
    item = { id: "selected-worktree", name: "Selected Worktree", path: directory, repository: {} };
    const loadItemsResult = [
      item,
      { id: "action:create", name: "Create", action: "create" },
      { id: "action:prune", name: "Prune", action: "prune" },
    ];
    t.mock.method(view, "loadItems", async () => loadItemsResult);
    leases = new CompositeDisposable();
    await view.selectListHost.show();
    await view.selectList.selectItemById(item.id);
  });

  afterEach(async () => {
    if (typeof fs.statSync?.mock?.callCount === "function") fs.statSync.mock.restore();
    if (typeof lumine.workspace.open?.mock?.callCount === "function")
      lumine.workspace.open.mock.restore();
    leases.dispose();
    await lumine.packages.deactivatePackage("git-center");
    const relative = path.relative(fs.realpathSync.native(os.tmpdir()), directory);
    if (
      !relative ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    )
      throw new Error("Worktree picker scratch directory escaped the temporary root");
    fs.rmSync(directory, { recursive: true, force: true });
  });

  async function click(modifiers, itemId, waitForAction = true) {
    const done = waitForAction
      ? new Promise((resolve) => {
          const lease = view.selectList.onDidFinishAction((result) => {
            lease.dispose();
            resolve(result);
          });
        })
      : Promise.resolve();
    const element = view.selectList.getElement();
    const row =
      itemId == null
        ? element.querySelector('[role="option"].selected')
        : element.querySelectorAll('[role="option"]')[
            view.selectList.getDisplayedItems().findIndex((entry) => entry.id === itemId)
          ];
    row.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 0,
        ...modifiers,
      }),
    );
    return done;
  }

  it("opens the chooser for the worktree folder on Alt-click", async (t) => {
    await lumine.packages.deactivatePackage("launcher");
    const choose = t.mock.fn(async () => {});
    leases.add(lumine.packages.serviceHub.provide("launcher", "1.0.0", { open: choose }));
    assert.equal((await click({ altKey: true })).status, "success");
    assert.deepEqual(
      choose.mock.calls.map((call) => call.arguments),
      [[{ path: directory, pane: view.openingPane }]],
    );
  });

  for (const modifiers of [{ shiftKey: true }, { ctrlKey: true, shiftKey: true }]) {
    it(`resolves ${modifiers.ctrlKey ? "Ctrl+Shift" : "Shift"}-click through its Enter binding`, async (t) => {
      const list = view.selectList;
      const selected = list.getItems()[0];
      await list.selectNone();
      const open = t.mock.method(lumine.workspace, "open");
      const action = t.mock.method(list, "runAction");
      const add = t.mock.method(lumine.project, "addPaths", () => {});
      const event = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 0,
        ...modifiers,
      });
      list.getElement().querySelector('[role="option"]').dispatchEvent(event);
      await flushMicrotasks();

      assert.equal(event.defaultPrevented, true);
      assert.equal(list.getSelectedItem(), selected);
      assert.equal(open.mock.callCount(), 0);
      if (modifiers.ctrlKey) {
        assert.equal(action.mock.callCount(), 0);
        assert.equal(add.mock.callCount(), 0);
        assert.equal(view.selectListHost.isVisible(), true);
      } else {
        assert.equal(action.mock.callCount(), 1);
        assert.equal(action.mock.calls.at(-1).arguments[0], "git-center:add-worktree-to-window");
        assert.deepEqual(
          add.mock.calls.map((call) => call.arguments),
          [[[directory], { mustExist: true }]],
        );
        assert.equal(view.selectListHost.isVisible(), false);
      }
    });
  }

  it("routes external and reveal gestures through the Open External service", async (t) => {
    await lumine.packages.deactivatePackage("open-external");
    const open = t.mock.fn(async () => "");
    const show = t.mock.fn(async () => "");
    const workspaceOpen = t.mock.method(lumine.workspace, "open", () => {});
    leases.add(
      lumine.packages.serviceHub.provide("open-external", "1.0.0", {
        openExternal: open,
        showInFolder: show,
        registerHandler: () => new Disposable(),
      }),
    );
    assert.equal((await click({ ctrlKey: true, altKey: true })).status, "success");
    await view.selectListHost.show();
    await view.selectList.selectItemById(item.id);
    assert.equal((await click({ altKey: true, shiftKey: true })).status, "success");
    assert.deepEqual(
      open.mock.calls.map((call) => call.arguments),
      [[directory]],
    );
    assert.deepEqual(
      show.mock.calls.map((call) => call.arguments),
      [[directory]],
    );
    assert.equal(workspaceOpen.mock.callCount(), 0);
  });

  it("reports unavailable worktree actions after the Open External provider retires", async (t) => {
    const open = t.mock.method(external, "openExternal", async () => "");
    const show = t.mock.method(external, "showInFolder", async () => "");
    await lumine.packages.deactivatePackage("open-external");
    const workspaceOpen = t.mock.method(lumine.workspace, "open", () => {});

    for (const command of [
      "git-center:open-worktree-external",
      "git-center:show-worktree-in-folder",
    ]) {
      await assert.rejects(
        view.selectList.runAction(command),
        (error) =>
          error instanceof Error && error.message === "The Open External service is not available.",
      );
    }
    assert.equal(open.mock.callCount(), 0);
    assert.equal(show.mock.callCount(), 0);
    assert.equal(workspaceOpen.mock.callCount(), 0);
  });

  it("opens the worktree through its platform new-window gesture without another placement action", async (t) => {
    await view.selectList.selectItemById("action:create");
    const open = t.mock.method(lumine.application, "openWindow", () => {});
    const change = t.mock.method(lumine.project, "setState", () => {});
    const add = t.mock.method(lumine.project, "addPaths", () => {});
    const primary = t.mock.method(view, "performAction", () => {});
    const system = t.mock.method(external, "openExternal", () => {});
    const result = await click(newWindowModifier, item.id);

    assert.equal(result.status, "success");
    assert.equal(result.command, "git-center:open-worktree-in-new-window");
    assert.deepEqual(
      open.mock.calls.map((call) => call.arguments),
      [[{ pathsToOpen: [directory], newWindow: true }]],
    );
    assert.equal(change.mock.callCount(), 0);
    assert.equal(add.mock.callCount(), 0);
    assert.equal(primary.mock.callCount(), 0);
    assert.equal(system.mock.callCount(), 0);
  });

  it("keeps Create and Prune as domain actions without file alternatives", async (t) => {
    const open = t.mock.method(lumine.application, "openWindow", () => {});
    const primary = t.mock.method(view, "performAction", () => {});
    const started = t.mock.fn(),
      finished = t.mock.fn();
    leases.add(
      view.selectList.onDidStartAction(started),
      view.selectList.onDidFinishAction(finished),
    );
    for (const [id, command] of [
      ["action:create", "git-center:create-worktree"],
      ["action:prune", "git-center:prune-worktrees"],
    ]) {
      await view.selectList.selectItemById(id);
      assert.deepEqual(
        view.selectList.getAvailableActions().map((action) => action.command),
        [command, "select-list:toggle-keep-open"],
      );
      assert.equal(
        lumine.commands.canDispatch(
          view.selectList.getElement(),
          "git-center:open-worktree-in-new-window",
        ),
        false,
      );
      await click(newWindowModifier, undefined, false);
      await flushMicrotasks();
      assert.equal(view.selectListHost.isVisible(), true);
    }
    assert.equal(open.mock.callCount(), 0);
    assert.equal(primary.mock.callCount(), 0);
    assert.equal(started.mock.callCount(), 0);
    assert.equal(finished.mock.callCount(), 0);
  });

  it("keeps project placement actions in the menu while resolving the shared alternatives", () => {
    const actions = view.selectList.getAvailableActions().map((action) => action.command);
    for (const command of [
      "git-center:open-worktree-in-new-window",
      "git-center:open-worktree-in-this-window",
      "git-center:add-worktree-to-window",
    ])
      assert.ok(actions.includes(command));
    for (const target of [
      view.selectList.getElement(),
      view.selectList.getQueryEditor().getElement(),
    ])
      for (const [keystrokes, command] of [
        [
          process.platform === "darwin" ? "cmd-enter" : "ctrl-enter",
          "git-center:open-worktree-in-new-window",
        ],
        ["shift-enter", "git-center:add-worktree-to-window"],
        ["alt-enter", "git-center:open-worktree-with"],
        ["ctrl-alt-enter", "git-center:open-worktree-external"],
        ["alt-shift-enter", "git-center:show-worktree-in-folder"],
      ])
        assert.equal(lumine.keymaps.findKeyBindings({ target, keystrokes })[0]?.command, command);
    for (const keystrokes of ["ctrl-shift-enter"])
      assert.equal(
        lumine.keymaps
          .findKeyBindings({ target: view.selectList.getQueryEditor().getElement(), keystrokes })
          .some((binding) => binding.command.startsWith("git-center:")),
        false,
      );
  });
  it("checks cached path eligibility without filesystem calls", (t) => {
    const stat = t.mock.method(fs, "statSync", () => {
      throw new Error("availability performed I/O");
    });
    for (const action of view
      .actions()
      .filter((action) =>
        [
          "git-center:open-worktree-with",
          "git-center:open-worktree-external",
          "git-center:show-worktree-in-folder",
        ].includes(action.command),
      )) {
      assert.equal(action.when({ item }), true);
    }
    assert.equal(stat.mock.callCount(), 0);
  });

  it("revalidates an eligible path only when its action executes", async (t) => {
    const statSyncResult = { isDirectory: () => false };
    const stat = t.mock.method(fs, "statSync", () => statSyncResult);
    const open = t.mock.method(external, "openExternal", () => {});
    await view.performFileAction(item, "external");
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        stat.mock.calls,
        [item.path],
      ),
    );
    assert.equal(open.mock.callCount(), 0);
  });
});
