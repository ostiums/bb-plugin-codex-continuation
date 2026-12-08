# Codex Continuation

Pick up a local Codex conversation in BB. Your next message goes to the same Codex session, in its original working folder. BB shows your earlier messages and replies in the thread and uses the model recorded in Codex when available.

![BB’s new-thread composer above five recent Codex sessions from three projects](screenshots/recent-sessions.png)

## Install

Tested on macOS with BB 0.51.0 and Codex CLI 0.174.0. Install BB at `/Applications/bb.app` and make sure `node` and `codex` are on the host’s PATH. The plugin uses BB’s bundled Codex provider and the local Codex App Server for your current ChatGPT account.

```sh
bb plugin install 'git:https://github.com/ostiums/bb-plugin-codex-continuation.git@v0.1.0'
```

If BB can’t reach the local Codex App Server, run `codex app-server daemon start`.

## Find a conversation

Open **New thread** in BB. **Recent sessions** shows your five most recently updated Codex conversations across projects. For an older chat, click **Choose session**. The panel starts with the selected project’s sessions. Search by title or working folder, or turn on **All folders** to search across projects.

![Project session picker beside the composer, with search, Continue in BB and Fork controls](screenshots/project-sessions.png)

Choose **Continue in BB** to bring a session into the project. If you’ve already connected it, **Open in BB** takes you back to its thread.

### When the folder has no BB project

Select the session to preview its history. You can load earlier messages, type a draft and come back to it in the same browser tab. BB creates a project for the working folder when you first click **Send** or **Fork**. If a matching project already exists, BB reuses it.

![Preview of a Codex conversation with its saved replies, draft field, Send and Fork](screenshots/preview.png)

**Send** continues the original conversation. **Fork** copies its history into a new Codex session. Both sessions use the same files. Use separate Git worktrees if you plan to edit files in parallel.

## Inside the BB thread

On first connection, BB imports the text of your messages and Codex’s replies, with their original times when available. Tool output and attachments stay outside this text import. The screenshot shows a follow-up in BB beneath the exchange that started in Codex.

![An imported question about offline trail notes followed by a new exchange in the BB thread](screenshots/conversation.png)

For a thread connected before timeline import was available, open **Codex History** in the right panel to read the saved conversation. To label connected threads in the sidebar, enable **Organize → Rows → Metadata**. Archiving or unarchiving a thread in BB changes its visibility there. Manage the original session’s archive status in Codex.

## If a connection is interrupted

- **“Already has an active writer.”** Codex can hold a session open after it finishes replying. Close the other connection, then click **Retry connection** in BB. Choose **Fork** if you want to keep both conversations open.
- **Unconfirmed send or fork.** BB keeps your draft. Select **Resume draft** to return to it. If delivery is uncertain, use **Open BB thread to check** before sending again. If a fork was interrupted, check recent sessions in Codex before choosing **Create another fork**.
- **Starting fresh.** To start with an empty context, open a regular Codex chat. A connected thread keeps the history of its original session.

## CLI

```sh
bb codex-continuation list <project-id>
bb codex-continuation resume <project-id> <session-id>
bb codex-continuation fork <project-id> <session-id>
```
