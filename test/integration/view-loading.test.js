const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
function deferred() {
  let resolve;
  const promise = new Promise((accept) => (resolve = accept));
  return { promise, resolve };
}

function picker(toggle) {
  return {
    toggle,
    selectListHost: {
      onDidOpen: () => ({ dispose() {} }),
      onDidHide: () => ({ dispose() {} }),
    },
    destroy() {},
  };
}

describe("Git Center native views", () => {
  let main;
  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("git-center")).mainModule;
    main.deactivateStatusBar();
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("git-center");
  });

  function fakeWindow() {
    let close;
    return {
      onWillDestroy(callback) {
        close = callback;
        return { dispose() {} };
      },
      isMain: () => false,
      close() {
        close();
      },
    };
  }

  it("shares native view imports and preserves synchronous picker constructors", async (t) => {
    const ViewLoader = require("../../lib/view-loader");
    const loader = new ViewLoader();
    const imported = t.mock.method(loader, "importView");
    const first = loader.load("repositoryListView");
    assert.equal(loader.load("repositoryListView"), first);
    assert.equal(await first, require("../../lib/repository-list-view"));
    assert.equal(
      (await loader.load("status")).BranchStatusView,
      require("../../lib/branch-status-view"),
    );
    assert.equal(imported.mock.callCount(), 2);
  });

  it("retries a failed native import without retaining its rejected promise", async (t) => {
    const ViewLoader = require("../../lib/view-loader");
    const loader = new ViewLoader();
    const nativeImport = loader.importView.bind(loader);
    const failure = new Error("temporary view failure");
    const imported = t.mock.method(loader, "importView", () => Promise.reject(failure));
    await assert.rejects(
      loader.load("branchListView"),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(failure),
    );
    imported.mock.mockImplementation(nativeImport);
    assert.equal(await loader.load("branchListView"), require("../../lib/branch-list-view"));
    assert.equal(imported.mock.callCount(), 2);
  });

  it("constructs one picker for concurrent requests", async (t) => {
    const window = fakeWindow();
    const importing = deferred();
    const toggle = t.mock.fn();
    const View = t.mock.fn(function () {
      return picker(toggle);
    });
    const loading = t.mock.method(main, "loadViews", () => importing.promise);
    const first = main.togglePicker(window, "repositoryListView");
    const second = main.togglePicker(window, "repositoryListView");
    importing.resolve(View);
    await Promise.all([first, second]);
    assert.equal(loading.mock.callCount(), 1);
    assert.equal(View.mock.callCount(), 1);
    assert.equal(toggle.mock.callCount(), 2);
  });

  for (const retire of ["window", "package"]) {
    it(`does not create or toggle a picker after its ${retire} closes during import`, async (t) => {
      const window = fakeWindow();
      const importing = deferred();
      const View = t.mock.fn();
      t.mock.method(main, "loadViews", () => importing.promise);
      const pending = main.togglePicker(window, "branchListView");
      if (retire === "window") window.close();
      else await lumine.packages.deactivatePackage("git-center");
      importing.resolve(View);
      await pending;
      assert.equal(View.mock.callCount(), 0);
    });
  }

  it("does not add status tiles after their service edge is disposed during import", async (t) => {
    const importing = deferred();
    const started = deferred();
    const View = t.mock.fn();
    t.mock.method(main, "loadViews", () => {
      started.resolve();
      return importing.promise;
    });
    const statusBar = { addLeftTile: t.mock.fn() };
    const lease = main.consumeWindowStatusBar(statusBar);
    const ready = main.statusBarConnections.get(statusBar).ready;
    await started.promise;
    lease.dispose();
    importing.resolve({ RepositoryStatusView: View, BranchStatusView: View });
    await ready;
    assert.equal(View.mock.callCount(), 0);
    assert.equal(statusBar.addLeftTile.mock.callCount(), 0);
  });

  it("contains a picker load failure and retries a later command", async (t) => {
    const window = fakeWindow();
    const toggle = t.mock.fn();
    const View = t.mock.fn(function () {
      return picker(toggle);
    });
    const loadViewsFailure = new Error("temporary picker failure");
    const loading = t.mock.method(main, "loadViews", () => Promise.reject(loadViewsFailure));
    await main.togglePicker(window, "repositoryListView");
    assert.equal(View.mock.callCount(), 0);
    loading.mock.mockImplementation(async () => View);
    await main.togglePicker(window, "repositoryListView");
    assert.equal(View.mock.callCount(), 1);
    assert.equal(toggle.mock.callCount(), 1);
  });

  it("reacquires native picker constructors after unload and retains the synchronous getters", async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    await main.togglePicker(null, "repositoryListView");
    const oldMain = main;
    const oldView = main.getRepositoryListView();
    await lumine.packages.unloadPackage("git-center");
    main = (await lumine.packages.activatePackage("git-center")).mainModule;
    await main.togglePicker(null, "repositoryListView");
    const view = main.getRepositoryListView();
    assert.notEqual(main, oldMain);
    assert.notEqual(view.constructor, oldView.constructor);
    assert.equal(view.constructor, require("../../lib/repository-list-view"));
    assert.equal(view.selectListHost.isVisible(), true);
  });
});
