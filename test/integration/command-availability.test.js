const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Disposable } = require("lumine");

describe("Git Center command availability", () => {
  let main, commands, active, repositories, refs, status, operations;
  beforeEach((t) => {
    active = null;
    repositories = [];
    refs = { initialized: true, remotes: [], branches: [{ isHead: true, name: "main" }] };
    status = { initialized: true, head: { oid: "commit" } };
    operations = { isAvailable: () => true };
    t.mock.method(lumine.repositories, "getActiveRepository", () => active);
    t.mock.method(lumine.repositories, "getRepositories", () => repositories);
    t.mock.method(lumine.commands, "add", (_selector, entries) => {
      commands = entries;
      return new Disposable();
    });
    main = Object.create(require("../../lib/main"));
    main.activate();
  });
  afterEach(() => {
    main.deactivate();
    lumine.repositories.getActiveRepository.mock.restore();
    lumine.repositories.getRepositories.mock.restore();
    lumine.commands.add.mock.restore();
  });
  const available = (commands, name) => commands[`git-center:${name}`].isAvailable?.({}) ?? true;

  it("keeps setup and repository selection available in an empty workspace", () => {
    for (const name of Object.keys(commands)) {
      const setup = ["initialize", "clone", "select-repository"].includes(name.split(":")[1]);
      assert.equal(commands[name].isAvailable?.({}) ?? true, setup, name);
    }
  });

  it("checks repository count and the active repository separately", () => {
    active = {
      getOperations: () => operations,
      getRefsSnapshot: () => refs,
      getStatusSnapshot: () => status,
    };
    repositories = [active];
    assert.equal(available(commands, "select-repository"), true);
    assert.equal(available(commands, "select-branch"), true);
    assert.equal(available(commands, "next-repository"), false);
    repositories.push({});
    assert.equal(available(commands, "next-repository"), true);
    assert.equal(available(commands, "fetch"), false);
    refs.remotes.push({ name: "origin" });
    assert.equal(available(commands, "fetch"), true);
    status.head.oid = null;
    assert.equal(available(commands, "push"), false);
  });

  it("matches current-branch remote operations rather than just remote count", () => {
    active = {
      getOperations: () => operations,
      getRefsSnapshot: () => refs,
      getStatusSnapshot: () => status,
    };
    refs.remotes = [{ name: "origin" }];
    assert.equal(available(commands, "fetch"), true);
    assert.equal(available(commands, "pull"), false);
    refs.branches[0].upstream = { ref: "refs/remotes/origin/main" };
    assert.equal(available(commands, "pull"), true);
    refs.branches[0].upstream = null;
    refs.remotes = [{ name: "first" }, { name: "second" }];
    assert.equal(available(commands, "push"), false);
    assert.equal(available(commands, "fetch"), false);
    refs.branches[0].push = { ref: "refs/remotes/second/main" };
    assert.equal(available(commands, "push"), true);
    refs.branches = [];
    assert.equal(available(commands, "fetch"), false);
    assert.equal(available(commands, "push"), false);
    refs.initialized = false;
    assert.equal(available(commands, "fetch"), true);
  });
});

describe("Git Center picker availability after repositories close", () => {
  let main;
  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("git-center")).mainModule;
    const getRepositoriesResult = [];
    t.mock.method(lumine.repositories, "getRepositories", () => getRepositoriesResult);
    t.mock.method(lumine.repositories, "getActiveRepository", () => null);
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("git-center");
    await lumine.workspace.discardEditorWindows();
  });

  for (const [command, field] of [
    ["select-repository", "repositoryListView"],
    ["select-branch", "branchListView"],
    ["select-worktree", "worktreeListView"],
  ]) {
    it(`can close an open ${command} picker without a repository or document`, async (t) => {
      const target = lumine.workspace.getElement();
      const name = `git-center:${command}`;
      assert.equal(lumine.workspace.getActiveTextEditor(), undefined);
      assert.equal(lumine.commands.canDispatch(target, name), command === "select-repository");
      await main.togglePicker(null, field);
      const host = main.pickerWindows.get(lumine.workspace.getMainWindow())[field].selectListHost;
      await host.show();
      assert.equal(host.isVisible(), true);
      const load = t.mock.method(main, "loadViews", () => {
        throw new Error("availability must remain passive");
      });
      assert.equal(lumine.commands.canDispatch(target, name), true);
      assert.equal(load.mock.callCount(), 0);
      const invalidate = t.mock.method(lumine.commands, "invalidateAvailability");
      await lumine.commands.dispatch(target, name);
      assert.equal(host.isVisible(), false);
      assert.ok(invalidate.mock.callCount() > 0);
      assert.equal(lumine.commands.canDispatch(target, name), command === "select-repository");
    });
  }

  it("keeps the visible-picker exception inside its own window", async () => {
    await main.togglePicker(null, "repositoryListView");
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    assert.equal(main.isPickerVisible({ context: { window: extra } }, "repositoryListView"), false);
    assert.equal(main.isPickerVisible({}, "repositoryListView"), true);
  });
});
