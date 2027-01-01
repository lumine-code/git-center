const path = require("path");

const { CompositeDisposable, Disposable } = require("lumine");

const { repositoryDisplayName } = require("./helpers");
const {
  renderChips,
  statusChips,
  statusTooltipLine,
  summarizeStatus,
} = require("./status-summary");

const WHEEL_STEP = 60;
const WHEEL_GAP_MS = 240;

// Status bar tile showing the window's active repository context. Always
// visible: a context without a repository renders the focused directory in a
// dimmed "no repo" state instead of hiding.
module.exports = class RepositoryStatusView {
  constructor({ deferInitialUpdate = false } = {}) {
    this.element = document.createElement("status-bar-tile");
    this.element.classList.add("git-center-repository");
    this.element.setAttribute("data-context-menu-boundary", "");

    this.icon = document.createElement("span");
    this.icon.classList.add("icon", "icon-repo");
    this.element.appendChild(this.icon);

    this.nameLabel = document.createElement("span");
    this.nameLabel.classList.add("repository-label");
    this.element.appendChild(this.nameLabel);

    this.statusLabel = document.createElement("span");
    this.statusLabel.classList.add("git-center-status");
    this.element.appendChild(this.statusLabel);

    const clickHandler = (event) => {
      if (event.button !== 0 || (process.platform === "darwin" && event.ctrlKey)) return;
      event.preventDefault();
      lumine.commands.dispatch(this.element, "git-center:select-repository");
    };
    this.element.addEventListener("click", clickHandler);

    // Middle click toggles the pin ("lock") of the active repository.
    const auxClickHandler = (event) => {
      if (event.button !== 1) {
        return;
      }
      event.preventDefault();
      this.togglePin();
    };
    this.element.addEventListener("auxclick", auxClickHandler);

    // Wheeling over the tile cycles through the window's repositories.
    // Accumulate deltas so trackpads don't skip several repositories at once.
    this.wheelAccumulator = 0;
    const wheelHandler = (event) => {
      if (event.defaultPrevented || !Number.isFinite(event.deltaY) || event.deltaY === 0) return;
      event.preventDefault();
      // The tile has no scrolling viewport. One page means one repository.
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? WHEEL_STEP : 1;
      const delta = event.deltaY * unit;
      const elapsed = event.timeStamp - this.lastWheelTime;
      if (elapsed < 0 || elapsed >= WHEEL_GAP_MS) this.wheelAccumulator = 0;
      this.lastWheelTime = event.timeStamp;
      // A full step supersedes any partial movement in the opposite direction.
      this.wheelAccumulator = Math.abs(delta) >= WHEEL_STEP ? delta : this.wheelAccumulator + delta;
      if (Math.abs(this.wheelAccumulator) < WHEEL_STEP) return;
      const direction = this.wheelAccumulator > 0 ? 1 : -1;
      this.wheelAccumulator = 0;
      this.cycleRepository(direction);
    };
    const leave = () => {
      this.wheelAccumulator = 0;
    };
    this.element.addEventListener("mouseleave", leave);
    this.element.addEventListener("wheel", wheelHandler, { passive: false });

    this.activeRepository = null;
    this.snapshotSubscription = null;

    const observeActiveRepository = deferInitialUpdate
      ? (callback) => lumine.repositories.onDidChangeActiveRepository(callback)
      : (callback) => lumine.repositories.observeActiveRepository(callback);
    this.subscriptions = new CompositeDisposable(
      new Disposable(() => {
        this.element.removeEventListener("click", clickHandler);
        this.element.removeEventListener("auxclick", auxClickHandler);
        this.element.removeEventListener("mouseleave", leave);
        this.element.removeEventListener("wheel", wheelHandler);
      }),
      observeActiveRepository(() => this.update()),
      lumine.repositories.onDidChange(() => this.update()),
    );
    if (deferInitialUpdate) {
      queueMicrotask(() => {
        if (!this.destroyed) this.update();
      });
    }
  }

  // Keep exactly one status snapshot subscription, targeting the active
  // repository. Subscribing declares interest, which makes the repository load
  // and refresh the snapshot on its own schedule.
  subscribeToActiveRepository(repository) {
    if (repository === this.activeRepository) {
      return;
    }
    this.snapshotSubscription?.dispose();
    this.wheelAccumulator = 0;
    this.activeRepository = repository;
    this.snapshotSubscription = repository?.onDidChangeStatusSnapshot(() => this.update());
  }

  cycleRepository(direction) {
    return lumine.commands.dispatch(
      this.element,
      direction > 0 ? "git-center:next-repository" : "git-center:previous-repository",
    );
  }

  togglePin() {
    return lumine.commands.dispatch(this.element, "git-center:toggle-lock");
  }

  getAnchorElement() {
    return this.element.style.display === "none" ? null : this.element;
  }

  update() {
    if (this.destroyed || lumine.isDestroying) {
      return;
    }
    lumine.commands.invalidateAvailability();

    const { repository, workingDirectory, pinned } =
      lumine.repositories.getActiveRepositoryContext();
    this.subscribeToActiveRepository(repository);
    this.element.classList.toggle("no-repository", !repository);
    this.icon.classList.toggle("icon-repo", !pinned);
    this.icon.classList.toggle("icon-lock", pinned);
    this.tooltipDisposable?.dispose();

    if (repository) {
      const name = repositoryDisplayName(repository);
      if (this.nameLabel.textContent !== name) this.nameLabel.textContent = name;
      // The tile counts what changed; the branch tile carries the divergence.
      const summary = summarizeStatus(repository.getStatusSnapshot());
      renderChips(this.statusLabel, statusChips(summary));

      const statusTitle = statusTooltipLine(summary);
      this.tooltipDisposable = lumine.tooltips.add(this.element, {
        html: false,
        keyBindingCommand: "git-center:select-repository",
        keyBindingTarget: this.element.closest("lumine-workspace") ?? lumine.workspace.getElement(),
        title:
          [pinned && "Repository locked", statusTitle, "Click to select a repository"]
            .filter(Boolean)
            .join(". ") + ".",
      });
      return;
    }

    // The focused location is not inside any repository; show where a new one
    // would be initialized or cloned.
    const name = workingDirectory ? path.basename(workingDirectory) : "No repository";
    if (this.nameLabel.textContent !== name) this.nameLabel.textContent = name;
    renderChips(this.statusLabel, []);
    this.tooltipDisposable = lumine.tooltips.add(this.element, {
      html: false,
      keyBindingCommand: "git-center:select-repository",
      keyBindingTarget: this.element.closest("lumine-workspace") ?? lumine.workspace.getElement(),
      title: `${workingDirectory ? "Not a repository" : "No repository"}. Click to select a repository.`,
    });
  }

  destroy() {
    this.destroyed = true;
    this.subscriptions.dispose();
    this.snapshotSubscription?.dispose();
    this.tooltipDisposable?.dispose();
    this.element.remove();
  }
};
