const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { Disposable } = require("lumine");
const DialogSource = require(
  path.resolve(path.dirname(require.resolve("lumine")), "..", "src", "ui/dialogs/dialog-source"),
);

function fakeRepository(t) {
  const listeners = { status: new Set(), refs: new Set() };
  const state = {
    status: { initialized: true, generation: 1, files: [] },
    refs: {
      initialized: true,
      generation: 1,
      branches: [{ name: "main", ref: "refs/heads/main", isHead: true }],
      head: { name: "main" },
      worktrees: [{ path: "/repo", branch: "refs/heads/main", headOid: "123" }],
    },
  };
  const subscribe = (kind, callback) => {
    listeners[kind].add(callback);
    return new Disposable(() => listeners[kind].delete(callback));
  };
  return {
    state,
    listeners,
    getWorkingDirectory: () => "/repo",
    getStatusSnapshot: () => state.status,
    getRefsSnapshot: () => state.refs,
    ensureStatusSnapshot: () => Promise.resolve(state.status),
    refreshRefsSnapshot: t.mock.fn(() => Promise.resolve(state.refs)),
    onDidChangeStatusSnapshot: (callback) => subscribe("status", callback),
    onDidChangeRefsSnapshot: (callback) => subscribe("refs", callback),
  };
}

describe("picker snapshot boundaries", () => {
  it("keeps a later wheel position and expanded branch results during a pending reload", async (t) => {
    const BranchListView = require("../../lib/branch-list-view");
    const repository = fakeRepository(t);
    for (let i = 0; i < 320; i++) {
      repository.state.refs.branches.push({
        name: "topic-" + i,
        ref: "refs/heads/topic-" + i,
      });
    }
    t.mock.method(lumine.repositories, "getActiveRepository", () => repository);
    globalThis.attachToDOM(lumine.workspace.getElement());
    const view = new BranchListView();
    const frame = () => new Promise(requestAnimationFrame);
    const pending = Promise.withResolvers();
    t.after(async () => {
      pending.resolve(repository.state.status);
      await view.destroy();
    });
    await view.toggle();
    const list = view.selectList;
    const last = list.getItems().at(-2);
    await list.selectItemById(last.id);
    await frame();
    const count = () => list.getElement().querySelectorAll(".list-group li").length;
    const expanded = count();
    assert.ok(expanded > 200);
    list.setScrollTop(800);
    const initial = list.getScrollTop();
    t.mock.method(repository, "ensureStatusSnapshot", () => pending.promise);
    const refresh = view.requestBranchRefresh();
    list.setScrollTop(1700);
    const next = list.getScrollTop();
    assert.ok(next > initial);
    pending.resolve(repository.state.status);
    await refresh;
    await frame();
    assert.equal(list.getScrollTop(), next);
    assert.equal(list.getSelectedItem().id, last.id);
    assert.equal(count(), expanded);
  });

  it("preserves the live viewport only during the newest picker refresh", async (t) => {
    const { reloadPicker, pickerSnapshot } = require("../../lib/helpers");
    const old = Promise.withResolvers();
    const latest = Promise.withResolvers();
    const final = Promise.withResolvers();
    const list = {
      reload: t.mock.fn(
        globalThis.mockResult.sequence([old.promise, latest.promise, final.promise]),
      ),
    };
    const host = { getModel: () => list, isVisible: () => true };
    const opening = new Disposable(() => {});
    const items = [{ id: "main" }];
    const sections = [{ id: "local", items }];
    assert.ok(pickerSnapshot(host, items) === items);
    const older = reloadPicker(host, opening);
    const newer = reloadPicker(host, opening);
    old.resolve();
    await older;
    const itemUpdateOptions = { preserveViewport: true };
    assert.deepEqual(pickerSnapshot(host, items), { items, itemUpdateOptions });
    assert.deepEqual(pickerSnapshot(host, { sections }), { sections, itemUpdateOptions });
    latest.resolve();
    await newer;
    assert.ok(pickerSnapshot(host, items) === items);
    const closing = reloadPicker(host, opening);
    opening.dispose();
    assert.ok(pickerSnapshot(host, items) === items);
    final.resolve();
    await closing;
    await reloadPicker(host, opening);
    assert.equal(list.reload.mock.callCount(), 3);
  });

  it("shares the worktree picker's refresh and uses a newer published HEAD for its create dialog", async (t) => {
    const WorktreeListView = require("../../lib/worktree-list-view");
    const repository = fakeRepository(t);
    const loaded = repository.state.refs;
    let finish;
    const view = Object.create(WorktreeListView.prototype);
    view.refsRefresh = {
      repository,
      pending: true,
      promise: new Promise((resolve) => {
        finish = resolve;
      }),
    };
    view.textDialog = { show: t.mock.fn() };
    repository.ensureRefsSnapshot = t.mock.fn(() => Promise.resolve(loaded));
    const opening = view.showCreateDialog(repository);
    repository.state.refs = { ...loaded, generation: 2, head: { name: "newer" } };
    finish(loaded);
    await opening;
    assert.equal(
      path.basename(view.textDialog.show.mock.calls.at(-1).arguments[0].value),
      "repo-newer",
    );
    assert.equal(repository.refreshRefsSnapshot.mock.callCount(), 0);
    assert.equal(repository.ensureRefsSnapshot.mock.callCount(), 0);
  });

  it("ensures refs only when the create dialog has no picker refresh to share", async (t) => {
    const WorktreeListView = require("../../lib/worktree-list-view");
    const repository = fakeRepository(t);
    repository.ensureRefsSnapshot = t.mock.fn(globalThis.mockResult.resolve(repository.state.refs));
    const view = Object.create(WorktreeListView.prototype);
    view.textDialog = { show: t.mock.fn() };
    await view.showCreateDialog(repository);
    assert.deepEqual(globalThis.callArgs(repository.ensureRefsSnapshot), [[]]);
    assert.equal(repository.refreshRefsSnapshot.mock.callCount(), 0);
  });

  for (const [modulePath, load, build, refresh] of [
    [
      "../../lib/branch-list-view",
      "loadBranchItems",
      "buildCheckoutGroups",
      "requestBranchRefresh",
    ],
    ["../../lib/worktree-list-view", "loadItems", "buildWorktreeItems", "requestRefresh"],
  ]) {
    it(`skips building obsolete rows in ${path.basename(modulePath)}`, async (t) => {
      const Type = require(modulePath);
      const repository = fakeRepository(t);
      const getActiveRepositoryResult = repository;
      t.mock.method(lumine.repositories, "getActiveRepository", () => getActiveRepositoryResult);
      const request = new AbortController();
      const view = Object.create(Type.prototype);
      view[build] = t.mock.fn();
      const loading = view[load](request.signal);
      request.abort();
      assert.deepEqual(await loading, []);
      assert.equal(view[build].mock.callCount(), 0);
    });

    it(`uses status published during the first refs refresh in ${path.basename(modulePath)}`, async (t) => {
      const Type = require(modulePath);
      const repository = fakeRepository(t);
      let finishRefs;
      const mockResult = new Promise((resolve) => (finishRefs = resolve));
      repository.refreshRefsSnapshot.mock.mockImplementation(() => mockResult);
      const getActiveRepositoryResult2 = repository;
      t.mock.method(lumine.repositories, "getActiveRepository", () => getActiveRepositoryResult2);
      const view = Object.create(Type.prototype);
      view.selectListHost = { isVisible: () => true };
      view[refresh] = t.mock.fn(async () => {});
      view[build] = t.mock.fn(
        globalThis.mockResult.value(load === "loadBranchItems" ? [[], [], []] : []),
      );
      view.observeActiveRepository();
      try {
        const loading = view[load]();
        repository.state.status = {
          initialized: true,
          generation: 2,
          files: [{ untracked: true }],
        };
        for (const callback of repository.listeners.status) callback();
        finishRefs(repository.state.refs);
        await loading;
        assert.equal(view[build].mock.calls.at(-1).arguments[2].added, 1);
        assert.equal(view[refresh].mock.callCount(), 0);
        assert.equal(repository.refreshRefsSnapshot.mock.callCount(), 1);
      } finally {
        view.stopObservingActiveRepository();
      }
    });
  }

  for (const [modulePath, hostIndex, rowMatches] of [
    ["../../lib/branch-list-view", 0, (item) => item.branch === "added-while-suspended"],
    ["../../lib/branch-list-view", 1, (item) => item.reference === "added-while-suspended"],
    ["../../lib/worktree-list-view", 0, (item) => item.path === path.normalize("/other")],
  ]) {
    it(`reloads hidden-flow changes in ${path.basename(modulePath)} host ${hostIndex} without refreshing Git again`, async (t) => {
      const Type = require(modulePath);
      const repository = fakeRepository(t);
      const getActiveRepositoryResult3 = repository;
      t.mock.method(lumine.repositories, "getActiveRepository", () => getActiveRepositoryResult3);
      const addInputDialogResult = {
        getModel: () => ({}),
        onDidHide: () => new Disposable(),
        destroy: () => Promise.resolve(),
      };
      t.mock.method(lumine.workspace, "addInputDialog", () => addInputDialogResult);
      const hosts = [];
      t.mock.method(lumine.workspace, "addSelectList", (options) => {
        const callbacks = {};
        const model = {
          loads: 0,
          publication: null,
          getScrollTop: () => 0,
          setScrollTop() {},
          update: () => Promise.resolve(),
        };
        model.source = new DialogSource({
          source: {
            ...options.source,
            load: (...args) => {
              model.loads++;
              return options.source.load(...args);
            },
          },
          apply: (publication) => {
            model.publication = publication;
            return Promise.resolve();
          },
        });
        model.reload = () => (model.lastReload = model.source.reload());
        const host = {
          visible: true,
          callbacks,
          getModel: () => model,
          isVisible() {
            return this.visible;
          },
          onDidOpen: (callback) => {
            callbacks.open = callback;
            return new Disposable();
          },
          onDidResume: (callback) => {
            callbacks.resume = callback;
            return new Disposable();
          },
          onDidHide: (callback) => {
            callbacks.hide = callback;
            return new Disposable();
          },
          destroy: () => Promise.resolve(),
        };
        hosts.push(host);
        return host;
      });
      const view = new Type();
      if (hostIndex === 1) view.pendingReference = { repository, action: "create-from" };
      const host = hosts[hostIndex];
      const model = host.getModel();
      try {
        await model.source.open();
        host.callbacks.open();
        host.visible = false;
        model.source.suspend();
        repository.state.refs = {
          ...repository.state.refs,
          generation: 2,
          branches: [
            ...repository.state.refs.branches,
            { name: "added-while-suspended", ref: "refs/heads/added-while-suspended" },
          ],
          worktrees: [
            ...repository.state.refs.worktrees,
            { path: "/other", branch: "refs/heads/other" },
          ],
        };
        for (const callback of repository.listeners.refs) callback();
        host.visible = true;
        await model.source.resume();
        host.callbacks.resume();
        await model.lastReload;
        const rows = Array.isArray(model.publication)
          ? model.publication
          : (model.publication.items ??
            model.publication.sections.flatMap((section) => section.items));
        assert.equal(rows.some(rowMatches), true);
        assert.equal(model.loads, 2);
        assert.equal(repository.refreshRefsSnapshot.mock.callCount(), 1);
      } finally {
        await view.destroy();
      }
    });
  }
});
