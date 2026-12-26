const { AnimationFrame, CompositeDisposable, Disposable } = require("lumine");

const { applySwitchItem, buildRepositoryItems, updateRepositoryStatus } = require("./helpers");
const { divergenceChips, statusChips, renderChips } = require("./status-summary");

const CONTEXT_ITEMS = [{ id: "action:auto", auto: true, repoName: "Auto" }];
const MAX_PENDING_STATUS_LOADS = 3;
const RESCAN_PROGRESS_DELAY = 200;

// Repository picker. Selecting a repository makes it the window's active
// repository and optionally pins it, according to the package setting.
module.exports = class RepositoryListView {
  constructor(window = lumine.workspace.getMainWindow()) {
    this.window = window;
    this.subscriptions = new CompositeDisposable();
    this.repositorySubscriptions = null;
    this.activeRescanIds = new Set();
    this.rescanProgress = null;
    this.repositoryRows = new Map();
    this.repositoryItems = null;
    this.statusUpdates = new Set();
    this.statusFrame = new AnimationFrame();
    this.subscriptions.add(this.statusFrame);
    this.statusSubscriptions = new Map();
    this.queuedStatusLoads = new Set();
    this.pendingStatusLoads = new Set();
    this.attemptedStatusLoads = new Set();
    this.refreshScheduled = false;
    this.refreshRequested = false;
    this.refreshPromise = null;
    this.selectListHost = lumine.workspace.addSelectList(
      {
        items: [],
        emptyMessage: "No repositories in this window",
        getItemId: (item) => item.id,
        search: { getFilterText: (item) => item.repoName },
        renderItem: (item, { highlight }) => {
          if (item.auto) {
            return {
              className: "git-center-item",
              icon: ["icon-sync"],
              primary: highlight(item.repoName),
              secondary: "The active repository is updated based on the active editor.",
            };
          }

          // Ask for a trailing block even before the first status. The
          // marker gives us its container without querying the list's DOM.
          const marker = document.createTextNode("");
          return {
            className: "git-center-item",
            icon: ["icon-repo"],
            primary: highlight(item.repoName),
            secondary: item.workingDirectory,
            trailing: marker,
            didRender: () => this.bindStatus(item, marker.parentElement),
          };
        },
        source: {
          mode: "snapshot",
          loadingMessage: "Loading repositories…",
          load: () => this.loadItems(),
        },
        commands: {
          "git-center:use-selected-repository": {
            description: "Use the selected repository as the active repository.",
            didDispatch: ({ detail }) => this.useRepository(detail.item),
          },
          "git-center:update-repositories": {
            description: "Find repositories again and refresh their Git state.",
            didDispatch: () =>
              lumine.commands.dispatch(lumine.workspace.getElement(), "git:update-repositories"),
          },
        },
        actions: [
          {
            command: "git-center:use-selected-repository",
            context: "item",
            enabled: ({ item }) => this.canUseRepository(item),
            primary: true,
            disposition: "close",
          },
          {
            command: "git-center:update-repositories",
            context: "dialog",
            group: "List",
            disposition: "stay",
          },
          {
            command: "git-center:initialize",
            context: "dialog",
            group: "Repository",
            dispatch: "opener",
            disposition: "push",
          },
          {
            command: "git-center:clone",
            context: "dialog",
            group: "Repository",
            dispatch: "opener",
            disposition: "push",
          },
        ],
      },
      { window, className: "git-center-repository-list" },
    );
    this.selectList = this.selectListHost.getModel();

    this.subscriptions.add(
      this.selectListHost.onDidOpen(() => this.observeRepositories()),
      this.selectListHost.onDidChangeVisible(({ visible }) => {
        if (!visible) this.stopObservingStatuses();
      }),
      this.selectListHost.onDidResume(() => this.scheduleRefresh()),
      this.selectListHost.onDidHide(() => {
        this.stopObservingRepositories();
        this.activeRescanIds.clear();
        this.cancelRescanProgress();
        this.refreshRequested = false;
        this.queuedStatusLoads.clear();
        this.attemptedStatusLoads.clear();
        this.repositoryRows.clear();
        this.repositoryItems = null;
      }),
    );
  }

  bindStatus(item, block) {
    const render = () =>
      renderChips(block, [
        ...statusChips(item.status),
        // Only the status bar wraps the arrow separately from its count.
        ...divergenceChips(item.upstream).map(({ text, className }) => ({ text, className })),
        ...(item.branch ? [{ text: item.branch, className: "badge badge-info" }] : []),
      ]);
    render();
    const row = this.repositoryRows.get(item.repository);
    if (row?.item !== item) return;
    row.onStatusChange = render;
    // The replacement can mount before SelectList releases the old element.
    return new Disposable(() => {
      if (row.onStatusChange === render) row.onStatusChange = null;
    });
  }

  canUseRepository(item) {
    return (
      Boolean(item) &&
      this.activeRescanIds.size === 0 &&
      (item.auto ||
        (this.repositoryRows.get(item.repository)?.item === item &&
          !item.repository.isDestroyed?.()))
    );
  }

  useRepository(item) {
    if (!this.canUseRepository(item)) return;
    if (item.auto) {
      lumine.repositories.setActiveRepository(null);
    } else if (lumine.repositories.getRepositories().includes(item.repository)) {
      applySwitchItem(item, {
        pin: lumine.config.get("git-center.autoLockRepository"),
      });
    }
  }

  observeRepositories() {
    this.stopObservingRepositories();
    const subscriptions = new CompositeDisposable();
    this.repositorySubscriptions = subscriptions;

    subscriptions.add(
      lumine.repositories.onDidChange(() => this.scheduleRefresh()),
      lumine.repositories.onDidChangeActiveRepository(() => {
        const first = this.repositoryItems?.[0];
        const active = first?.active ? first.repository : null;
        if (active !== lumine.repositories.getActiveRepository()) this.scheduleRefresh();
      }),
      this.selectList.onDidChangeSelection(() => {
        this.observeSelectedStatuses();
        this.startStatusLoads();
      }),
      lumine.repositories.onDidStartRescan(({ id }) => {
        this.activeRescanIds.add(id);
        if (this.activeRescanIds.size > 1) return;
        this.stopObservingStatuses();
        lumine.commands.invalidateAvailability();
        // Leave the last complete page and query in place while the registry
        // is rebuilt. A short scan never needs a progress message.
        this.rescanProgress = setTimeout(() => {
          this.rescanProgress = null;
          if (this.selectListHost.isVisible() && this.activeRescanIds.size)
            this.selectList.setLoadingState({ message: "Loading repositories…" }).catch(() => {});
        }, RESCAN_PROGRESS_DELAY);
      }),
      lumine.repositories.onDidFinishRescan(({ id }) => {
        if (!this.activeRescanIds.delete(id) || this.activeRescanIds.size) return;
        this.cancelRescanProgress();
        this.requestRefresh().catch(() => {});
        lumine.commands.invalidateAvailability();
      }),
    );

    this.observeSelectedStatuses();
    this.startStatusLoads();
  }

  cancelRescanProgress() {
    clearTimeout(this.rescanProgress);
    this.rescanProgress = null;
  }

  prioritizedRepositories() {
    return [
      lumine.repositories.getActiveRepository(),
      this.selectList.getSelectedItem()?.repository,
    ];
  }

  observeSelectedStatuses() {
    if (!this.selectListHost.isVisible() || this.activeRescanIds.size) return;
    const wanted = new Set(this.prioritizedRepositories());
    for (const [repository, subscription] of this.statusSubscriptions) {
      if (wanted.has(repository) && this.repositoryRows.has(repository)) continue;
      this.statusSubscriptions.delete(repository);
      subscription.dispose();
    }
    for (const repository of wanted) {
      if (!this.repositoryRows.has(repository) || this.statusSubscriptions.has(repository)) {
        continue;
      }
      const snapshot = repository.getStatusSnapshot?.();
      if (!snapshot?.initialized) continue;
      // The row may have changed while only the active and selected
      // repositories were observed.
      if (this.repositoryRows.get(repository).snapshot !== snapshot)
        this.scheduleStatusUpdate(repository);
      const subscription = repository.onDidChangeStatusSnapshot?.(() =>
        this.scheduleStatusUpdate(repository),
      );
      if (subscription) this.statusSubscriptions.set(repository, subscription);
    }
  }

  startStatusLoads() {
    if (
      !this.repositorySubscriptions ||
      !this.selectListHost.isVisible() ||
      this.activeRescanIds.size
    ) {
      return;
    }
    const prioritized = this.prioritizedRepositories();
    while (this.queuedStatusLoads.size && this.pendingStatusLoads.size < MAX_PENDING_STATUS_LOADS) {
      const repository =
        prioritized.find((item) => this.queuedStatusLoads.has(item)) ??
        this.queuedStatusLoads.values().next().value;
      this.queuedStatusLoads.delete(repository);
      if (!this.repositoryRows.has(repository)) continue;
      if (repository.getStatusSnapshot?.().initialized) {
        this.scheduleStatusUpdate(repository);
        continue;
      }
      this.attemptedStatusLoads.add(repository);
      this.pendingStatusLoads.add(repository);
      void Promise.resolve()
        .then(() => repository.ensureStatusSnapshot())
        .then(
          () => this.scheduleStatusUpdate(repository),
          () => {},
        )
        .finally(() => {
          this.pendingStatusLoads.delete(repository);
          this.startStatusLoads();
        });
    }
  }

  stopObservingRepositories() {
    this.repositorySubscriptions?.dispose();
    this.repositorySubscriptions = null;
    this.stopObservingStatuses();
  }

  stopObservingStatuses() {
    for (const subscription of this.statusSubscriptions.values()) subscription.dispose();
    this.statusSubscriptions.clear();
    this.statusFrame.cancel();
    this.statusUpdates.clear();
  }

  scheduleStatusUpdate(repository) {
    if (
      !this.repositoryRows.has(repository) ||
      !this.selectListHost.isVisible() ||
      this.activeRescanIds.size
    )
      return;
    this.statusUpdates.add(repository);
    if (this.statusFrame.pending) return;
    this.statusFrame.schedule(this.selectList.getElement().ownerDocument.defaultView, () => {
      for (const changed of this.statusUpdates) {
        const row = this.repositoryRows.get(changed);
        if (row) updateRepositoryStatus(row);
      }
      this.statusUpdates.clear();
      this.observeSelectedStatuses();
    });
  }

  scheduleRefresh() {
    if (!this.selectListHost.isVisible() || this.activeRescanIds.size) return;
    if (this.refreshScheduled) return;
    this.refreshScheduled = true;
    const opening = this.repositorySubscriptions;
    queueMicrotask(() => {
      this.refreshScheduled = false;
      if (opening === this.repositorySubscriptions) this.requestRefresh().catch(() => {});
    });
  }

  requestRefresh() {
    if (!this.selectListHost.isVisible() || this.activeRescanIds.size) return Promise.resolve();
    this.refreshRequested = true;
    if (this.refreshPromise) return this.refreshPromise;

    this.refreshPromise = Promise.resolve().then(() => this.flushRefreshes());
    return this.refreshPromise;
  }

  async flushRefreshes() {
    try {
      while (this.refreshRequested) {
        if (!this.selectListHost.isVisible() || this.activeRescanIds.size) return;
        this.refreshRequested = false;
        const opening = this.repositorySubscriptions;
        const previous = this.repositoryItems;
        const { sections } = this.loadItems();
        if (previous !== this.repositoryItems)
          await this.selectList.setSections(sections, {
            preserveViewport: true,
            selection: { mode: "preserve-position" },
          });
        if (opening !== this.repositorySubscriptions) continue;
        if (!this.selectListHost.isVisible() || this.activeRescanIds.size) return;
        if (this.selectList.getLoadingState()) await this.selectList.setLoadingState(null);
        this.observeSelectedStatuses();
        this.startStatusLoads();
      }
    } finally {
      this.refreshPromise = null;
    }
  }

  loadItems() {
    if (this.activeRescanIds.size > 0) return this.sectionsFor(this.repositoryItems ?? []);
    const items = buildRepositoryItems(lumine.repositories.getRepositories(), this.repositoryRows);
    for (const repository of this.queuedStatusLoads) {
      if (!this.repositoryRows.has(repository)) this.queuedStatusLoads.delete(repository);
    }
    for (const repository of this.attemptedStatusLoads) {
      if (!this.repositoryRows.has(repository)) this.attemptedStatusLoads.delete(repository);
    }
    for (const { repository } of items) {
      if (
        !this.repositoryRows.get(repository).snapshot?.initialized &&
        !this.pendingStatusLoads.has(repository) &&
        !this.attemptedStatusLoads.has(repository) &&
        typeof repository.ensureStatusSnapshot === "function"
      ) {
        this.queuedStatusLoads.add(repository);
      }
    }
    return this.sectionsFor(items);
  }

  sectionsFor(items) {
    this.statusUpdates.clear();
    this.statusFrame.cancel();
    if (
      this.repositoryItems?.length !== items.length ||
      items.some((item, index) => item !== this.repositoryItems[index])
    )
      this.repositoryItems = items;
    const active = items[0]?.active ? items[0] : null;
    const remaining = active ? items.slice(1) : items;
    return {
      sections: [
        { id: "context", items: [...CONTEXT_ITEMS, ...(active ? [active] : [])] },
        ...(remaining.length > 0 ? [{ id: "repositories", items: remaining }] : []),
      ],
    };
  }

  async toggle() {
    if (this.selectListHost.isVisible()) {
      this.selectListHost.cancel();
      return;
    }

    await this.selectListHost.show();
    if (this.selectListHost.isVisible()) await this.selectList.update({});
  }

  hide() {
    this.selectListHost.cancel();
  }

  destroy() {
    this.stopObservingRepositories();
    this.cancelRescanProgress();
    this.refreshRequested = false;
    this.queuedStatusLoads.clear();
    this.attemptedStatusLoads.clear();
    this.repositoryRows.clear();
    this.repositoryItems = null;
    this.subscriptions.dispose();
    return this.selectListHost.destroy();
  }
};
