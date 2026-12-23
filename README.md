# git-center

Show the active Git repository, branch, and working-tree status in the status bar.

Ahead and behind counts compare local refs only; nothing here fetches on your behalf, so they move when you do.

Remote actions use the editor's shared push protection, force-push confirmation, and pull settings.

## Features

- **Repository tile**: shows the window's active repository and how many files are added, modified, deleted, or conflicted, or the focused folder dimmed when it is not part of a repository; `Auto` follows the active workspace item, while the optional Auto Lock Repository setting pins repositories chosen from the picker.
- **Repository setup**: initialize a local repository from the selected tree folder or current document's folder, or clone a remote repository with its destination and remote name; both workflows are available in an empty window.
- **Branch tile**: shows the active repository's branch and how far it has drifted from its upstream, and offers branch creation, start-point selection, and detached checkout; its picker groups local branches, remote branches, and tags with each ref's latest commit author, age, short hash, and subject.
- **Worktree picker**: lists every worktree of the active repository with its branch, working-tree counts, and lock or prune state, and opens one in this window, alongside it, or in a new window; worktrees can also be created, moved, locked, removed, and pruned from the same list.
- **Cross-worktree branches**: a branch already checked out in another worktree is marked as such and offers to open that worktree, since Git allows one worktree per branch and would refuse the checkout.
- **Filterable pickers**: clicking a tile opens a list for switching repositories or checking out branches, with working-tree counts and upstream drift on the rows that have them.
- **Quick switching**: the mouse wheel over the repository tile cycles through repositories, middle click locks or unlocks the current selection, and the repository picker's Update Repositories action finds repositories again and refreshes their Git state.
- **Remote configuration**: add a named remote, edit its fetch URL or confirm removal from the local repository.
- **Remote synchronization**: the branch tile's context menu fetches, pulls, pushes, or force-pushes the active branch through the editor's repository operations.

![Select a local branch and inspect the repository status.](.github/demo.png)

![Initialize a local repository in a chosen project folder.](.github/demo-initialize.png)

![Choose a remote repository, clone destination, and remote name.](.github/demo-clone.png)

## Installation

To install `git-center` search for it in the Install pane of the Lumine settings, or run the command `lumine --install lumine-code/git-center`.

## Commands

Commands available in `lumine-workspace`:

- `git-center:initialize`: initialize a local repository in a chosen folder,
- `git-center:clone`: clone a remote repository into a chosen folder,
- `git-center:select-repository`: pick the active repository,
- `git-center:select-branch`: pick a branch of the active repository to check out,
- `git-center:select-worktree`: pick a worktree of the active repository to open,
- `git-center:toggle-lock`: pin or unpin the active repository so it stops or resumes following the active editor,
- `git-center:previous-repository`: select the previous repository in name order,
- `git-center:next-repository`: select the next repository in name order,
- `git-center:add-remote`: register a named Git URL or local path,
- `git-center:edit-remote`: select a remote and change its fetch URL,
- `git-center:remove-remote`: select a remote and confirm its removal,
- `git-center:fetch`: fetch the active branch's remote,
- `git-center:pull`: pull the active branch's upstream,
- `git-center:push`: push the active branch,
- `git-center:force-push`: force-push the active branch.

Commands available in the worktree picker:

- `git-center:open-worktree-in-this-window`: replace this window's project with the selected worktree,
- `git-center:open-worktree-with`: choose how to open the selected worktree folder,
- `git-center:open-worktree-external`: open the selected folder in its external application,
- `git-center:show-worktree-in-folder`: reveal the selected folder in the system file manager,
- `git-center:create-worktree`: open a path prompt for a new worktree in the active repository,
- `git-center:prune-worktrees`: remove stale worktree records whose directories no longer exist,
- `git-center:open-worktree-in-new-window`: open the selected worktree in a new window,
- `git-center:add-worktree-to-window`: add the selected worktree to this window's project,
- `git-center:lock-worktree`: lock the selected worktree so it is never pruned,
- `git-center:unlock-worktree`: unlock the selected worktree,
- `git-center:move-worktree`: move the selected worktree to another directory,
- `git-center:remove-worktree`: remove the selected worktree and its checkout.

## Usage

See the [Version control guide](docs/version-control.md) for repository selection, worktrees, status indicators and the shared Git interfaces.

Left-click the repository tile to choose a repository, middle-click it to lock or unlock the selection, and use the mouse wheel to cycle repositories. Left-click the branch tile to choose a branch. Right-click either tile for its complete action menu.

## Services

- [`git-center.repository-setup`](docs/git-center.repository-setup.md): provided to open repository initialization and cloning workflows.
- `launcher`: consumed to choose how to open a worktree folder.
- `open-external`: consumed to open a worktree folder externally or reveal it in the file manager.
- `tree-view.selection`: consumed to capture selected paths when a setup command originates in the tree.
- `status-bar`: consumed to display the repository and branch tiles.

## Contributing

Got ideas to make this package better, found a bug, or want to help add new features? Just drop your thoughts on GitHub. Any feedback is welcome!
