const { CompositeDisposable, Disposable, ServiceSelection } = require("lumine");
const { fetchRemote, forcePushRemote, pullRemote, pushRemote } = require("./remote-actions");
const { repositoryDisplayName } = require("./helpers");
const { captureDirectoryContext } = require("./directory-context");
const viewLoader = new (require("./view-loader"))();

function activeRepository() {
  const repository = lumine.repositories.getActiveRepository();
  return repository && !repository.isDestroyed?.() ? repository : null;
}

function remoteEnabled(operation) {
  const repository = activeRepository();
  if (!repository?.getOperations?.().isAvailable(operation)) return false;
  const refs = repository.getRefsSnapshot?.();
  if (refs?.initialized) {
    const branch = refs.branches.find((entry) => entry.isHead);
    if (!branch) return false;
    const validTarget = (target) =>
      Boolean(
        target?.ref?.startsWith("refs/heads/") ||
        refs.remotes.some(({ name }) =>
          (target?.ref?.startsWith("refs/remotes/")
            ? target.ref.slice(13)
            : target?.name || ""
          ).startsWith(`${name}/`),
        ),
      );
    const hasUpstream = validTarget(branch.upstream);
    const hasPush = validTarget(branch.push);
    if (
      operation === "pull"
        ? !hasUpstream
        : !hasUpstream &&
          !hasPush &&
          refs.remotes.length !== 1 &&
          !refs.remotes.some(({ name }) => name === "origin")
    )
      return false;
  }
  const status = repository.getStatusSnapshot?.();
  return operation === "fetch" || !status?.initialized || Boolean(status.head?.oid);
}

module.exports = {
  provideBackgroundTips() {
    return {
      packageName: "git-center",
      tips: [
        "You can check out another branch of the active repository with {{ 'git-center:select-branch' | keystroke }}",
        "You can open any worktree of the active repository with {{ 'git-center:select-worktree' | keystroke }}",
        "Right-click the branch tile to fetch, pull, push, or force-push the active branch.",
      ],
    };
  },

  activate() {
    this.subscriptions = new CompositeDisposable();
    this.repositorySetupRequests = new Map();
    this.treeViewSelectionEdges = new Set();
    this.launcherSelection = new ServiceSelection();
    this.openExternalSelection = new ServiceSelection();
    this.repositoryStatusView = null;
    this.branchStatusView = null;
    this.repositoryTile = null;
    this.branchTile = null;
    this.pickerWindows = new Map();
    this.repositoryListView = null;
    this.branchListView = null;
    this.worktreeListView = null;
    this.statusBarConnections = new Map();

    // Commands and tile clicks open the same modal pickers. Toggling the lock
    // pins the shared active-repository context so it stops following the
    // active pane item.
    this.subscriptions.add(
      lumine.commands.add("lumine-workspace", {
        "git-center:initialize": {
          description: "Create a Git repository in the selected folder or document's folder.",
          didDispatch: (event) => this.openRepositoryDialog("initialize", { event }),
        },
        "git-center:clone": {
          description: "Clone a remote repository into a folder you choose.",
          didDispatch: (event) => this.openRepositoryDialog("clone", { event }),
        },
        "git-center:select-repository": {
          description: "Choose which repository the Git packages act on.",
          modal: "Repositories",
          didDispatch: (event) => this.togglePicker(event.context?.window, "repositoryListView"),
        },
        "git-center:select-branch": {
          description: "Pick a branch of the active repository to check out.",
          modal: "Branches",
          isAvailable: (event) =>
            this.isPickerVisible(event, "branchListView") || Boolean(activeRepository()),
          didDispatch: (event) => this.togglePicker(event.context?.window, "branchListView"),
        },
        "git-center:select-worktree": {
          description: "Open the list of the active repository's worktrees.",
          modal: "Worktrees",
          isAvailable: (event) =>
            this.isPickerVisible(event, "worktreeListView") || Boolean(activeRepository()),
          didDispatch: (event) => this.togglePicker(event.context?.window, "worktreeListView"),
        },
        "git-center:toggle-lock": {
          description: "Pin the active repository so it stops following the editor.",
          checked: () => Boolean(lumine.repositories.isActiveRepositoryPinned()),
          isAvailable: () => Boolean(activeRepository()),
          didDispatch: () => this.toggleActiveRepositoryLock(),
        },
        "git-center:previous-repository": {
          description: "Select the previous repository in name order.",
          isAvailable: () => lumine.repositories.getRepositories().length > 1,
          didDispatch: () => this.cycleRepository(-1),
        },
        "git-center:next-repository": {
          description: "Select the next repository in name order.",
          isAvailable: () => lumine.repositories.getRepositories().length > 1,
          didDispatch: () => this.cycleRepository(1),
        },
        "git-center:add-remote": {
          description: "Register a named Git URL or path in the active repository.",
          isAvailable: () =>
            Boolean(activeRepository()?.getOperations?.().isAvailable("addRemote")),
          didDispatch: (event) => this.openRemote(event, "addRemote"),
        },
        "git-center:edit-remote": {
          description: "Choose a remote and change its fetch URL.",
          isAvailable: () => this.canChangeRemote("setRemoteUrl"),
          didDispatch: (event) => this.openRemote(event, "setRemoteUrl"),
        },
        "git-center:remove-remote": {
          description: "Choose a remote to remove from the active repository.",
          isAvailable: () => this.canChangeRemote("removeRemote"),
          didDispatch: (event) => this.openRemote(event, "removeRemote"),
        },
        "git-center:fetch": {
          description: "Fetch from the active branch's remote without changing the working tree.",
          isAvailable: () => remoteEnabled("fetch"),
          didDispatch: () => fetchRemote(),
        },
        "git-center:pull": {
          description: "Fetch and merge the active branch's upstream.",
          isAvailable: () => remoteEnabled("pull"),
          didDispatch: () => pullRemote(),
        },
        "git-center:push": {
          description: "Push the active branch to its remote counterpart.",
          isAvailable: () => remoteEnabled("push"),
          didDispatch: () => pushRemote(),
        },
        "git-center:force-push": {
          description: "Overwrite the active branch's remote counterpart.",
          isAvailable: () => remoteEnabled("push"),
          didDispatch: () => forcePushRemote(),
        },
      }),
      lumine.contextMenu.add({
        ".git-center-repository": {
          commandTarget: "focus",
          items: [
            { type: "separator" },
            {
              label: "Select Repository…",
              command: "git-center:select-repository",
            },
            {
              label: "Select Worktree…",
              command: "git-center:select-worktree",
            },
            { type: "separator" },
            {
              label: "Initialize Repository…",
              command: "git-center:initialize",
            },
            {
              label: "Clone Repository…",
              command: "git-center:clone",
            },
            { type: "separator" },
            ...[
              ["Previous Repository", "git-center:previous-repository"],
              ["Next Repository", "git-center:next-repository"],
            ].map(([label, command]) => ({
              label,
              command,
            })),
            { type: "separator" },
            {
              label: "Lock Repository",
              command: "git-center:toggle-lock",
              type: "checkbox",
              created() {
                this.checked = lumine.repositories.isActiveRepositoryPinned();
              },
            },
            { type: "separator" },
          ],
        },
      }),
    );
  },

  cycleRepository(direction) {
    const repositories = lumine.repositories
      .getRepositories()
      .slice()
      .sort((a, b) => repositoryDisplayName(a).localeCompare(repositoryDisplayName(b)));
    if (repositories.length < 2) return;
    const index = repositories.indexOf(lumine.repositories.getActiveRepository());
    const next =
      index === -1
        ? repositories[direction > 0 ? 0 : repositories.length - 1]
        : repositories[(index + direction + repositories.length) % repositories.length];
    try {
      lumine.repositories.setActiveRepository(next, {
        pin: lumine.repositories.isActiveRepositoryPinned(),
      });
    } catch {
      // The repository was destroyed mid-cycle.
    }
  },

  toggleActiveRepositoryLock() {
    const active = lumine.repositories.getActiveRepository();
    if (!active) {
      return;
    }
    try {
      lumine.repositories.setActiveRepository(active, {
        pin: !lumine.repositories.isActiveRepositoryPinned(),
      });
    } catch {
      // The repository was destroyed while toggling.
    }
  },

  canChangeRemote(operation) {
    const repository = activeRepository();
    const refs = repository?.getRefsSnapshot?.();
    return Boolean(
      repository?.getOperations?.().isAvailable(operation) &&
      (!refs?.initialized || refs.remotes.length),
    );
  },

  openRemote(event, operation) {
    return require("./remote-dialog")(
      activeRepository(),
      operation,
      event.context?.window ?? lumine.workspace.getMainWindow(),
      this.subscriptions,
    );
  },

  deactivate() {
    const { launcherSelection, openExternalSelection } = this;
    for (const request of this.repositorySetupRequests?.values() ?? []) request.cancel();
    this.repositorySetupRequests?.clear();
    for (const record of this.pickerWindows?.values() ?? []) {
      record.lease.dispose();
      record.subscriptions.dispose();
      for (const key of ["repositoryListView", "branchListView", "worktreeListView"])
        record[key]?.destroy();
    }
    this.pickerWindows?.clear();
    launcherSelection?.dispose();
    openExternalSelection?.dispose();
    const owner = this.subscriptions;
    const connections = this.statusBarConnections;
    const repositoryListView = this.repositoryListView;
    const branchListView = this.branchListView;
    const worktreeListView = this.worktreeListView;
    this.subscriptions = null;
    this.statusBarConnections = new Map();
    this.repositoryListView = null;
    this.branchListView = null;
    this.worktreeListView = null;
    this.updateStatusBarAliases();
    owner?.dispose();
    this.deactivateStatusBar(connections);
    repositoryListView?.destroy();
    branchListView?.destroy();
    worktreeListView?.destroy();
  },

  consumeTreeViewSelection(service) {
    const owner = this.subscriptions;
    if (!owner || owner.disposed) return new Disposable();
    const edges = this.treeViewSelectionEdges;
    const edge = { service };
    edges.add(edge);
    this.treeViewSelection = service;
    const lease = new Disposable(() => {
      owner.remove(lease);
      edges.delete(edge);
      if (this.treeViewSelectionEdges === edges)
        this.treeViewSelection = [...edges].at(-1)?.service ?? null;
    });
    owner.add(lease);
    return lease;
  },

  consumeLauncher(service, delivery) {
    if (!this.subscriptions || this.subscriptions.disposed) return new Disposable();
    return this.launcherSelection.add(service, delivery);
  },

  consumeOpenExternal(service, delivery) {
    if (!this.subscriptions || this.subscriptions.disposed) return new Disposable();
    return this.openExternalSelection.add(service, delivery);
  },

  provideRepositorySetup() {
    const owner = this.subscriptions;
    const open = (mode, options) => {
      if (!owner || owner.disposed || this.subscriptions !== owner) return Promise.resolve(null);
      return this.openRepositoryDialog(mode, options);
    };
    return {
      openInitializeDialog: (options = {}) => open("initialize", options),
      openCloneDialog: (options = {}) => open("clone", options),
    };
  },

  openRepositoryDialog(mode, options = {}) {
    const owner = this.subscriptions;
    if (!owner || owner.disposed) return Promise.resolve(null);
    // Snapshot the originating document/tree before loading UI or opening a modal.
    options = { ...options };
    const context = captureDirectoryContext(options, this.treeViewSelection);
    const requests = this.repositorySetupRequests;
    const existing = requests.get(context.window);
    if (existing?.runtime?.pending) return existing.promise;
    existing?.cancel();
    const controller = new AbortController();
    const request = { runtime: null, closed: false };
    const finish = (result) => {
      if (request.closed) return;
      request.closed = true;
      request.lease?.dispose();
      if (requests.get(context.window) === request) requests.delete(context.window);
      request.resolve(result);
    };
    request.cancel = () => {
      controller.abort();
      request.runtime?.destroy();
      finish(null);
    };
    request.promise = new Promise((resolve) => (request.resolve = resolve));
    request.lease = context.window.onWillDestroy(request.cancel);
    requests.set(context.window, request);
    this.loadViews("repositorySetup")
      .then(async (Runtime) => {
        if (request.closed || this.subscriptions !== owner || owner.disposed) return;
        request.runtime = new Runtime({ mode, context, options, signal: controller.signal });
        const result = await request.runtime.open();
        finish(result);
      })
      .catch((error) => {
        if (!request.closed) {
          lumine.notifications.addError("Unable to open repository setup.", {
            detail: error.message,
            dismissable: true,
          });
          finish(null);
        }
      });
    return request.promise;
  },

  deactivateStatusBar(connections = this.statusBarConnections) {
    for (const state of [...(connections?.values() ?? [])]) state.retire();
    this.updateStatusBarAliases();
  },

  consumeStatusBar(service) {
    return service.observeWindows((scopedStatusBar, context) =>
      this.consumeWindowStatusBar(scopedStatusBar, context),
    );
  },

  consumeWindowStatusBar(statusBar, _context) {
    const owner = this.subscriptions;
    if (!owner || owner.disposed) return new Disposable();
    const connections = this.statusBarConnections;
    let state = connections.get(statusBar);
    if (!state) {
      state = { refs: 0, retired: false, resources: new CompositeDisposable() };
      connections.set(statusBar, state);
      const owns = () =>
        !state.retired && this.subscriptions === owner && connections.get(statusBar) === state;
      const retain = (resource) => {
        if (owns()) state.resources.add(resource);
        else resource.dispose();
      };
      state.retire = () => {
        if (state.retired) return;
        state.retired = true;
        if (connections.get(statusBar) === state) connections.delete(statusBar);
        this.updateStatusBarAliases();
        state.resources.dispose();
      };
      state.ready = Promise.resolve().then(async () => {
        if (!owns()) return;
        try {
          const { RepositoryStatusView, BranchStatusView } = await this.loadViews("status");
          if (!owns()) return;
          state.repositoryStatusView = new RepositoryStatusView({ deferInitialUpdate: true });
          retain(new Disposable(() => state.repositoryStatusView.destroy()));
          if (!owns()) return;
          state.branchStatusView = new BranchStatusView({ deferInitialUpdate: true });
          retain(new Disposable(() => state.branchStatusView.destroy()));
          if (!owns()) return;
          state.repositoryTile = statusBar.addLeftTile({
            item: state.repositoryStatusView.element,
            priority: 110,
          });
          retain(new Disposable(() => state.repositoryTile.destroy()));
          if (!owns()) return;
          state.branchTile = statusBar.addLeftTile({
            item: state.branchStatusView.element,
            priority: 120,
          });
          retain(new Disposable(() => state.branchTile.destroy()));
          if (owns()) this.updateStatusBarAliases();
        } catch (error) {
          if (!owns()) return;
          state.retire();
          lumine.notifications.addError("Unable to load Git status views.", {
            detail: error.message,
            dismissable: true,
          });
        }
      });
    }
    state.refs++;
    const lease = new Disposable(() => {
      owner.remove(lease);
      if (!state.retired && --state.refs === 0) state.retire();
    });
    owner.add(lease);
    return lease;
  },

  updateStatusBarAliases() {
    const state = [...this.statusBarConnections.values()].filter((item) => !item.retired).at(-1);
    this.repositoryTile = state?.repositoryTile ?? null;
    this.branchTile = state?.branchTile ?? null;
    this.repositoryStatusView = state?.repositoryStatusView ?? null;
    this.branchStatusView = state?.branchStatusView ?? null;
  },

  getPickerRecord(window) {
    let record = this.pickerWindows.get(window);
    if (!record) {
      record = { pending: new Map(), subscriptions: new CompositeDisposable() };
      record.lease = window.onWillDestroy(() => {
        this.pickerWindows.delete(window);
        record.lease.dispose();
        record.subscriptions.dispose();
        for (const key of ["repositoryListView", "branchListView", "worktreeListView"])
          record[key]?.destroy();
      });
      this.pickerWindows.set(window, record);
    }
    return record;
  },

  loadViews(kind) {
    return viewLoader.load(kind);
  },

  isPickerVisible(event, field) {
    const window = event?.context?.window ?? lumine.workspace.getMainWindow();
    return Boolean(this.pickerWindows.get(window)?.[field]?.selectListHost.isVisible());
  },

  observePickerAvailability(record, view) {
    const invalidate = () => lumine.commands.invalidateAvailability();
    record.subscriptions.add(
      view.selectListHost.onDidOpen(invalidate),
      view.selectListHost.onDidHide(invalidate),
    );
  },

  createPicker(View, window, field) {
    if (field !== "worktreeListView") return new View(window);
    const { launcherSelection, openExternalSelection } = this;
    return new View(
      window,
      () => launcherSelection.current,
      () => openExternalSelection.current,
    );
  },

  async togglePicker(window, field) {
    const owner = this.subscriptions;
    if (!owner || owner.disposed) return;
    window ??= lumine.workspace.getMainWindow();
    const windows = this.pickerWindows;
    const record = this.getPickerRecord(window);
    const owns = () =>
      this.subscriptions === owner &&
      !owner.disposed &&
      this.pickerWindows === windows &&
      windows.get(window) === record;
    if (!record.pending.has(field)) {
      const pending = this.loadViews(field)
        .then((View) => {
          if (!owns()) return null;
          if (!record[field]) {
            const view = this.createPicker(View, window, field);
            if (!owns()) {
              view.destroy();
              return null;
            }
            record[field] = view;
            this.observePickerAvailability(record, view);
          }
          if (window.isMain()) this[field] = record[field];
          return record[field];
        })
        .catch((error) => {
          record.pending.delete(field);
          if (owns())
            lumine.notifications.addError("Unable to load the Git picker.", {
              detail: error.message,
              dismissable: true,
            });
          return null;
        });
      record.pending.set(field, pending);
    }
    const view = await record.pending.get(field);
    if (owns() && view) return view.toggle();
  },

  getPicker(window, field, path) {
    window ??= lumine.workspace.getMainWindow();
    const record = this.getPickerRecord(window);
    if (!record[field]) {
      const View = require(path);
      record[field] = this.createPicker(View, window, field);
      this.observePickerAvailability(record, record[field]);
    }
    if (window.isMain()) this[field] = record[field];
    return record[field];
  },
  getRepositoryListView(window) {
    return this.getPicker(window, "repositoryListView", "./repository-list-view");
  },
  getBranchListView(window) {
    return this.getPicker(window, "branchListView", "./branch-list-view");
  },
  getWorktreeListView(window) {
    return this.getPicker(window, "worktreeListView", "./worktree-list-view");
  },
};
