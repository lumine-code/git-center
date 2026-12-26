const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Git Center pickers in editor windows", () => {
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("git-center");
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("git-center");
    await lumine.workspace.discardEditorWindows();
  });
  it("retains independent repository queries and branch prompts in local documents", async () => {
    const workspace = lumine.workspace;
    await workspace.open();
    const extra = await workspace.openEditorWindow({ show: false });
    const second = workspace.buildTextEditor();
    extra.getEditorContainer().getActivePane().activateItem(second, { activatePane: true });
    const main = lumine.packages.getActivePackage("git-center").mainModule;
    await main.togglePicker(workspace.getMainWindow(), "repositoryListView");
    await main.togglePicker(extra, "repositoryListView");
    const local = main.getRepositoryListView(workspace.getMainWindow());
    const remote = main.getRepositoryListView(extra);
    assert.equal(local.selectListHost.isVisible(), true);
    assert.equal(remote.selectList.getElement().ownerDocument, extra.getDocument());
    await local.selectList.setQuery("local");
    await remote.selectList.setQuery("remote");
    assert.equal(local.selectList.getQuery(), "local");
    const branch = main.getBranchListView(extra);
    branch.branchNameDialog.inputDialogHost.getPanel();
    assert.equal(
      branch.branchNameDialog.inputDialog.getElement().ownerDocument,
      extra.getDocument(),
    );
    await workspace.attachWindow(extra);
    assert.equal(main.pickerWindows.has(extra), false);
  });
});
