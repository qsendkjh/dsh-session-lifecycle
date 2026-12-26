# dsh-session-lifecycle

DeepSeek Harness host/client plugin with two jobs:

- **Session trash** — move a session out of the sidebar without losing it, restore it
  later, or shred it. Trash lives in `$DSH_HOME/session-trash/`, never under
  `$DSH_HOME/sessions/`, so trashed ids cannot collide with live ids at startup.
- **Session handoff** — when a session gets long, write a small handoff document to
  `<cwd>/.dsh/handoffs/`, create a fresh session, open it, and ask it to read the
  document first.

## Layout

```
lib/index.js    host half: lifecycle teardown, trash routes, handoff, 4 tools
lib/client.js   web client half: row menu items + trash panel
cordis.patch.yml
```

## Trash

Deleting runs DSH's own teardown order before touching the directory:

1. `agent.cancel({ kind: 'disposed' })`
2. `agent.whenIdle()`
3. `sessions.flush(session)`
4. `sessions.store.get(id).detach()`
5. close the persisted writer / tracker handle
6. detach from workspace accounting, archived set, pinned set
7. move the session directory to `session-trash/<entry>/session`

The projection checkpoint (title + activity, useful in the sidebar) is kept beside
it and put back on restore.

Restore refuses the whole entry when the target directory, a live session, a stored
session with the same id, or a workspace ledger entry already exists.

Purge overwrites every regular file with random bytes, `fsync`s, unlinks, and then
removes the tree. No trash index entry is written.

Retention is 7 days by default; expired entries are shredded when the plugin starts
and whenever the trash is listed. Override with `retentionDays` in the patch config
or `DSH_SESSION_TRASH_RETENTION_DAYS`.

## Handoff

Metrics are counted from durable session events:

- rounds: `turn/start`
- steps: `step/start`
- context ratio: last assistant usage over `requestContext().contextWindow`
- context tokens: last prompt occupancy

Default thresholds (`watch / soft / urgent`):

- rounds: 10 / 20 / 30
- context ratio: 0.40 / 0.60 / 0.85
- context tokens: 48000 / 100000 / 160000
- steps: 400 / 700 / 1000

At soft (or urgent) the next `turn/end` triggers a handoff once. A session that was
already live when the plugin loaded needs that many additional rounds/steps, so
installing the plugin does not hijack an in-flight long conversation.

The handoff document contains: goal, current state, completed work, remaining work,
decisions, key files, and verification results. The new session gets only a short
prompt pointing at that document, not the old transcript.

## Tools

| tool | purpose |
| --- | --- |
| `session_trash_list` | entries: id, workspace, deleted time, size |
| `session_restore` | restore one session id |
| `session_handoff_now` | hand off the current session and open the new one |
| `session_continuity_status` | rounds, steps, context ratio, level |

## Client

- Session row menu: **移入回收站** and **彻底删除**.
- Sidebar footer: **回收站** opens the panel (restore / purge / empty).
- The client polls `/dsh-session-lifecycle/api/pending-open` so an automatic handoff
  switches the UI to the new session.
