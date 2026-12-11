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
} = require("../lib/status-summary");
const { buildRepositoryItems, headUpstream } = require("../lib/helpers");

function makeWorkdir(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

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
    expect(summary).toEqual({ added: 2, modified: 2, removed: 2, conflicted: 1 });
  });

  it("counts a file that is staged and then edited again only once", () => {
    // `staged` and `unstaged` are not mutually exclusive in a snapshot, but the
    // file is still a single modification.
    const summary = summarizeStatus(
      statusSnapshot([statusEntry({ indexStatus: "M", worktreeStatus: "M" })]),
    );
    expect(summary).toEqual({ added: 0, modified: 1, removed: 0, conflicted: 0 });
  });

  it("reports nothing before the first snapshot has loaded", () => {
    expect(summarizeStatus(null)).toBeNull();
    expect(summarizeStatus({ initialized: false, files: [] })).toBeNull();
    expect(statusChips(null)).toEqual([]);
    expect(statusTooltipLine(null)).toBeNull();
  });

  it("emits a chip only for kinds that have something to report", () => {
    expect(statusChips(summarizeStatus(statusSnapshot([])))).toEqual([]);

    const chips = statusChips({ added: 3, modified: 12, removed: 1, conflicted: 0 });
    expect(chips.map((chip) => chip.text)).toEqual(["+3", "~12", "-1"]);
    // Colors come from core's shared classes, never from this package.
    expect(chips.map((chip) => chip.className)).toEqual([
      "git-center-count status-added",
      "git-center-count status-modified",
      "git-center-count status-removed",
    ]);
    expect(statusTooltipLine({ added: 3, modified: 12, removed: 1, conflicted: 0 })).toBe(
      "3 added, 12 modified, 1 deleted",
    );
  });

  it("describes upstream divergence, or that the upstream is gone", () => {
    expect(divergenceChips(null)).toEqual([]);
    expect(divergenceChips({ name: "origin/main", ahead: 0, behind: 0 })).toEqual([]);

    const chips = divergenceChips({ name: "origin/main", ahead: 2, behind: 1 });
    expect(chips.map((chip) => chip.text)).toEqual(["↑2", "↓1"]);
    expect(chips.map((chip) => chip.direction)).toEqual(["↑", "↓"]);
    expect(divergenceTooltipLine({ name: "origin/main", ahead: 2, behind: 1 })).toBe(
      "2 ahead, 1 behind of origin/main",
    );
    expect(divergenceTooltipLine({ name: "origin/main", ahead: 0, behind: 0 })).toBe(
      "Up to date with origin/main",
    );

    // A deleted upstream makes the counts meaningless, so they are not shown.
    const gone = divergenceChips({ name: "origin/old", ahead: 4, behind: 0, gone: true });
    expect(gone.map((chip) => chip.text)).toEqual(["gone"]);
    expect(divergenceTooltipLine({ name: "origin/old", gone: true })).toBe(
      "Upstream origin/old is gone",
    );
  });
});

describe("git-center repository switch items", () => {
  function repository(name, snapshot) {
    return {
      ensureStatusSnapshot: jasmine
        .createSpy(`${name}:ensureStatusSnapshot`)
        .and.returnValue(Promise.resolve(snapshot)),
      ensureRefsSnapshot: jasmine.createSpy(`${name}:ensureRefsSnapshot`),
      getStatusSnapshot: () => snapshot,
      getRefsSnapshot: jasmine.createSpy(`${name}:getRefsSnapshot`),
      getShortHead: () => "",
      getWorkingDirectory: () => path.join(os.tmpdir(), name),
    };
  }

  it("loads only status and builds one row for regular, detached, and unborn heads", async () => {
    const regular = repository("regular", statusSnapshot([]));
    regular.getStatusSnapshot = () => ({
      ...statusSnapshot([]),
      head: { name: "main", oid: "1111111", detached: false, unborn: false },
      upstream: { name: "origin/main", ahead: 2, behind: 1 },
    });
    regular.ensureStatusSnapshot.and.callFake(() => Promise.resolve(regular.getStatusSnapshot()));

    const detached = repository("detached", {
      ...statusSnapshot([]),
      head: { name: null, oid: "1234567890abcdef", detached: true, unborn: false },
      upstream: null,
    });
    const unborn = repository("unborn", {
      ...statusSnapshot([]),
      head: { name: "future", oid: null, detached: false, unborn: true },
      upstream: null,
    });
    spyOn(lumine.repositories, "getActiveRepository").and.returnValue(unborn);

    const items = buildRepositoryItems([regular, detached, unborn]);

    expect(items.length).toBe(3);
    expect(items[0].repository).toBe(unborn);
    expect(items.find((item) => item.repository === regular)).toEqual(
      jasmine.objectContaining({
        branch: "main",
        current: true,
        upstream: { name: "origin/main", ahead: 2, behind: 1 },
      }),
    );
    expect(items.find((item) => item.repository === detached).branch).toBe("1234567");
    expect(items.find((item) => item.repository === unborn).branch).toBe("future");
    for (const itemRepository of [regular, detached, unborn]) {
      expect(itemRepository.ensureStatusSnapshot).not.toHaveBeenCalled();
      expect(itemRepository.ensureRefsSnapshot).not.toHaveBeenCalled();
      expect(itemRepository.getRefsSnapshot).not.toHaveBeenCalled();
    }
  });

  it("keeps a repository reachable before its status loads", () => {
    const broken = repository("broken", { initialized: false, files: [] });
    spyOn(lumine.repositories, "getActiveRepository").and.returnValue(null);

    const items = buildRepositoryItems([broken]);

    expect(items.length).toBe(1);
    expect(items[0]).toEqual(
      jasmine.objectContaining({
        repository: broken,
        branch: null,
        current: true,
        status: null,
        upstream: null,
      }),
    );
    expect(broken.ensureRefsSnapshot).not.toHaveBeenCalled();
  });
});

describe("git-center branch checkout groups", () => {
  it("uses the first exact upstream match in snapshot order", () => {
    const BranchListView = require("../lib/branch-list-view");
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

    expect(local.map((item) => item.id)).toEqual(["branch:current", "branch:other", "branch:work"]);
    expect(
      remote.map((item) => [item.id, item.trackingBranch, item.trackingBranchCurrent]),
    ).toEqual([
      ["remote:backup/Feature", null, false],
      ["remote:origin/feature", "work", false],
    ]);
  });
});

describe("git-center", () => {
  let mainModule;
  let repoA;
  let repoB;

  beforeEach(async () => {
    jasmine.attachToDOM(lumine.workspace.getElement());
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

    expect(repositoryView.element.style.display).toBe("");
    expect(repositoryView.nameLabel.textContent).toBe(path.basename(repoA.workingDirectory));
    expect(branchView.branchLabel.textContent).toBe("main");

    lumine.repositories.setActiveRepository(repoB.repository);
    expect(repositoryView.nameLabel.textContent).toBe(path.basename(repoB.workingDirectory));

    lumine.repositories.setActiveRepository(repoB.repository, { pin: true });
    expect(repositoryView.icon.classList.contains("icon-lock")).toBe(true);
    expect(repositoryView.icon.classList.contains("icon-repo")).toBe(false);
    lumine.repositories.setActiveRepository(null);
  });

  it("keeps the branch tile current without subscribing to full refs", () => {
    const BranchStatusView = require("../lib/branch-status-view");
    const refsInterest = spyOn(repoA.repository, "onDidChangeRefsSnapshot").and.callThrough();
    const refsRead = spyOn(repoA.repository, "getRefsSnapshot").and.callThrough();
    const view = new BranchStatusView();
    try {
      view.update();
      expect(view.branchLabel.textContent).toBe("main");
      expect(refsInterest).not.toHaveBeenCalled();
      expect(refsRead).not.toHaveBeenCalled();
      expect(repoA.repository.refsSnapshotSubscriberCount).toBe(0);
    } finally {
      view.destroy();
    }
  });

  it("uses fresh status for the tile while full-ref consumers retain their preference", () => {
    const current = { name: "origin/current", ahead: 0, behind: 0, gone: true };
    const previous = { name: "origin/previous", ahead: 0, behind: 0 };
    const repository = {
      getStatusSnapshot: () => ({
        initialized: true,
        head: { unborn: false, detached: false },
        upstream: current,
      }),
      getRefsSnapshot: jasmine
        .createSpy("getRefsSnapshot")
        .and.returnValue({ initialized: true, branches: [{ isHead: true, upstream: previous }] }),
    };
    expect(headUpstream(repository, { preferStatus: true })).toBe(current);
    expect(repository.getRefsSnapshot).not.toHaveBeenCalled();
    expect(headUpstream(repository)).toBe(previous);
    for (const head of [{ unborn: true }, { detached: true }]) {
      repository.getStatusSnapshot = () => ({ initialized: true, head, upstream: current });
      expect(headUpstream(repository, { preferStatus: true })).toBeNull();
    }
  });

  it("describes tile state and the primary action in plain tooltips", () => {
    const add = spyOn(lumine.tooltips, "add").and.callThrough();
    const repositoryView = mainModule.repositoryStatusView;
    const branchView = mainModule.branchStatusView;
    const titleFor = (element) =>
      add.calls
        .allArgs()
        .filter(([target]) => target === element)
        .at(-1)[1].title;
    repositoryView.update();
    branchView.update();
    expect(titleFor(repositoryView.element)).toContain("Click to select a repository.");
    expect(titleFor(branchView.element)).toContain("Click to select a branch.");
    expect(titleFor(repositoryView.element)).not.toContain("LMB");
    expect(titleFor(repositoryView.element)).not.toContain("MMB");
    lumine.repositories.setActiveRepository(repoA.repository, { pin: true });
    expect(titleFor(repositoryView.element)).toContain("Repository locked.");
  });

  it("animates the branch tile while remote operations are running", async () => {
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

        expect(branchView.branchIcon.classList.contains("icon-git-branch")).toBe(false);
        expect(branchView.branchIcon.classList.contains(operation.iconClass)).toBe(true);
        expect(branchView.branchIcon.classList.contains(operation.animationClass)).toBe(true);
        expect(branchView.element.getAttribute("aria-busy")).toBe("true");

        finishOperation();
        await pendingOperation;

        expect(branchView.branchIcon.classList.contains("icon-git-branch")).toBe(true);
        expect(branchView.branchIcon.classList.contains(operation.iconClass)).toBe(false);
        expect(branchView.branchIcon.classList.contains(operation.animationClass)).toBe(false);
        expect(branchView.element.hasAttribute("aria-busy")).toBe(false);
      }
    } finally {
      finishOperation?.();
      await pendingOperation?.catch(() => {});
      operationProvider.dispose();
    }
  });

  it("keeps the repository tile visible but hides the branch tile without a repository", () => {
    const repositoryView = mainModule.repositoryStatusView;
    const branchView = mainModule.branchStatusView;
    const outsideDir = makeWorkdir("git-center-outside-");
    spyOn(lumine.repositories, "getActiveRepository").and.returnValue(null);
    spyOn(lumine.repositories, "getActiveRepositoryContext").and.returnValue({
      repository: null,
      workingDirectory: outsideDir,
      pinned: false,
    });

    repositoryView.update();
    branchView.update();

    expect(repositoryView.element.style.display).toBe("");
    expect(repositoryView.element.classList.contains("no-repository")).toBe(true);
    expect(repositoryView.nameLabel.textContent).toBe(path.basename(outsideDir));
    // There is no branch to switch, so the branch tile hides entirely.
    expect(branchView.element.style.display).toBe("none");

    // Returning to a repository clears the no-repo state and restores the tile.
    lumine.repositories.getActiveRepository.and.returnValue(repoA.repository);
    lumine.repositories.getActiveRepositoryContext.and.returnValue({
      repository: repoA.repository,
      workingDirectory: repoA.workingDirectory,
      pinned: false,
    });
    repositoryView.update();
    branchView.update();
    expect(repositoryView.element.classList.contains("no-repository")).toBe(false);
    expect(repositoryView.nameLabel.textContent).toBe(path.basename(repoA.workingDirectory));
    expect(branchView.element.style.display).toBe("");
    expect(branchView.branchLabel.textContent).toBe("main");
  });

  it("cycles repositories with the mouse wheel and toggles the pin with middle click", () => {
    const repositoryView = mainModule.repositoryStatusView;
    const repositories = [repoA.repository, repoB.repository];
    spyOn(lumine.repositories, "getRepositories").and.returnValue(repositories);

    const wheel = (deltaY) =>
      repositoryView.element.dispatchEvent(new WheelEvent("wheel", { deltaY, cancelable: true }));

    wheel(120);
    const second = lumine.repositories.getActiveRepository();
    expect(repositories).toContain(second);
    expect(second).not.toBe(repoA.repository);

    wheel(120);
    expect(lumine.repositories.getActiveRepository()).toBe(repoA.repository);

    wheel(-120);
    expect(lumine.repositories.getActiveRepository()).toBe(second);

    // Small trackpad deltas accumulate instead of switching per event.
    wheel(20);
    expect(lumine.repositories.getActiveRepository()).toBe(second);

    const middleClick = () =>
      repositoryView.element.dispatchEvent(
        new MouseEvent("auxclick", { button: 1, cancelable: true }),
      );
    expect(lumine.repositories.isActiveRepositoryPinned()).toBe(false);
    middleClick();
    expect(lumine.repositories.isActiveRepositoryPinned()).toBe(true);
    expect(lumine.repositories.getActiveRepository()).toBe(second);
    middleClick();
    expect(lumine.repositories.isActiveRepositoryPinned()).toBe(false);
  });

  it("switches the active repository through the repository picker", async () => {
    const coldA = !repoA.repository.getStatusSnapshot().initialized;
    const coldB = !repoB.repository.getStatusSnapshot().initialized;
    const ensureStatusA = spyOn(repoA.repository, "ensureStatusSnapshot").and.callThrough();
    const ensureStatusB = spyOn(repoB.repository, "ensureStatusSnapshot").and.callThrough();
    const ensureRefsA = spyOn(repoA.repository, "ensureRefsSnapshot").and.callThrough();
    const ensureRefsB = spyOn(repoB.repository, "ensureRefsSnapshot").and.callThrough();
    const refreshRefsA = spyOn(repoA.repository, "refreshRefsSnapshot").and.callThrough();
    const refreshRefsB = spyOn(repoB.repository, "refreshRefsSnapshot").and.callThrough();
    await mainModule.getRepositoryListView().toggle();
    const { selectListHost, selectList } = mainModule.repositoryListView;
    expect(selectListHost.isVisible()).toBe(true);

    const items = selectList.getItems();
    expect(items[0].auto).toBe(true);
    expect(items[0].repoName).toBe("Auto");
    expect(items[1].repository).toBe(repoA.repository);
    expect(items.some((item) => item.update)).toBe(false);
    const updateRepositories = selectList
      .getAvailableActions()
      .find((action) => action.command === "git-center:update-repositories");
    expect(updateRepositories).toEqual(
      jasmine.objectContaining({
        name: "Update Repositories",
        context: "dialog",
        group: "List",
      }),
    );
    expect(ensureStatusA).toHaveBeenCalledTimes(Number(coldA));
    expect(ensureStatusB).toHaveBeenCalledTimes(Number(coldB));
    expect(ensureRefsA).not.toHaveBeenCalled();
    expect(ensureRefsB).not.toHaveBeenCalled();
    expect(refreshRefsA).not.toHaveBeenCalled();
    expect(refreshRefsB).not.toHaveBeenCalled();
    const autoElement = Array.from(selectList.getElement().querySelectorAll(".list-group li")).find(
      (element) => element.textContent.includes("Auto"),
    );
    expect(autoElement.querySelector(".secondary-line").textContent).toBe(
      "The active repository is updated based on the active editor.",
    );
    expect(items.slice(2).every((item) => item.current)).toBe(true);

    const separators = Array.from(
      selectList.getElement().querySelectorAll(".list-group > .select-list-separator"),
    );
    expect(separators.length).toBe(1);
    expect(separators[0].nextElementSibling.querySelector(".primary-text").textContent).toBe(
      path.basename(repoB.workingDirectory),
    );

    const target = items.find((item) => item.repository === repoB.repository);
    expect(target).toBeTruthy();
    await selectList.selectItemById(target.id);
    await selectList.confirmSelection();

    expect(lumine.repositories.getActiveRepository()).toBe(repoB.repository);
    expect(lumine.repositories.isActiveRepositoryPinned()).toBe(false);
    expect(selectListHost.isVisible()).toBe(false);

    await mainModule.getRepositoryListView().toggle();
    await selectList.selectItemById("action:auto");
    await selectList.confirmSelection();
    expect(lumine.repositories.isActiveRepositoryPinned()).toBe(false);
  });

  it("optionally locks a repository selected through the picker", async () => {
    lumine.config.set("git-center.autoLockRepository", true);
    await mainModule.getRepositoryListView().toggle();
    const { selectListHost, selectList } = mainModule.repositoryListView;
    const target = selectList.getItems().find((item) => item.repository === repoB.repository);

    await selectList.selectItemById(target.id);
    await selectList.confirmSelection();

    expect(lumine.repositories.getActiveRepository()).toBe(repoB.repository);
    expect(lumine.repositories.isActiveRepositoryPinned()).toBe(true);
    expect(selectListHost.isVisible()).toBe(false);
  });

  it("shows a loading status while the update item scans repositories", async () => {
    let finishScan;
    spyOn(lumine.repositories, "setProjectRoots");
    const scan = spyOn(lumine.repositories, "scanProjectRoots").and.returnValue(
      new Promise((resolve) => (finishScan = resolve)),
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
    spyOn(selectList, "getScrollTop").and.returnValue(41);

    expect(selectList.getItems().some((item) => item.update)).toBe(false);
    const updateAction = selectList.runAction("git-center:update-repositories");
    await conditionPromise(() => scan.calls.any());
    expect(scan).toHaveBeenCalled();
    expect(repositoryListView.selectListHost.isVisible()).toBe(true);
    await selectList.update({});
    expect(selectList.getLoadingState().message).toBe("Loading repositories…");
    expect(selectList.getItems()).toEqual([]);
    expect(selectList.getElement().querySelectorAll(".list-group li").length).toBe(0);
    expect(repositoryListView.rescanScrollTop).toBe(41);

    finishScan([]);
    await rescanFinished;
    await updateAction;
    await repositoryListView.requestRefresh();
    await Promise.resolve();
    expect(selectList.getLoadingState()).toBeNull();
    expect(selectList.getItems().length).toBeGreaterThan(0);
    expect(repositoryListView.rescanScrollTop).toBeNull();
  });

  it("refreshes an open repository picker without moving its scroll position", async () => {
    const repositoryListView = mainModule.getRepositoryListView();
    await repositoryListView.toggle();
    const selectList = repositoryListView.selectList;
    spyOn(selectList, "getScrollTop").and.returnValue(37);
    const setScrollTop = spyOn(selectList, "setScrollTop");
    spyOn(repositoryListView, "requestRefresh").and.callThrough();

    fs.writeFileSync(path.join(repoA.workingDirectory, "new.txt"), "new\n");
    await repoA.repository.refreshStatusSnapshot();
    expect(repositoryListView.requestRefresh).toHaveBeenCalled();
    await repositoryListView.requestRefresh.calls.mostRecent().returnValue;

    const item = selectList.getItems().find((entry) => entry.repository === repoA.repository);
    expect(item.status.added).toBe(1);
    expect(setScrollTop).toHaveBeenCalledWith(37);

    repositoryListView.hide();
    repositoryListView.requestRefresh.calls.reset();
    fs.writeFileSync(path.join(repoA.workingDirectory, "another.txt"), "another\n");
    await repoA.repository.refreshStatusSnapshot();
    expect(repositoryListView.requestRefresh).not.toHaveBeenCalled();
  });

  it("coalesces a burst of repository-list refresh requests", async () => {
    const repositoryListView = mainModule.getRepositoryListView();
    await repositoryListView.toggle();
    spyOn(repositoryListView, "requestRefresh").and.callThrough();

    repositoryListView.scheduleRefresh();
    repositoryListView.scheduleRefresh();
    repositoryListView.scheduleRefresh();
    await conditionPromise(() => repositoryListView.requestRefresh.calls.any());
    await repositoryListView.requestRefresh.calls.mostRecent().returnValue;

    expect(repositoryListView.requestRefresh).toHaveBeenCalledTimes(1);
  });

  it("publishes names before cold reads and incrementally hydrates bounded batches", async () => {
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
    spyOn(lumine.repositories, "getRepositories").and.returnValue(repositories);
    const view = mainModule.getRepositoryListView();
    const reload = spyOn(view.selectList, "reload").and.callThrough();
    await view.toggle();
    try {
      const cold = view.selectList.getItems().filter(({ repository }) => repository);
      expect(cold.map(({ repoName }) => repoName)).toEqual(
        Array.from({ length: 8 }, (_, index) => "cold-repo-" + index),
      );
      expect(cold.every(({ branch }) => branch === null)).toBeTrue();
      expect(pending.length).toBe(3);

      pending[0]();
      await conditionPromise(() => view.selectList.getItems()[1].branch === "main");
      expect(pending.length).toBe(4);
      expect(view.selectList.getItems()[2]).toBe(cold[1]);
      expect(reload).not.toHaveBeenCalled();
    } finally {
      view.hide();
      for (const resolve of pending) resolve();
    }
    await Promise.resolve();
    expect(pending.length).toBe(4);
  });

  it("finishes a cold status load after the repository picker closes", async () => {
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
      getRefsSnapshot: jasmine.createSpy("getRefsSnapshot"),
      getShortHead: () => (current.initialized ? current.head.name : ""),
      ensureStatusSnapshot: jasmine.createSpy("ensureStatusSnapshot").and.callFake(() => {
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
      ensureRefsSnapshot: jasmine.createSpy("ensureRefsSnapshot"),
      onDidChangeStatusSnapshot(callback) {
        statusListeners.add(callback);
        return { dispose: () => statusListeners.delete(callback) };
      },
      onDidChangeRefsSnapshot() {
        return { dispose() {} };
      },
    };
    spyOn(lumine.repositories, "getRepositories").and.returnValue([fakeRepository]);

    const repositoryListView = mainModule.getRepositoryListView();
    const opening = repositoryListView.toggle();
    await conditionPromise(() => typeof resolveColdLoad === "function");
    expect(repositoryListView.selectListHost.isVisible()).toBe(true);

    repositoryListView.hide();
    resolveColdLoad();
    await opening;

    expect(repositoryListView.selectListHost.isVisible()).toBe(false);
    expect(current).toBe(loaded);
    expect(coldLoads).toBe(1);
    expect(fakeRepository.ensureRefsSnapshot).not.toHaveBeenCalled();
    expect(fakeRepository.getRefsSnapshot).not.toHaveBeenCalled();

    await repositoryListView.toggle();
    const item = repositoryListView.selectList
      .getItems()
      .find((entry) => entry.repository === fakeRepository);
    expect(item.branch).toBe("main");
    expect(coldLoads).toBe(1);
  });

  it("checks out a branch through the branch picker", async () => {
    await repoA.repository.getOperations().checkout("feature", { createNew: true });
    await repoA.repository.getOperations().checkout("main");
    await repoA.repository.refreshRefsSnapshot();

    await mainModule.getBranchListView().toggle();
    const selectList = mainModule.branchListView.selectList;
    expect(mainModule.branchListView.selectListHost.isVisible()).toBe(true);

    const items = selectList.getItems();
    expect(items.slice(0, 3).map((item) => item.branch)).toEqual([
      "Create new branch...",
      "Create new branch from...",
      "Checkout detached...",
    ]);
    expect(
      items.filter((item) => !item.action).every((item) => item.repository === repoA.repository),
    ).toBe(true);
    const target = items.find((item) => item.branch === "feature");
    expect(target).toBeTruthy();
    const didChangeRefs = new Promise((resolve) => {
      const subscription = repoA.repository.onDidChangeRefsSnapshot(() => {
        subscription.dispose();
        resolve();
      });
    });
    await selectList.selectItemById(target.id);
    await selectList.confirmSelection();
    await didChangeRefs;
    expect(repoA.repository.getRefsSnapshot().head.name).toBe("feature");
  });

  it("loads refs only for the active repository in the branch picker", async () => {
    const ensureRefsA = spyOn(repoA.repository, "refreshRefsSnapshot").and.callThrough();
    const ensureRefsB = spyOn(repoB.repository, "refreshRefsSnapshot").and.callThrough();

    await mainModule.getBranchListView().toggle();

    expect(ensureRefsA).toHaveBeenCalled();
    expect(ensureRefsB).not.toHaveBeenCalled();
  });

  it("refreshes idle refs once when the branch picker opens and again after reopening", async () => {
    await repoA.repository.refreshRefsSnapshot();
    const view = mainModule.getBranchListView();
    const refresh = spyOn(repoA.repository, "refreshRefsSnapshot").and.callThrough();
    expect(refresh).not.toHaveBeenCalled();
    await externalGit(["branch", "created-while-closed"], repoA.workingDirectory);
    expect(
      repoA.repository
        .getRefsSnapshot()
        .branches.some((branch) => branch.name === "created-while-closed"),
    ).toBe(false);
    await view.toggle();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(view.selectList.getItems().some((item) => item.branch === "created-while-closed")).toBe(
      true,
    );
    await view.toggle();
    expect(repoA.repository.refsSnapshotSubscriberCount).toBe(0);
    refresh.calls.reset();
    await externalGit(["branch", "created-after-close"], repoA.workingDirectory);
    expect(refresh).not.toHaveBeenCalled();
    await view.toggle();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(view.selectList.getItems().some((item) => item.branch === "created-after-close")).toBe(
      true,
    );
  });

  it("refreshes the worktree picker after external changes while it was closed", async () => {
    await repoA.repository.refreshRefsSnapshot();
    const view = mainModule.getWorktreeListView();
    const refresh = spyOn(repoA.repository, "refreshRefsSnapshot").and.callThrough();
    const worktree = path.join(makeWorkdir("git-center-external-worktree-"), "linked");
    await externalGit(
      ["worktree", "add", "-b", "external-worktree", worktree],
      repoA.workingDirectory,
    );
    expect(refresh).not.toHaveBeenCalled();
    await view.toggle();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(view.selectList.getItems().some((item) => item.path === worktree)).toBe(true);
    await view.toggle();
    expect(repoA.repository.refsSnapshotSubscriberCount).toBe(0);
    refresh.calls.reset();
    await externalGit(["worktree", "remove", worktree], repoA.workingDirectory);
    expect(refresh).not.toHaveBeenCalled();
    await view.toggle();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(view.selectList.getItems().some((item) => item.path === worktree)).toBe(false);
  });

  it("lists local branches, remote branches, and tags with last-commit details", async () => {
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

    expect(refs.map((item) => item.kind)).toEqual(["local", "remote", "remote", "tag"]);
    expect(refs.map((item) => item.branch)).toEqual([
      "main",
      "origin/main",
      "origin/remote-only",
      "v1.0.0",
    ]);
    expect(refs.every((item) => item.lastCommit?.subject === "Initial commit")).toBe(true);

    const separators = Array.from(
      selectList.getElement().querySelectorAll(".list-group > .select-list-separator"),
    );
    expect(separators.length).toBe(3);
    const firstRowsAfterSeparators = separators.map((separator) =>
      separator.nextElementSibling.querySelector(".primary-text").textContent.trim(),
    );
    expect(firstRowsAfterSeparators[0]).toMatch(/^main /);
    expect(firstRowsAfterSeparators[1]).toMatch(/^origin\/main /);
    expect(firstRowsAfterSeparators[2]).toMatch(/^v1\.0\.0 /);
    // The rules are the whole of the grouping: no kind carries a label.
    expect(selectList.getElement().querySelector(".git-center-ref-group")).toBeNull();

    const mainRow = Array.from(selectList.getElement().querySelectorAll(".list-group li")).find(
      (element) =>
        element
          .querySelector(".primary-line.icon-git-branch .primary-text")
          ?.textContent.startsWith("main "),
    );
    const shortHead = repoA.repository.getRefsSnapshot().head.oid.slice(0, 7);
    expect(mainRow.querySelector(".git-center-ref-time").textContent.trim()).toMatch(
      /^(?:now|in \d+ \w+|\d+ \w+ ago)$/,
    );
    expect(mainRow.querySelector(".secondary-line").textContent).toBe(
      `Git Center Specs • ${shortHead} • Initial commit`,
    );

    spyOn(operations, "checkout").and.returnValue(Promise.resolve());
    branchListView.confirmCheckoutItem(refs.find((item) => item.branch === "origin/main"));
    expect(operations.checkout).not.toHaveBeenCalled();

    await selectList.selectItemById("remote:origin/remote-only");
    await selectList.confirmSelection();
    expect(operations.checkout).toHaveBeenCalledWith("remote-only", {
      createNew: true,
      track: true,
      startPoint: "origin/remote-only",
    });

    branchListView.confirmCheckoutItem(refs.find((item) => item.kind === "tag"));
    expect(operations.checkout).toHaveBeenCalledWith("refs/tags/v1.0.0", { detach: true });
  });

  it("refreshes an open branch picker without moving its scroll position", async () => {
    const branchListView = mainModule.getBranchListView();
    await branchListView.toggle();
    const selectList = branchListView.selectList;
    spyOn(selectList, "getScrollTop").and.returnValue(53);
    const setScrollTop = spyOn(selectList, "setScrollTop");
    spyOn(branchListView, "requestBranchRefresh").and.callThrough();

    await lumine.repositories.executeGit(["branch", "feature"], repoA.workingDirectory);
    await repoA.repository.refreshRefsSnapshot();
    expect(branchListView.requestBranchRefresh).toHaveBeenCalled();
    await branchListView.requestBranchRefresh.calls.mostRecent().returnValue;

    expect(selectList.getItems().some((item) => item.branch === "feature")).toBe(true);
    expect(setScrollTop).toHaveBeenCalledWith(53);
  });

  it("awaits one kept-open checkout and refreshes the current branch before another choice", async () => {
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
    const checkout = spyOn(operations, "checkout").and.callFake(async (...args) => {
      await gate;
      return original(...args);
    });
    const first = list.confirmSelection();
    const second = list.confirmSelection();
    await conditionPromise(() => checkout.calls.count() === 1);
    expect(list.isActionPending()).toBe(true);
    release();
    await Promise.all([first, second]);
    await conditionPromise(
      () =>
        !list.isFiltering() && list.getItems().find((item) => item.branch === "feature")?.current,
    );
    expect(checkout).toHaveBeenCalledTimes(1);
    expect(list.getQuery()).toBe("feature");
    expect(list.getSelectedItem().id).toBe("branch:feature");
    expect(view.selectListHost.isVisible()).toBe(true);

    await list.setQuery("");
    await list.selectItemById("branch:main");
    await list.confirmSelection();
    expect((await repoA.repository.ensureRefsSnapshot()).head.name).toBe("main");
    expect(view.selectListHost.isVisible()).toBe(true);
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
    expect(chipTexts(repositoryView.statusLabel)).toEqual(["+1", "~1", "-1"]);
    expect(chipClass(repositoryView.statusLabel, "+1")).toBe("git-center-count status-added");
    expect(chipClass(repositoryView.statusLabel, "-1")).toBe("git-center-count status-removed");
    const countStyle = getComputedStyle(repositoryView.statusLabel.firstElementChild);
    expect(countStyle.fontSize).toBe(getComputedStyle(repositoryView.nameLabel).fontSize);

    await mainModule.getRepositoryListView().toggle();
    const selectList = mainModule.repositoryListView.selectList;
    const row = Array.from(selectList.getElement().querySelectorAll(".list-group li")).find(
      (element) => element.textContent.includes(path.basename(repoA.workingDirectory)),
    );
    const trailing = row.querySelector(".trailing-block");
    expect(chipTexts(trailing)).toEqual(["+1", "~1", "-1", "main"]);
  });

  it("takes its chip colors from core rather than defining its own", async () => {
    // The package deliberately ships no color rule for file status; the chips
    // carry core's shared `status-*` classes instead. Nothing else asserts that
    // those stylesheets actually reach this markup, or that the per-window
    // colorize toggle still switches them off.
    fs.writeFileSync(path.join(repoA.workingDirectory, "file.txt"), "changed\n");
    fs.writeFileSync(path.join(repoA.workingDirectory, "untracked.txt"), "new\n");
    await repoA.repository.refreshStatusSnapshot();

    jasmine.attachToDOM(lumine.workspace.getElement());
    await mainModule.getRepositoryListView().toggle();
    const selectList = mainModule.repositoryListView.selectList;
    jasmine.attachToDOM(selectList.getElement());

    const row = Array.from(selectList.getElement().querySelectorAll(".list-group li")).find(
      (element) => element.textContent.includes(path.basename(repoA.workingDirectory)),
    );

    const line = row.querySelector(".primary-line").getBoundingClientRect();
    const label = row.querySelector(".primary-text").getBoundingClientRect();
    const trailing = row.querySelector(".trailing-block").getBoundingClientRect();
    expect(label.right).toBeLessThanOrEqual(trailing.left);
    expect(trailing.right).toBeLessThanOrEqual(line.right);
    for (const chip of row.querySelector(".trailing-block").children) {
      const rect = chip.getBoundingClientRect();
      expect(rect.top).toBeGreaterThanOrEqual(line.top);
      expect(rect.bottom).toBeLessThanOrEqual(line.bottom);
      expect(
        Math.abs(rect.top + rect.height / 2 - (line.top + line.height / 2)),
      ).toBeLessThanOrEqual(1);
    }

    const colorOf = (selector) => getComputedStyle(row.querySelector(selector)).color;
    const plain = colorOf(".primary-text");
    expect(colorOf(".status-added")).not.toBe(plain);
    expect(colorOf(".status-modified")).not.toBe(plain);
    expect(colorOf(".status-added")).not.toBe(colorOf(".status-modified"));

    // `git:colorize-toggle` flips this class on the body; core's zero-specificity
    // guard has to take the chips down with everything else.
    document.body.classList.add("git-colorize-disabled");
    try {
      expect(colorOf(".status-added")).toBe(plain);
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
    expect(snapshot.upstream.name).toBe("origin/main");
    expect(snapshot.upstream.ahead).toBe(1);
    expect(snapshot.upstream.behind).toBe(0);

    const branchView = mainModule.branchStatusView;
    branchView.update();
    expect(chipTexts(branchView.divergenceLabel)).toEqual(["↑1"]);
    const direction = branchView.divergenceLabel.querySelector(".git-center-direction");
    expect(direction.textContent).toBe("↑");
    jasmine.attachToDOM(branchView.element);
    expect(parseFloat(getComputedStyle(direction).fontSize)).toBeGreaterThan(
      parseFloat(getComputedStyle(branchView.branchLabel).fontSize),
    );

    // The branch picker reads its counts per branch, from the refs snapshot.
    await mainModule.getBranchListView().toggle();
    const selectList = mainModule.branchListView.selectList;
    const item = selectList.getItems().find((entry) => entry.branch === "main");
    expect(item.upstream.name).toBe("origin/main");
    expect(item.upstream.ahead).toBe(1);

    const row = Array.from(selectList.getElement().querySelectorAll(".list-group li")).find(
      (element) =>
        element
          .querySelector(".primary-line.icon-git-branch .primary-text")
          ?.textContent.startsWith("main "),
    );
    expect(row.querySelector(".secondary-line").textContent).toContain("Commit that the remote");
    expect(chipTexts(row.querySelector(".trailing-block"))).toEqual(["↑1", "current"]);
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
    expect(repoA.repository.getRefsSnapshot()).toBe(previousRefs);
    expect(snapshot.upstream && snapshot.upstream.ahead).toBe(0);
    expect(snapshot.upstream && snapshot.upstream.behind).toBe(0);
    expect(snapshot.upstream.gone).toBe(true);
    expect(refsUpstream.gone).toBe(false);

    const branchView = mainModule.branchStatusView;
    branchView.update();
    expect(chipTexts(branchView.divergenceLabel)).toEqual(["gone"]);
    expect(branchView.branchTooltipDisposable).toBeTruthy();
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
      expect(snapshot.head.unborn).toBe(true);
      expect(snapshot.upstream.name).toBe("origin/main");
      expect(snapshot.upstream.gone).toBeUndefined();
      lumine.repositories.setActiveRepository(repository);
      mainModule.branchStatusView.update();
      expect(mainModule.branchStatusView.branchLabel.textContent).toBe("future");
      expect(chipTexts(mainModule.branchStatusView.divergenceLabel)).toEqual([]);
      expect(headUpstream(repository, { preferStatus: true })).toBeNull();
    } finally {
      lumine.repositories.setActiveRepository(repoA.repository);
      lumine.repositories.forget(repository);
    }
  });

  it("enters the repository list at either end when nothing is active", () => {
    const repositoryView = mainModule.repositoryStatusView;
    const sorted = [repoA.repository, repoB.repository].sort((a, b) =>
      path.basename(a.getWorkingDirectory()).localeCompare(path.basename(b.getWorkingDirectory())),
    );
    spyOn(lumine.repositories, "getRepositories").and.returnValue(sorted);
    spyOn(lumine.repositories, "getActiveRepository").and.returnValue(null);
    spyOn(lumine.repositories, "setActiveRepository");

    // Stepping off "no active repository" must not skip past the far end.
    repositoryView.cycleRepository(-1);
    expect(lumine.repositories.setActiveRepository).toHaveBeenCalledWith(
      sorted[sorted.length - 1],
      {
        pin: false,
      },
    );

    repositoryView.cycleRepository(1);
    expect(lumine.repositories.setActiveRepository).toHaveBeenCalledWith(sorted[0], { pin: false });
  });

  it("leaves branch actions on one line and shows commit details below refs", async () => {
    await mainModule.getBranchListView().toggle();
    const selectList = mainModule.branchListView.selectList;
    const rows = Array.from(
      selectList.getElement().querySelectorAll(".list-group > li:not(.select-list-separator)"),
    );

    // The three action rows carry no secondary line, so they stay compact.
    for (const row of rows.slice(0, 3)) {
      expect(row.classList.contains("two-lines")).toBe(false);
      expect(row.querySelector(".secondary-line")).toBeNull();
    }

    const branchRow = rows[3];
    expect(branchRow.classList.contains("two-lines")).toBe(true);
    expect(branchRow.querySelector(".secondary-line").textContent).toMatch(
      /^Git Center Specs • [0-9a-f]{7} • Initial commit$/,
    );
  });

  it("creates branches from HEAD or another ref and checks out detached", async () => {
    const branchListView = mainModule.getBranchListView();
    const operations = repoA.repository.getOperations();
    spyOn(operations, "checkout").and.returnValue(Promise.resolve());

    branchListView.performAction("create");
    const nameInputDialog = branchListView.branchNameDialog.inputDialog;
    expect(nameInputDialog.getInfoMessage()).toBe("Please provide a new branch name");
    expect(nameInputDialog.getQueryEditor().getPlaceholderText()).toBe("Branch name");
    nameInputDialog.getQueryEditor().setText("new-branch");
    await lumine.commands.dispatch(nameInputDialog.getElement(), "core:confirm");
    expect(operations.checkout).toHaveBeenCalledWith("new-branch", { createNew: true });

    await branchListView.showReferenceList("create-from", repoA.repository);
    expect(branchListView.referenceList.supportsKeepOpen()).toBe(false);
    expect(
      branchListView.referenceList.getAvailableActions().map(({ command }) => command),
    ).not.toContain("select-list:toggle-keep-open");
    const main = branchListView.referenceList.getItems().find((item) => item.reference === "main");
    await branchListView.referenceList.selectItemById(main.id);
    await branchListView.referenceList.confirmSelection();
    nameInputDialog.getQueryEditor().setText("from-main");
    await lumine.commands.dispatch(nameInputDialog.getElement(), "core:confirm");
    expect(operations.checkout).toHaveBeenCalledWith("from-main", {
      createNew: true,
      startPoint: "main",
    });

    await branchListView.showReferenceList("detach", repoA.repository);
    expect(branchListView.referenceList.supportsKeepOpen()).toBe(true);
    const detachedMain = branchListView.referenceList
      .getItems()
      .find((item) => item.reference === "main");
    await branchListView.referenceList.selectItemById(detachedMain.id);
    await branchListView.referenceList.confirmSelection();
    expect(operations.checkout).toHaveBeenCalledWith("main", { detach: true });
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
      expect(worktrees.map((item) => item.branch)).toEqual(["main", "feature"]);
      expect(worktrees.map((item) => item.current)).toEqual([true, false]);
      expect(worktrees[1].path).toBe(worktreePath);

      const rows = Array.from(
        selectList.getElement().querySelectorAll(".list-group > li:not(.select-list-separator)"),
      );
      // The two action rows stay compact; a worktree carries its path below.
      expect(rows[0].classList.contains("two-lines")).toBe(false);
      expect(rows[2].querySelector(".secondary-line").textContent).toBe(repoA.workingDirectory);
      expect(rows[3].querySelector(".secondary-line").textContent).toBe(worktreePath);
      expect(chipTexts(rows[2].querySelector(".trailing-block"))).toContain("current");
      expect(chipTexts(rows[3].querySelector(".trailing-block"))).toContain("feature");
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
      expect(actions.map((action) => action.command)).toEqual([
        "git-center:create-worktree",
        "select-list:toggle-keep-open",
      ]);
      expect(actions[0].primary).toBe(true);

      actions = await actionsFor(selectList.getItems().find((item) => item.action === "prune"));
      expect(actions.map((action) => action.command)).toEqual([
        "git-center:prune-worktrees",
        "select-list:toggle-keep-open",
      ]);
      expect(actions[0].primary).toBe(true);

      const worktree = selectList.getItems().find((item) => item.path === worktreePath);
      actions = await actionsFor(worktree);
      expect(actions.map((action) => action.command)).toEqual([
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
      ]);
      expect(actions[0].primary).toBe(true);
      expect(actions.some((action) => action.command === "git-center:unlock-worktree")).toBe(false);

      worktree.locked = true;
      actions = selectList.getAvailableActions();
      expect(actions.some((action) => action.command === "git-center:lock-worktree")).toBe(false);
      expect(actions.some((action) => action.command === "git-center:unlock-worktree")).toBe(true);

      await selectList.selectNone();
      expect(selectList.getAvailableActions().map((action) => action.command)).toEqual([
        "select-list:toggle-keep-open",
      ]);
    });

    it("dispatches each semantic worktree primary action once", async () => {
      const worktreeListView = mainModule.getWorktreeListView();
      await worktreeListView.toggle();
      const selectList = worktreeListView.selectList;
      const confirm = spyOn(worktreeListView, "confirmWorktree");
      const perform = spyOn(worktreeListView, "performAction");

      const worktree = selectList.getItems().find((item) => item.path === worktreePath);
      await selectList.selectItem(worktree);
      await selectList.runAction("git-center:open-worktree-in-this-window", { source: "spec" });
      expect(confirm).toHaveBeenCalledOnceWith(worktree);

      const create = selectList.getItems().find((item) => item.action === "create");
      await selectList.selectItem(create);
      await selectList.runAction("git-center:create-worktree", { source: "spec" });
      expect(perform).toHaveBeenCalledOnceWith("create");

      const prune = selectList.getItems().find((item) => item.action === "prune");
      await selectList.selectItem(prune);
      await selectList.runAction("git-center:prune-worktrees", { source: "spec" });
      expect(perform).toHaveBeenCalledWith("prune");
      expect(perform.calls.count()).toBe(2);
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
      expect(selectList.getSelectedItem().path).toBe(worktreePath);

      await repoA.repository.refreshStatusSnapshot();
      await worktreeListView.requestRefresh();

      expect(selectList.getSelectedItem().path).toBe(worktreePath);
    });

    it("opens the selected worktree in this window, alongside it, or in a new window", async () => {
      spyOn(lumine.project, "setState");
      spyOn(lumine.project, "addPaths");
      spyOn(lumine.application, "openWindow");

      const worktreeListView = mainModule.getWorktreeListView();
      await worktreeListView.toggle();
      const item = worktreeListView.selectList
        .getItems()
        .find((entry) => entry.path === worktreePath);

      await worktreeListView.selectList.selectItemById(item.id);
      await worktreeListView.selectList.confirmSelection();
      expect(lumine.project.setState).toHaveBeenCalledWith([worktreePath]);

      worktreeListView.openSelected(item, "add");
      expect(lumine.project.addPaths).toHaveBeenCalledWith([worktreePath], { mustExist: true });

      worktreeListView.openSelected(item, "new-window");
      expect(lumine.application.openWindow).toHaveBeenCalledWith({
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
      expect(locked.locked).toBe(true);
      expect(locked.lockedReason).toBe("held for the spec");

      await worktreeListView.unlockSelected(item);
      await repoA.repository.refreshRefsSnapshot();
      expect(
        repoA.repository
          .getRefsSnapshot()
          .worktrees.find((entry) => entry.branch === "refs/heads/feature").locked,
      ).toBe(false);

      await worktreeListView.removeSelected(item);
      await repoA.repository.refreshRefsSnapshot();
      expect(repoA.repository.getRefsSnapshot().worktrees.map((entry) => entry.branch)).toEqual([
        "refs/heads/main",
      ]);
    });

    // Git allows one worktree per branch and fails the checkout outright, so
    // the row has to say so before Enter rather than after.
    it("marks a branch held by another worktree and routes to it instead of checking out", async () => {
      const operations = repoA.repository.getOperations();
      spyOn(operations, "checkout").and.returnValue(Promise.resolve());
      spyOn(lumine.notifications, "addWarning");

      const branchListView = mainModule.getBranchListView();
      await branchListView.toggle();
      const feature = branchListView.selectList
        .getItems()
        .find((item) => item.branch === "feature");
      expect(feature.worktree.path).toBe(worktreePath);
      expect(feature.current).toBe(false);

      const rows = Array.from(
        branchListView.selectList
          .getElement()
          .querySelectorAll(".list-group > li:not(.select-list-separator)"),
      );
      const featureRow = rows.find((row) =>
        row.querySelector(".primary-text").textContent.trim().startsWith("feature"),
      );
      expect(chipTexts(featureRow.querySelector(".trailing-block"))).toContain(
        path.basename(worktreePath),
      );

      branchListView.confirmCheckoutItem(feature);
      expect(operations.checkout).not.toHaveBeenCalled();
      const [message, options] = lumine.notifications.addWarning.calls.mostRecent().args;
      expect(message).toBe("The branch is checked out in another worktree");
      expect(options.detail).toBe(`Branch: feature\nPath: ${worktreePath}`);
      expect(options.buttons.map((button) => button.text)).toEqual([
        "Open Worktree",
        "Open in New Window",
      ]);
    });

    // The branch this worktree holds is still the branch this worktree is on,
    // so the current row must never be mistaken for one held elsewhere.
    it("does not flag the branch of the repository being viewed", async () => {
      const branchListView = mainModule.getBranchListView();
      await branchListView.toggle();
      const main = branchListView.selectList.getItems().find((item) => item.branch === "main");
      expect(main.current).toBe(true);
      expect(main.worktree).toBeNull();
    });

    it("creates a worktree from the picker as a flow step", async () => {
      jasmine.attachToDOM(lumine.workspace.getElement());
      const worktreeListView = mainModule.getWorktreeListView();
      await worktreeListView.toggle();
      expect(lumine.workspace.getModalTrail()).toEqual([]);

      await worktreeListView.showCreateDialog(repoA.repository);
      expect(lumine.workspace.getModalTrail()).toEqual(["Worktrees", "New worktree"]);
      const dialog = worktreeListView.textDialog.inputDialog;
      // The suggestion is a sibling of the repository named after its head.
      expect(dialog.getQuery()).toBe(
        path.join(
          path.dirname(repoA.workingDirectory),
          `${path.basename(repoA.workingDirectory)}-main`,
        ),
      );

      const created = path.join(makeWorkdir("git-center-created-"), "topic");
      dialog.getQueryEditor().setText(created);
      await lumine.commands.dispatch(dialog.getElement(), "core:confirm");
      await repoA.repository.refreshRefsSnapshot();

      expect(fs.existsSync(path.join(created, "file.txt"))).toBe(true);
      expect(repoA.repository.getRefsSnapshot().worktrees.map((entry) => entry.branch)).toContain(
        "refs/heads/topic",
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
      expect(await worktreeListView.createWorktree(repoA.repository, created)).toBe(true);
      await repoA.repository.refreshRefsSnapshot();

      expect(repoA.repository.getRefsSnapshot().worktrees.map((entry) => entry.branch)).toContain(
        "refs/heads/spare",
      );
    });
  });

  it("builds a breadcrumb trail through the create-from flow and navigates back", async () => {
    jasmine.attachToDOM(lumine.workspace.getElement());
    const branchListView = mainModule.getBranchListView();
    const operations = repoA.repository.getOperations();
    spyOn(operations, "checkout").and.returnValue(Promise.resolve());

    await branchListView.toggle();
    expect(branchListView.selectListHost.isVisible()).toBe(true);
    expect(lumine.workspace.getModalTrail()).toEqual([]);

    // Entering the reference list adopts the visible branch list as the root.
    await branchListView.showReferenceList("create-from", repoA.repository);
    expect(branchListView.selectListHost.isVisible()).toBe(false);
    expect(branchListView.referenceListHost.isVisible()).toBe(true);
    expect(lumine.workspace.getModalTrail()).toEqual(["Branches", "Create from"]);

    const itemsBefore = branchListView.referenceList.getItems();
    const main = itemsBefore.find((item) => item.reference === "main");
    await branchListView.referenceList.selectItemById(main.id);
    await branchListView.referenceList.confirmSelection();
    expect(branchListView.branchNameDialog.inputDialogHost.isVisible()).toBe(true);
    expect(lumine.workspace.getModalTrail()).toEqual(["Branches", "Create from", "main"]);

    // Going back re-shows the reference list with its items intact - no reload.
    expect(lumine.workspace.popModal()).toBe(true);
    expect(branchListView.referenceListHost.isVisible()).toBe(true);
    const itemsAfter = branchListView.referenceList.getItems();
    expect(itemsAfter.length).toBe(itemsBefore.length);
    itemsAfter.forEach((item, index) => expect(item).toBe(itemsBefore[index]));
    expect(lumine.workspace.getModalTrail()).toEqual(["Branches", "Create from"]);

    // Escape cancels the visible step, which ends the whole trail.
    lumine.commands.dispatch(branchListView.referenceList.getElement(), "core:cancel");
    expect(branchListView.referenceListHost.isVisible()).toBe(false);
    expect(branchListView.selectListHost.isVisible()).toBe(false);
    expect(lumine.workspace.getModalTrail()).toEqual([]);
  });
});
