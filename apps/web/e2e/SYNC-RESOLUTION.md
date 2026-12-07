# Sync resolution e2e scenarios to run in a working Playwright environment

The scenarios below are a release checklist and require a working Playwright Chromium executable; they are not evidence of a test run.

Run from `apps/web`:

```sh
bun run e2e -- e2e/git.spec.ts
```

Stub GitHub requests with `page.route`; do not use a real token or repository.

## Shared automatic reconciliation — GitHub, Drive, and local folder

- A known destination-only file is adopted automatically on sync; text writes still pass through the journal store and hledger validation. Unknown files remain export-only and pending.
- Two sides that only append to the same journal file are combined with destination text first, then local text; the merged journal is kept only if hledger reads it. A remote-only append is accepted when the local copy still equals the shared base.
- A CSV and its managed `.latest.<name>.csv` checkpoint are accepted from the destination together only when the destination checkpoint contains a valid, strictly later ISO date. CSV is applied before its checkpoint; missing, malformed, equal, or older dates stay in manual review.
- Any automatic action whose captured destination has moved on, or whose candidate fails hledger, remains pending and is surfaced for review; automatic choices use the same provider revalidation as manual choices.

## GitHub — compare and choose

- A remote change is captured; inspecting it does not change local files or the remote SHA.
- The comparison shows only colored additions and removals: `+` is incoming, `−` is removed. “Accept changes” takes the captured destination version; “Keep my copy” keeps the current version. Either action applies directly after hledger preflight, with no second confirmation.
- If the accepted text cannot be read by hledger, its error is shown and neither copy changes. The user can keep their copy or compare again.
- If the SHA changes after comparison, the write is refused; the UI marks the capture stale and offers a fresh comparison.
- A local deletion against an unchanged remote file deletes the remote blob after “Keep my copy”; the captured SHA is used.
- A remote deletion against an unchanged local file deletes the local file after “Accept changes”; the resulting journal must pass hledger.
- Known binary companions have no text diff; a new destination-only known companion may be adopted automatically, while other version conflicts require an explicit choice and revalidation.
- A remote binary changed after comparison cannot be adopted locally.
- An unknown remote file is treated as binary, is not imported into hledger files, and cannot be overwritten or deleted here. Export is under “More options”; “Later” leaves it pending.
- An interrupted multi-file push reports paths already written and paths remaining; retry does not rewrite completed paths.

## IndexedDB recovery

- Reloading with an unfinished session restores it when all captured versions still match.
- Choosing “Later” changes neither copy and leaves the comparison recoverable.
- If a version differs after reload, the old choice is not applied; the UI visibly invalidates the capture and offers a fresh one.
- After full resolution, the session is removed. If IndexedDB fails temporarily, the persistence error is visible and a reload does not present an already-resolved conflict as active.

## Drive resolution — mocked browser scenarios, still unverified

- Before PATCH: metadata is reread; an external edit after review skips the write and leaves the conflict pending.
- Before PATCH: the reviewed old revision is pinned, or its revision ID is persisted for recovery when pinning is refused.
- After PATCH: metadata and content are reread; a mismatch or failed verification is reported as uncertain, not success.
- A failed pre-write metadata read causes no write. A late edit between the last recheck and PATCH is still a documented race.
- Deletion trashes only the file whose reviewed identity was rechecked; retry leaves unrelated files untouched.
- Partial application names completed and remaining paths, and a retry does not silently apply an old snapshot.

## Local-folder resolution — mocked browser scenarios, still unverified

- Read-write permission is requested by the selected action; refusal writes nothing.
- Replacing a reviewed destination file between comparison and write is detected using time, size, and content identity.
- A known binary companion with an unchanged captured baseline can be replaced; an external binary edit is stale.
- Deleting a reviewed local or destination version affects only that path and leaves the other files unchanged.
- Unknown binary files export only the reviewed bytes and cannot be adopted or merged.
- A changed file can be saved directly from its detail with one action; its disk version is rechecked before writing, and unrelated files are left alone. Discard remains available beside it.
- If a write fails midway, the updated baseline permits a safe retry of only the files not yet written.

## Drive and local folder — interim safety guards

- Drive: a local unsent change (including a deletion or changed binary companion) blocks pull without changing the book.
- Drive: a remote change since the last agreement blocks push before the first PATCH; the same guard applies in the provider panel and the global action.
- Drive: a remote change to a different file from a local edit is also detected before push; no path is sent.
- Local folder: an in-memory local change blocks an ordinary reload; only the explicitly confirmed discard path may replace the open copy.
- Local folder: an external edit to text or a known companion, or a relevant addition/deletion, is reported before push/reload; guarded writes must not replace the external file.
- Drive/local paths explicitly say that no file was changed and comparison is not available yet when a divergence is detected.
