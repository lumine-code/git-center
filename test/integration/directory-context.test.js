const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs/promises");
const path = require("node:path");
const {
  captureDirectoryContext,
  resolveDirectoryCandidates,
} = require("../../lib/directory-context");

describe("Git Center repository directory context", () => {
  let commandContext, editorWindow, treeSelection, stat;
  const root = path.resolve("repository-context");
  const filePath = path.join(root, "document.txt");

  beforeEach((t) => {
    editorWindow = {};
    commandContext = {
      window: editorWindow,
      documentItem: { getPath: () => filePath },
    };
    t.mock.method(lumine.workspace, "resolveCommandContext", () => commandContext);
    stat = t.mock.method(
      fs,
      "stat",
      ((value) => () => {
        return Promise.resolve(value);
      })({ isDirectory: () => false }),
    );
    treeSelection = {
      getSelectionSnapshot: t.mock.fn(
        ((value) => () => {
          return value;
        })({
          entries: [{ path: path.join(root, "selected"), kind: "directory" }],
        }),
      ),
    };
  });

  function treeEvent(context = commandContext) {
    const tree = document.createElement("div");
    tree.className = "tree-view";
    const child = document.createElement("div");
    tree.append(child);
    return { target: child, context };
  }

  it("captures the saved center item and its window before focus changes", async () => {
    const context = captureDirectoryContext({ event: { context: commandContext } }, treeSelection);
    commandContext.documentItem = { getPath: () => path.join(root, "other", "changed.txt") };
    assert.equal(context.window, editorWindow);
    assert.deepEqual(context.entries, [{ path: filePath, kind: "unknown" }]);
    assert.equal(lumine.workspace.resolveCommandContext.mock.callCount(), 0);
    assert.equal(treeSelection.getSelectionSnapshot.mock.callCount(), 0);
    assert.equal(stat.mock.callCount(), 0);
    assert.deepEqual(await resolveDirectoryCandidates(context), [root]);
  });

  it("resolves command context without an event instead of reading a dock's active item", (t) => {
    t.mock.method(lumine.workspace, "getActivePaneItem", () => {
      throw new Error("Dock items are not documents");
    });
    const context = captureDirectoryContext();
    assert.ok(
      lumine.workspace.resolveCommandContext.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [undefined]),
      ),
    );
    assert.equal(context.entries[0].path, filePath);
  });

  it("keeps an explicit directory preset even when it does not exist", async () => {
    const directoryPath = path.join(root, "new-directory");
    const context = captureDirectoryContext({ event: treeEvent(), directoryPath }, treeSelection);
    assert.deepEqual(context.entries, [{ path: directoryPath, kind: "directory" }]);
    assert.equal(treeSelection.getSelectionSnapshot.mock.callCount(), 0);
    assert.deepEqual(await resolveDirectoryCandidates(context), [directoryPath]);
    assert.equal(stat.mock.callCount(), 0);
  });

  it("copies a tree multiselection without retaining mutable provider entries", async () => {
    const entries = [
      { path: root, kind: "directory" },
      { path: filePath, kind: "file" },
      { path: path.join(root, "other"), kind: "directory" },
    ];
    const mockResult = { entries };
    treeSelection.getSelectionSnapshot.mock.mockImplementation(() => mockResult);
    const context = captureDirectoryContext({ event: treeEvent() }, treeSelection);
    entries[0].path = path.join(root, "changed");
    entries.push({ path: path.join(root, "added"), kind: "directory" });
    assert.equal(Object.isFrozen(context), true);
    assert.equal(Object.isFrozen(context.entries), true);
    assert.equal(context.entries.every(Object.isFrozen), true);
    assert.deepEqual(await resolveDirectoryCandidates(context), [root, path.join(root, "other")]);
    assert.equal(stat.mock.callCount(), 0);
  });

  it("keeps an empty tree selection empty instead of falling through to the center document", async () => {
    const mockResult2 = { entries: [] };
    treeSelection.getSelectionSnapshot.mock.mockImplementation(() => mockResult2);
    assert.deepEqual(
      await resolveDirectoryCandidates(
        captureDirectoryContext({ event: treeEvent() }, treeSelection),
      ),
      [],
    );
    assert.deepEqual(captureDirectoryContext({ event: treeEvent() }).entries, []);
    assert.equal(stat.mock.callCount(), 0);
  });

  it("uses a notebook's backing file instead of an embedded editor", async () => {
    const notebookPath = path.join(root, "notebook.ipynb");
    commandContext.documentItem = { getPath: () => notebookPath };
    commandContext.embeddedEditor = { getPath: () => path.join(root, "cells", "cell.py") };
    assert.deepEqual(await resolveDirectoryCandidates(captureDirectoryContext()), [root]);
    assert.ok(stat.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [notebookPath])));

    commandContext.documentItem = {};
    commandContext.fileEditor = { getPath: () => notebookPath };
    assert.equal(captureDirectoryContext().entries[0].path, notebookPath);
  });

  it("accepts a non-text center item whose path is a directory", async () => {
    commandContext.documentItem = { getPath: () => root };
    const mockResult3 = { isDirectory: () => true };
    stat.mock.mockImplementation(async () => mockResult3);
    assert.deepEqual(await resolveDirectoryCandidates(captureDirectoryContext()), [root]);
    assert.ok(stat.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [root])));
  });

  it("uses the parent of a center item's destination that does not exist yet", async () => {
    const mockFailure = Object.assign(new Error("Missing"), { code: "ENOENT" });
    stat.mock.mockImplementation(() => Promise.reject(mockFailure));
    assert.deepEqual(await resolveDirectoryCandidates(captureDirectoryContext()), [root]);
  });

  it("reports filesystem errors instead of silently choosing another directory", async () => {
    const error = Object.assign(new Error("Access denied"), { code: "EACCES" });
    const mockFailure2 = error;
    stat.mock.mockImplementation(() => Promise.reject(mockFailure2));
    await assert.rejects(
      resolveDirectoryCandidates(captureDirectoryContext()),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(error),
    );
  });

  it("offers no candidate for an empty or destroyed document", () => {
    commandContext.documentItem = null;
    assert.deepEqual(captureDirectoryContext().entries, []);
    commandContext.documentItem = { isDestroyed: () => true, getPath: () => filePath };
    commandContext.fileEditor = { getPath: () => filePath };
    assert.deepEqual(captureDirectoryContext().entries, []);
  });

  it("deduplicates directory spelling using the host platform's case rules", async () => {
    const first = path.join(root, "Selected");
    const second = path.join(root, "selected");
    const mockResult4 = {
      entries: [
        { path: first + path.sep, kind: "directory" },
        { path: first, kind: "directory" },
        { path: second, kind: "directory" },
      ],
    };
    treeSelection.getSelectionSnapshot.mock.mockImplementation(() => mockResult4);
    const expected = process.platform === "win32" ? [first] : [first, second];
    assert.deepEqual(
      await resolveDirectoryCandidates(
        captureDirectoryContext({ event: treeEvent() }, treeSelection),
      ),
      expected,
    );
  });
});
