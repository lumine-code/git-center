const { CompositeDisposable } = require("lumine");
const remoteDialog = require("../lib/remote-dialog");

describe("Git Center remote configuration", () => {
  let owner, window, repository, operations;
  const active = () =>
    lumine.workspace
      .getModalPanels()
      .find((panel) => panel.isVisible())
      ?.getItem();

  beforeEach(() => {
    jasmine.useRealClock();
    jasmine.attachToDOM(lumine.workspace.getElement());
    window = lumine.workspace.getMainWindow();
    owner = new CompositeDisposable();
    operations = {
      isAvailable: () => true,
      addRemote: jasmine.createSpy().and.resolveTo(),
      removeRemote: jasmine.createSpy().and.resolveTo(),
      setRemoteUrl: jasmine.createSpy().and.resolveTo(),
    };
    repository = {
      isDestroyed: () => false,
      getOperations: () => operations,
      readRemotes: jasmine
        .createSpy()
        .and.resolveTo([{ name: "upstream", fetchUrl: "https://example.org/repo.git" }]),
    };
  });

  afterEach(() => owner.dispose());

  it("adds a remote to the captured repository after checking both values", async () => {
    await remoteDialog(repository, "addRemote", window, owner);
    const form = active();
    await form.setValues({ name: "-f", url: "--mirror" });
    form.confirm();
    expect(operations.addRemote).not.toHaveBeenCalled();
    await form.setValues({ name: "origin", url: "git@example.org:project.git" });
    form.confirm();
    expect(operations.addRemote).toHaveBeenCalledOnceWith("origin", "git@example.org:project.git");
  });

  it("edits the selected remote fetch URL", async () => {
    await remoteDialog(repository, "setRemoteUrl", window, owner);
    await active().confirmSelection();
    const form = active();
    expect(form.getValues().url).toBe("https://example.org/repo.git");
    await form.setValues({ url: "https://example.org/new.git" });
    form.confirm();
    await conditionPromise(() => operations.setRemoteUrl.calls.count() === 1);
    expect(operations.setRemoteUrl).toHaveBeenCalledWith("upstream", "https://example.org/new.git");
  });

  it("leaves removal behind an explicit confirmation", async () => {
    spyOn(window, "confirm").and.resolveTo(0);
    await remoteDialog(repository, "removeRemote", window, owner);
    await active().confirmSelection();
    expect(window.confirm).toHaveBeenCalled();
    expect(operations.removeRemote).not.toHaveBeenCalled();
  });
});
