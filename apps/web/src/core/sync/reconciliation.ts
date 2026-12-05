import { Err, Ok, type Result } from "~/core/lib/monad"
import { isHledgerLatestPath, latestPathForCsv } from "~/core/journal/hidden"
import { appendMergeProposal, type FileSnapshot, type ResolutionChoice } from "./conflict"

export interface AutomaticResolution {
  readonly snapshot: FileSnapshot
  readonly choice: ResolutionChoice
}

export interface AutomaticFailure<F> {
  readonly snapshot: FileSnapshot
  readonly failure: F
  readonly pending: readonly FileSnapshot[]
}

const isKnown = (snapshot: FileSnapshot): boolean => snapshot.role === "accounting" || snapshot.role === "companion"

const isCsvPath = (path: string): boolean => path.toLowerCase().endsWith(".csv") && !isHledgerLatestPath(path)

const dateOf = (snapshot: FileSnapshot, side: "local" | "destination"): string | undefined => {
  const text = snapshot[side].content?.kind === "text" ? snapshot[side].content.text.trim() : undefined
  if (text === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return undefined
  const [year, month, day] = text.split("-").map(Number)
  if (year === undefined || month === undefined || day === undefined || year < 1 || month < 1 || month > 12) return undefined
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
  return days !== undefined && day >= 1 && day <= days ? text : undefined
}

const isJournalPath = (path: string): boolean => /\.(journal|hledger|ledger)$/i.test(path)

export const automaticReconciliations = (snapshots: readonly FileSnapshot[]): readonly AutomaticResolution[] => {
  const byPath = new Map(snapshots.map((snapshot) => [snapshot.path, snapshot]))
  const choices = new Map<string, AutomaticResolution>()
  const select = (snapshot: FileSnapshot | undefined, choice: ResolutionChoice): void => {
    if (snapshot !== undefined && isKnown(snapshot)) choices.set(snapshot.path, { snapshot, choice })
  }

  snapshots.filter((snapshot) => isCsvPath(snapshot.path)).forEach((csv) => {
    const checkpoint = byPath.get(latestPathForCsv(csv.path))
    if (checkpoint === undefined || !isKnown(checkpoint)) return
    const checkpointAddedAtDestination = checkpoint.state === "added-destination"
    const csvAddedAtDestination = csv.state === "added-destination"
    if (checkpointAddedAtDestination && csvAddedAtDestination && csv.destination.content?.kind === "text") {
      select(csv, { take: "destination" })
      select(checkpoint, { take: "destination" })
      return
    }
    const localDate = dateOf(checkpoint, "local")
    const destinationDate = dateOf(checkpoint, "destination")
    if (localDate === undefined || destinationDate === undefined || destinationDate <= localDate ||
      csv.destination.content?.kind !== "text") return
    select(csv, { take: "destination" })
    select(checkpoint, { take: "destination" })
  })

  snapshots.forEach((snapshot) => {
    if (!isKnown(snapshot) || isHledgerLatestPath(snapshot.path) || choices.has(snapshot.path)) return
    if (snapshot.state === "added-destination") {
      if (isCsvPath(snapshot.path) && byPath.has(latestPathForCsv(snapshot.path))) return
      select(snapshot, { take: "destination" })
      return
    }
    if (!isJournalPath(snapshot.path)) return
    if (snapshot.state === "changed-destination" &&
      snapshot.base.content?.kind === "text" && snapshot.local.content?.kind === "text" &&
      snapshot.destination.content?.kind === "text" &&
      snapshot.local.content.text === snapshot.base.content.text &&
      snapshot.destination.content.text.startsWith(snapshot.base.content.text)) {
      select(snapshot, { take: "destination" })
      return
    }
    const proposal = appendMergeProposal(snapshot)
    if (proposal !== undefined && (snapshot.state === "changed-both" || snapshot.state === "added-both")) {
      select(snapshot, { take: "manual", text: proposal })
    }
  })

  return [...choices.values()].sort((left, right) =>
    Number(isHledgerLatestPath(left.snapshot.path)) - Number(isHledgerLatestPath(right.snapshot.path)),
  )
}

export const applyAutomaticReconciliations = async <F>(
  snapshots: readonly FileSnapshot[],
  resolve: (snapshot: FileSnapshot, choice: ResolutionChoice) => Promise<Result<void, F>>,
): Promise<Result<readonly FileSnapshot[], AutomaticFailure<F>>> => {
  const resolutions = automaticReconciliations(snapshots)
  const settle = async (
    remaining: readonly AutomaticResolution[],
    applied: readonly string[],
  ): Promise<Result<readonly FileSnapshot[], AutomaticFailure<F>>> => {
    const [next, ...later] = remaining
    if (next === undefined) return Ok(snapshots.filter(({ path }) => !applied.includes(path)))
    const result = await resolve(next.snapshot, next.choice)
    if (!result.ok) return Err({
      snapshot: next.snapshot,
      failure: result.error,
      pending: snapshots.filter(({ path }) => !applied.includes(path)),
    })
    return settle(later, [...applied, next.snapshot.path])
  }
  return settle(resolutions, [])
}
