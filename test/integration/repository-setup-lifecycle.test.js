const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");

describe("Git Center repository setup lifetime", () => {
  let main;
  const directoryPath = path.join(os.tmpdir(), "git-center-setup-lifetime");

  beforeEach(() => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    main = Object.create(require("../../lib/main"));
    main.activate();
  });

  afterEach(async () => {
    main.deactivate();
    await lumine.workspace.discardEditorWindows();
    await lumine.project.setPaths([]);
  });

  async function openDialog(options = {}) {
    const window = options.event?.context?.window ?? lumine.workspace.getMainWindow();
    const promise = main.openRepositoryDialog("initialize", { directoryPath, ...options });
    await conditionPromise(() => main.repositorySetupRequests.get(window)?.runtime?.dialog);
    return { promise, dialog: main.repositorySetupRequests.get(window).runtime.dialog };
  }

  it("cancels without executing an operation or adding a project folder", async (t) => {
    const initialize = t.mock.method(lumine.repositories, "initialize", () => {});
    const { promise, dialog } = await openDialog();
    dialog.cancel();
    assert.equal(await promise, null);
    assert.equal(initialize.mock.callCount(), 0);
    assert.equal(lumine.project.contains(directoryPath), false);
    assert.equal(main.repositorySetupRequests.size, 0);
    assert.equal(dialog.closed, true);
  });

  it("dismisses an idle outside click without starting a repository operation", async (t) => {
    const initialize = t.mock.method(lumine.repositories, "initialize", () => {});
    const { promise, dialog } = await openDialog();
    const outside = document.createElement("button");
    document.body.append(outside);
    try {
      outside.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      assert.equal(await promise, null);
      assert.equal(dialog.closed, true);
      assert.equal(initialize.mock.callCount(), 0);
    } finally {
      outside.remove();
    }
  });

  it("resolves cancellation and restores the repository picker when its form crumb is popped", async () => {
    const window = lumine.workspace.getMainWindow();
    await main.togglePicker(window, "repositoryListView");
    const picker = main.getRepositoryListView(window);
    assert.equal(picker.selectListHost.isVisible(), true);
    const { promise, dialog } = await openDialog();
    assert.equal(picker.selectListHost.isVisible(), false);
    assert.equal(window.getModalFlow().getTrail().at(-1), "Initialize Repository");
    assert.equal(window.getModalFlow().pop(), true);
    assert.equal(await promise, null);
    assert.equal(main.repositorySetupRequests.has(window), false);
    assert.equal(dialog.closed, true);
    assert.equal(picker.selectListHost.isVisible(), true);
  });

  it("keeps a pending form and its result when a credential child crumb is popped", async (t) => {
    let complete;
    const initializeResult = new Promise((resolve) => (complete = resolve));
    t.mock.method(lumine.repositories, "initialize", () => initializeResult);
    const window = lumine.workspace.getMainWindow();
    await main.togglePicker(window, "repositoryListView");
    const { promise, dialog } = await openDialog();
    let settled = false;
    void promise.then(() => (settled = true));
    const submitted = dialog.submit();
    const credentials = window.addModalPanel({
      item: window.getDocument().createElement("input"),
      visible: false,
    });
    try {
      credentials.show({ crumb: "Git credentials" });
      assert.equal(dialog.panel.isVisible(), false);
      assert.equal(dialog.closed, false);
      assert.equal(window.getModalFlow().pop(), true);
      await flushMicrotasks();
      assert.equal(dialog.panel.isVisible(), true);
      assert.equal(dialog.pending, true);
      assert.equal(dialog.fields.destinationPath.isReadOnly(), true);
      assert.equal(dialog.element.getAttribute("aria-busy"), "true");
      assert.equal(dialog.closed, false);
      assert.equal(settled, false);
      assert.equal(main.repositorySetupRequests.has(window), true);
      const repository = {};
      complete(repository);
      await submitted;
      assert.equal(await promise, repository);
      assert.equal(dialog.closed, true);
      assert.equal(dialog.fields.destinationPath.isDestroyed(), true);
      assert.equal(main.repositorySetupRequests.has(window), false);
    } finally {
      credentials.destroy();
    }
  });

  it("does not construct UI from an import that finishes after deactivation", async (t) => {
    let finishImport;
    const loadViewsResult = new Promise((resolve) => (finishImport = resolve));
    t.mock.method(main, "loadViews", () => loadViewsResult);
    const Runtime = t.mock.fn();
    const promise = main.openRepositoryDialog("initialize", { directoryPath });
    main.deactivate();
    assert.equal(await promise, null);
    finishImport(Runtime);
    await flushMicrotasks();
    assert.equal(Runtime.mock.callCount(), 0);
    assert.equal(main.repositorySetupRequests.size, 0);
  });

  it("retires a service reference when its activation ends", async (t) => {
    const retired = main.provideRepositorySetup();
    main.deactivate();
    main.activate();
    const open = t.mock.method(main, "openRepositoryDialog");
    assert.equal(await retired.openInitializeDialog({ directoryPath }), null);
    assert.equal(await retired.openCloneDialog({ directoryPath }), null);
    assert.equal(open.mock.callCount(), 0);
    const promise = main.provideRepositorySetup().openInitializeDialog({ directoryPath });
    await conditionPromise(
      () => main.repositorySetupRequests.get(lumine.workspace.getMainWindow())?.runtime?.dialog,
    );
    main.repositorySetupRequests.get(lumine.workspace.getMainWindow()).runtime.dialog.cancel();
    assert.equal(await promise, null);
  });

  it("returns to a still-connected tree selection provider when its replacement retires", () => {
    const first = { getSelectionSnapshot: () => ({ entries: [] }) };
    const second = { getSelectionSnapshot: () => ({ entries: [] }) };
    const firstLease = main.consumeTreeViewSelection(first);
    const secondLease = main.consumeTreeViewSelection(second);
    secondLease.dispose();
    assert.equal(main.treeViewSelection, first);
    firstLease.dispose();
    assert.equal(main.treeViewSelection, null);
  });

  it("uses the surviving tree selection while an earlier consumer handles withdrawal", () => {
    const { Disposable } = require("lumine");
    const hub = new lumine.packages.serviceHub.constructor();
    const earlier = {},
      current = {};
    let observed;
    try {
      hub.consume(
        "tree-view.selection",
        "^1",
        (service) =>
          new Disposable(() => {
            if (service === current) observed = main.treeViewSelection;
          }),
      );
      hub.consume("tree-view.selection", "^1", main.consumeTreeViewSelection.bind(main));
      hub.provide("tree-view.selection", "1.0.0", earlier);
      hub.provide("tree-view.selection", "1.0.0", current).dispose();
      assert.equal(observed, earlier);
    } finally {
      hub.clear();
    }
  });

  it("retains a tree selection provider until all of its consumption leases retire", () => {
    const provider = { getSelectionSnapshot: () => ({ entries: [] }) };
    const first = main.consumeTreeViewSelection(provider);
    const second = main.consumeTreeViewSelection(provider);
    first.dispose();
    assert.equal(main.treeViewSelection, provider);
    second.dispose();
    assert.equal(main.treeViewSelection, null);
  });

  it("retires outstanding UI and old service references when the package is unloaded", async () => {
    main.deactivate();
    main = (await lumine.packages.activatePackage("git-center")).mainModule;
    const retired = main.provideRepositorySetup();
    const { promise, dialog } = await openDialog();
    await lumine.packages.unloadPackage("git-center", { serialize: false });
    assert.equal(await promise, null);
    assert.equal(dialog.closed, true);
    assert.equal(await retired.openInitializeDialog({ directoryPath }), null);
    assert.equal(await retired.openCloneDialog({ directoryPath }), null);
  });

  it("aborts an in-flight operation on teardown and ignores its later success", async (t) => {
    let complete;
    const initializeResult2 = new Promise((resolve) => (complete = resolve));
    const initialize = t.mock.method(lumine.repositories, "initialize", () => initializeResult2);
    const addPath = t.mock.method(lumine.project, "addPath");
    const { promise, dialog } = await openDialog();
    const submitted = dialog.submit();
    const signal = initialize.mock.calls.at(-1).arguments[1].signal;
    main.deactivate();
    assert.equal(await promise, null);
    assert.equal(signal.aborted, true);
    assert.equal(dialog.closed, true);
    complete({});
    await submitted;
    assert.equal(addPath.mock.callCount(), 0);
  });

  it("keeps independent forms in their originating editor windows", async () => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const first = await openDialog();
    const second = await openDialog({ event: { context: { window: extra } } });
    assert.equal(second.dialog.element.ownerDocument, extra.getDocument());
    assert.equal(
      first.dialog.element.ownerDocument,
      lumine.workspace.getMainWindow().getDocument(),
    );
    assert.equal(main.repositorySetupRequests.size, 2);
    first.dialog.cancel();
    assert.equal(await first.promise, null);
    assert.equal(second.dialog.closed, false);
    await lumine.workspace.attachWindow(extra);
    assert.equal(await second.promise, null);
    assert.equal(second.dialog.closed, true);
    assert.equal(main.repositorySetupRequests.size, 0);
  });
});
