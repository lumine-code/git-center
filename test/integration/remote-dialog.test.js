const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { CompositeDisposable } = require("lumine");
const remoteDialog = require("../../lib/remote-dialog");

describe("Git Center remote configuration", () => {
  let owner, window, repository, operations;
  const active = () =>
    lumine.workspace
      .getModalPanels()
      .find((panel) => panel.isVisible())
      ?.getItem();

  beforeEach((t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    window = lumine.workspace.getMainWindow();
    owner = new CompositeDisposable();
    operations = {
      isAvailable: () => true,
      addRemote: t.mock.fn(async () => {}),
      removeRemote: t.mock.fn(async () => {}),
      setRemoteUrl: t.mock.fn(async () => {}),
    };
    repository = {
      isDestroyed: () => false,
      getOperations: () => operations,
      readRemotes: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })([{ name: "upstream", fetchUrl: "https://example.org/repo.git" }]),
      ),
    };
  });

  afterEach(() => owner.dispose());

  it("adds a remote to the captured repository after checking both values", async () => {
    await remoteDialog(repository, "addRemote", window, owner);
    const form = active();
    await form.setValues({ name: "-f", url: "--mirror" });
    form.confirm();
    assert.equal(operations.addRemote.mock.callCount(), 0);
    await form.setValues({ name: "origin", url: "git@example.org:project.git" });
    form.confirm();
    assert.deepEqual(
      operations.addRemote.mock.calls.map((call) => call.arguments),
      [["origin", "git@example.org:project.git"]],
    );
  });

  it("edits the selected remote fetch URL", async () => {
    await remoteDialog(repository, "setRemoteUrl", window, owner);
    await active().confirmSelection();
    const form = active();
    assert.equal(form.getValues().url, "https://example.org/repo.git");
    await form.setValues({ url: "https://example.org/new.git" });
    form.confirm();
    await conditionPromise(() => operations.setRemoteUrl.mock.callCount() === 1);
    assert.ok(
      operations.setRemoteUrl.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["upstream", "https://example.org/new.git"]),
      ),
    );
  });

  it("leaves removal behind an explicit confirmation", async (t) => {
    t.mock.method(window, "confirm", async () => 0);
    await remoteDialog(repository, "removeRemote", window, owner);
    await active().confirmSelection();
    assert.ok(window.confirm.mock.callCount() > 0);
    assert.equal(operations.removeRemote.mock.callCount(), 0);
  });
});
