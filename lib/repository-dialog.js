const path = require("path");
const { CompositeDisposable } = require("lumine");

const INPUT_LIMIT = 64 * 1024;

function repositoryName(source) {
  let pathname = source;
  if (!/^[a-z]:[\\/]/i.test(source)) {
    try {
      pathname = new URL(source).pathname;
    } catch {
      pathname = source.replace(/^(?:[^@/\\:\s]+@)?[^/\\:\s]+:/, "").split(/[?#]/, 1)[0];
    }
  }
  return path.posix.basename(pathname.replace(/\\/g, "/"), ".git");
}

// Own the complete form until the operation settles. In particular, another
// modal (Git authentication) may temporarily cover a running clone.
module.exports = class RepositoryDialog {
  constructor({ window, mode, directories, values = {}, onSubmit, onFinish }) {
    this.window = window;
    this.mode = mode;
    this.onSubmit = onSubmit;
    this.onFinish = onFinish;
    this.subscriptions = new CompositeDisposable();
    this.fields = {};
    this.pending = false;
    this.closed = false;
    this.destinationModified = Boolean(values.destinationPath);
    this.baseDirectory = directories.length === 1 ? directories[0] : "";
    const document = window.getDocument();
    const header = document.createElement("header");
    header.className = "dialog-header";
    const heading = document.createElement("h1");
    heading.className = "dialog-title";
    heading.textContent = mode === "initialize" ? "Initialize Repository" : "Clone Repository";
    header.append(heading);
    const definitions = [];
    if (directories.length > 1) {
      definitions.push({
        id: "directory",
        type: "select",
        placeholderText: mode === "clone" ? "Parent directory" : "Selected folder",
        items: [{ value: "", label: "Choose a folder…" }, ...directories],
      });
    }
    const add = (id, label) =>
      definitions.push({ id, placeholderText: label, infoMessage: label, maxLength: INPUT_LIMIT });
    if (mode === "clone") add("sourceURL", "Clone from");
    add(
      "destinationPath",
      mode === "initialize" ? "Repository directory" : "Destination directory",
    );
    if (mode === "clone") add("remoteName", "Remote name");

    this.status = document.createElement("div");
    this.status.className = "git-center-repository-dialog-status dialog-status";
    this.status.setAttribute("role", "status");
    const buttons = document.createElement("div");
    buttons.className = "git-center-repository-dialog-buttons dialog-actions";
    this.cancelButton = document.createElement("button");
    this.cancelButton.type = "button";
    this.cancelButton.className = "btn";
    this.cancelButton.textContent = "Cancel";
    this.cancelButton.addEventListener("click", () => this.cancel());
    this.submitButton = document.createElement("button");
    this.submitButton.className = "btn btn-primary";
    this.submitButton.textContent = mode === "initialize" ? "Initialize" : "Clone";
    buttons.append(this.cancelButton, this.submitButton);
    const footer = document.createElement("footer");
    footer.className = "dialog-footer";
    footer.append(buttons);
    const content = document.createElement("div");
    content.append(this.status, footer);
    const initial = { destinationPath: values.destinationPath || this.baseDirectory };
    if (mode === "clone") {
      initial.sourceURL = values.sourceURL || "";
      initial.remoteName = values.remoteName || "origin";
    }
    this.dialog = lumine.workspace.buildInputDialog({
      fields: definitions,
      values: initial,
      headerElement: header,
      contentElement: content,
    });
    this.element = this.dialog.getElement();
    this.element.classList.add("git-center-repository-dialog");
    this.element.setAttribute("role", "dialog");
    this.element.setAttribute("aria-label", heading.textContent);
    for (const { id } of definitions) {
      if (id === "directory") continue;
      const editor = this.dialog.getFieldEditor(id);
      this.fields[id] = editor;
      this.subscriptions.add(
        editor.getBuffer().onDidChangeText(() => {
          if (id === "destinationPath" && !this.settingDestination) this.destinationModified = true;
          if (id === "sourceURL" && !this.destinationModified)
            this.setDestination(this.proposedDestination());
          this.validate();
        }),
      );
    }
    this.subscriptions.add(
      this.dialog.onDidConfirm(() => this.submit()),
      this.dialog.onDidChangeValues(({ id, values }) => {
        if (id !== "directory") return;
        this.baseDirectory = values.directory;
        this.destinationModified = false;
        this.setDestination(mode === "clone" ? this.proposedDestination() : this.baseDirectory);
      }),
    );
    this.submitButton.type = "button";
    this.submitButton.addEventListener("click", () => this.dialog.confirm());
    if (mode === "clone" && values.sourceURL && !this.destinationModified)
      this.setDestination(this.proposedDestination());
    this.panel = window.addModalPanel({
      item: this.element,
      className: "dialog-panel",
      visible: false,
      autoFocus: Object.values(this.fields)[0].getElement(),
      dismissOnBlur: () => !this.pending,
    });
    this.subscriptions.add(
      lumine.commands.add(this.element, {
        "core:cancel": (event) => {
          event.stopPropagation();
          this.cancel();
        },
      }),
      this.panel.onDidDestroy(() => this.finish(null)),
      this.panel.onDidChangeVisible((visible) => {
        if (!visible && !this.panel.flowTransition && !this.pending) this.finish(null);
      }),
      this.panel.onDidEndModalFlow(() => {
        if (!this.pending) this.finish(null);
      }),
    );
    this.validate();
  }

  setDestination(value) {
    this.settingDestination = true;
    try {
      this.fields.destinationPath.setText(value);
    } finally {
      this.settingDestination = false;
    }
  }

  proposedDestination() {
    const source = this.fields.sourceURL;
    if (source.getBuffer().getLength() > INPUT_LIMIT || source.getLineCount() > 1)
      return this.baseDirectory;
    const name = repositoryName(source.getText().trim());
    return this.baseDirectory && name ? path.join(this.baseDirectory, name) : this.baseDirectory;
  }

  validate() {
    if (!this.submitButton || this.pending || this.closed) return;
    const fields = Object.values(this.fields);
    const oversized = fields.some((field) => field.getBuffer().getLength() > INPUT_LIMIT);
    const multiline = fields.some((field) => field.getLineCount() > 1);
    const valid =
      !oversized && !multiline && fields.every((field) => field.getText().trim().length > 0);
    this.submitButton.disabled = this.retryBlocked || !valid;
    if (this.retryBlocked) return;
    this.status.textContent = oversized
      ? "Each field must be at most 64 Ki characters."
      : multiline
        ? "Each field must contain a single line."
        : "";
    this.status.classList.toggle("text-error", oversized || multiline);
  }

  show() {
    this.panel.show({
      crumb: this.mode === "initialize" ? "Initialize Repository" : "Clone Repository",
    });
    Object.values(this.fields)[0].selectAll();
  }

  async submit() {
    if (this.closed || this.pending || this.submitButton.disabled) return;
    const values = Object.fromEntries(
      Object.entries(this.fields).map(([name, field]) => [name, field.getText().trim()]),
    );
    this.pending = true;
    this.element.setAttribute("aria-busy", "true");
    this.submitButton.disabled = this.cancelButton.disabled = true;
    this.dialog.setReadOnly(true);
    this.status.classList.remove("text-error");
    this.status.textContent =
      this.mode === "initialize" ? "Initializing repository…" : "Cloning repository…";
    try {
      const repository = await this.onSubmit(values);
      if (!this.closed) this.finish(repository);
    } catch (error) {
      if (this.closed) return;
      this.pending = false;
      this.element.removeAttribute("aria-busy");
      this.cancelButton.disabled = false;
      this.dialog.setReadOnly(false);
      this.retryBlocked = error.retriable === false;
      this.validate();
      this.status.classList.add("text-error");
      this.status.textContent = error.stderr || error.message;
      if (this.retryBlocked)
        this.status.textContent +=
          " Inspect the repository state before starting another operation.";
      if (!this.panel.isVisible()) this.show();
    }
  }

  cancel() {
    if (!this.pending) this.finish(null);
  }

  finish(result) {
    if (this.closed) return;
    this.closed = true;
    this.subscriptions.dispose();
    this.panel.destroy();
    this.dialog.destroy().then(
      () => this.onFinish(result),
      (error) => {
        this.onFinish(result);
        lumine.notifications.addError("Unable to close the repository form", {
          detail: error.message,
        });
      },
    );
  }
};
