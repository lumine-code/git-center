const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const {
  fetchRemote,
  forcePushRemote,
  pullRemote,
  pushRemote,
} = require("../../lib/remote-actions");

function buildRepository(t) {
  const operations = {
    isAvailable: t.mock.fn(() => true),
    fetchCurrent: t.mock.fn(async () => {}),
    pullCurrent: t.mock.fn(async () => {}),
    pushCurrent: t.mock.fn(async () => {}),
  };
  return { operations, repository: { getOperations: () => operations } };
}

describe("Git Center remote actions", () => {
  it("delegates current-branch selection and remote policy to core", async (t) => {
    const { operations, repository } = buildRepository(t);
    assert.equal(await fetchRemote(repository), true);
    assert.equal(await pullRemote(repository), true);
    assert.equal(await pushRemote(repository), true);
    assert.equal(await forcePushRemote(repository), true);
    assert.deepEqual(
      operations.fetchCurrent.mock.calls.map((call) => call.arguments),
      [[{}]],
    );
    assert.deepEqual(
      operations.pullCurrent.mock.calls.map((call) => call.arguments),
      [[{}]],
    );
    assert.deepEqual(
      operations.pushCurrent.mock.calls.map((call) => call.arguments),
      [[{}], [{ force: true }]],
    );
  });

  it("waits for the core workflow before reporting success", async (t) => {
    const { operations, repository } = buildRepository(t);
    let finish;
    const mockResult = new Promise((resolve) => {
      finish = resolve;
    });
    operations.pushCurrent.mock.mockImplementation(() => mockResult);
    let resolved = false;
    const pushing = pushRemote(repository).then((result) => {
      resolved = true;
      return result;
    });
    assert.equal(resolved, false);
    finish();
    assert.equal(await pushing, true);
  });

  it("explains unavailable actions and unknown outcomes", async (t) => {
    const { operations, repository } = buildRepository(t);
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    const error = t.mock.method(lumine.notifications, "addError", () => {});
    operations.isAvailable.mock.mockImplementation(() => false);
    assert.equal(await pushRemote(repository), false);
    assert.equal(warning.mock.callCount(), 1);
    assert.equal(operations.pushCurrent.mock.callCount(), 0);
    operations.isAvailable.mock.mockImplementation(() => true);
    const mockFailure = Object.assign(new Error("Worker exited"), { outcome: "unknown" });
    operations.pushCurrent.mock.mockImplementation(() => Promise.reject(mockFailure));
    assert.equal(await pushRemote(repository), false);
    assert.ok(error.mock.calls.at(-1).arguments[0].includes("outcome is unknown"));
  });

  it("owns the branch tile's context menu without naming Git Panel commands", () => {
    const menu = require("../../menus/main.json")["context-menu"];
    assert.equal(menu[".git-center-branch.status-bar-item"].commandTarget, "focus");
    const commands = menu[".git-center-branch.status-bar-item"].items
      .map((item) => item.command)
      .filter(Boolean);
    assert.deepEqual(commands, [
      "git-center:select-branch",
      "git-center:fetch",
      "git-center:pull",
      "git-center:push",
      "git-center:force-push",
    ]);
    assert.equal(
      commands.some((command) => command.startsWith("git-panel:")),
      false,
    );
  });
});

describe("Git Center with core remote policy", () => {
  let directory, registration, provider, repository, push;
  beforeEach(async (t) => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "git-center-remote-policy-"));
    execFileSync("git", ["init", "--quiet", "--initial-branch=main", directory], {
      windowsHide: true,
    });
    registration = await lumine.repositories.add(directory, { persist: false });
    repository = registration.repository;
    const refreshRefsSnapshotResult = {
      branches: [{ name: "main", isHead: true, upstream: { name: "origin/main" }, push: null }],
      remotes: [{ name: "origin" }],
    };
    t.mock.method(repository, "refreshRefsSnapshot", async () => refreshRefsSnapshotResult);
    const refreshStatusSnapshotResult = {
      initialized: true,
      head: { name: "main", oid: null },
    };
    t.mock.method(repository, "refreshStatusSnapshot", async () => refreshStatusSnapshotResult);
    push = t.mock.fn(async () => "pushed");
    provider = lumine.repositories.addOperationProvider({
      createRepositoryOperations: () => ({ push }),
    });
  });

  afterEach(() => {
    provider?.dispose();
    registration?.dispose();
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  });

  it("blocks a protected branch without invoking the push backend", async (t) => {
    lumine.config.set("git.protectPushes", true);
    lumine.config.set("git.protectedBranches", ["main"]);
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    assert.equal(await pushRemote(repository), false);
    assert.equal(push.mock.callCount(), 0);
    assert.ok(warning.mock.calls.at(-1).arguments[1].detail.includes("protected branch main"));
  });

  it("respects cancellation of core's force-push confirmation", async (t) => {
    lumine.config.set("git.protectPushes", false);
    lumine.config.set("git.confirmForcePush", true);
    const confirm = t.mock.method(lumine.applicationDelegate, "confirm", async () => 1);
    t.mock.method(lumine.notifications, "addWarning", () => {});
    assert.equal(await forcePushRemote(repository), false);
    assert.equal(confirm.mock.callCount(), 1);
    assert.equal(push.mock.callCount(), 0);
  });
});
