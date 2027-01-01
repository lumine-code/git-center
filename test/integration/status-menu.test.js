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
    assert.deepEqual(globalThis.callArgs(dispatch), [
      [element, "git-center:select-repository"],
      [element, "git-center:toggle-lock"],
      [element, "git-center:next-repository"],
      [element, "git-center:previous-repository"],
    ]);
  });
  it("leaves horizontal and previously handled wheels out of the repository gesture", (t) => {
    const element = main.repositoryStatusView.element;
    const dispatch = t.mock.method(lumine.commands, "dispatch", () => {});
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: 20, cancelable: true }));
    const horizontal = new WheelEvent("wheel", { deltaX: 120, cancelable: true });
    element.dispatchEvent(horizontal);
    assert.equal(horizontal.defaultPrevented, false);
    const handled = new WheelEvent("wheel", { deltaY: -120, cancelable: true });
    handled.preventDefault();
    element.dispatchEvent(handled);
    assert.equal(dispatch.mock.callCount(), 0);
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: 40, cancelable: true }));
    assert.deepEqual(globalThis.callArgs(dispatch), [[element, "git-center:next-repository"]]);
  });

  it("drops partial repository gestures after a pause, a pointer exit or a repository change", (t) => {
    const view = main.repositoryStatusView;
    const dispatch = t.mock.method(lumine.commands, "dispatch", () => {});
    const send = (deltaY, timeStamp) => {
      const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY });
      Object.defineProperty(event, "timeStamp", { value: timeStamp });
      view.element.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
      return dispatch.mock.callCount();
    };
    assert.equal(send(50, 5), 0);
    assert.equal(send(10, 520), 0);
    assert.equal(send(50, 550), 1);
    assert.equal(send(50, 560), 1);
    view.element.dispatchEvent(new MouseEvent("mouseleave"));
    assert.equal(send(10, 570), 1);
    view.subscribeToActiveRepository({ onDidChangeStatusSnapshot: () => ({ dispose() {} }) });
    assert.equal(send(50, 580), 1);
    assert.equal(send(-1, 15), 1);
    assert.equal(send(-59, 35), 2);
    assert.deepEqual(
      globalThis.callArgs(dispatch).map((args) => args[1]),
      ["git-center:next-repository", "git-center:previous-repository"],
    );
  });

  it("combines line and pixel deltas and cycles at most once per wheel event", (t) => {
    const element = main.repositoryStatusView.element;
    const dispatch = t.mock.method(lumine.commands, "dispatch", () => {});
    const wheel = (deltaY, deltaMode) => {
      const event = new WheelEvent("wheel", { deltaY, deltaMode, cancelable: true });
      element.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
    };
    wheel(3, WheelEvent.DOM_DELTA_LINE);
    assert.equal(dispatch.mock.callCount(), 0);
    wheel(12, WheelEvent.DOM_DELTA_PIXEL);
    // A small residual movement must not swallow a full step in reverse.
    wheel(8, WheelEvent.DOM_DELTA_PIXEL);
    wheel(-1, WheelEvent.DOM_DELTA_PAGE);
    wheel(12, WheelEvent.DOM_DELTA_LINE);
    assert.deepEqual(globalThis.callArgs(dispatch), [
      [element, "git-center:next-repository"],
      [element, "git-center:previous-repository"],
      [element, "git-center:next-repository"],
    ]);
  });

  it("disposes both menu definitions and retained tile listeners", async (t) => {
    const element = main.repositoryStatusView.element;
    await lumine.packages.deactivatePackage("git-center");
    const dispatch = t.mock.method(lumine.commands, "dispatch", () => {});
    element.click();
    element.dispatchEvent(new MouseEvent("auxclick", { button: 1 }));
    const wheel = new WheelEvent("wheel", { deltaY: 120, cancelable: true });
    element.dispatchEvent(wheel);
    assert.equal(wheel.defaultPrevented, false);
    assert.equal(dispatch.mock.callCount(), 0);
    assert.deepEqual(lumine.contextMenu.templateForElement(element), []);
  });
});
