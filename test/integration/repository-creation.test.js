const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("Git Center repository creation", () => {
  let main, temporaryDirectory;

  beforeEach(() => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    temporaryDirectory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-center-creation-")),
    );
    main = Object.create(require("../../lib/main"));
    main.activate();
  });

  afterEach(async () => {
    main.deactivate();
    await lumine.project.setPaths([]);
    for (const repository of lumine.repositories.getRepositories()) {
      const directory = repository.getWorkingDirectory();
      if (!directory) continue;
      const relative = path.relative(temporaryDirectory, directory);
      if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative)))
        lumine.repositories.forget(repository);
    }
    if (!path.basename(temporaryDirectory).startsWith("git-center-creation-"))
      throw new Error("Refusing to remove an unexpected temporary directory");
    fs.rmSync(temporaryDirectory, { recursive: true, force: true, maxRetries: 5 });
  });

  async function openDialog(mode, options = {}) {
    const window = options.event?.context?.window ?? lumine.workspace.getMainWindow();
    const promise = main.openRepositoryDialog(mode, {
      directoryPath: temporaryDirectory,
      ...options,
    });
    await conditionPromise(() => main.repositorySetupRequests.get(window)?.runtime?.dialog);
    return { promise, dialog: main.repositorySetupRequests.get(window).runtime.dialog };
  }

  function enter(dialog, field, value) {
    dialog.fields[field].setText(value);
  }

  it("initializes the chosen new directory and adds it to the project after success", async () => {
    const directoryPath = path.join(temporaryDirectory, "new-project");
    const { promise, dialog } = await openDialog("initialize", { directoryPath });
    assert.equal(lumine.project.contains(directoryPath), false);
    await dialog.submit();
    const repository = await promise;
    assert.equal(path.normalize(repository.getWorkingDirectory()), directoryPath);
    assert.equal(fs.statSync(path.join(directoryPath, ".git")).isDirectory(), true);
    assert.ok(lumine.project.getPaths().includes(directoryPath));
    assert.equal(dialog.closed, true);
  });

  it("clones a real local repository using the selected remote name", async () => {
    const sourcePath = path.join(temporaryDirectory, "source");
    const source = await lumine.repositories.initialize(sourcePath);
    const operations = source.getOperations();
    await operations.setConfig("user.name", "Git Center Specs");
    await operations.setConfig("user.email", "specs@lumine.invalid");
    fs.writeFileSync(path.join(sourcePath, "example.txt"), "Cloned content");
    await operations.stageFiles(["example.txt"]);
    await operations.commit("Initial content");
    const destinationPath = path.join(temporaryDirectory, "cloned");
    const { promise, dialog } = await openDialog("clone", {
      sourceURL: sourcePath,
      destinationPath,
      remoteName: "upstream",
    });
    assert.equal(lumine.project.contains(destinationPath), false);
    await dialog.submit();
    const repository = await promise;
    assert.equal(path.normalize(repository.getWorkingDirectory()), destinationPath);
    assert.equal(
      fs.readFileSync(path.join(destinationPath, "example.txt"), "utf8"),
      "Cloned content",
    );
    const remotes = await repository.getOperations().executeGit(["remote"], { readOnly: true });
    assert.equal(remotes.stdout.trim(), "upstream");
    assert.ok(lumine.project.getPaths().includes(destinationPath));
  });

  it("proposes repository names for URL, SCP, local and relative clone sources", async () => {
    const { promise, dialog } = await openDialog("clone");
    for (const source of [
      "https://github.com/lumine-code/git-panel.git",
      "ssh://git@github.com/lumine-code/git-panel.git",
      "git://github.com/lumine-code/git-panel.git",
      "https://github.com/lumine-code/git-panel.git?ref=main#readme",
      "git@github.com:lumine-code/git-panel.git",
      "git@github.com:git-panel.git",
      "github.com:lumine-code/git-panel.git",
      "../projects/git-panel.git",
      "C:\\projects\\git-panel.git",
      "/projects/git-panel",
    ]) {
      enter(dialog, "sourceURL", source);
      assert.equal(
        dialog.fields.destinationPath.getText(),
        path.join(temporaryDirectory, "git-panel"),
        source,
      );
    }
    for (const source of ["https://github.com", ""]) {
      enter(dialog, "sourceURL", source);
      assert.equal(dialog.fields.destinationPath.getText(), temporaryDirectory, source);
    }
    dialog.cancel();
    assert.equal(await promise, null);
  });

  it("preserves an edited destination and remote when the clone source changes", async () => {
    const { promise, dialog } = await openDialog("clone");
    const destinationPath = path.join(temporaryDirectory, "my-copy");
    enter(dialog, "sourceURL", "https://example.invalid/first.git");
    enter(dialog, "destinationPath", destinationPath);
    enter(dialog, "remoteName", "upstream");
    enter(dialog, "sourceURL", "https://example.invalid/second.git");
    assert.equal(dialog.fields.destinationPath.getText(), destinationPath);
    assert.equal(dialog.fields.remoteName.getText(), "upstream");
    dialog.cancel();
    await promise;
  });

  it("keeps invalid editor drafts without reading oversized fields or submitting them", async (t) => {
    const clone = t.mock.method(lumine.repositories, "clone", () => {});
    const { promise, dialog } = await openDialog("clone");
    const source = dialog.fields.sourceURL;
    const read = t.mock.method(source, "getText");
    source.setText("x".repeat(64 * 1024 + 1));
    read.mock.resetCalls();
    dialog.validate();
    await dialog.submit();
    assert.equal(read.mock.callCount(), 0);
    assert.equal(dialog.submitButton.disabled, true);
    assert.ok(dialog.status.textContent.includes("64 Ki"));
    assert.equal(source.getBuffer().getLength(), 64 * 1024 + 1);
    assert.equal(clone.mock.callCount(), 0);
    source.setText("https://example.invalid/first.git\nsecond");
    assert.equal(dialog.submitButton.disabled, true);
    assert.ok(dialog.status.textContent.includes("single line"));
    source.setText("https://example.invalid/valid.git");
    assert.equal(dialog.submitButton.disabled, false);
    assert.equal(dialog.status.textContent, "");
    dialog.cancel();
    assert.equal(await promise, null);
    assert.equal(source.isDestroyed(), true);
  });

  it("cycles keyboard focus through mini fields and actions and keeps their accessible labels", async () => {
    const { promise, dialog } = await openDialog("clone");
    const source = dialog.fields.sourceURL.getElement();
    const destination = dialog.fields.destinationPath.getElement();
    const remote = dialog.fields.remoteName.getElement();
    assert.equal(source.getAttribute("aria-label"), "Clone from");
    assert.equal(destination.getAttribute("aria-label"), "Destination directory");
    source.focus();
    await lumine.commands.dispatch(source, "core:focus-next");
    assert.equal(destination.hasFocus(), true);
    await lumine.commands.dispatch(destination, "core:focus-next");
    assert.equal(remote.hasFocus(), true);
    await lumine.commands.dispatch(remote, "core:focus-next");
    assert.equal(document.activeElement, dialog.cancelButton);
    await lumine.commands.dispatch(dialog.cancelButton, "core:focus-next");
    assert.equal(source.hasFocus(), true);
    await lumine.commands.dispatch(source, "core:focus-previous");
    assert.equal(document.activeElement, dialog.cancelButton);
    dialog.cancel();
    assert.equal(await promise, null);
  });

  it("keeps fields after a failed operation and retries only when submitted again", async (t) => {
    const directoryPath = path.join(temporaryDirectory, "retry");
    const repository = {};
    const initializeFailure = new Error("Permission denied");
    const initialize = t.mock.method(lumine.repositories, "initialize", () =>
      Promise.reject(initializeFailure),
    );
    const { promise, dialog } = await openDialog("initialize", { directoryPath });
    await dialog.submit();
    assert.equal(initialize.mock.callCount(), 1);
    assert.equal(lumine.project.contains(directoryPath), false);
    assert.equal(dialog.closed, false);
    assert.equal(dialog.fields.destinationPath.getText(), directoryPath);
    assert.equal(dialog.fields.destinationPath.isReadOnly(), false);
    assert.ok(dialog.status.textContent.includes("Permission denied"));
    assert.equal(dialog.submitButton.disabled, false);
    const mockResult = repository;
    initialize.mock.mockImplementation(async () => mockResult);
    await dialog.submit();
    assert.equal(await promise, repository);
    assert.equal(initialize.mock.callCount(), 2);
    assert.equal(lumine.project.contains(directoryPath), true);
  });

  for (const outcome of ["partial", "unknown"]) {
    it(`blocks replay after a non-retriable ${outcome} outcome`, async (t) => {
      const error = Object.assign(new Error("Refresh and inspect the repository"), {
        outcome,
        retriable: false,
      });
      const cloneFailure = error;
      const clone = t.mock.method(lumine.repositories, "clone", () => Promise.reject(cloneFailure));
      const destinationPath = path.join(temporaryDirectory, "incomplete");
      const sourceURL = "https://example.invalid/project.git";
      const { promise, dialog } = await openDialog("clone", {
        sourceURL,
        destinationPath,
        remoteName: "upstream",
      });
      await dialog.submit();
      await dialog.submit();
      assert.equal(clone.mock.callCount(), 1);
      assert.equal(dialog.submitButton.disabled, true);
      assert.equal(dialog.fields.sourceURL.getText(), sourceURL);
      assert.equal(dialog.fields.destinationPath.getText(), destinationPath);
      assert.equal(dialog.fields.remoteName.getText(), "upstream");
      assert.equal(lumine.project.contains(destinationPath), false);
      assert.ok(dialog.status.textContent.includes("Inspect the repository state"));
      dialog.cancel();
      assert.equal(await promise, null);
    });
  }

  it("shares a pending operation and ignores duplicate submission", async (t) => {
    let complete;
    const initializeResult = new Promise((resolve) => (complete = resolve));
    const initialize = t.mock.method(lumine.repositories, "initialize", () => initializeResult);
    const directoryPath = path.join(temporaryDirectory, "pending");
    const { promise, dialog } = await openDialog("initialize", { directoryPath });
    const submitted = dialog.submit();
    await dialog.submit();
    const duplicate = main.openRepositoryDialog("clone", { directoryPath });
    assert.equal(duplicate, promise);
    assert.equal(initialize.mock.callCount(), 1);
    assert.equal(dialog.cancelButton.disabled, true);
    assert.equal(lumine.project.contains(directoryPath), false);
    const repository = {};
    complete(repository);
    await submitted;
    assert.equal(await promise, repository);
    assert.equal(lumine.project.contains(directoryPath), true);
  });
});
