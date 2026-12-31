const { describe, it, beforeEach, afterEach, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { promisify } = require("util");
const execFile = promisify(require("child_process").execFile);

const {
  divergenceChips,
  divergenceTooltipLine,
  statusChips,
  statusTooltipLine,
  summarizeStatus,
} = require("../../lib/status-summary");
const { buildRepositoryItems, headUpstream } = require("../../lib/helpers");

const temporary = fs.realpathSync.native(os.tmpdir());
const fixtureRoot = fs.mkdtempSync(path.join(temporary, "git-center-"));

function makeWorkdir(prefix) {
  return fs.mkdtempSync(path.join(fixtureRoot, prefix));
}

// Linked worktrees and remotes stay available until the last editor reset
// has released their watchers. Only remove the directory this suite created.
after(async () => {
  assert.equal(path.dirname(fixtureRoot), temporary);
  assert.equal(fs.lstatSync(fixtureRoot).isSymbolicLink(), false);
  await fs.promises.rm(fixtureRoot, { recursive: true, maxRetries: 5, retryDelay: 100 });
});

// Minimal stand-ins for the fields `summarizeStatus` reads, so the counting
// rules can be exercised without driving Git to produce each state.
function statusEntry(overrides = {}) {
  return {
    kind: "ordinary",
    indexStatus: null,
    worktreeStatus: "M",
    conflicted: false,
    untracked: false,
    ignored: false,
    ...overrides,
  };
}

function statusSnapshot(files) {
  return { initialized: true, files };
}

function chipTexts(element) {
  return Array.from(element.children, (child) => child.textContent);
}

function chipClass(element, text) {
  return Array.from(element.querySelectorAll("span")).find((span) => span.textContent === text)
    ?.className;
}

async function initializeRepository(prefix) {
  const workingDirectory = makeWorkdir(prefix);
  const repository = await lumine.repositories.initialize(workingDirectory, {
    initialBranch: "main",
  });
  const operations = repository.getOperations();
  await operations.setConfig("user.name", "Git Center Specs");
  await operations.setConfig("user.email", "specs@lumine.invalid");
  fs.writeFileSync(path.join(workingDirectory, "file.txt"), "content\n");
  await operations.stageFiles(["file.txt"]);
  await operations.commit("Initial commit");
  return { workingDirectory, repository };
}

// Callers inspect the worktree map immediately. Core refreshes initialized refs
// after writes; ensure loads it once if this is the first consumer.
async function addWorktree(repository, prefix, branch) {
  const worktreePath = path.join(makeWorkdir(prefix), branch);
  await repository.getOperations().worktreeAdd(worktreePath, { branch });
  await repository.ensureRefsSnapshot();
  return worktreePath;
}

// These scenarios exercise changes made outside the editor while its pickers
// are closed. Core operations deliberately publish fresh snapshots on success.
function externalGit(args, workingDirectory) {
  return execFile("git", ["-C", workingDirectory, ...args], { windowsHide: true });
}

describe("git-center status summary", () => {
  it("counts each change kind and ignores ignored entries", () => {
    const summary = summarizeStatus(
      statusSnapshot([
        statusEntry({ untracked: true, worktreeStatus: null }),
        statusEntry({ indexStatus: "A", worktreeStatus: null }),
        statusEntry({ worktreeStatus: "M" }),
        statusEntry({ kind: "renamed", indexStatus: "R", worktreeStatus: null }),
        statusEntry({ worktreeStatus: "D" }),
        statusEntry({ indexStatus: "D", worktreeStatus: null }),
        statusEntry({ kind: "unmerged", conflicted: true }),
        statusEntry({ ignored: true, kind: "ignored", worktreeStatus: null }),
      ]),
    );

    // A rename counts as modified, and a deletion staged or not counts as removed.
    assert.deepEqual(summary, { added: 2, modified: 2, removed: 2, conflicted: 1 });
  });

  it("counts a file that is staged and then edited again only once", () => {
    // `staged` and `unstaged` are not mutually exclusive in a snapshot, but the
    // file is still a single modification.
    const summary = summarizeStatus(
      statusSnapshot([statusEntry({ indexStatus: "M", worktreeStatus: "M" })]),
    );
    assert.deepEqual(summary, { added: 0, modified: 1, removed: 0, conflicted: 0 });
  });

  it("reports nothing before the first snapshot has loaded", () => {
    assert.equal(summarizeStatus(null), null);
    assert.equal(summarizeStatus({ initialized: false, files: [] }), null);
    assert.deepEqual(statusChips(null), []);
    assert.equal(statusTooltipLine(null), null);
  });

  it("emits a chip only for kinds that have something to report", () => {
    assert.deepEqual(statusChips(summarizeStatus(statusSnapshot([]))), []);

    const chips = statusChips({ added: 3, modified: 12, removed: 1, conflicted: 0 });
    assert.deepEqual(
      chips.map((chip) => chip.text),
      ["+3", "~12", "-1"],
    );
    // Colors come from core's shared classes, never from this package.
    assert.deepEqual(
      chips.map((chip) => chip.className),
      [
        "git-center-count status-added",
        "git-center-count status-modified",
        "git-center-count status-removed",
      ],
    );
    assert.equal(
      statusTooltipLine({ added: 3, modified: 12, removed: 1, conflicted: 0 }),
      "3 added, 12 modified, 1 deleted",
    );
  });

  it("describes upstream divergence, or that the upstream is gone", () => {
    assert.deepEqual(divergenceChips(null), []);
    assert.deepEqual(divergenceChips({ name: "origin/main", ahead: 0, behind: 0 }), []);

    const chips = divergenceChips({ name: "origin/main", ahead: 2, behind: 1 });
    assert.deepEqual(
      chips.map((chip) => chip.text),
      ["↑2", "↓1"],
    );
    assert.deepEqual(
      chips.map((chip) => chip.direction),
      ["↑", "↓"],
    );
    assert.equal(
      divergenceTooltipLine({ name: "origin/main", ahead: 2, behind: 1 }),
      "2 ahead, 1 behind of origin/main",
    );
    assert.equal(
      divergenceTooltipLine({ name: "origin/main", ahead: 0, behind: 0 }),
      "Up to date with origin/main",
    );

    // A deleted upstream makes the counts meaningless, so they are not shown.
    const gone = divergenceChips({ name: "origin/old", ahead: 4, behind: 0, gone: true });
    assert.deepEqual(
      gone.map((chip) => chip.text),
      ["gone"],
    );
    assert.equal(
      divergenceTooltipLine({ name: "origin/old", gone: true }),
      "Upstream origin/old is gone",
    );
  });
});

describe("git-center repository switch items", () => {
  function stubRepository(t, name, snapshot) {
    return {
      ensureStatusSnapshot: t.mock.fn(globalThis.mockResult.value(Promise.resolve(snapshot))),
      ensureRefsSnapshot: t.mock.fn(),
      getStatusSnapshot: () => snapshot,
      getRefsSnapshot: t.mock.fn(),
      getShortHead: () => "",
      getWorkingDirectory: () => path.join(os.tmpdir(), name),
    };
  }

  it("loads only status and builds one row for regular, detached, and unborn heads", (t) => {
    const regular = stubRepository(t, "regular", statusSnapshot([]));
    regular.getStatusSnapshot = () => ({
      ...statusSnapshot([]),
      head: { name: "main", oid: "1111111", detached: false, unborn: false },
      upstream: { name: "origin/main", ahead: 2, behind: 1 },
    });
    regular.ensureStatusSnapshot.mock.mockImplementation(() =>
      Promise.resolve(regular.getStatusSnapshot()),
    );

    const detached = stubRepository(t, "detached", {
      ...statusSnapshot([]),
      head: { name: null, oid: "1234567890abcdef", detached: true, unborn: false },
      upstream: null,
    });
    const unborn = stubRepository(t, "unborn", {
      ...statusSnapshot([]),
      head: { name: "future", oid: null, detached: false, unborn: true },
      upstream: null,
    });
    const getActiveRepositoryResult = unborn;
    t.mock.method(lumine.repositories, "getActiveRepository", () => getActiveRepositoryResult);

    const items = buildRepositoryItems([regular, detached, unborn]);

    assert.equal(items.length, 3);
    assert.equal(items[0].repository, unborn);
    assert.partialDeepStrictEqual(
      items.find((item) => item.repository === regular),
      {
        branch: "main",
        current: true,
        upstream: { name: "origin/main", ahead: 2, behind: 1 },
      },
    );
    assert.equal(items.find((item) => item.repository === detached).branch, "1234567");
    assert.equal(items.find((item) => item.repository === unborn).branch, "future");
    for (const itemRepository of [regular, detached, unborn]) {
      assert.equal(itemRepository.ensureStatusSnapshot.mock.callCount(), 0);
      assert.equal(itemRepository.ensureRefsSnapshot.mock.callCount(), 0);
      assert.equal(itemRepository.getRefsSnapshot.mock.callCount(), 0);
    }
  });

  it("keeps a repository reachable before its status loads", (t) => {
    const broken = stubRepository(t, "broken", { initialized: false, files: [] });
    t.mock.method(lumine.repositories, "getActiveRepository", () => null);

    const items = buildRepositoryItems([broken]);

    assert.equal(items.length, 1);
    assert.partialDeepStrictEqual(items[0], {
      repository: broken,
      branch: null,
      current: true,
      status: null,
      upstream: null,
    });
    assert.equal(broken.ensureRefsSnapshot.mock.callCount(), 0);
  });
});

describe("git-center branch checkout groups", () => {
  it("uses the first exact upstream match in snapshot order", () => {
    const BranchListView = require("../../lib/branch-list-view");
    const view = Object.create(BranchListView.prototype);
    const upstream = { ref: "refs/remotes/origin/feature" };
    const [local, remote] = view.buildCheckoutGroups(
      {},
      {
        branches: [
          { name: "work", ref: "refs/heads/work", isHead: false, upstream },
          { name: "current", ref: "refs/heads/current", isHead: true, upstream },
          {
            name: "other",
            ref: "refs/heads/other",
            isHead: false,
            upstream: { ref: "refs/remotes/backup/feature" },
          },
        ],
        remoteBranches: [
          { name: "origin/feature", ref: upstream.ref, remoteName: "origin" },
          {
            name: "origin/HEAD",
            ref: "refs/remotes/origin/HEAD",
            symrefTarget: upstream.ref,
            remoteName: "origin",
          },
          { name: "backup/Feature", ref: "refs/remotes/backup/Feature", remoteName: "backup" },
        ],
      },
      null,
    );

    assert.deepEqual(
      local.map((item) => item.id),
      ["branch:current", "branch:other", "branch:work"],
    );
    assert.deepEqual(
      remote.map((item) => [item.id, item.trackingBranch, item.trackingBranchCurrent]),
      [
        ["remote:backup/Feature", null, false],
        ["remote:origin/feature", "work", false],
      ],
    );
  });
});

describe("git-center", () => {
  let mainModule;
  let repoA;
  let repoB;

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("status-bar");
    mainModule = (await lumine.packages.activatePackage("git-center")).mainModule;

    repoA = await initializeRepository("git-center-a-");
    repoB = await initializeRepository("git-center-b-");
    lumine.repositories.setActiveRepository(repoA.repository);
    await repoA.repository.refreshStatusSnapshot();
    await repoB.repository.refreshStatusSnapshot();
  });

  afterEach(async () => {
    lumine.config.unset("git-center.autoLockRepository");
    lumine.repositories.setActiveRepository(null);
    lumine.repositories.forget(repoA.repository);
    lumine.repositories.forget(repoB.repository);
    await lumine.packages.deactivatePackage("git-center");
    await lumine.packages.deactivatePackage("status-bar");
  });

  it("shows the active repository and branch in the status bar", () => {
    const repositoryView = mainModule.repositoryStatusView;
    const branchView = mainModule.branchStatusView;
    repositoryView.update();
    branchView.update();

    assert.equal(repositoryView.element.style.display, "");
    assert.equal(repositoryView.nameLabel.textContent, path.basename(repoA.workingDirectory));
    assert.equal(branchView.branchLabel.textContent, "main");

    lumine.repositories.setActiveRepository(repoB.repository);
    assert.equal(repositoryView.nameLabel.textContent, path.basename(repoB.workingDirectory));

    lumine.repositories.setActiveRepository(repoB.repository, { pin: true });
    assert.equal(repositoryView.icon.classList.contains("icon-lock"), true);
    assert.equal(repositoryView.icon.classList.contains("icon-repo"), false);
    lumine.repositories.setActiveRepository(null);
  });

  it("keeps the branch tile current without subscribing to full refs", (t) => {
    const BranchStatusView = require("../../lib/branch-status-view");
    const refsInterest = t.mock.method(repoA.repository, "onDidChangeRefsSnapshot");
    const refsRead = t.mock.method(repoA.repository, "getRefsSnapshot");
    const view = new BranchStatusView();
    try {
      view.update();
      assert.equal(view.branchLabel.textContent, "main");
      assert.equal(refsInterest.mock.callCount(), 0);
      assert.equal(refsRead.mock.callCount(), 0);
      assert.equal(repoA.repository.refsSnapshotSubscriberCount, 0);
    } finally {
      view.destroy();
    }
  });

  it("uses fresh status for the tile while full-ref consumers retain their preference", (t) => {
    const current = { name: "origin/current", ahead: 0, behind: 0, gone: true };
    const previous = { name: "origin/previous", ahead: 0, behind: 0 };
    const repository = {
      getStatusSnapshot: () => ({
        initialized: true,
        head: { unborn: false, detached: false },
        upstream: current,
      }),
      getRefsSnapshot: t.mock.fn(
        globalThis.mockResult.value({
          initialized: true,
          branches: [{ isHead: true, upstream: previous }],
        }),
      ),
    };
    assert.equal(headUpstream(repository, { preferStatus: true }), current);
    assert.equal(repository.getRefsSnapshot.mock.callCount(), 0);
    assert.equal(headUpstream(repository), previous);
    for (const head of [{ unborn: true }, { detached: true }]) {
      repository.getStatusSnapshot = () => ({ initialized: true, head, upstream: current });
      assert.equal(headUpstream(repository, { preferStatus: true }), null);
    }
  });

  it("describes tile state and the primary action in plain tooltips", (t) => {
    const add = t.mock.method(lumine.tooltips, "add");
    const repositoryView = mainModule.repositoryStatusView;
    const branchView = mainModule.branchStatusView;
    const titleFor = (element) =>
      globalThis
        .callArgs(add)
        .filter(([target]) => target === element)
        .at(-1)[1].title;
    repositoryView.update();
    branchView.update();
    assert.ok(titleFor(repositoryView.element).includes("Click to select a repository."));
    assert.ok(titleFor(branchView.element).includes("Click to select a branch."));
    assert.ok(!titleFor(repositoryView.element).includes("LMB"));
    assert.ok(!titleFor(repositoryView.element).includes("MMB"));
    lumine.repositories.setActiveRepository(repoA.repository, { pin: true });
    assert.ok(titleFor(repositoryView.element).includes("Repository locked."));
  });

  it("keeps the operation animation and running status across snapshot refreshes", async () => {
    const operations = repoA.repository.getOperations();
    // Current-branch workflows use a real local upstream while the provider
    // below holds their writes, so this exercises routing without a network.
    await operations.setConfig("branch.main.remote", ".");
    await operations.setConfig("branch.main.merge", "refs/heads/main");
    let finishOperation = null;
    let runningOperation = null;
    let pendingOperation = null;
    const operationProvider = lumine.repositories.addOperationProvider({
      createRepositoryOperations() {
        const run = (name) =>
          new Promise((resolve) => {
            runningOperation = name;
            finishOperation = resolve;
          });
        return {
          fetch: () => run("fetch"),
          getOperationRefreshHint: () => "none",
          pull: () => run("pull"),
          push: () => run("push"),
        };
      },
    });
    const branchView = mainModule.branchStatusView;
    globalThis.attachToDOM(branchView.element);
    const cases = [
      {
        animationClass: "animate-rotate",
        iconClass: "icon-sync",
        invoke: () => operations.fetch("origin", null),
        name: "fetch",
      },
      {
        animationClass: "animate-down",
        iconClass: "icon-arrow-down",
        invoke: () => operations.pull("origin", "main"),
        name: "pull",
      },
      {
        animationClass: "animate-up",
        iconClass: "icon-arrow-up",
        invoke: () => operations.push("origin", "main"),
        name: "push",
      },
    ];
    cases.push(
      ...cases.map(({ invoke: _invoke, ...operation }) => ({
        ...operation,
        invoke: () => operations[`${operation.name}Current`](),
      })),
    );

    try {
      for (const operation of cases) {
        runningOperation = null;
        finishOperation = null;
        pendingOperation = operation.invoke();
        await conditionPromise(() => runningOperation === operation.name);

        assert.equal(branchView.branchIcon.classList.contains("icon-git-branch"), false);
        assert.equal(branchView.branchIcon.classList.contains(operation.iconClass), true);
        assert.equal(branchView.branchIcon.classList.contains(operation.animationClass), true);
        assert.equal(branchView.element.getAttribute("aria-busy"), "true");

        const icon = branchView.branchIcon;
        const style = getComputedStyle(icon, "::before");
        if (
          matchMedia("(prefers-reduced-motion: reduce)").matches ||
          icon.closest(".disable-animations")
        ) {
          assert.equal(style.animationName, "none");
        } else {
          const fetch = operation.animationClass === "animate-rotate";
          assert.equal(
            style.animationName,
            fetch ? "git-center-branch-operation-rotate" : "git-center-branch-operation-pulse",
          );
          assert.equal(style.animationIterationCount, "infinite");
          assert.equal(style.animationDuration, fetch ? "1s" : "1.6s");
        }
        const motion = icon.getAnimations({ subtree: true });
        assert.ok(Number(style.opacity) >= 0.39);
        const observer = new MutationObserver(() => {});
        observer.observe(icon, { attributes: true });
        observer.observe(branchView.element, { attributeFilter: ["aria-busy"] });
        observer.observe(branchView.branchLabel, { childList: true });
        branchView.update();
        const changes = observer.takeRecords();
        observer.disconnect();
        assert.equal(changes.length, 0);
        const current = icon.getAnimations({ subtree: true });
        assert.ok(
          motion.every((animation) => current.includes(animation)),
          "preserve the animation phase",
        );
        assert.equal(branchView.element.getAttribute("aria-busy"), "true");

        finishOperation();
        await pendingOperation;

        assert.equal(branchView.branchIcon.classList.contains("icon-git-branch"), true);
        assert.equal(branchView.branchIcon.classList.contains(operation.iconClass), false);
        assert.equal(branchView.branchIcon.classList.contains(operation.animationClass), false);
        assert.equal(getComputedStyle(icon, "::before").animationName, "none");
        assert.equal(branchView.element.hasAttribute("aria-busy"), false);
      }
    } finally {
      finishOperation?.();
      await pendingOperation?.catch(() => {});
      operationProvider.dispose();
    }
  });

  it("keeps the repository tile visible but hides the branch tile without a repository", (t) => {
    const repositoryView = mainModule.repositoryStatusView;
    const branchView = mainModule.branchStatusView;
    const outsideDir = makeWorkdir("git-center-outside-");
    t.mock.method(lumine.repositories, "getActiveRepository", () => null);
    const getActiveRepositoryContextResult = {
      repository: null,
      workingDirectory: outsideDir,
      pinned: false,
    };
    t.mock.method(
      lumine.repositories,
      "getActiveRepositoryContext",
      () => getActiveRepositoryContextResult,
    );

    repositoryView.update();
    branchView.update();

    assert.equal(repositoryView.element.style.display, "");
    assert.equal(repositoryView.element.classList.contains("no-repository"), true);
    assert.equal(repositoryView.nameLabel.textContent, path.basename(outsideDir));
    // There is no branch to switch, so the branch tile hides entirely.
    assert.equal(branchView.element.style.display, "none");

    // Returning to a repository clears the no-repo state and restores the tile.
    const mockResult = repoA.repository;
    lumine.repositories.getActiveRepository.mock.mockImplementation(() => mockResult);
    const mockResult2 = {
      repository: repoA.repository,
      workingDirectory: repoA.workingDirectory,
      pinned: false,
    };
    lumine.repositories.getActiveRepositoryContext.mock.mockImplementation(() => mockResult2);
    repositoryView.update();
    branchView.update();
    assert.equal(repositoryView.element.classList.contains("no-repository"), false);
    assert.equal(repositoryView.nameLabel.textContent, path.basename(repoA.workingDirectory));
    assert.equal(branchView.element.style.display, "");
    assert.equal(branchView.branchLabel.textContent, "main");
  });

  it("cycles repositories with the mouse wheel and toggles the pin with middle click", (t) => {
    const repositoryView = mainModule.repositoryStatusView;
    const repositories = [repoA.repository, repoB.repository];
    const getRepositoriesResult = repositories;
    t.mock.method(lumine.repositories, "getRepositories", () => getRepositoriesResult);

    const wheel = (deltaY) =>
      repositoryView.element.dispatchEvent(new WheelEvent("wheel", { deltaY, cancelable: true }));

    wheel(120);
    const second = lumine.repositories.getActiveRepository();
    assert.ok(repositories.includes(second));
    assert.notEqual(second, repoA.repository);

    wheel(120);
    assert.equal(lumine.repositories.getActiveRepository(), repoA.repository);

    wheel(-120);
    assert.equal(lumine.repositories.getActiveRepository(), second);

    // Small trackpad deltas accumulate instead of switching per event.
    wheel(20);
    assert.equal(lumine.repositories.getActiveRepository(), second);

    const middleClick = () =>
      repositoryView.element.dispatchEvent(
        new MouseEvent("auxclick", { button: 1, cancelable: true }),
      );
    assert.equal(lumine.repositories.isActiveRepositoryPinned(), false);
    middleClick();
    assert.equal(lumine.repositories.isActiveRepositoryPinned(), true);
    assert.equal(lumine.repositories.getActiveRepository(), second);
    middleClick();
    assert.equal(lumine.repositories.isActiveRepositoryPinned(), false);
  });

  it("switches the active repository through the repository picker", async (t) => {
    const coldA = !repoA.repository.getStatusSnapshot().initialized;
    const coldB = !repoB.repository.getStatusSnapshot().initialized;
    const ensureStatusA = t.mock.method(repoA.repository, "ensureStatusSnapshot");
    const ensureStatusB = t.mock.method(repoB.repository, "ensureStatusSnapshot");
    const ensureRefsA = t.mock.method(repoA.repository, "ensureRefsSnapshot");
    const ensureRefsB = t.mock.method(repoB.repository, "ensureRefsSnapshot");
    const refreshRefsA = t.mock.method(repoA.repository, "refreshRefsSnapshot");
    const refreshRefsB = t.mock.method(repoB.repository, "refreshRefsSnapshot");
    await mainModule.getRepositoryListView().toggle();
    const { selectListHost, selectList } = mainModule.repositoryListView;
    assert.equal(selectListHost.isVisible(), true);

    const items = selectList.getItems();
    assert.equal(items[0].auto, true);
    assert.equal(items[0].repoName, "Auto");
    assert.equal(items[1].repository, repoA.repository);
    assert.equal(
      items.some((item) => item.update),
      false,
    );
    const updateRepositories = selectList
      .getAvailableActions()
      .find((action) => action.command === "git-center:update-repositories");
    assert.partialDeepStrictEqual(updateRepositories, {
      name: "Update Repositories",
      context: "dialog",
      group: "List",
    });
    assert.equal(ensureStatusA.mock.callCount(), Number(coldA));
    assert.equal(ensureStatusB.mock.callCount(), Number(coldB));
    assert.equal(ensureRefsA.mock.callCount(), 0);
    assert.equal(ensureRefsB.mock.callCount(), 0);
    assert.equal(refreshRefsA.mock.callCount(), 0);
    assert.equal(refreshRefsB.mock.callCount(), 0);
    const autoElement = Array.from(selectList.getElement().querySelectorAll(".list-group li")).find(
      (element) => element.textContent.includes("Auto"),
    );
    assert.equal(
      autoElement.querySelector(".secondary-line").textContent,
      "The active repository is updated based on the active editor.",
    );
    assert.equal(
      items.slice(2).every((item) => item.current),
      true,
    );

    const separators = Array.from(
      selectList.getElement().querySelectorAll(".list-group > .select-list-separator"),
    );
    assert.equal(separators.length, 1);
    assert.equal(
      separators[0].nextElementSibling.querySelector(".primary-text").textContent,
      path.basename(repoB.workingDirectory),
    );

    const target = items.find((item) => item.repository === repoB.repository);
    assert.ok(target);
    await selectList.selectItemById(target.id);
    await selectList.confirmSelection();

    assert.equal(lumine.repositories.getActiveRepository(), repoB.repository);
    assert.equal(lumine.repositories.isActiveRepositoryPinned(), false);
    assert.equal(selectListHost.isVisible(), false);

    await mainModule.getRepositoryListView().toggle();
    await selectList.selectItemById("action:auto");
    await selectList.confirmSelection();
    assert.equal(lumine.repositories.isActiveRepositoryPinned(), false);
  });

  it("optionally locks a repository selected through the picker", async () => {
    lumine.config.set("git-center.autoLockRepository", true);
    await mainModule.getRepositoryListView().toggle();
    const { selectListHost, selectList } = mainModule.repositoryListView;
    const target = selectList.getItems().find((item) => item.repository === repoB.repository);

    await selectList.selectItemById(target.id);
    await selectList.confirmSelection();

    assert.equal(lumine.repositories.getActiveRepository(), repoB.repository);
    assert.equal(lumine.repositories.isActiveRepositoryPinned(), true);
    assert.equal(selectListHost.isVisible(), false);
  });

  it("keeps the previous page but suspends its actions during a long rescan", async (t) => {
    let finishScan;
    t.mock.method(lumine.repositories, "setProjectRoots", () => {});
    const scanProjectRootsResult = new Promise((resolve) => (finishScan = resolve));
    const scan = t.mock.method(
      lumine.repositories,
      "scanProjectRoots",
      () => scanProjectRootsResult,
    );
    const rescanFinished = new Promise((resolve) => {
      const subscription = lumine.repositories.onDidFinishRescan((event) => {
        subscription.dispose();
        resolve(event);
      });
    });
    const repositoryListView = mainModule.getRepositoryListView();
    await repositoryListView.toggle();
    const selectList = repositoryListView.selectList;
    const items = selectList.getItems();
    await selectList.selectItemById(items[1].id);
    const selected = selectList.getSelectedItem();
    const before = selectList.getElement().querySelectorAll(".list-group li").length;

    assert.equal(
      selectList.getItems().some((item) => item.update),
      false,
    );
    const updateAction = selectList.runAction("git-center:update-repositories");
    await conditionPromise(() => scan.mock.callCount() > 0);
    assert.ok(scan.mock.callCount() > 0);
    assert.equal(repositoryListView.selectListHost.isVisible(), true);
    await conditionPromise(() => selectList.getLoadingState());
    assert.equal(selectList.getLoadingState().message, "Loading repositories…");
    assert.deepEqual(selectList.getItems(), items);
    assert.equal(selectList.getSelectedItem(), selected);
    assert.equal(selectList.getElement().querySelectorAll(".list-group li").length, before);
    assert.equal(selectList.canConfirm(), false);

    finishScan([]);
    await rescanFinished;
    await updateAction;
    await repositoryListView.requestRefresh();
    await Promise.resolve();
    assert.equal(selectList.getLoadingState(), null);
    assert.ok(selectList.getItems().length > 0);
    assert.equal(selectList.canConfirm(), true);
  });

  it("refreshes an open repository picker without moving its scroll position", async (t) => {
    const repositoryListView = mainModule.getRepositoryListView();
    await repositoryListView.toggle();
    const selectList = repositoryListView.selectList;
    const setScrollTop = t.mock.method(selectList, "setScrollTop", () => {});
    const setSections = t.mock.method(selectList, "setSections");
    const item = selectList.getItems().find((entry) => entry.repository === repoA.repository);
    const row = Array.from(selectList.getElement().querySelectorAll(".list-group li")).find(
      (element) => element.textContent.includes(item.repoName),
    );

    fs.writeFileSync(path.join(repoA.workingDirectory, "new.txt"), "new\n");
    await repoA.repository.refreshStatusSnapshot();
    await conditionPromise(() => item.status?.added === 1);
    assert.equal(item.status.added, 1);
    assert.equal(row.querySelector(".status-added").textContent, "+1");
    assert.equal(selectList.getElement().contains(row), true);
    assert.equal(setSections.mock.callCount(), 0);
    assert.equal(setScrollTop.mock.callCount(), 0);

    repositoryListView.hide();
    const scheduled = t.mock.method(repositoryListView, "scheduleStatusUpdate");
    fs.writeFileSync(path.join(repoA.workingDirectory, "another.txt"), "another\n");
    await repoA.repository.refreshStatusSnapshot();
    assert.equal(scheduled.mock.callCount(), 0);
  });

  it("coalesces a burst of repository-list refresh requests", async (t) => {
    const repositoryListView = mainModule.getRepositoryListView();
    await repositoryListView.toggle();
    t.mock.method(repositoryListView, "requestRefresh");

    repositoryListView.scheduleRefresh();
    repositoryListView.scheduleRefresh();
    repositoryListView.scheduleRefresh();
    await conditionPromise(() => repositoryListView.requestRefresh.mock.callCount() > 0);
    await repositoryListView.requestRefresh.mock.calls.at(-1).result;

    assert.equal(repositoryListView.requestRefresh.mock.callCount(), 1);
  });

  it("publishes names before cold reads and incrementally hydrates bounded batches", async (t) => {
    const pending = [];
    const repositories = Array.from({ length: 8 }, (_, index) => {
      let status = { initialized: false };
      return {
        getWorkingDirectory: () => path.join(os.tmpdir(), "cold-repo-" + index),
        getStatusSnapshot: () => status,
        onDidChangeStatusSnapshot: () => ({ dispose() {} }),
        ensureStatusSnapshot() {
          const { promise, resolve } = Promise.withResolvers();
          pending.push(() => {
            status = {
              ...statusSnapshot([]),
              head: { name: "main", detached: false, unborn: false },
            };
            resolve(status);
          });
          return promise;
        },
      };
    });
    const getRepositoriesResult2 = repositories;
    t.mock.method(lumine.repositories, "getRepositories", () => getRepositoriesResult2);
    const view = mainModule.getRepositoryListView();
    const reload = t.mock.method(view.selectList, "reload");
    await view.toggle();
    try {
      const cold = view.selectList.getItems().filter(({ repository }) => repository);
      assert.deepEqual(
        cold.map(({ repoName }) => repoName),
        Array.from({ length: 8 }, (_, index) => "cold-repo-" + index),
      );
      assert.equal(
        cold.every(({ branch }) => branch === null),
        true,
      );
      assert.equal(pending.length, 3);

      pending[0]();
      await conditionPromise(() => view.selectList.getItems()[1].branch === "main");
      assert.equal(pending.length, 4);
      assert.equal(view.selectList.getItems()[2], cold[1]);
      assert.equal(reload.mock.callCount(), 0);
    } finally {
      view.hide();
      for (const resolve of pending) resolve();
    }
    await Promise.resolve();
    assert.equal(pending.length, 4);
  });

  it("finishes a cold status load after the repository picker closes", async (t) => {
    const initial = { initialized: false, files: [] };
    const loaded = {
      ...statusSnapshot([]),
      head: { name: "main", oid: "1111111", detached: false, unborn: false },
      upstream: null,
    };
    let current = initial;
    let resolveColdLoad;
    let coldLoads = 0;
    const statusListeners = new Set();
    const fakeRepository = {
      getWorkingDirectory: () => path.join(os.tmpdir(), "cold-repository"),
      getStatusSnapshot: () => current,
      getRefsSnapshot: t.mock.fn(),
      getShortHead: () => (current.initialized ? current.head.name : ""),
      ensureStatusSnapshot: t.mock.fn(() => {
        if (current.initialized) return Promise.resolve(current);
        coldLoads++;
        return new Promise((resolve) => {
          resolveColdLoad = () => {
            current = loaded;
            for (const listener of statusListeners) listener(current);
            resolve(current);
          };
        });
      }),
      ensureRefsSnapshot: t.mock.fn(),
      onDidChangeStatusSnapshot(callback) {
        statusListeners.add(callback);
        return { dispose: () => statusListeners.delete(callback) };
      },
      onDidChangeRefsSnapshot() {
        return { dispose() {} };
      },
    };
    const getRepositoriesResult3 = [fakeRepository];
    t.mock.method(lumine.repositories, "getRepositories", () => getRepositoriesResult3);

    const repositoryListView = mainModule.getRepositoryListView();
    const opening = repositoryListView.toggle();
    await conditionPromise(() => typeof resolveColdLoad === "function");
    assert.equal(repositoryListView.selectListHost.isVisible(), true);

    repositoryListView.hide();
    resolveColdLoad();
    await opening;

    assert.equal(repositoryListView.selectListHost.isVisible(), false);
    assert.equal(current, loaded);
    assert.equal(coldLoads, 1);
    assert.equal(fakeRepository.ensureRefsSnapshot.mock.callCount(), 0);
    assert.equal(fakeRepository.getRefsSnapshot.mock.callCount(), 0);

    await repositoryListView.toggle();
    const item = repositoryListView.selectList
      .getItems()
      .find((entry) => entry.repository === fakeRepository);
    assert.equal(item.branch, "main");
    assert.equal(coldLoads, 1);
  });

  it("checks out a branch through the branch picker", async () => {
    await repoA.repository.getOperations().checkout("feature", { createNew: true });
    await repoA.repository.getOperations().checkout("main");
    await repoA.repository.refreshRefsSnapshot();

    await mainModule.getBranchListView().toggle();
    const selectList = mainModule.branchListView.selectList;
    assert.equal(mainModule.branchListView.selectListHost.isVisible(), true);

    const items = selectList.getItems();
    assert.deepEqual(
      items.slice(0, 3).map((item) => item.branch),
      ["Create new branch...", "Create new branch from...", "Checkout detached..."],
    );
    assert.equal(
      items.filter((item) => !item.action).every((item) => item.repository === repoA.repository),
      true,
    );
    const target = items.find((item) => item.branch === "feature");
    assert.ok(target);
    const didChangeRefs = new Promise((resolve) => {
      const subscription = repoA.repository.onDidChangeRefsSnapshot(() => {
        subscription.dispose();
        resolve();
      });
    });
    await selectList.selectItemById(target.id);
    await selectList.confirmSelection();
    await didChangeRefs;
    assert.equal(repoA.repository.getRefsSnapshot().head.name, "feature");
  });

  it("loads refs only for the active repository in the branch picker", async (t) => {
    const ensureRefsA = t.mock.method(repoA.repository, "refreshRefsSnapshot");
    const ensureRefsB = t.mock.method(repoB.repository, "refreshRefsSnapshot");

    await mainModule.getBranchListView().toggle();

    assert.ok(ensureRefsA.mock.callCount() > 0);
    assert.equal(ensureRefsB.mock.callCount(), 0);
  });

  it("refreshes idle refs once when the branch picker opens and again after reopening", async (t) => {
    await repoA.repository.refreshRefsSnapshot();
    const view = mainModule.getBranchListView();
    const refresh = t.mock.method(repoA.repository, "refreshRefsSnapshot");
    assert.equal(refresh.mock.callCount(), 0);
    await externalGit(["branch", "created-while-closed"], repoA.workingDirectory);
    assert.equal(
      repoA.repository
        .getRefsSnapshot()
        .branches.some((branch) => branch.name === "created-while-closed"),
      false,
    );
    await view.toggle();
    assert.equal(refresh.mock.callCount(), 1);
    assert.equal(
      view.selectList.getItems().some((item) => item.branch === "created-while-closed"),
      true,
    );
    await view.toggle();
    assert.equal(repoA.repository.refsSnapshotSubscriberCount, 0);
    refresh.mock.resetCalls();
    await externalGit(["branch", "created-after-close"], repoA.workingDirectory);
    assert.equal(refresh.mock.callCount(), 0);
    await view.toggle();
    assert.equal(refresh.mock.callCount(), 1);
    assert.equal(
      view.selectList.getItems().some((item) => item.branch === "created-after-close"),
      true,
    );
  });

  it("refreshes the worktree picker after external changes while it was closed", async (t) => {
    await repoA.repository.refreshRefsSnapshot();
    const view = mainModule.getWorktreeListView();
    const refresh = t.mock.method(repoA.repository, "refreshRefsSnapshot");
    const worktree = path.join(makeWorkdir("git-center-external-worktree-"), "linked");
    await externalGit(
      ["worktree", "add", "-b", "external-worktree", worktree],
      repoA.workingDirectory,
    );
    assert.equal(refresh.mock.callCount(), 0);
    await view.toggle();
    assert.equal(refresh.mock.callCount(), 1);
    assert.equal(
      view.selectList.getItems().some((item) => item.path === worktree),
      true,
    );
    await view.toggle();
    assert.equal(repoA.repository.refsSnapshotSubscriberCount, 0);
    refresh.mock.resetCalls();
    await externalGit(["worktree", "remove", worktree], repoA.workingDirectory);
    assert.equal(refresh.mock.callCount(), 0);
    await view.toggle();
    assert.equal(refresh.mock.callCount(), 1);
    assert.equal(
      view.selectList.getItems().some((item) => item.path === worktree),
      false,
    );
  });

  it("lists local branches, remote branches, and tags with last-commit details", async (t) => {
    const operations = repoA.repository.getOperations();
    const remoteDir = makeWorkdir("git-center-checkout-remote-");
    await lumine.repositories.executeGit(
      ["init", "--bare", "--initial-branch=main", "."],
      remoteDir,
    );
    await operations.addRemote("origin", remoteDir);
    await operations.push("origin", "main", { setUpstream: true });

    await operations.checkout("remote-only", { createNew: true });
    await operations.push("origin", "remote-only");
    await operations.checkout("main");
    await lumine.repositories.executeGit(["branch", "-D", "remote-only"], repoA.workingDirectory);
    await lumine.repositories.executeGit(
      ["tag", "-a", "v1.0.0", "-m", "Release v1.0.0"],
      repoA.workingDirectory,
    );
    await repoA.repository.refreshRefsSnapshot();

    const branchListView = mainModule.getBranchListView();
    await branchListView.toggle();
    const selectList = branchListView.selectList;
    const refs = selectList.getItems().filter((item) => !item.action);

    assert.deepEqual(
      refs.map((item) => item.kind),
      ["local", "remote", "remote", "tag"],
    );
    assert.deepEqual(
      refs.map((item) => item.branch),
      ["main", "origin/main", "origin/remote-only", "v1.0.0"],
    );
    assert.equal(
      refs.every((item) => item.lastCommit?.subject === "Initial commit"),
      true,
    );

    const separators = Array.from(
      selectList.getElement().querySelectorAll(".list-group > .select-list-separator"),
    );
    assert.equal(separators.length, 3);
    const firstRowsAfterSeparators = separators.map((separator) =>
      separator.nextElementSibling.querySelector(".primary-text").textContent.trim(),
    );
    assert.match(firstRowsAfterSeparators[0], /^main /);
    assert.match(firstRowsAfterSeparators[1], /^origin\/main /);
    assert.match(firstRowsAfterSeparators[2], /^v1\.0\.0 /);
    // The rules are the whole of the grouping: no kind carries a label.
    assert.equal(selectList.getElement().querySelector(".git-center-ref-group"), null);

    const mainRow = Array.from(selectList.getElement().querySelectorAll(".list-group li")).find(
      (element) =>
        element
          .querySelector(".primary-line.icon-git-branch .primary-text")
          ?.textContent.startsWith("main "),
    );
    const shortHead = repoA.repository.getRefsSnapshot().head.oid.slice(0, 7);
    assert.match(
      mainRow.querySelector(".git-center-ref-time").textContent.trim(),
      /^(?:now|in \d+ \w+|\d+ \w+ ago)$/,
    );
    assert.equal(
      mainRow.querySelector(".secondary-line").textContent,
      `Git Center Specs • ${shortHead} • Initial commit`,
    );

    const checkoutResult = Promise.resolve();
    t.mock.method(operations, "checkout", () => checkoutResult);
    branchListView.confirmCheckoutItem(refs.find((item) => item.branch === "origin/main"));
    assert.equal(operations.checkout.mock.callCount(), 0);

    await selectList.selectItemById("remote:origin/remote-only");
    await selectList.confirmSelection();
    globalThis.assertCalledWith(operations.checkout, "remote-only", {
      createNew: true,
      track: true,
      startPoint: "origin/remote-only",
    });

    branchListView.confirmCheckoutItem(refs.find((item) => item.kind === "tag"));
    globalThis.assertCalledWith(operations.checkout, "refs/tags/v1.0.0", { detach: true });
  });

  it("refreshes an open branch picker without moving its scroll position", async (t) => {
    const branchListView = mainModule.getBranchListView();
    await branchListView.toggle();
    const selectList = branchListView.selectList;
    const port = selectList.getElement().querySelector(".list-group");
    port.style.cssText = "height:48px;max-height:48px;overflow:auto";
    await new Promise(requestAnimationFrame);
    selectList.setScrollTop(53);
    assert.equal(selectList.getScrollTop(), 53);
    t.mock.method(branchListView, "requestBranchRefresh");

    await lumine.repositories.executeGit(["branch", "feature"], repoA.workingDirectory);
    await repoA.repository.refreshRefsSnapshot();
    assert.ok(branchListView.requestBranchRefresh.mock.callCount() > 0);
    await branchListView.requestBranchRefresh.mock.calls.at(-1).result;

    assert.equal(
      selectList.getItems().some((item) => item.branch === "feature"),
      true,
    );
    await new Promise(requestAnimationFrame);
    assert.equal(selectList.getScrollTop(), 53);
  });

  it("awaits one kept-open checkout and refreshes the current branch before another choice", async (t) => {
    const operations = repoA.repository.getOperations();
    await operations.checkout("feature", { createNew: true });
    await operations.checkout("main");
    const view = mainModule.getBranchListView();
    await view.toggle();
    const list = view.selectList;
    await list.runAction("select-list:toggle-keep-open");
    await list.setQuery("feature");
    await list.selectItemById("branch:feature");
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const original = operations.checkout.bind(operations);
    const checkout = t.mock.method(operations, "checkout", async (...args) => {
      await gate;
      return original(...args);
    });
    const first = list.confirmSelection();
    const second = list.confirmSelection();
    await conditionPromise(() => checkout.mock.callCount() === 1);
    assert.equal(list.isActionPending(), true);
    release();
    await Promise.all([first, second]);
    await conditionPromise(
      () =>
        !list.isFiltering() && list.getItems().find((item) => item.branch === "feature")?.current,
    );
    assert.equal(checkout.mock.callCount(), 1);
    assert.equal(list.getQuery(), "feature");
    assert.equal(list.getSelectedItem().id, "branch:feature");
    assert.equal(view.selectListHost.isVisible(), true);

    await list.setQuery("");
    await list.selectItemById("branch:main");
    await list.confirmSelection();
    assert.equal((await repoA.repository.ensureRefsSnapshot()).head.name, "main");
    assert.equal(view.selectListHost.isVisible(), true);
  });

  it("shows working-tree counts on the repository tile and in the picker", async () => {
    const operations = repoA.repository.getOperations();
    const filePath = (name) => path.join(repoA.workingDirectory, name);

    fs.writeFileSync(filePath("doomed.txt"), "doomed\n");
    await operations.stageFiles(["doomed.txt"]);
    await operations.commit("Add a file to delete");

    fs.unlinkSync(filePath("doomed.txt"));
    fs.writeFileSync(filePath("file.txt"), "changed\n");
    fs.writeFileSync(filePath("untracked.txt"), "new\n");
    await repoA.repository.refreshStatusSnapshot();

    const repositoryView = mainModule.repositoryStatusView;
    repositoryView.update();
    assert.deepEqual(chipTexts(repositoryView.statusLabel), ["+1", "~1", "-1"]);
    assert.equal(chipClass(repositoryView.statusLabel, "+1"), "git-center-count status-added");
    assert.equal(chipClass(repositoryView.statusLabel, "-1"), "git-center-count status-removed");
    const chip = repositoryView.statusLabel.firstElementChild;
    repositoryView.update();
    assert.ok(repositoryView.statusLabel.firstElementChild === chip, "keep unchanged file counts");
    const countStyle = getComputedStyle(repositoryView.statusLabel.firstElementChild);
    assert.equal(countStyle.fontSize, getComputedStyle(repositoryView.nameLabel).fontSize);

    await mainModule.getRepositoryListView().toggle();
    const selectList = mainModule.repositoryListView.selectList;
    const row = Array.from(selectList.getElement().querySelectorAll(".list-group li")).find(
      (element) => element.textContent.includes(path.basename(repoA.workingDirectory)),
    );
    const trailing = row.querySelector(".trailing-block");
    assert.deepEqual(chipTexts(trailing), ["+1", "~1", "-1", "main"]);
  });

  it("takes its chip colors from core rather than defining its own", async () => {
    // The package deliberately ships no color rule for file status; the chips
    // carry core's shared `status-*` classes instead. Nothing else asserts that
    // those stylesheets actually reach this markup, or that the per-window
    // colorize toggle still switches them off.
    fs.writeFileSync(path.join(repoA.workingDirectory, "file.txt"), "changed\n");
    fs.writeFileSync(path.join(repoA.workingDirectory, "untracked.txt"), "new\n");
    await repoA.repository.refreshStatusSnapshot();

    globalThis.attachToDOM(lumine.workspace.getElement());
    await mainModule.getRepositoryListView().toggle();
    const selectList = mainModule.repositoryListView.selectList;
    globalThis.attachToDOM(selectList.getElement());

    const row = Array.from(selectList.getElement().querySelectorAll(".list-group li")).find(
      (element) => element.textContent.includes(path.basename(repoA.workingDirectory)),
    );

    const line = row.querySelector(".primary-line").getBoundingClientRect();
    const label = row.querySelector(".primary-text").getBoundingClientRect();
    const trailing = row.querySelector(".trailing-block").getBoundingClientRect();
    assert.ok(label.right <= trailing.left);
    assert.ok(trailing.right <= line.right);
    for (const chip of row.querySelector(".trailing-block").children) {
      const rect = chip.getBoundingClientRect();
      assert.ok(rect.top >= line.top);
      assert.ok(rect.bottom <= line.bottom);
      assert.ok(Math.abs(rect.top + rect.height / 2 - (line.top + line.height / 2)) <= 1);
    }

    const colorOf = (selector) => getComputedStyle(row.querySelector(selector)).color;
    const plain = colorOf(".primary-text");
    assert.notEqual(colorOf(".status-added"), plain);
    assert.notEqual(colorOf(".status-modified"), plain);
    assert.notEqual(colorOf(".status-added"), colorOf(".status-modified"));

    // `git:colorize-toggle` flips this class on the body; core's zero-specificity
    // guard has to take the chips down with everything else.
    document.body.classList.add("git-colorize-disabled");
    try {
      assert.equal(colorOf(".status-added"), plain);
    } finally {
      document.body.classList.remove("git-colorize-disabled");
    }
  });

  it("shows upstream divergence once a branch is tracking a remote", async () => {
    const operations = repoA.repository.getOperations();
    const remoteDir = makeWorkdir("git-center-remote-");
    await lumine.repositories.executeGit(
      ["init", "--bare", "--initial-branch=main", "."],
      remoteDir,
    );
    await operations.addRemote("origin", remoteDir);
    await operations.push("origin", "main", { setUpstream: true });

    fs.writeFileSync(path.join(repoA.workingDirectory, "ahead.txt"), "ahead\n");
    await operations.stageFiles(["ahead.txt"]);
    await operations.commit("Commit that the remote does not have");
    await operations.setConfig("status.aheadBehind", "false");
    await repoA.repository.refreshStatusSnapshot();
    await repoA.repository.refreshRefsSnapshot();

    const snapshot = repoA.repository.getStatusSnapshot();
    assert.equal(snapshot.upstream.name, "origin/main");
    assert.equal(snapshot.upstream.ahead, 1);
    assert.equal(snapshot.upstream.behind, 0);

    const branchView = mainModule.branchStatusView;
    branchView.update();
    assert.deepEqual(chipTexts(branchView.divergenceLabel), ["↑1"]);
    const direction = branchView.divergenceLabel.querySelector(".git-center-direction");
    assert.equal(direction.textContent, "↑");
    branchView.update();
    assert.ok(
      direction.parentElement?.parentElement === branchView.divergenceLabel,
      "keep unchanged upstream counts",
    );
    globalThis.attachToDOM(branchView.element);
    assert.ok(
      parseFloat(getComputedStyle(direction).fontSize) >
        parseFloat(getComputedStyle(branchView.branchLabel).fontSize),
    );

    // The branch picker reads its counts per branch, from the refs snapshot.
    await mainModule.getBranchListView().toggle();
    const selectList = mainModule.branchListView.selectList;
    const item = selectList.getItems().find((entry) => entry.branch === "main");
    assert.equal(item.upstream.name, "origin/main");
    assert.equal(item.upstream.ahead, 1);

    const row = Array.from(selectList.getElement().querySelectorAll(".list-group li")).find(
      (element) =>
        element
          .querySelector(".primary-line.icon-git-branch .primary-text")
          ?.textContent.startsWith("main "),
    );
    assert.ok(row.querySelector(".secondary-line").textContent.includes("Commit that the remote"));
    assert.deepEqual(chipTexts(row.querySelector(".trailing-block")), ["↑1", "current"]);
  });

  it("reports a deleted upstream instead of claiming the branch is up to date", async () => {
    // The tile keeps working when the initialized refs snapshot predates a
    // prune: current status alone identifies the missing upstream commit.
    const operations = repoA.repository.getOperations();
    const remoteDir = makeWorkdir("git-center-gone-remote-");
    await lumine.repositories.executeGit(
      ["init", "--bare", "--initial-branch=main", "."],
      remoteDir,
    );
    await operations.addRemote("origin", remoteDir);
    await operations.push("origin", "main", { setUpstream: true });
    await repoA.repository.refreshRefsSnapshot();
    const previousRefs = repoA.repository.getRefsSnapshot();

    // Delete the branch on the remote and prune, leaving the tracking config.
    await externalGit(["branch", "-D", "main"], remoteDir);
    await externalGit(["fetch", "--prune", "origin"], repoA.workingDirectory);
    await repoA.repository.refreshStatusSnapshot();

    const snapshot = repoA.repository.getStatusSnapshot();
    const refsUpstream = repoA.repository
      .getRefsSnapshot()
      .branches.find((branch) => branch.isHead).upstream;
    assert.equal(repoA.repository.getRefsSnapshot(), previousRefs);
    assert.equal(snapshot.upstream && snapshot.upstream.ahead, 0);
    assert.equal(snapshot.upstream && snapshot.upstream.behind, 0);
    assert.equal(snapshot.upstream.gone, true);
    assert.equal(refsUpstream.gone, false);

    const branchView = mainModule.branchStatusView;
    branchView.update();
    assert.deepEqual(chipTexts(branchView.divergenceLabel), ["gone"]);
    assert.ok(branchView.branchTooltipDisposable);
  });

  it("does not label an existing unborn upstream as gone", async () => {
    const directory = makeWorkdir("git-center-unborn-upstream-");
    const repository = await lumine.repositories.initialize(directory, { initialBranch: "future" });
    try {
      const operations = repository.getOperations();
      await operations.addRemote("origin", repoA.workingDirectory);
      await operations.setConfig("branch.future.remote", "origin");
      await operations.setConfig("branch.future.merge", "refs/heads/main");
      await lumine.repositories.executeGit(["fetch", "origin", "main"], directory);
      await repository.refreshStatusSnapshot();
      const snapshot = repository.getStatusSnapshot();
      assert.equal(snapshot.head.unborn, true);
      assert.equal(snapshot.upstream.name, "origin/main");
      assert.equal(snapshot.upstream.gone, undefined);
      lumine.repositories.setActiveRepository(repository);
      mainModule.branchStatusView.update();
      assert.equal(mainModule.branchStatusView.branchLabel.textContent, "future");
      assert.deepEqual(chipTexts(mainModule.branchStatusView.divergenceLabel), []);
      assert.equal(headUpstream(repository, { preferStatus: true }), null);
    } finally {
      lumine.repositories.setActiveRepository(repoA.repository);
      lumine.repositories.forget(repository);
    }
  });

  it("enters the repository list at either end when nothing is active", (t) => {
    const repositoryView = mainModule.repositoryStatusView;
    const sorted = [repoA.repository, repoB.repository].sort((a, b) =>
      path.basename(a.getWorkingDirectory()).localeCompare(path.basename(b.getWorkingDirectory())),
    );
    const getRepositoriesResult4 = sorted;
    t.mock.method(lumine.repositories, "getRepositories", () => getRepositoriesResult4);
    t.mock.method(lumine.repositories, "getActiveRepository", () => null);
    t.mock.method(lumine.repositories, "setActiveRepository", () => {});

    // Stepping off "no active repository" must not skip past the far end.
    repositoryView.cycleRepository(-1);
    globalThis.assertCalledWith(
      lumine.repositories.setActiveRepository,
      sorted[sorted.length - 1],
      {
        pin: false,
      },
    );

    repositoryView.cycleRepository(1);
    globalThis.assertCalledWith(lumine.repositories.setActiveRepository, sorted[0], { pin: false });
  });

  it("leaves branch actions on one line and shows commit details below refs", async () => {
    await mainModule.getBranchListView().toggle();
    const selectList = mainModule.branchListView.selectList;
    const rows = Array.from(
      selectList.getElement().querySelectorAll(".list-group > li:not(.select-list-separator)"),
    );

    // The three action rows carry no secondary line, so they stay compact.
    for (const row of rows.slice(0, 3)) {
      assert.equal(row.classList.contains("two-lines"), false);
      assert.equal(row.querySelector(".secondary-line"), null);
    }

    const branchRow = rows[3];
    assert.equal(branchRow.classList.contains("two-lines"), true);
    assert.match(
      branchRow.querySelector(".secondary-line").textContent,
      /^Git Center Specs • [0-9a-f]{7} • Initial commit$/,
    );
  });

  it("creates branches from HEAD or another ref and checks out detached", async (t) => {
    const branchListView = mainModule.getBranchListView();
    const operations = repoA.repository.getOperations();
    const checkoutResult2 = Promise.resolve();
    t.mock.method(operations, "checkout", () => checkoutResult2);

    branchListView.performAction("create");
    const nameInputDialog = branchListView.branchNameDialog.inputDialog;
    assert.equal(nameInputDialog.getInfoMessage(), "Please provide a new branch name");
    assert.equal(nameInputDialog.getPlaceholderText(), "");
    nameInputDialog.getQueryEditor().setText("new-branch");
    await lumine.commands.dispatch(nameInputDialog.getElement(), "core:confirm");
    globalThis.assertCalledWith(operations.checkout, "new-branch", { createNew: true });

    await branchListView.showReferenceList("create-from", repoA.repository);
    assert.equal(branchListView.referenceList.supportsKeepOpen(), false);
    assert.ok(
      !branchListView.referenceList
        .getAvailableActions()
        .map(({ command }) => command)
        .includes("select-list:toggle-keep-open"),
    );
    const main = branchListView.referenceList.getItems().find((item) => item.reference === "main");
    await branchListView.referenceList.selectItemById(main.id);
    await branchListView.referenceList.confirmSelection();
    nameInputDialog.getQueryEditor().setText("from-main");
    await lumine.commands.dispatch(nameInputDialog.getElement(), "core:confirm");
    globalThis.assertCalledWith(operations.checkout, "from-main", {
      createNew: true,
      startPoint: "main",
    });

    await branchListView.showReferenceList("detach", repoA.repository);
    assert.equal(branchListView.referenceList.supportsKeepOpen(), true);
    const detachedMain = branchListView.referenceList
      .getItems()
      .find((item) => item.reference === "main");
    await branchListView.referenceList.selectItemById(detachedMain.id);
    await branchListView.referenceList.confirmSelection();
    globalThis.assertCalledWith(operations.checkout, "main", { detach: true });
  });

  describe("worktrees", () => {
    let worktreePath;

    beforeEach(async () => {
      worktreePath = await addWorktree(repoA.repository, "git-center-wt-", "feature");
    });

    it("lists every worktree with its branch, and marks the current one", async () => {
      await mainModule.getWorktreeListView().toggle();
      const selectList = mainModule.worktreeListView.selectList;

      const worktrees = selectList.getItems().filter((item) => !item.action);
      assert.deepEqual(
        worktrees.map((item) => item.branch),
        ["main", "feature"],
      );
      assert.deepEqual(
        worktrees.map((item) => item.current),
        [true, false],
      );
      assert.equal(worktrees[1].path, worktreePath);

      const rows = Array.from(
        selectList.getElement().querySelectorAll(".list-group > li:not(.select-list-separator)"),
      );
      // The two action rows stay compact; a worktree carries its path below.
      assert.equal(rows[0].classList.contains("two-lines"), false);
      assert.equal(rows[2].querySelector(".secondary-line").textContent, repoA.workingDirectory);
      assert.equal(rows[3].querySelector(".secondary-line").textContent, worktreePath);
      assert.ok(chipTexts(rows[2].querySelector(".trailing-block")).includes("current"));
      assert.ok(chipTexts(rows[3].querySelector(".trailing-block")).includes("feature"));
    });

    it("offers only the actions that apply to each worktree-picker row", async () => {
      const worktreeListView = mainModule.getWorktreeListView();
      await worktreeListView.toggle();
      const selectList = worktreeListView.selectList;
      const actionsFor = async (item) => {
        await selectList.selectItem(item);
        return selectList.getAvailableActions();
      };

      let actions = await actionsFor(
        selectList.getItems().find((item) => item.action === "create"),
      );
      assert.deepEqual(
        actions.map((action) => action.command),
        ["git-center:create-worktree", "select-list:toggle-keep-open"],
      );
      assert.equal(actions[0].primary, true);

      actions = await actionsFor(selectList.getItems().find((item) => item.action === "prune"));
      assert.deepEqual(
        actions.map((action) => action.command),
        ["git-center:prune-worktrees", "select-list:toggle-keep-open"],
      );
      assert.equal(actions[0].primary, true);

      const worktree = selectList.getItems().find((item) => item.path === worktreePath);
      actions = await actionsFor(worktree);
      assert.deepEqual(
        actions.map((action) => action.command),
        [
          "git-center:open-worktree-in-this-window",
          "git-center:open-worktree-with",
          "git-center:open-worktree-external",
          "git-center:show-worktree-in-folder",
          "git-center:open-worktree-in-new-window",
          "git-center:add-worktree-to-window",
          "git-center:lock-worktree",
          "git-center:move-worktree",
          "git-center:remove-worktree",
          "select-list:toggle-keep-open",
        ],
      );
      assert.equal(actions[0].primary, true);
      assert.equal(
        actions.some((action) => action.command === "git-center:unlock-worktree"),
        false,
      );

      worktree.locked = true;
      actions = selectList.getAvailableActions();
      assert.equal(
        actions.some((action) => action.command === "git-center:lock-worktree"),
        false,
      );
      assert.equal(
        actions.some((action) => action.command === "git-center:unlock-worktree"),
        true,
      );

      await selectList.selectNone();
      assert.deepEqual(
        selectList.getAvailableActions().map((action) => action.command),
        ["select-list:toggle-keep-open"],
      );
    });

    it("dispatches each semantic worktree primary action once", async (t) => {
      const worktreeListView = mainModule.getWorktreeListView();
      await worktreeListView.toggle();
      const selectList = worktreeListView.selectList;
      const confirm = t.mock.method(worktreeListView, "confirmWorktree", () => {});
      const perform = t.mock.method(worktreeListView, "performAction", () => {});

      const worktree = selectList.getItems().find((item) => item.path === worktreePath);
      await selectList.selectItem(worktree);
      await selectList.runAction("git-center:open-worktree-in-this-window", { source: "spec" });
      assert.deepEqual(globalThis.callArgs(confirm), [[worktree]]);

      const create = selectList.getItems().find((item) => item.action === "create");
      await selectList.selectItem(create);
      await selectList.runAction("git-center:create-worktree", { source: "spec" });
      assert.deepEqual(globalThis.callArgs(perform), [["create"]]);

      const prune = selectList.getItems().find((item) => item.action === "prune");
      await selectList.selectItem(prune);
      await selectList.runAction("git-center:prune-worktrees", { source: "spec" });
      globalThis.assertCalledWith(perform, "prune");
      assert.equal(perform.mock.callCount(), 2);
    });

    // Every `update({items})` re-filters, and re-filtering selects the first
    // row. A status snapshot arriving while the list is open is ambient, not
    // user navigation, so it must leave the highlight where the user put it —
    // otherwise an item action lands on a row nobody chose.
    it("keeps the highlighted row across an ambient refresh", async () => {
      const worktreeListView = mainModule.getWorktreeListView();
      await worktreeListView.toggle();
      const selectList = worktreeListView.selectList;
      await selectList.selectItem(
        selectList.getItems().find((entry) => entry.path === worktreePath),
      );
      assert.equal(selectList.getSelectedItem().path, worktreePath);

      await repoA.repository.refreshStatusSnapshot();
      await worktreeListView.requestRefresh();

      assert.equal(selectList.getSelectedItem().path, worktreePath);
    });

    it("opens the selected worktree in this window, alongside it, or in a new window", async (t) => {
      t.mock.method(lumine.project, "setState", () => {});
      t.mock.method(lumine.project, "addPaths", () => {});
      t.mock.method(lumine.application, "openWindow", () => {});

      const worktreeListView = mainModule.getWorktreeListView();
      await worktreeListView.toggle();
      const item = worktreeListView.selectList
        .getItems()
        .find((entry) => entry.path === worktreePath);

      await worktreeListView.selectList.selectItemById(item.id);
      await worktreeListView.selectList.confirmSelection();
      globalThis.assertCalledWith(lumine.project.setState, [worktreePath]);

      worktreeListView.openSelected(item, "add");
      globalThis.assertCalledWith(lumine.project.addPaths, [worktreePath], { mustExist: true });

      worktreeListView.openSelected(item, "new-window");
      globalThis.assertCalledWith(lumine.application.openWindow, {
        pathsToOpen: [worktreePath],
        newWindow: true,
      });
    });

    it("locks, unlocks, and removes a worktree through the item actions", async () => {
      const worktreeListView = mainModule.getWorktreeListView();
      await worktreeListView.toggle();
      const selectList = worktreeListView.selectList;
      const selectWorktree = () =>
        selectList.selectItem(selectList.getItems().find((entry) => entry.path === worktreePath));
      await selectWorktree();
      const item = selectList.getSelectedItem();

      await selectList.runAction("git-center:lock-worktree", { source: "spec" });
      const dialog = worktreeListView.textDialog.inputDialog;
      dialog.getQueryEditor().setText("held for the spec");
      await lumine.commands.dispatch(dialog.getElement(), "core:confirm");
      await repoA.repository.refreshRefsSnapshot();
      const locked = repoA.repository
        .getRefsSnapshot()
        .worktrees.find((entry) => entry.branch === "refs/heads/feature");
      assert.equal(locked.locked, true);
      assert.equal(locked.lockedReason, "held for the spec");

      await worktreeListView.unlockSelected(item);
      await repoA.repository.refreshRefsSnapshot();
      assert.equal(
        repoA.repository
          .getRefsSnapshot()
          .worktrees.find((entry) => entry.branch === "refs/heads/feature").locked,
        false,
      );

      await worktreeListView.removeSelected(item);
      await repoA.repository.refreshRefsSnapshot();
      assert.deepEqual(
        repoA.repository.getRefsSnapshot().worktrees.map((entry) => entry.branch),
        ["refs/heads/main"],
      );
    });

    // Git allows one worktree per branch and fails the checkout outright, so
    // the row has to say so before Enter rather than after.
    it("marks a branch held by another worktree and routes to it instead of checking out", async (t) => {
      const operations = repoA.repository.getOperations();
      const checkoutResult3 = Promise.resolve();
      t.mock.method(operations, "checkout", () => checkoutResult3);
      t.mock.method(lumine.notifications, "addWarning", () => {});

      const branchListView = mainModule.getBranchListView();
      await branchListView.toggle();
      const feature = branchListView.selectList
        .getItems()
        .find((item) => item.branch === "feature");
      assert.equal(feature.worktree.path, worktreePath);
      assert.equal(feature.current, false);

      const rows = Array.from(
        branchListView.selectList
          .getElement()
          .querySelectorAll(".list-group > li:not(.select-list-separator)"),
      );
      const featureRow = rows.find((row) =>
        row.querySelector(".primary-text").textContent.trim().startsWith("feature"),
      );
      assert.ok(
        chipTexts(featureRow.querySelector(".trailing-block")).includes(
          path.basename(worktreePath),
        ),
      );

      branchListView.confirmCheckoutItem(feature);
      assert.equal(operations.checkout.mock.callCount(), 0);
      const [message, options] = lumine.notifications.addWarning.mock.calls.at(-1).arguments;
      assert.equal(message, "The branch is checked out in another worktree");
      assert.equal(options.detail, `Branch: feature\nPath: ${worktreePath}`);
      assert.deepEqual(
        options.buttons.map((button) => button.text),
        ["Open Worktree", "Open in New Window"],
      );
    });

    // The branch this worktree holds is still the branch this worktree is on,
    // so the current row must never be mistaken for one held elsewhere.
    it("does not flag the branch of the repository being viewed", async () => {
      const branchListView = mainModule.getBranchListView();
      await branchListView.toggle();
      const main = branchListView.selectList.getItems().find((item) => item.branch === "main");
      assert.equal(main.current, true);
      assert.equal(main.worktree, null);
    });

    it("creates a worktree from the picker as a flow step", async () => {
      globalThis.attachToDOM(lumine.workspace.getElement());
      const worktreeListView = mainModule.getWorktreeListView();
      await worktreeListView.toggle();
      assert.deepEqual(lumine.workspace.getModalTrail(), []);

      await worktreeListView.showCreateDialog(repoA.repository);
      assert.deepEqual(lumine.workspace.getModalTrail(), ["Worktrees", "New worktree"]);
      const dialog = worktreeListView.textDialog.inputDialog;
      // The suggestion is a sibling of the repository named after its head.
      assert.equal(
        dialog.getQuery(),
        path.join(
          path.dirname(repoA.workingDirectory),
          `${path.basename(repoA.workingDirectory)}-main`,
        ),
      );

      const created = path.join(makeWorkdir("git-center-created-"), "topic");
      dialog.getQueryEditor().setText(created);
      await lumine.commands.dispatch(dialog.getElement(), "core:confirm");
      await repoA.repository.refreshRefsSnapshot();

      assert.equal(fs.existsSync(path.join(created, "file.txt")), true);
      assert.ok(
        repoA.repository
          .getRefsSnapshot()
          .worktrees.map((entry) => entry.branch)
          .includes("refs/heads/topic"),
      );
    });

    // Given only a path, Git checks out an existing branch of that name rather
    // than failing. Passing `-b` here would make this `fatal: a branch named
    // 'spare' already exists` for a perfectly ordinary thing to want.
    it("checks out an existing branch when the new worktree is named after one", async () => {
      const operations = repoA.repository.getOperations();
      await operations.checkout("spare", { createNew: true });
      await operations.checkout("main");
      const worktreeListView = mainModule.getWorktreeListView();

      const created = path.join(makeWorkdir("git-center-existing-"), "spare");
      assert.equal(await worktreeListView.createWorktree(repoA.repository, created), true);
      await repoA.repository.refreshRefsSnapshot();

      assert.ok(
        repoA.repository
          .getRefsSnapshot()
          .worktrees.map((entry) => entry.branch)
          .includes("refs/heads/spare"),
      );
    });
  });

  it("builds a breadcrumb trail through the create-from flow and navigates back", async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    const branchListView = mainModule.getBranchListView();
    const operations = repoA.repository.getOperations();
    const checkoutResult4 = Promise.resolve();
    t.mock.method(operations, "checkout", () => checkoutResult4);

    await branchListView.toggle();
    assert.equal(branchListView.selectListHost.isVisible(), true);
    assert.deepEqual(lumine.workspace.getModalTrail(), []);

    // Entering the reference list adopts the visible branch list as the root.
    await branchListView.showReferenceList("create-from", repoA.repository);
    assert.equal(branchListView.selectListHost.isVisible(), false);
    assert.equal(branchListView.referenceListHost.isVisible(), true);
    assert.deepEqual(lumine.workspace.getModalTrail(), ["Branches", "Create from"]);

    const itemsBefore = branchListView.referenceList.getItems();
    const main = itemsBefore.find((item) => item.reference === "main");
    await branchListView.referenceList.selectItemById(main.id);
    await branchListView.referenceList.confirmSelection();
    assert.equal(branchListView.branchNameDialog.inputDialogHost.isVisible(), true);
    assert.deepEqual(lumine.workspace.getModalTrail(), ["Branches", "Create from", "main"]);

    // Going back re-shows the reference list with its items intact - no reload.
    assert.equal(lumine.workspace.popModal(), true);
    assert.equal(branchListView.referenceListHost.isVisible(), true);
    const itemsAfter = branchListView.referenceList.getItems();
    assert.equal(itemsAfter.length, itemsBefore.length);
    itemsAfter.forEach((item, index) => assert.equal(item, itemsBefore[index]));
    assert.deepEqual(lumine.workspace.getModalTrail(), ["Branches", "Create from"]);

    // Escape cancels the visible step, which ends the whole trail.
    lumine.commands.dispatch(branchListView.referenceList.getElement(), "core:cancel");
    assert.equal(branchListView.referenceListHost.isVisible(), false);
    assert.equal(branchListView.selectListHost.isVisible(), false);
    assert.deepEqual(lumine.workspace.getModalTrail(), []);
  });
});
