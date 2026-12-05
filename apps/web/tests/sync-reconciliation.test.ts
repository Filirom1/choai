import { describe, expect, test } from "bun:test"

import { Err, Ok } from "~/core/lib/monad"
import { latestPathForCsv } from "~/core/journal/hidden"
import { captureFile, type CapturedVersion, type FileSnapshot } from "~/core/sync/conflict"
import { applyAutomaticReconciliations, automaticReconciliations } from "~/core/sync/reconciliation"

const text = (value: string): CapturedVersion => ({ content: { kind: "text", text: value } })

const snapshot = (
  path: string,
  base: CapturedVersion,
  local: CapturedVersion,
  destination: CapturedVersion,
  role: FileSnapshot["role"] = "accounting",
): FileSnapshot => captureFile({
  bookId: "book",
  path,
  role,
  base,
  local,
  destination,
  cause: "diverged",
  capturedAt: 1,
})

describe("automatic sync reconciliation", () => {
  test("takes known destination-only additions but leaves unknown files for review", () => {
    const journal = snapshot("notes.journal", {}, {}, text("2026-01-01 Note\n"))
    const unknown = snapshot("archive.bin", {}, {}, { content: { kind: "binary", size: 3, fingerprint: "abc" } }, "unknown")

    expect(automaticReconciliations([journal, unknown])).toEqual([
      { snapshot: journal, choice: { take: "destination" } },
    ])
  })

  test("combines only append-only journal changes and accepts a destination-only append", () => {
    const merged = snapshot("transactions.journal", text("base\n"), text("base\nlocal\n"), text("base\nremote\n"))
    const appendedRemotely = snapshot("accounts.journal", text("base\n"), text("base\n"), text("base\nremote\n"))
    const rewritten = snapshot("other.journal", text("base\n"), text("local rewrite\n"), text("remote rewrite\n"))

    expect(automaticReconciliations([merged, appendedRemotely, rewritten])).toEqual([
      { snapshot: merged, choice: { take: "manual", text: "base\n\nremote\n\nlocal\n" } },
      { snapshot: appendedRemotely, choice: { take: "destination" } },
    ])
  })

  test("takes a CSV and its checkpoint together when the destination checkpoint is later", () => {
    const csvPath = "imports/bank.csv"
    const checkpointPath = latestPathForCsv(csvPath)
    const csv = snapshot(csvPath, text("base csv\n"), text("local csv\n"), text("remote csv\n"), "companion")
    const checkpoint = snapshot(checkpointPath, text("2026-01-01\n"), text("2026-01-02\n"), text("2026-01-03\n"), "companion")

    expect(automaticReconciliations([checkpoint, csv])).toEqual([
      { snapshot: csv, choice: { take: "destination" } },
      { snapshot: checkpoint, choice: { take: "destination" } },
    ])
  })

  test("adopts a destination-only CSV and checkpoint together, but not an orphan checkpoint", () => {
    const csvPath = "new/bank.csv"
    const csv = snapshot(csvPath, {}, {}, text("date,amount\n2026-01-01,1\n"), "companion")
    const checkpoint = snapshot(latestPathForCsv(csvPath), {}, {}, text("2026-01-01\n"), "companion")
    const orphan = snapshot(".latest.orphan.csv", {}, {}, text("2026-01-01\n"), "companion")

    expect(automaticReconciliations([checkpoint, csv, orphan])).toEqual([
      { snapshot: csv, choice: { take: "destination" } },
      { snapshot: checkpoint, choice: { take: "destination" } },
    ])
  })

  test("does not infer a winner from invalid, equal, or earlier checkpoint dates", () => {
    const csv = snapshot("bank.csv", text("base"), text("local"), text("remote"), "companion")
    const checkpointPath = latestPathForCsv(csv.path)
    const checkpoint = (local: string, destination: string): FileSnapshot =>
      snapshot(checkpointPath, text("2026-01-01\n"), text(local), text(destination), "companion")

    expect(automaticReconciliations([csv, checkpoint("2026-01-02\n", "2026-01-02\n")])).toEqual([])
    expect(automaticReconciliations([csv, checkpoint("2026-01-02\n", "2026-01-01\n")])).toEqual([])
    expect(automaticReconciliations([csv, checkpoint("2026-02-30\n", "2026-03-01\n")])).toEqual([])
    expect(automaticReconciliations([csv, checkpoint("2026-01-02\n", "n/a\n")])).toEqual([])
  })

  test("applies automatic choices sequentially and returns the failed and unprocessed snapshots", async () => {
    const first = snapshot("a.journal", {}, {}, text("first\n"))
    const second = snapshot("b.journal", {}, {}, text("second\n"))
    const manual = snapshot("c.journal", text("base\n"), text("local\n"), text("remote\n"))
    const calls: string[] = []

    const applied = await applyAutomaticReconciliations([first, second, manual], async (file) => {
      calls.push(file.path)
      return file.path === "a.journal" ? Ok(undefined) : Err("stale")
    })

    expect(calls).toEqual(["a.journal", "b.journal"])
    expect(applied).toEqual({
      ok: false,
      error: { snapshot: second, failure: "stale", pending: [second, manual] },
    })
  })
})
