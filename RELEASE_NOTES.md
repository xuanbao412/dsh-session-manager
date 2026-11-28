# v0.2.4

Selection housekeeping, plus a smaller host surface.

## Fixed

- **A refresh cannot queue a stale id.** Both tabs derive the selection from the current
  snapshot, so an entry removed elsewhere is dropped instead of being sent to a batch that would
  report it as a failure.
- **Select-all compares by membership.** It used to compare lengths, which could report "all
  selected" for a different set of rows.
- **A batch clears its count before sending.** The ticked rows no longer stay counted while the
  request is in flight, so a second click cannot act on the same ids.

## Changed

- The two tabs share one selection helper, one chunked-batch sender and one toolbar, and the host
  builds its `ok` / `error` responses through three helpers instead of repeating the shape.

# v0.2.3

The recycle bin gained the same batch handling the Sessions tab already had.

## Added

- **Batch actions in the bin.** Every entry has a checkbox, the toolbar has select-all, and
  `恢复所选 (n)` / `彻底删除所选 (n)` act on the selection after one confirmation.
- **Two batch routes.** `restore-batch` and `purge-batch` take up to 500 ids and report
  `{ restored, failed }` / `{ purged, failed }`, so one bad entry never stops the rest. The panel
  splits larger selections into chunks on its own.

# v0.2.2

Hardening pass: the panel no longer loses what it was showing, and a deletion can no longer be
left half-done.

## Fixed

- **Batch failures are visible.** A partial `delete-batch` result used to be written into a tab
  that the refresh immediately unmounted, so the message never appeared.
- **Refreshing keeps the panel state.** Selection, scroll context and error text survive a
  refresh; previously every reload remounted both tabs and reset them.
- **A restored session reappears.** Restoring emitted `api-session/removed`, which kept the row
  hidden in the sidebar until a page reload; the panel now refreshes the session list itself.
- **Requests time out.** A host that stops answering leaves the action buttons disabled after
  15 seconds instead of forever.
- **A blocked click says why.** Clicking the row action while a dialog is open focuses that
  dialog rather than doing nothing.
- **Deletion is two-phase.** `meta.json` is written before the move with `state: "pending"` and
  rewritten as `"ready"` afterwards, and an older bin entry is parked aside and put back on
  failure — a crash used to leave a log with no record, which emptying the bin then destroyed.
- **Concurrent deletes serialise.** Two deletions of the same id could wipe each other's move and
  lose the log while both reported success.
- **Restores verify their destination.** The target is recomputed from the recorded root and
  project directory, so a hand-edited record cannot write outside the Sessions tree; a
  half-finished restore now completes instead of reporting a permanent conflict.
- **The route fails closed.** A missing connection guard used to mean "allowed" for a route that
  can delete files permanently. Malformed bodies are `400`, oversized ones `413`.
- **Large selections work.** The panel chunks batches at the host's 500-id ceiling; select-all on a
  bigger library used to fail with a 400.

# v0.2.1

- Declares `dsh.bundle`, so the plugin installs as a bundle (`dsh plugin add <repo-url>`).

# v0.2.0

Session manager for DeepSeek Harness: delete a GUI session with a confirmation flow, park it in a recycle bin, and clean up in bulk.

## Features

- **Delete from the session row** — the `...` menu gains a "Delete session..." item and the row gains a hover trash button.
- **Choose the destination, then confirm it** — the first dialog offers `Cancel / Recycle bin / Delete`; picking either destination opens a second `Yes / No` confirmation.
- **Recycle bin** — trashed sessions keep their log directory, projection record and registry entry, and can be restored from the Sessions panel, purged individually, or emptied in one go.
- **Batch cleanup** — the Sessions tab supports select-all, a selection count, and one-click trashing of the selection.
- **Running sessions can be deleted** — the session is stopped through the Workspace registry (turn, job, subagent, schedule owners) before its files move, with a 5 second ceiling.

## Install

```
# 1. copy the package into the profile
C:\Users\<you>\.dsh\profiles\<profile>\plugins\dsh-session-manager

# 2. register it as a local dependency in that profile's package.json
"dsh-session-manager": "file:plugins/dsh-session-manager"

# 3. install and pin the plugin in cordis.patch.yml
pnpm install
- insert:
    - id: session-manager
      name: dsh-session-manager
```

Restart the desktop app afterwards; the host half only loads at startup.

## Upgrade from dsh-session-delete

Replace the `dsh-session-delete` dependency with `dsh-session-manager`, change the patch id and name, then run `pnpm install`. Both plugins answer on the same `/dsh-session-delete` route, so an old browser bundle is not left calling a missing endpoint.