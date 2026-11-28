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