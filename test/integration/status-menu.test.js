const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Git Center status action menus", () => {
  let main;
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    lumine.workspace.getElement().focus();
    await lumine.packages.activatePackage("status-bar");
    main = (await lumine.packages.activatePackage("git-center")).mainModule;
    await conditionPromise(() => main.repositoryStatusView && main.branchStatusView);
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("git-center");
  });
  it("offers every repository gesture and primary branch action", (t) => {
    const repository = main.repositoryStatusView.element;
    const menu = () => lumine.contextMenu.templateForElement(repository);
    assert.deepEqual(
      menu().map((item) => item.command),
      [
        "git-center:select-repository",
        "git-center:select-worktree",
        undefined,
        "git-center:initialize",
        "git-center:clone",
        undefined,
        "git-center:previous-repository",
        "git-center:next-repository",
        undefined,
        "git-center:toggle-lock",
      ],
    );
    const checked = t.mock.method(lumine.repositories, "isActiveRepositoryPinned", () => true);
    assert.equal(menu().find((item) => item.command === "git-center:toggle-lock").checked, true);
    checked.mock.mockImplementation(() => false);
    assert.equal(menu().find((item) => item.command === "git-center:toggle-lock").checked, false);
    assert.ok(
      lumine.contextMenu
        .templateForElement(main.branchStatusView.element)
        .map((item) => item.command)
        .includes("git-center:select-branch"),
    );
  });
  it("dispatches primary, middle and wheel gestures through the menu commands", (t) => {
    const element = main.repositoryStatusView.element;
    const dispatch = t.mock.method(lumine.commands, "dispatch", () => {});
    element.dispatchEvent(new MouseEvent("click", { button: 2 }));
    element.dispatchEvent(new MouseEvent("auxclick", { button: 2 }));
    lumine.contextMenu.templateForElement(element);
    assert.equal(dispatch.mock.callCount(), 0);
    element.click();
    element.dispatchEvent(new MouseEvent("auxclick", { button: 1 }));
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, cancelable: true }));
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, cancelable: true }));
    assert.deepEqual(
      dispatch.mock.calls.map((call) => call.arguments),
      [
        [element, "git-center:select-repository"],
        [element, "git-center:toggle-lock"],
        [element, "git-center:next-repository"],
        [element, "git-center:previous-repository"],
      ],
    );
  });
  it("disposes both menu definitions and retained tile listeners", async (t) => {
    const element = main.repositoryStatusView.element;
    await lumine.packages.deactivatePackage("git-center");
    const dispatch = t.mock.method(lumine.commands, "dispatch", () => {});
    element.click();
    element.dispatchEvent(new MouseEvent("auxclick", { button: 1 }));
    assert.equal(dispatch.mock.callCount(), 0);
    assert.deepEqual(lumine.contextMenu.templateForElement(element), []);
  });
});
