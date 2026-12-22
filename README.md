# Codex Continuation

In BB, choose **New thread** for the project where the Codex session ran. Select **Choose session**. Pick a session and select **Continue in BB**. The thread appears with the project's other BB threads. The connected thread starts with the model recorded in Codex when available. Select **Open in BB** to reopen an existing connection.

**Recent Codex sessions** below the New thread composer starts with five local Codex sessions across projects. Select **More chats** to reveal five more at a time. Select **Recent Codex sessions** to collapse or expand the list. Your choice is saved per project in the current client. A session opens where BB already has it, or in the BB project that matches its working folder. An unlinked session opens a preview in the side panel with saved messages, a composer and **Fork**. Reading, searching, paging and typing do not register a project or a thread. **Send** with nonempty text or **Fork** connects the session: BB reuses a matching project, including its Git worktrees, or creates a standard local-folder project for the native session's actual folder. Existing linked sessions keep their usual **Continue in BB** / **Open in BB** behavior.

The chooser defaults to the selected project. Turn on **All folders** to find older sessions outside registered projects; without a selected project it starts with all folders. Preview drafts and unfinished actions survive leaving and reopening a session in the same browser tab, including after its BB project or thread has been created. Recent returns to that draft, and the chooser offers **Resume draft** beside **Open in BB**. The preview also offers **Open existing BB thread**. Direct chooser forks keep their action ID per project and session until confirmed. Failed sends preserve the draft. Repeated first-send actions are deduplicated across retries and plugin reloads. If BB cannot confirm delivery after a connection error, the preview offers **Open BB thread to check** and keeps the draft instead of sending it again.

New connections show saved user and assistant text in the main BB timeline, including original message times when Codex supplies them. The next message continues the selected native session. Existing connections keep their current timeline. **Codex History** in the right panel reads the native saved messages. Use **Load earlier messages** to fetch older pages. Turn on **Rows → Metadata** in the sidebar's **Organize** menu to see the **From Codex** label. Use BB's **Archive** and **Unarchive** actions to change the thread's visibility in BB. The Codex archive is managed in Codex.

If Codex holds the session open, its writer lock can refuse the BB connection even after Codex finishes a turn. Retry in BB after Codex releases the session. **Fork** copies the saved history into a new Codex session. Both sessions use the same working folder, so use separate worktrees to edit files in parallel.

**Recent Codex sessions** and **Choose session** skip sessions created by BB or Codex Remote Control for BB, including side chats. Existing BB threads keep their history.

Start a regular Codex chat when you want a fresh context. Clearing the BB timeline cannot clear the original Codex chat.

This path-installed plugin requires BB 0.52 or later on macOS, with BB installed at `/Applications/bb.app` and Node.js on the host's PATH. It uses BB's bundled Codex bridge and the local Codex App Server's control socket. It lists local sessions for the App Server's current ChatGPT account, filtered by the selected project's folders and Git worktrees or by **All folders**. The chooser shows the latest 60 results and searches older sessions by title or folder.

Timeline imports use BB 0.51's experimental thread-file format. They include text messages, without tool output or attachments. BB reuses the environment for the session's project, machine, and folder. If none exists, the plugin creates a project-checkout environment that remains available for reuse.

The CLI exposes the same project and session selection.

```sh
bb codex-continuation list <project-id>
bb codex-continuation resume <project-id> <session-id>
bb codex-continuation fork <project-id> <session-id>
```

BB 0.51 does not expose a caller-supplied request ID for `threads.send`. The plugin journals first-send action IDs and input digests, preserving an explicit delivery uncertainty when a response is lost. An unresolved delivery remains explicit in the preview; open the existing thread to verify its state. An unknown native fork identity requires checking Codex before explicitly choosing **Create another fork**. Project creation uses BB's atomic host-and-local-path reuse.
