const { it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Emitter } = require("lumine");

async function picker(t, count) {
  const RepositoryListView = require("../../lib/repository-list-view");
  const events = new Emitter();
  const listeners = new Set();
  function repository(index) {
    const name = "repo-" + String(index).padStart(3, "0");
    const workingDirectory = path.join(__dirname, name);
    const target = {
      status: { initialized: true, files: [], head: { name: "main" } },
      getStatusSnapshot: t.mock.fn(() => target.status),
      getWorkingDirectory: t.mock.fn(() => workingDirectory),
      onDidChangeStatusSnapshot(callback) {
        listeners.add(target);
        const subscription = events.on(name, callback);
        return {
          dispose() {
            listeners.delete(target);
            subscription.dispose();
          },
        };
      },
      change(branch) {
        target.status = { ...target.status, head: { name: branch } };
        events.emit(name);
      },
    };
    return target;
  }
  const repositories = Array.from({ length: count }, (_, index) => repository(index));
  const registry = lumine.repositories;
  t.mock.method(registry, "getRepositories", () => repositories);
  t.mock.method(registry, "getActiveRepository", () => repositories[0]);
  const use = t.mock.method(registry, "setActiveRepository", () => {});
  for (const name of ["onDidStartRescan", "onDidFinishRescan", "onDidChange"])
    t.mock.method(registry, name, (callback) => events.on(name, callback));
  globalThis.attachToDOM(lumine.workspace.getElement());
  const view = new RepositoryListView();
  t.after(async () => {
    await view.destroy();
    events.dispose();
  });
  await view.toggle();
  return { view, list: view.selectList, repositories, repository, events, use, listeners };
}

it("updates just the changed row without replacing an expanded repository page", async (t) => {
  const { view, list, repositories, listeners } = await picker(t, 260);
  const target = list.getItems().at(-3);
  target.repository.change("updated-while-unselected");
  await list.selectItemById(target.id);
  await new Promise((resolve) => requestAnimationFrame(resolve));
  assert.equal(target.branch, "updated-while-unselected");
  const element = list.getElement();
  const selected = element.querySelector(".list-group .selected");
  list.setScrollTop(1200);
  const top = list.getScrollTop();
  assert.ok(top > 0);
  assert.ok(element.querySelectorAll(".list-group li").length > 200);
  const unrelated = repositories[64];
  const reads = unrelated.getStatusSnapshot.mock.callCount();
  const paths = unrelated.getWorkingDirectory.mock.callCount();
  const requests = target.repository.getStatusSnapshot.mock.callCount();
  const publish = t.mock.method(list, "setSections");
  assert.equal(listeners.size, 2);
  target.repository.change("intermediate");
  target.repository.change("latest");
  await new Promise((resolve) => requestAnimationFrame(resolve));
  assert.equal(list.getSelectedItem(), target);
  assert.equal(selected.querySelector(".badge").textContent, "latest");
  assert.equal(element.querySelector(".list-group .selected"), selected);
  assert.equal(list.getScrollTop(), top);
  assert.equal(publish.mock.callCount(), 0);
  assert.equal(unrelated.getStatusSnapshot.mock.callCount(), reads);
  assert.equal(unrelated.getWorkingDirectory.mock.callCount(), paths);
  assert.equal(target.repository.getStatusSnapshot.mock.callCount(), requests + 1);
  // A page removed by filtering no longer owns any live badge updates.
  await list.setQuery("repo-25");
  repositories[0].change("hidden");
  await new Promise((resolve) => requestAnimationFrame(resolve));
  await list.setQuery("");
  assert.equal(list.getItems()[1].branch, "hidden");
  assert.equal(element.querySelector(".list-group .badge").textContent, "hidden");
  repositories[0].change("closed");
  view.hide();
  await new Promise((resolve) => requestAnimationFrame(resolve));
  assert.equal(listeners.size, 0);
  assert.equal(view.repositoryRows.size, 0);
});

it("preserves the query across overlapping short scans and rejects a replaced repository", async (t) => {
  const { view, list, repositories, repository, events, use } = await picker(t, 6);
  await list.setQuery("repo-00");
  const old = list.getItems()[3];
  await list.selectItemById(old.id);
  const progress = t.mock.method(list, "setLoadingState");
  const publish = t.mock.method(list, "setSections");
  events.emit("onDidStartRescan", { id: 1 });
  events.emit("onDidStartRescan", { id: 2 });
  const replacement = repository(2);
  repositories[2] = replacement;
  events.emit("onDidChange");
  events.emit("onDidFinishRescan", { id: 2 });
  assert.equal(list.canConfirm(), false);
  assert.equal(list.getSelectedItem(), old);
  await list.confirmSelection();
  view.useRepository(old);
  assert.equal(use.mock.callCount(), 0);
  assert.equal(publish.mock.callCount(), 0);
  events.emit("onDidFinishRescan", { id: 1 });
  await view.refreshPromise;
  assert.equal(progress.mock.callCount(), 0);
  assert.equal(publish.mock.callCount(), 1);
  assert.equal(list.getQuery(), "repo-00");
  assert.equal(list.getSelectedItem().repository, replacement);
  view.useRepository(old);
  assert.equal(use.mock.callCount(), 0);
  await list.confirmSelection();
  assert.equal(use.mock.callCount(), 1);
  assert.equal(use.mock.calls[0].arguments[0], replacement);
});

it("keeps the first row in place and the query active while repository sources reload", async (t) => {
  const { view, list, events } = await picker(t, 12);
  await list.setQuery("repo");
  await list.updateComponent();
  const element = list.getElement();
  const first = () => element.querySelector(".list-group li");
  const gap = () =>
    first().getBoundingClientRect().top -
    element.querySelector(".query-row").getBoundingClientRect().bottom;
  const before = gap();
  const row = first();
  assert.ok(row.offsetHeight > 0);
  events.emit("onDidStartRescan", { id: 4 });
  try {
    await globalThis.conditionPromise(() => element.querySelector(".query-row .source-progress"));
    assert.ok(first() === row);
    assert.ok(Math.abs(gap() - before) < 1, "A progress row moved the current results");
    const spinner = element.querySelector(".query-row .source-progress");
    assert.equal(spinner.getAttribute("aria-label"), "Loading repositories…");
    assert.equal(getComputedStyle(spinner).animationDelay, "0.2s");
    assert.equal(element.querySelector(".message-line.loading"), null);
    assert.equal(list.canConfirm(), false);
    assert.equal(list.getQuery(), "repo");
  } finally {
    events.emit("onDidFinishRescan", { id: 4 });
    await view.refreshPromise;
  }
  await globalThis.conditionPromise(
    () => !list.getLoadingState() && !element.querySelector(".query-row .source-progress"),
  );
  assert.ok(first() === row);
  assert.ok(Math.abs(gap() - before) < 1);
  assert.equal(element.querySelector(".query-row .source-progress"), null);
  assert.equal(list.canConfirm(), true);
});

it("releases an unfinished rescan when the picker closes and ignores its late finish", async (t) => {
  const { view, list, events } = await picker(t, 6);
  events.emit("onDidStartRescan", { id: 12 });
  await globalThis.conditionPromise(() => list.getLoadingState());
  view.hide();
  await globalThis.conditionPromise(() => !view.selectListHost.isVisible());
  await view.toggle();
  await globalThis.conditionPromise(() => !list.isLoading());
  events.emit("onDidFinishRescan", { id: 12 });
  assert.equal(list.getLoadingState(), null);
  assert.equal(list.canConfirm(), true);
});
