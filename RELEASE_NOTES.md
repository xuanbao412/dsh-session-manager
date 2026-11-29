# v0.2.7

The menu entry now shows what it does.

## Changed

- **The Session menu's 删除会话 row leads with the trash glyph.** It used to be a bare line of
  text between 归档会话 and 复制 Session ID, which made the destructive item hard to tell apart
  from its neighbours. It now carries the same glyph as the hover button, drawn in the danger
  colour.
- The danger colour is one constant shared by the menu glyph, the hover button states and the
  panel styles, instead of five separate literals.

# v0.2.6

Faster listings, one shorter code path per job, and one more dead-pane case closed.

## Performance

- **The panel no longer walks Sessions one at a time.** Listing the Sessions tab stats every
  project directory and every Session inside it; listing the recycle bin reads one `meta.json` per
  entry; the directory sizes and the id lookup did the same. All of them now run through a bounded
  pool (`LIST_CONCURRENCY = 8`), so a profile with hundreds of Sessions costs one round of stat
  calls instead of one per file. The pool keeps the result order, and the bound stops a large
  profile from opening every handle at once.
- Emptying the recycle bin follows the same pool, so a bin with many entries empties in one pass.

## Fixed

- **A batch that fails part-way no longer leaves a dead pane.** The chunked sender used to throw
  on the first failed chunk, so the ids already deleted in earlier chunks never reached the
  "close the pane" step and the composer stayed on 「会话不可用」. It now reports which chunks
  landed, and only the ids that both succeeded and are on screen clear the pane.
- The doc comment above `refreshSessions` no longer shares its line with the function.

## Changed

- **One dialog builder.** `askConfirm` and `askChoice` are now thin wrappers over one `modal`
  (same overlay, heading, footer, Escape and backdrop handling); the two used to carry two
  copies of that markup and keyboard logic.
- **One registry walk.** `registryEntities` / `entityId` / `entityPath` replaced four hand-written
  `list()` loops and four copies of `entity?.record?.id ?? entity?.id`; `trashedOwner` became a
  synchronous lookup instead of an `async` function that was awaited to pick one field.
- **One batch loop.** `runBatch` backs `deleteBatch`, `restoreBatch` and `purgeBatch`; the three
  used to repeat the same per-id loop, and the failure shape is built in one place.
- **One error factory.** `fail()` and `errorMessage()` replaced seven repeated error literals;
  `isPlainFileName` covers the "does this record point at one file name" check.
- **One escape table.** `isPlainCode` / `escapeCode` are shared by `encodeSegment` and
  `projectDirectoryName` instead of two hand-rolled scanners.
- **One removal event.** `emitRemoved()` holds the advisory emit that the purge and trash paths
  both duplicated.
- **One selection pass.** `useSelection` compares with a `Set` (it was a filter with `includes`,
  i.e. quadratic in the number of rows) and the rows read that set instead of re-scanning the
  array.
- **One action hook, one slot helper.** `useAction()` replaced the duplicated busy/error/try
  blocks in both tabs; `contribute()` replaced three copies of the inject-or-register fallback.
- `dispatch` is a flat list of guards instead of a `switch`, sharing one delete/restore/purge
  branch and one batch branch.

# v0.2.5

The pane of a deleted Session no longer stays dead.

## Fixed

- **Deleting the Session on screen closed its pane.** The host keeps a deleted Session resident
  and only marks it `removed`, which locks the composer to 「会话不可用」 while the transcript
  stays put — and the shell clears the pane for *archived* Sessions only. The client now compares
  the deleted ids with the Session the main view is showing and clears that view (the same
  clearMain the archive button uses), so the panel falls back to the new-Session page. The batch
  action uses the ids that actually succeeded, so a failed delete never closes a pane.
- **An unreadable shell is left alone.** When neither the navigation selection nor the main view
  reference can be read, nothing is cleared and the previous behaviour stands.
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
