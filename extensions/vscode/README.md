# RustyRecaller for VS Code

Bring VS Code file switches and Git activity into your RustyRecaller Desktop timeline. Tracking is enabled per workspace.

## Get started

1. On Windows, open RustyRecaller Desktop and start collection.
2. In VS Code, open a trusted local workspace.
3. Run **RustyRecaller: Enable File and Git Tracking for This Workspace** from the Command Palette.
4. Switch between files in the workspace. File switches appear in the workspace's VS Code timeline lane. If Git collection is enabled in Desktop, the collector also tracks branch switches and commits in repositories it discovers in the workspace.

To stop tracking a workspace, run **RustyRecaller: Disable File and Git Tracking for This Workspace**. If you previously installed the extension as `rustyrecaller.rustyrecaller`, uninstall that copy and enable tracking again under the new extension ID, `acrylic-style.rustyrecaller`.

## Remote SSH

Install the extension on the Windows machine running RustyRecaller Desktop. Open a trusted Remote SSH workspace and click the RustyRecaller status bar icon to enable tracking. File switches appear in a **VS Code · connection · workspace** lane. The extension sends workspace-relative paths to the local Desktop collector. Remote Git tracking is outside this integration's scope.

## What is collected

The extension sends workspace information and relative file paths to the local RustyRecaller collector over a Windows named pipe. Source file contents are excluded. RustyRecaller Desktop handles history storage and sync.

With Git collection enabled in Desktop, new local file-switch events include the repository name and the branch at the time of the switch. Install matching versions of Desktop and this extension to use these event attributes. In Desktop, open **History filters → Event filters** to combine Repository and Branch with other filters. Older events without branch metadata are available under **Not set**.

With Git collection enabled, **Active Git Repository** shows time spent in the foreground
VS Code window as a lane labeled with the repository and branch of the active editor.
Branch changes are checked about every five seconds. The lane is available for local
Git workspaces in VS Code on Windows with updated versions of Desktop and the extension.
