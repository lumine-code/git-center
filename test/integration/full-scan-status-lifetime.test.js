const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const windowService = require("../helpers/window-service");
describe("git-center full-scan status service lifetime", () => {
  let main, hub, consumer, bars, providers, StatusBarView;
  const tiles = (bar) =>
    [...bar.getLeftTiles(), ...bar.getRightTiles()].filter((tile) =>
      tile.getItem().matches?.(".git-center-repository,.git-center-branch"),
    );
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    await lumine.packages.activatePackage("status-bar");
    main = (await lumine.packages.activatePackage("git-center")).mainModule;
    StatusBarView = lumine.packages.getActivePackage("status-bar").mainModule.statusBar.constructor;
    await lumine.workspace.open();
    hub = new lumine.packages.serviceHub.constructor();
    consumer = hub.consume("status-bar", "^2.0.0", (bar) => main.consumeStatusBar(bar));
    bars = [];
    providers = [];
  });
  afterEach(async () => {
    consumer.dispose();
    for (const provider of providers) provider.dispose();
    await lumine.packages.deactivatePackage("git-center");
    for (const bar of bars) {
      for (const tile of tiles(bar)) tile.destroy();
      bar.destroy();
    }
  });
  const provide = (bar = null) => {
    if (!bar) {
      bar = new StatusBarView();
      bars.push(bar);
      globalThis.attachToDOM(bar.element);
    }
    const provider = hub.provide("status-bar", "2.0.0", windowService(bar));
    providers.push(provider);
    return { bar, provider };
  };
  const ready = (bar) => main.statusBarConnections.get(bar)?.ready ?? Promise.resolve();
  it("shares identical service payloads until the final registration is withdrawn", async () => {
    const first = provide(),
      second = provide(first.bar);
    await ready(first.bar);
    assert.equal(tiles(first.bar).length, 2);
    first.provider.dispose();
    assert.equal(tiles(first.bar).length, 2);
    second.provider.dispose();
    assert.ok(tiles(first.bar).length === 0);
  });
  it("retires every manually connected provider on package deactivation", async () => {
    const first = provide(),
      second = provide();
    await Promise.all([ready(first.bar), ready(second.bar)]);
    await lumine.packages.deactivatePackage("git-center");
    assert.ok(tiles(first.bar).length === 0);
    assert.ok(tiles(second.bar).length === 0);
  });
  it("keeps a later activation's exact same-payload tile alive when the old provider is withdrawn", async () => {
    const old = provide();
    await ready(old.bar);
    await lumine.packages.deactivatePackage("git-center");
    main = (await lumine.packages.activatePackage("git-center")).mainModule;
    const current = provide(old.bar);
    await ready(current.bar);
    old.provider.dispose();
    assert.equal(tiles(current.bar).length, 2);
    current.provider.dispose();
    assert.ok(tiles(current.bar).length === 0);
  });

  it("cleans staged views when tile creation reenters package deactivation", async (t) => {
    const bar = new StatusBarView();
    bars.push(bar);
    const add = bar.addLeftTile.bind(bar);
    let staged;
    t.mock.method(bar, "addLeftTile", (options) => {
      staged = options.item;
      const tile = add(options);
      main.deactivate();
      return tile;
    });
    const lease = main.consumeStatusBar(windowService(bar));
    await ready(bar);
    assert.ok(tiles(bar).length === 0);
    assert.deepEqual(lumine.tooltips.findTooltips(staged), []);
    lease.dispose();
  });

  it("does not destroy a replacement picker and tiles created while an old tile is disposed", async (t) => {
    const oldView = main.getRepositoryListView();
    const entry = provide();
    await ready(entry.bar);
    const tile = tiles(entry.bar)[0],
      destroy = tile.destroy.bind(tile);
    let currentView, currentLease;
    t.mock.method(tile, "destroy", () => {
      main.activate();
      currentView = main.getRepositoryListView();
      currentView.selectListHost.show();
      currentLease = main.consumeStatusBar(windowService(entry.bar));
      destroy();
    });
    main.deactivate();
    await ready(entry.bar);
    assert.notEqual(currentView, oldView);
    assert.equal(currentView.selectListHost.isVisible(), true);
    assert.equal(tiles(entry.bar).length, 2);
    currentLease.dispose();
  });
});
