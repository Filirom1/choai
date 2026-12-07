import { For, Show, createEffect, createSignal, on, onCleanup, type JSX } from "solid-js"

import { Button } from "~/core/components/ui/button"
import { SnagNote } from "~/core/components/github-panel"
import { TroubleNote } from "~/core/components/trouble-note"
import { previewFile } from "~/core/journal/store"
import { t } from "~/core/i18n"
import { forgetResolution, keepResolution, resolutionsFor } from "~/core/sync/kept"
import { choiceText, diffText, sameVersions, type DiffLine, type FileSnapshot, type ResolutionChoice, type ResolutionSession } from "~/core/sync/conflict"
import type { Result } from "~/core/lib/monad"

export function SyncResolutionPanel<F>(props: {
  readonly bookId: string
  readonly snapshots: readonly FileSnapshot[]
  readonly selectedPath: string
  readonly onLater: () => void
  readonly onApplied: () => void
  readonly onSnapshotsChange: (snapshots: readonly FileSnapshot[], selectedPath?: string) => void
  readonly onRefresh: () => void
  readonly resolveFile: (snapshot: FileSnapshot, choice: ResolutionChoice) => Promise<Result<void, F>>
  readonly exportFile: (snapshot: FileSnapshot) => Promise<Result<Blob, F>>
  readonly exportRecovery?: (snapshot: FileSnapshot) => Promise<Result<Blob, F>>
  readonly renderFailure: (failure: F) => JSX.Element
  readonly isStale: (failure: F) => boolean
  readonly warning?: string
  readonly automaticFailure?: { readonly path: string; readonly reason: F }
}): JSX.Element {
  const [session, setSession] = createSignal<ResolutionSession>()
  const [busy, setBusy] = createSignal<string>()
  const [failure, setFailure] = createSignal<{ readonly path: string; readonly reason: F }>()
  const [storageFailed, setStorageFailed] = createSignal(false)
  const [previewing, setPreviewing] = createSignal<string>()
  const [previewFailure, setPreviewFailure] = createSignal<{ readonly path: string; readonly trouble: import("~/core/hledger/wire").Trouble }>()
  const [bulkChoice, setBulkChoice] = createSignal<"local" | "destination">()
  const [imagePreview, setImagePreview] = createSignal<{ readonly path: string; readonly url: string; readonly key: string }>()
  const [imageLoad, setImageLoad] = createSignal(0)

  createEffect(on(() => props.snapshots, (snapshots) => {
    const restore = async (): Promise<void> => {
      setFailure(undefined)
      const saved = await resolutionsFor(props.bookId)
      const prior = saved.ok
        ? saved.value.find((candidate) => candidate.snapshots.length === snapshots.length &&
          candidate.snapshots.every((snapshot, index) => sameVersions(snapshot, snapshots[index]!)))
        : undefined
      const next: ResolutionSession = prior ?? {
        id: crypto.randomUUID(),
        bookId: props.bookId,
        snapshots,
        choices: {},
        createdAt: Date.now(),
      }
      setSession(next)
      if (prior === undefined) {
        const obsolete = saved.ok ? await Promise.all(saved.value.map((session) => forgetResolution(session.id))) : []
        const kept = await keepResolution(next)
        setStorageFailed(!saved.ok || obsolete.some((result) => !result.ok) || !kept.ok)
      }
    }
    void restore()
  }, { defer: false }))

  const saveChoice = async (path: string, choice: ResolutionChoice): Promise<void> => {
    const current = session()
    if (current === undefined) return
    const next = { ...current, choices: { ...current.choices, [path]: choice } }
    setSession(next)
    setStorageFailed(!(await keepResolution(next)).ok)
  }

  const apply = async (snapshot: FileSnapshot, choice: ResolutionChoice): Promise<void> => {
    const current = session()
    if (current === undefined) {
      setBusy(undefined)
      return
    }
    const result = await props.resolveFile(snapshot, choice)
    setBusy(undefined)
    if (!result.ok) {
      setFailure({ path: snapshot.path, reason: result.error })
      if (props.isStale(result.error)) await props.onRefresh()
      return
    }
    const remaining = current.snapshots.filter((item) => item.path !== snapshot.path)
    const choices = Object.fromEntries(Object.entries(current.choices).filter(([path]) => path !== snapshot.path))
    if (remaining.length === 0) {
      const forgotten = await forgetResolution(current.id)
      setStorageFailed(!forgotten.ok)
      setSession(undefined)
      props.onApplied()
      if (!forgotten.ok) await props.onRefresh()
      return
    }
    const next = { ...current, snapshots: remaining, choices }
    setSession(next)
    const kept = await keepResolution(next)
    setStorageFailed(!kept.ok)
    props.onSnapshotsChange(remaining, kept.ok ? undefined : remaining[0]?.path)
  }

  const chooseAndApply = async (snapshot: FileSnapshot, take: "local" | "destination"): Promise<void> => {
    const choice: ResolutionChoice = { take }
    const binary = [snapshot.base, snapshot.local, snapshot.destination]
      .some((version) => version.content?.kind === "binary")
    setBusy(snapshot.path)
    setFailure(undefined)
    setPreviewFailure(undefined)
    if (snapshot.role === "accounting" && !binary) {
      setPreviewing(snapshot.path)
      const checked = await previewFile(snapshot.path, choiceText(snapshot, choice))
      setPreviewing(undefined)
      if (!checked.ok) {
        setBusy(undefined)
        setPreviewFailure({ path: snapshot.path, trouble: checked.error })
        return
      }
    }
    await saveChoice(snapshot.path, choice)
    await apply(snapshot, choice)
  }

  const applyBulk = async (
    current: ResolutionSession,
    remaining: readonly FileSnapshot[],
    take: "local" | "destination",
  ): Promise<void> => {
    const [snapshot, ...after] = remaining
    if (snapshot === undefined) return
    setBusy(snapshot.path)
    setFailure(undefined)
    const result = await props.resolveFile(snapshot, { take })
    setBusy(undefined)
    if (!result.ok) {
      setFailure({ path: snapshot.path, reason: result.error })
      props.onSnapshotsChange(current.snapshots, snapshot.path)
      if (props.isStale(result.error)) await props.onRefresh()
      return
    }
    const choices = Object.fromEntries(Object.entries(current.choices).filter(([path]) => path !== snapshot.path))
    if (after.length === 0) {
      const forgotten = await forgetResolution(current.id)
      setStorageFailed(!forgotten.ok)
      setSession(undefined)
      props.onApplied()
      if (!forgotten.ok) await props.onRefresh()
      return
    }
    const next = { ...current, snapshots: after, choices }
    setSession(next)
    const kept = await keepResolution(next)
    setStorageFailed(!kept.ok)
    if (!kept.ok) {
      props.onSnapshotsChange(after, after[0]?.path)
      return
    }
    await applyBulk(next, after, take)
  }

  const applyAll = async (take: "local" | "destination"): Promise<void> => {
    const current = session()
    if (current === undefined || current.snapshots.length < 2 ||
      current.snapshots.some(({ role }) => role === "unknown")) return
    const choices = Object.fromEntries(current.snapshots.map(({ path }) => [path, { take }]))
    const prepared = { ...current, choices: { ...current.choices, ...choices } }
    setSession(prepared)
    setFailure(undefined)
    const kept = await keepResolution(prepared)
    setStorageFailed(!kept.ok)
    if (!kept.ok) return
    setBulkChoice(take)
    await applyBulk(prepared, prepared.snapshots, take)
    setBulkChoice(undefined)
  }

  const exportFile = async (snapshot: FileSnapshot): Promise<void> => {
    setBusy(snapshot.path)
    setFailure(undefined)
    const result = await props.exportFile(snapshot)
    setBusy(undefined)
    if (!result.ok) {
      setFailure({ path: snapshot.path, reason: result.error })
      if (props.isStale(result.error)) await props.onRefresh()
      return
    }
    const address = URL.createObjectURL(result.value)
    const link = document.createElement("a")
    link.href = address
    link.download = snapshot.path.split("/").at(-1) ?? snapshot.path
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(address), 0)
  }

  const exportRecovery = async (snapshot: FileSnapshot): Promise<void> => {
    if (props.exportRecovery === undefined) return
    setBusy(snapshot.path)
    setFailure(undefined)
    const result = await props.exportRecovery(snapshot)
    setBusy(undefined)
    if (!result.ok) {
      setFailure({ path: snapshot.path, reason: result.error })
      if (props.isStale(result.error)) await props.onRefresh()
      return
    }
    const address = URL.createObjectURL(result.value)
    const link = document.createElement("a")
    link.href = address
    link.download = `${snapshot.path.split("/").at(-1) ?? snapshot.path}.recovery`
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(address), 0)
  }

  const selectedSnapshots = (): readonly FileSnapshot[] =>
    session()?.snapshots.filter(({ path }) => path === props.selectedPath) ?? []
  const bulkAvailable = (): boolean => session()?.snapshots.every(({ role }) => role !== "unknown") === true
  const imageType = (path: string): string | undefined => ({
    bmp: "image/bmp",
    gif: "image/gif",
    jpeg: "image/jpeg",
    jpg: "image/jpeg",
    png: "image/png",
    webp: "image/webp",
  }[path.split(".").at(-1)?.toLowerCase() ?? ""])
  const imageCaptureKey = (snapshot: FileSnapshot): string => JSON.stringify([
    snapshot.path,
    snapshot.destination.identity,
    snapshot.destination.fingerprint,
    snapshot.destination.content?.kind === "binary" ? snapshot.destination.content.size : undefined,
  ])
  const selectedImage = (): { readonly snapshot: FileSnapshot; readonly type: string; readonly key: string } | undefined => {
    const snapshot = session()?.snapshots.find(({ path }) => path === props.selectedPath)
    const type = snapshot === undefined ? undefined : imageType(snapshot.path)
    return snapshot !== undefined && snapshot.destination.content?.kind === "binary" && type !== undefined
      ? { snapshot, type, key: imageCaptureKey(snapshot) }
      : undefined
  }

  createEffect(() => {
    const preview = imagePreview()
    if (preview !== undefined) onCleanup(() => URL.revokeObjectURL(preview.url))
  })

  const loadImagePreview = async (snapshot: FileSnapshot, type: string, key: string): Promise<void> => {
    const request = imageLoad() + 1
    setImageLoad(request)
    setBusy(snapshot.path)
    setFailure(undefined)
    const result = await props.exportFile(snapshot)
    if (imageLoad() !== request || selectedImage()?.key !== key) return
    setBusy(undefined)
    if (!result.ok) {
      setFailure({ path: snapshot.path, reason: result.error })
      if (props.isStale(result.error)) await props.onRefresh()
      return
    }
    const blob = new Blob([result.value], { type })
    setImagePreview({ path: snapshot.path, url: URL.createObjectURL(blob), key })
  }

  createEffect(on(selectedImage, (selected) => {
    if (selected === undefined) {
      setImageLoad((request) => request + 1)
      setBusy(undefined)
      setImagePreview(undefined)
      return
    }
    if (imagePreview()?.key === selected.key) return
    setImagePreview(undefined)
    void loadImagePreview(selected.snapshot, selected.type, selected.key)
  }))

  const toggleImagePreview = (snapshot: FileSnapshot, type: string): void => {
    if (imagePreview()?.path === snapshot.path) {
      setImagePreview(undefined)
      return
    }
    void loadImagePreview(snapshot, type, imageCaptureKey(snapshot))
  }

  return (
    <section class="flex flex-col gap-3 rounded-md border p-3" aria-label={t("syncResolution.title")}>
      <div>
        <h2 class="font-medium">{t("syncResolution.title")}</h2>
        <p class="text-xs text-muted-foreground">{t("syncResolution.lead")}</p>
        <Show when={props.warning}><p class="mt-1 text-xs text-amber-700 dark:text-amber-300">{props.warning}</p></Show>
      </div>
      <Show when={storageFailed()}><p class="text-sm text-error-foreground" role="alert">{t("syncResolution.storageFailed")}</p></Show>
      <Show when={props.automaticFailure}>{(issue) => <div class="rounded border border-destructive/40 p-2" role="alert">
        <p class="mb-1 text-xs font-medium">{issue().path}</p>
        {props.renderFailure(issue().reason)}
      </div>}</Show>
      <Show when={session()} fallback={<p class="text-sm">{t("syncResolution.loading")}</p>}>
        {(current) => <>
        <Show when={current().snapshots.length > 1}>
          <div class="flex flex-wrap gap-2" role="group" aria-label={t("syncResolution.bulkActions")}>
            <Show when={bulkAvailable()} fallback={<p class="w-full text-xs text-muted-foreground">{t("syncResolution.bulkUnsupported")}</p>}>
              <Button
                size="sm"
                variant="outline"
                disabled={busy() !== undefined || bulkChoice() !== undefined}
                onClick={() => void applyAll("destination")}
              >
                {bulkChoice() === "destination" ? t("syncResolution.acceptingAllChanges") : t("syncResolution.acceptAllChanges")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy() !== undefined || bulkChoice() !== undefined}
                onClick={() => void applyAll("local")}
              >
                {bulkChoice() === "local" ? t("syncResolution.keepingAllMine") : t("syncResolution.keepAllMine")}
              </Button>
            </Show>
          </div>
        </Show>
        <For each={selectedSnapshots()}>{(snapshot) => {
          const localText = snapshot.local.content?.kind === "text" ? snapshot.local.content.text : ""
          const destinationText = snapshot.destination.content?.kind === "text" ? snapshot.destination.content.text : ""
          const differences = diffText(localText, destinationText).filter(({ kind }) => kind !== "same")
          const binary = [snapshot.base, snapshot.local, snapshot.destination]
            .some((version) => version.content?.kind === "binary")
          const problem = () => failure()?.path === snapshot.path ? failure() : undefined
          const previewProblem = () => previewFailure()?.path === snapshot.path ? previewFailure() : undefined
          return <article class="flex flex-col gap-2 rounded border p-2" aria-label={snapshot.path}>
            <h3 class="font-medium">{snapshot.path}</h3>
            <section class="min-w-0">
              <Show when={binary} fallback={<>
                <h4 class="mb-1 text-xs font-medium">{t("syncResolution.differences")}</h4>
                <div class="max-h-48 overflow-auto rounded bg-muted p-2 font-mono text-xs">
                  <DiffLines lines={differences} />
                </div>
              </>}>
                <div class="flex flex-col items-start gap-2">
                  <p class="text-xs text-muted-foreground">{t("syncResolution.binaryDiff")}</p>
                  <Show when={snapshot.destination.content?.kind === "binary" && imageType(snapshot.path)}>
                    {(type) => <>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy() !== undefined || bulkChoice() !== undefined}
                        onClick={() => toggleImagePreview(snapshot, type())}
                      >
                        {busy() === snapshot.path
                          ? t("syncResolution.previewingImage")
                          : imagePreview()?.path === snapshot.path
                            ? t("syncResolution.hideImagePreview")
                            : t("syncResolution.previewImage")}
                      </Button>
                      <Show when={imagePreview()?.path === snapshot.path}>
                        <img
                          src={imagePreview()?.url}
                          alt={snapshot.path}
                          class="max-h-[70vh] max-w-full rounded-md border border-border object-contain"
                        />
                      </Show>
                    </>}
                  </Show>
                </div>
              </Show>
            </section>
            <Show when={props.exportRecovery !== undefined && snapshot.role !== "unknown"}>
              <details class="text-xs">
                <summary class="cursor-pointer text-muted-foreground">{t("syncResolution.moreOptions")}</summary>
                <Button size="sm" variant="ghost" class="mt-1" disabled={busy() !== undefined || bulkChoice() !== undefined} onClick={() => void exportRecovery(snapshot)}>
                  {busy() === snapshot.path ? t("syncResolution.exporting") : t("syncResolution.exportRecovery")}
                </Button>
              </details>
            </Show>
            <Show when={snapshot.role === "unknown"}>
              <div class="flex flex-col gap-2 rounded bg-muted p-2">
                <p class="text-sm">{t("syncResolution.unknownFile")}</p>
                <Button size="sm" variant="outline" class="self-start" disabled={busy() !== undefined || bulkChoice() !== undefined} onClick={() => void exportFile(snapshot)}>
                  {busy() === snapshot.path ? t("syncResolution.exporting") : t("syncResolution.exportDestination")}
                </Button>
              </div>
            </Show>
            <div class="flex flex-wrap gap-2" role="group" aria-label={t("syncResolution.chooseFor", { path: snapshot.path })}>
              <Show when={snapshot.role !== "unknown"}>
                <Button
                  size="sm"
                  disabled={busy() !== undefined || bulkChoice() !== undefined}
                  onClick={() => void chooseAndApply(snapshot, "destination")}
                >
                  {busy() === snapshot.path
                    ? previewing() === snapshot.path ? t("syncResolution.checking") : t("syncResolution.applying")
                    : t("syncResolution.acceptChanges")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy() !== undefined || bulkChoice() !== undefined}
                  onClick={() => void chooseAndApply(snapshot, "local")}
                >
                  {t("syncResolution.keepMyCopy")}
                </Button>
              </Show>
            </div>
            <Show when={previewProblem()}>
              {(problem) => <div role="alert"><p class="mb-1 text-sm text-error-foreground">{t("syncResolution.previewFailed")}</p><TroubleNote trouble={problem().trouble} /></div>}
            </Show>
            <Show when={problem()}>
              {(problem) => <div class="flex flex-col gap-2" role="alert">
                {props.renderFailure(problem().reason)}
                <Show when={props.isStale(problem().reason)}>
                  <Button size="sm" variant="outline" class="self-start" onClick={props.onRefresh}>{t("syncResolution.compareAgain")}</Button>
                </Show>
              </div>}
            </Show>
          </article>
        }}</For>
        </>}
      </Show>
      <div class="flex flex-wrap gap-2">
        <Button size="sm" variant="ghost" disabled={bulkChoice() !== undefined} onClick={props.onLater}>{t("syncResolution.close")}</Button>
      </div>
    </section>
  )
}

function DiffLines(props: { readonly lines: readonly DiffLine[] }): JSX.Element {
  return <div>{props.lines.map((line) => <div classList={{ "text-error-foreground": line.kind === "removed", "text-success-foreground": line.kind === "added" }}>
    <span aria-hidden="true">{line.kind === "removed" ? "− " : line.kind === "added" ? "+ " : "  "}</span>{line.text || " "}
  </div>)}</div>
}

export const githubResolutionFailure = (reason: import("~/core/github/sync").ResolutionFailure): JSX.Element => {
  if (reason.at === "github" || reason.at === "diverged" || reason.at === "hledger" || reason.at === "not-connected" || reason.at === "no-place" || reason.at === "no-journal") {
    return <SnagNote snag={reason} />
  }
  if (reason.at === "local-kept") return <SnagNote snag={{ at: "github", failure: reason.failure }} />
  if (reason.at === "stale") return <p class="text-sm text-error-foreground">{t("syncResolution.stale", { path: reason.path })}</p>
  if (reason.at === "unsupported") return <p class="text-sm text-error-foreground">{t("syncResolution.unsupported", { path: reason.path })}</p>
  return <p class="text-sm text-error-foreground">{t("syncResolution.failed")}</p>
}
