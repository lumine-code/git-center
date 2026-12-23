const { Disposable } = require("lumine");

function validateName(value) {
  const name = value.trim();
  if (!name || /^-|[\s\0]/.test(name))
    return "Enter a remote name without spaces or a leading dash.";
}

function validateURL(value) {
  if (!value.trim() || /^-|[\r\n\0]/.test(value.trim()))
    return "Enter a Git URL or path on one line.";
}

// Capture both the repository and the window before reading any refs. A switch
// of the active editor must never redirect an accepted change.
module.exports = async function remoteDialog(repository, operation, window, owner) {
  if (!repository || owner.disposed) return;
  const alive = () => !owner.disposed && !window.isDestroyed() && !repository.isDestroyed();
  const track = (host) => {
    const lease = new Disposable(() => host.destroy());
    owner.add(lease);
    host.onDidDestroy(() => owner.remove(lease));
    host.onDidHide(() => queueMicrotask(() => host.destroy()));
    return host;
  };
  const failed = () => {
    if (alive())
      lumine.notifications.addError(
        "Unable to update Git remotes. Check the repository and remote settings.",
      );
  };
  function edit(remote) {
    if (!alive()) return;
    const host = track(
      lumine.workspace.addInputDialog(
        {
          fields: [
            ...(remote
              ? []
              : [
                  {
                    id: "name",
                    placeholderText: "Remote name",
                    infoMessage: "Enter a unique name, such as origin.",
                    validate: validateName,
                  },
                ]),
            {
              id: "url",
              placeholderText: "Git URL or path",
              infoMessage: remote
                ? `Set the fetch URL for ${remote.name}.`
                : "Enter the repository URL or local path.",
              validate: validateURL,
            },
          ],
        },
        { window, className: "git-center-remote" },
      ),
    );
    const dialog = host.getModel();
    dialog.onDidConfirm(async ({ values }) => {
      if (!alive() || !host.isVisible()) return;
      const name = remote?.name ?? values.name.trim();
      dialog.setReadOnly(true);
      try {
        const operations = repository.getOperations();
        if (!operations.isAvailable(operation)) throw new Error();
        if (remote) {
          const latest = (await repository.readRemotes()).find((item) => item.name === name);
          if (!alive() || !host.isVisible()) return;
          if (!latest || latest.fetchUrl !== remote.fetchUrl) throw new Error();
          await operations.setRemoteUrl(name, values.url.trim());
        } else await operations.addRemote(name, values.url.trim());
        if (alive() && host.isVisible()) host.hide();
      } catch {
        if (alive() && host.isVisible()) {
          dialog.setReadOnly(false);
          dialog.setStatus({
            type: "error",
            message:
              "Cannot save this remote. Check the name, URL and current repository settings.",
          });
        } else failed();
      }
    });
    const url = remote?.fetchUrl ?? "";
    // Do not display embedded credentials in the form.
    const parsed = URL.parse(url);
    const prefill =
      parsed?.password || (parsed?.protocol === "https:" && parsed.username) ? "" : url;
    return host.show({ crumb: remote ? "Edit remote" : "Add remote", values: { url: prefill } });
  }
  async function remove(remote) {
    try {
      const answer = await window.confirm({
        message: `Remove remote ${remote.name}?`,
        detail:
          "This removes its configuration and remote-tracking branches from this local repository.",
        buttons: ["Cancel", "Remove"],
      });
      if (answer !== 1 || !alive()) return;
      const current = (await repository.readRemotes()).find((item) => item.name === remote.name);
      if (!alive()) return;
      if (!current || current.fetchUrl !== remote.fetchUrl || current.pushUrl !== remote.pushUrl)
        throw new Error();
      await repository.getOperations().removeRemote(remote.name);
    } catch {
      failed();
    }
  }

  if (operation === "addRemote") return edit();
  try {
    const items = await repository.readRemotes();
    if (!alive()) return;
    const host = track(
      lumine.workspace.addSelectList(
        {
          items,
          emptyMessage: "No remotes configured",
          getItemId: (item) => item.name,
          search: { worker: false, getFilterText: (item) => item.name },
          renderItem: (item, { highlight }) => ({
            primary: highlight(item.name),
            icon: ["icon-repo"],
          }),
        },
        {
          window,
          className: "git-center-remotes",
          crumb: operation === "removeRemote" ? "Remove remote" : "Edit remote",
        },
      ),
    );
    host.getModel().onDidConfirmSelection(({ item }) => {
      if (!host.isVisible() || !alive()) return;
      if (operation === "removeRemote") {
        host.hide();
        void remove(item);
      } else void edit(item);
    });
    return host.show();
  } catch {
    failed();
  }
};
