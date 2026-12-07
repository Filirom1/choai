import { createRoot, createSignal, type Accessor } from "solid-js"

import { askInTurn, openJournal } from "~/core/hledger/client"
import { missingFile } from "~/core/hledger/diagnose"
import type { DefaultCommodity, JournalSummary, Transaction, Trouble } from "~/core/hledger/wire"
import { deferred } from "~/core/lib/deferred"
import { readText } from "~/core/lib/text"
import { mapLimited } from "~/core/lib/map-limited"
import { createGate } from "~/core/lib/gate"
import { createTask } from "~/core/lib/pending"
import { Err, None, Ok, Some, getOrUndefined, type Option, type Result } from "~/core/lib/monad"
import { t } from "~/core/i18n"
import { atTheJournal } from "~/core/hledger/turn"
import { excludingCompanion, companionsIn, companionsAcross } from "~/core/journal/companions"
import { bookConfigFromFiles, documentSettingsFromFiles } from "~/core/journal/book-config"
import {
  documentPathsInFiles,
  renameDocumentReferences,
  safeDocumentPath,
} from "~/core/journal/documents"
import { replaceAt, textAt, type Span } from "~/core/journal/lines"
import { hledgerLatestPaths, isHiddenPath, isHledgerLatestPath } from "~/core/journal/hidden"
import { demoJournal } from "./demo"
import { MAIN, TRANSACTIONS, excluding, includedBy, including, laidOut } from "./layout"
import { retitled, titleOf } from "./title"
import { changedPaths, differences, fingerprintOf, localFileVersion, permitLocalFolder, saveLocalFolder, versionsOf, type LocalFileVersion, type LocalFolder, type LocalFailure } from "./local"
import {
  allBooks,
  bookWithFiles,
  currentBook,
  forgetBook,
  forgetAttachment,
  keepBook,
  markCurrent,
  attachmentOf,
  putAttachments,
  type BookCard,
  type Remote,
} from "./kept"

/**
 * Which journal is open, and how it got there.
 *
 * The text of a journal is what is true; everything on screen is derived from it
 * by hledger. Opening is the expensive step, so it happens once here and the
 * screens only ask questions afterwards.
 */

export interface Attachment {
  readonly path: string
  readonly type: string
  readonly size: number
  readonly renamedFrom?: string
}

export interface Source {
  /** Shown on screen, so it is plain which journal is loaded. */
  readonly label: string
  /** Every real file the journal needs, keyed by the path hledger will see. */
  readonly files: Readonly<Record<string, string>>
  /** Which file to parse when one entry is selected. */
  readonly entry: string
  /** Files that travel with the book but are not parsed by hledger. */
  readonly attachments: readonly Attachment[]
  /** Several real entry files to combine, kept as local book state. */
  readonly selectedEntries?: readonly string[]
}

export interface OpenJournal {
  /** Which book on this device these files are, so writes go back to it. */
  readonly bookId: string
  readonly source: Source
  /** Where this book is kept away from here, if it is kept anywhere. */
  readonly remote?: Remote
  readonly local?: LocalFolder
  readonly summary: JournalSummary
}

const [opened, setOpened] = createSignal<Option<OpenJournal>>(None)
const [trouble, setTrouble] = createSignal<Option<Trouble>>(None)
const [shelf, setShelf] = createSignal<readonly BookCard[]>([])
const attachmentLoaders = new Map<string, (path: string) => Promise<Blob | undefined>>()

/**
 * The journal outlives any one screen, so this state lives at module scope.
 *
 * createTask sets up an effect and a cleanup, and those need an owner; without a
 * root of their own they would be created outside any and never be disposed.
 */
const task = createRoot(() => createTask())

/** The journal in hand, if there is one. */
export const journal: Accessor<Option<OpenJournal>> = opened

/** What went wrong last time opening was attempted, if anything. */
export const openingTrouble: Accessor<Option<Trouble>> = trouble

/** Whether to show that opening is under way; see lib/pending for the timing. */
export const opening: Accessor<boolean> = task.pending

/** Every book on this device. Kept in a signal so the switcher follows changes. */
export const books: Accessor<readonly BookCard[]> = shelf

const restock = async (): Promise<void> => {
  setShelf(await allBooks())
}

/**
 * Open a journal that is not on this device yet, as a book of its own.
 *
 * This is what the ways in — a file from the filesystem, the demo, an empty one,
 * a copy taken from a repository — all end in. A journal that will not read
 * leaves nothing open and nothing kept, which is the honest answer to being
 * handed something unreadable.
 */
export const startBook = async (
  source: Source,
  remote?: Remote,
): Promise<Result<OpenJournal, Trouble>> => {
  const read = await attempt(source)
  return read.ok ? remember({ bookId: crypto.randomUUID(), source, remote, summary: read.value }) : forget(read.error)
}

/** Open a book already on this device, and make it the one that is open. */
export const openBook = async (id: string): Promise<Result<OpenJournal, Trouble>> => {
  const kept = await bookWithFiles(id)
  if (kept === undefined) return Err({ kind: "no-journal" })
  const oldSelection = kept.entry === `/${SELECTION}` ? includedBy(kept.files[SELECTION] ?? "") : []
  const selected = kept.selectedEntries ?? (oldSelection.length > 1 ? oldSelection : undefined)
  const files = Object.fromEntries(Object.entries(kept.files).filter(([path]) => path !== SELECTION))
  const source = {
    label: kept.name,
    files,
    attachments: kept.attachments,
    entry: selected?.[0] === undefined ? kept.entry : `/${selected[0]}`,
    selectedEntries: selected,
  }
  const read = await attempt(source)
  return read.ok
    ? remember({ bookId: kept.id, source, remote: kept.remote, local: kept.local, summary: read.value })
    : forget(read.error)
}

/**
 * Whatever happens below, an answer comes back rather than a rejection.
 *
 * Every read of a journal in this module goes through here and therefore
 * through the one queue, because hledger keeps only the last one it read: two
 * of these overlapping would each end up describing what the other had already
 * replaced.
 */
const SELECTION = ".choai-selection.journal"

const virtualFiles = (source: Source): Readonly<Record<string, string>> => {
  const selected = source.selectedEntries
  return selected === undefined || selected.length < 2
    ? source.files
    : { ...source.files, [SELECTION]: selected.map((path) => `include ${path}`).join("\n") + "\n" }
}

const virtualEntry = (source: Source): string =>
  source.selectedEntries === undefined || source.selectedEntries.length < 2 ? source.entry : `/${SELECTION}`

const openSource = (source: Source): ReturnType<typeof openJournal> =>
  openJournal(virtualFiles(source), virtualEntry(source))

const attempt = (source: Source): Promise<Result<JournalSummary, Trouble>> =>
  atTheJournal
    .through(() => task.run(() => openSource(source)))
    .catch((cause: unknown) => Err<Trouble, JournalSummary>({ kind: "unreachable", detail: String(cause) }))

/**
 * Put a journal on screen, and answer once it is kept on this device.
 *
 * Answering before it was kept left a moment in which the books were open and
 * nowhere else: a page loaded then — the app opened again straight after
 * taking a copy from GitHub, say — came back without them.
 */
const remember = async (
  raw: OpenJournal,
  incoming: readonly { readonly path: string; readonly blob: Blob }[] = [],
): Promise<Result<OpenJournal, Trouble>> => {
  const open = { ...raw, source: { ...raw.source, label: nameOf(raw.source) } }
  setOpened(Some(open))
  setTrouble(None)
  await keepOnThisDevice(open, incoming)
  return Ok(open)
}

/**
 * What to call these books: what they call themselves, or failing that whatever
 * they were opened as — a file name, or the repository they came from.
 */
const nameOf = (source: Source): string =>
  titleOf(source.files[source.entry.replace(/^\//, "")] ?? "") ?? source.label

/**
 * One copy kept at a time, in the order they were made. Two changes in quick
 * succession are two copies of the book, and each is written in several steps;
 * let them overlap and the older could be the one left on the device.
 */
const keeping = createRoot(() => createGate())

/**
 * Kept only once hledger has read it.
 *
 * Whatever fails to read is put back by whoever tried it, and putting it back
 * ends in another open, so the copy on the device is always one hledger has
 * accepted. Failing to keep it is not worth interrupting anyone over — the
 * journal in hand still works, and the next open tries again — so it is caught
 * here and goes no further.
 */
const keepOnThisDevice = (
  open: OpenJournal,
  incoming: readonly { readonly path: string; readonly blob: Blob }[] = [],
): Promise<void> => keeping.through(() => keep(open, incoming))

const keep = async (
  open: OpenJournal,
  incoming: readonly { readonly path: string; readonly blob: Blob }[] = [],
): Promise<void> => {
  try {
    await keepBook({
      id: open.bookId,
      name: open.source.label,
      entry: open.source.entry,
      selectedEntries: open.source.selectedEntries,
      remote: open.remote,
      local: open.local,
      openedAt: Date.now(),
      files: open.source.files,
      attachments: open.source.attachments,
    }, incoming)
    await markCurrent(open.bookId)
    await restock()
  } catch {
    // A private window, or a refused quota, and neither is worth a word.
  }
}

const forget = (cause: Trouble): Result<OpenJournal, Trouble> => {
  setOpened(None)
  setTrouble(Some(cause))
  return Err(cause)
}

const [settled, setSettled] = createSignal(false)

/**
 * Whether the journal left open last time is still on its way back.
 *
 * Between the first paint and hledger having read it there is nothing to show,
 * and "no journal open" would be a lie for that second or two.
 */
export const settling = (): boolean => !settled()

const arrival = deferred<void>()

/**
 * The same moment, for anything outside the reactive graph to wait on.
 *
 * It says only that the app has decided what is open, not that hledger is
 * ready: with nothing kept on this device nothing is opened, and no module is
 * compiled until something asks a question.
 */
export const whenSettled: Promise<void> = arrival.promise

/**
 * Reopen whatever was left open on this device.
 *
 * Called once, when the app starts. Anything already open wins: a journal
 * chosen by hand is more recent than one remembered.
 */
export const reopenKept = async (): Promise<void> => {
  try {
    await restock()
    if (getOrUndefined(opened()) !== undefined) return
    const id = await currentBook()
    if (id === undefined) return
    await openBook(id)
  } catch {
    // Nothing to reopen is the same as nothing kept.
  } finally {
    setSettled(true)
    arrival.settle()
  }
}

/**
 * Put a book away and clear it from this device.
 *
 * Closing the one that is open leaves nothing open rather than choosing another:
 * which book to look at next is not a decision to make on someone's behalf.
 */
export const removeBook = async (id: string): Promise<void> => {
  await forgetBook(id)
  if (getOrUndefined(opened())?.bookId === id) {
    setOpened(None)
    setTrouble(None)
  }
  await restock()
}

/**
 * Call a book something else.
 *
 * Written into the journal's own first line rather than kept beside it, so the
 * name is the file's and goes with it — to another device, to a repository, to
 * whoever is handed it. Only a comment changes; hledger reads it after, as it
 * reads every other change.
 */
export const renameBook = async (name: string): Promise<Result<OpenJournal, Trouble>> => {
  const current = getOrUndefined(opened())
  if (current === undefined || name.trim() === "") return Err({ kind: "no-journal" })
  const path = current.source.entry.replace(/^\//, "")
  const text = current.source.files[path]
  if (text === undefined) return Err({ kind: "file-missing", path })
  return rewriteFile(path, retitled(text, name.trim()))
}

/** Say where this book is kept, which is the one thing syncing needs of it. */
export const setRemote = async (remote: Remote): Promise<void> => {
  const current = getOrUndefined(opened())
  if (current === undefined) return
  const next = { ...current, remote }
  setOpened(Some(next))
  await keepOnThisDevice(next)
}

/** Make the linked origin folder the one destination used for this book. */
export const setLocalFolderActive = async (): Promise<void> => {
  const current = getOrUndefined(opened())
  if (current?.local === undefined) return
  const { remote: _, ...next } = current
  setOpened(Some(next))
  await keepOnThisDevice(next)
}

export const noteLocalTextWritten = async (
  path: string,
  text: string | undefined,
  version?: LocalFileVersion,
): Promise<void> => {
  const current = getOrUndefined(opened())
  if (current?.local === undefined) return
  const base = text === undefined
    ? Object.fromEntries(Object.entries(current.local.base).filter(([candidate]) => candidate !== path))
    : { ...current.local.base, [path]: text }
  const versions = text === undefined
    ? Object.fromEntries(Object.entries(current.local.versions ?? {}).filter(([candidate]) => candidate !== path))
    : version === undefined
      ? current.local.versions
      : { ...current.local.versions, [path]: version }
  const next = { ...current, local: { ...current.local, base, versions } }
  setOpened(Some(next))
  await keepOnThisDevice(next)
}

export const noteLocalBinaryWritten = async (path: string, version?: LocalFileVersion): Promise<void> => {
  const current = getOrUndefined(opened())
  if (current?.local === undefined) return
  const versions = version === undefined
    ? Object.fromEntries(Object.entries(current.local.versions ?? {}).filter(([candidate]) => candidate !== path))
    : { ...current.local.versions, [path]: version }
  const next = { ...current, local: { ...current.local, versions } }
  setOpened(Some(next))
  await keepOnThisDevice(next)
}

/**
 * Change one file of the open journal, once hledger agrees it still reads.
 *
 * The new contents are read first and put in place only if that works, so a
 * failed change costs nothing: the journal on screen never blinks out, and
 * whatever was being typed is still there to fix. Opening proper is the other
 * thing — a journal that will not read leaves nothing open, and should.
 */
export const openIfItReads = async (
  source: Source,
  incoming: readonly { readonly path: string; readonly blob: Blob }[] = [],
): Promise<Result<OpenJournal, Trouble>> => {
  const current = getOrUndefined(opened())
  if (current === undefined) return Err({ kind: "no-journal" })
  const read = await attempt(source)
  if (!read.ok) {
    setTrouble(Some(read.error))
    return Err(read.error)
  }
  return remember({ ...current, source, summary: read.value }, incoming)
}

/**
 * Offer a journal to hledger without keeping it.
 *
 * hledger holds the last journal it read and answers every report from that one,
 * so reading a candidate moves what the screens are talking about — and a
 * candidate that reads is exactly the case where it moves. So what was open goes
 * back in before this returns.
 *
 * A candidate that does not read costs nothing to put back, because hledger only
 * replaces what it holds once it has read the new one. That is also why a failed
 * change has always been safe to walk away from.
 *
 * The trial and the putting back are one turn at the journal, so nothing can be
 * written in between and then read back out of the older text.
 *
 * Nothing on screen moves either way. What is open is not touched, what last
 * went wrong is not touched, and the work is kept off the spinner so that
 * something trying candidates in the background does not look like an opening.
 */
export const tryOut = async (
  files: Source["files"],
  entry: string,
): Promise<Result<JournalSummary, Trouble>> => {
  const current = getOrUndefined(opened())
  if (current === undefined) return Err({ kind: "no-journal" })

  return atTheJournal
    .through(async () => {
      const read = await openJournal(files, entry)
      if (read.ok) await openSource(current.source)
      return read
    })
    .catch((cause: unknown) => Err<Trouble, JournalSummary>({ kind: "unreachable", detail: String(cause) }))
}

/** Preview a captured file choice through hledger without changing the open book. */
export const previewFile = async (
  path: string,
  text: string | undefined,
): Promise<Result<JournalSummary, Trouble>> => {
  const current = getOrUndefined(opened())
  if (current === undefined) return Err({ kind: "no-journal" })
  const entry = entryName(current.source)
  const files = text === undefined
    ? Object.fromEntries(Object.entries(current.source.files)
      .filter(([candidate]) => candidate !== path)
      .map(([candidate, content]) => [candidate, includedBy(content).includes(path) ? excluding(content, path) : content]))
    : current.source.files[path] === undefined && /\\.(journal|hledger|ledger)$/i.test(path)
      ? { ...current.source.files, [path]: text, [entry]: including(current.source.files[entry] ?? "", path) }
      : { ...current.source.files, [path]: text }
  return tryOut(virtualFiles({ ...current.source, files }), virtualEntry({ ...current.source, files }))
}

/** How many entries are asked for at a time while reading something aside. */
const PAGE = 500

const everyEntry = async (from: number, done: readonly Transaction[]): Promise<Result<readonly Transaction[], Trouble>> => {
  const page = await askInTurn({ kind: "entries", query: "", limit: PAGE, offset: from })
  if (!page.ok) return page
  const all = [...done, ...page.value.items]
  return all.length >= page.value.total || page.value.items.length === 0 ? Ok(all) : everyEntry(from + PAGE, all)
}

/**
 * Every entry in a set of files other than the books — a statement under the
 * rules written for it — read in the books' turn, with the books put back
 * before anything else is asked. Nothing is kept: the books are as they were,
 * and what comes back is only what hledger made of the files.
 */
export const readAside = async (
  files: Source["files"],
  entry: string,
): Promise<Result<readonly Transaction[], Trouble>> => {
  const current = getOrUndefined(opened())
  if (current === undefined) return Err({ kind: "no-journal" })

  return atTheJournal
    .through(async () => {
      const read = await openJournal(files, entry)
      const entries = read.ok ? await everyEntry(0, []) : read
      await openSource(current.source)
      return entries
    })
    .catch((cause: unknown) => Err<Trouble, readonly Transaction[]>({ kind: "unreachable", detail: String(cause) }))
}

const change = (from: OpenJournal, files: Source["files"]): Promise<Result<OpenJournal, Trouble>> =>
  openIfItReads({ ...from.source, files })

/** How many times a journal may send us looking for another file before we stop. */
const FETCHES = 20

/**
 * Open a journal whose other files are somewhere else, fetching them as it turns
 * out they are needed.
 *
 * A journal split with `include` cannot say what it needs until hledger has read
 * it and said which file is missing — and the file it names may itself include
 * more. So this asks, brings what was asked for, and asks again. Bounded, since
 * a journal that includes itself would otherwise never stop.
 */
export const openBringingMissing = async (
  source: Source,
  bring: (path: string) => Promise<string | undefined>,
  remote?: Remote,
  into?: string,
  left: number = FETCHES,
): Promise<Result<OpenJournal, Trouble>> => {
  const read = await attempt(source)
  if (read.ok) {
    const current = getOrUndefined(opened())
    return remember({
      bookId: into ?? current?.bookId ?? crypto.randomUUID(),
      source,
      remote: remote ?? current?.remote,
      summary: read.value,
    })
  }
  const wanted = left === 0 ? undefined : missingFrom(read.error)
  if (wanted === undefined) {
    setTrouble(Some(read.error))
    return Err(read.error)
  }
  const brought = await bring(wanted)
  if (brought === undefined) {
    setTrouble(Some(read.error))
    return Err(read.error)
  }
  return openBringingMissing({ ...source, files: { ...source.files, [wanted]: brought } }, bring, remote, into, left - 1)
}

/**
 * Which file this failure is asking for, if it is asking for one.
 *
 * Two shapes: the file we were told to open, which comes back as a case of its
 * own, and a file an `include` line asked for, which only hledger knows about
 * and says in prose. Names are given as hledger saw them, from the root of the
 * filesystem it was handed, so the leading slash comes off.
 */
const missingFrom = (trouble: Trouble): string | undefined => {
  const named =
    trouble.kind === "file-missing"
      ? trouble.path
      : trouble.kind === "read-failed"
        ? missingFile(trouble.detail)
        : undefined
  return named?.replace(/^\//, "")
}

/**
 * Replace the file new entries are written to with its text and one more.
 *
 * A draft that does not balance must not cost anyone the books they had open,
 * so it is offered to hledger before it is kept. A book without the file yet
 * has it started, and named in the entry file's includes in the same write.
 */
const withTransactions = (source: Source, text: string): Source => {
  const path = transactionFileFor(source)
  const files: Readonly<Record<string, string>> = { ...source.files, [path]: text }
  const entry = entryName(source)
  return {
    ...source,
    files: source.files[path] === undefined && path.endsWith(".journal")
      ? { ...files, [entry]: including(files[entry] ?? "", path) }
      : files,
  }
}

export const writeTransactions = async (text: string): Promise<Result<OpenJournal, Trouble>> => {
  const current = getOrUndefined(opened())
  return current === undefined ? Err({ kind: "no-journal" }) : change(current, withTransactions(current.source, text).files)
}

export const writeTransactionsWithDocument = async (
  text: string,
  file: File,
  path: string,
): Promise<Result<OpenJournal, Trouble>> => {
  const current = getOrUndefined(opened())
  return current === undefined
    ? Err({ kind: "no-journal" })
    : keepDocument(current, withTransactions(current.source, text), file, path)
}

/**
 * Replace one file of the open journal with text someone has written.
 *
 * The same bargain as adding an entry. Editing the text by hand is the one place
 * where a whole file can be ruined in a keystroke, so nothing is kept until
 * hledger has read it.
 */
export const rewriteFile = async (path: string, text: string): Promise<Result<OpenJournal, Trouble>> => {
  const current = getOrUndefined(opened())
  if (current === undefined) return Err({ kind: "no-journal" })
  if (current.source.files[path] === undefined) return Err({ kind: "file-missing", path })
  return change(current, { ...current.source.files, [path]: text })
}

export const restoreFile = async (path: string, text: string): Promise<Result<OpenJournal, Trouble>> => {
  const current = getOrUndefined(opened())
  if (current === undefined) return Err({ kind: "no-journal" })
  if (current.source.files[path] !== undefined) return rewriteFile(path, text)
  const entry = entryName(current.source)
  const files = /\.(journal|hledger|ledger)$/i.test(path)
    ? { ...current.source.files, [path]: text, [entry]: including(current.source.files[entry] ?? "", path) }
    : { ...current.source.files, [path]: text }
  return openIfItReads({ ...current.source, files })
}

/** Replace an attachment's bytes without changing the journal text. */
export const replaceAttachment = async (path: string, blob: Blob): Promise<Result<OpenJournal, Trouble>> => {
  const current = getOrUndefined(opened())
  if (current === undefined) return Err({ kind: "no-journal" })
  if (!safeDocumentPath(path)) return Err({ kind: "unsupported-file" })
  const prior = current.source.attachments.find((attachment) => attachment.path === path)
  const attachment = {
    path,
    type: prior?.type ?? (blob.type || "application/octet-stream"),
    size: blob.size,
  }
  const attachments = prior === undefined
    ? [...current.source.attachments, attachment]
    : current.source.attachments.map((one) => one.path === path ? attachment : one)
  return openIfItReads({ ...current.source, attachments }, [{ path, blob }])
}

/** Remove a companion and its declaration from the local book. */
export const removeAttachment = async (path: string): Promise<Result<OpenJournal, Trouble>> => {
  const current = getOrUndefined(opened())
  if (current === undefined) return Err({ kind: "no-journal" })
  if (!safeDocumentPath(path) || !current.source.attachments.some((attachment) => attachment.path === path)) return Err({ kind: "unsupported-file" })
  const entry = entryName(current.source)
  const files = {
    ...current.source.files,
    [entry]: excludingCompanion(current.source.files[entry] ?? "", path),
  }
  const attachments = current.source.attachments.filter((attachment) => attachment.path !== path)
  return openIfItReads({ ...current.source, files, attachments })
}

/** Remove a text file and every include that names it, keeping the result only if hledger reads it. */
/** Remove a text file and every include that names it, keeping the result only if hledger reads it. */
export const removeFile = async (path: string): Promise<Result<OpenJournal, Trouble>> => {
  const current = getOrUndefined(opened())
  if (current === undefined) return Err({ kind: "no-journal" })
  const entry = entryName(current.source)
  if (current.source.files[path] === undefined) return Err({ kind: "file-missing", path })
  if (path === entry || current.source.selectedEntries?.includes(path)) return Err({ kind: "unsupported-file" })
  const files = Object.fromEntries(Object.entries(current.source.files)
    .filter(([candidate]) => candidate !== path)
    .map(([candidate, text]) => [candidate, includedBy(text).includes(path) ? excluding(text, path) : text]))
  return openIfItReads({ ...current.source, files })
}

export const rewriteFileWithDocument = async (
  path: string,
  text: string,
  file: File,
  documentPath: string,
): Promise<Result<OpenJournal, Trouble>> => {
  const current = getOrUndefined(opened())
  if (current === undefined) return Err({ kind: "no-journal" })
  if (current.source.files[path] === undefined) return Err({ kind: "file-missing", path })
  return keepDocument(current, { ...current.source, files: { ...current.source.files, [path]: text } }, file, documentPath)
}

export const rewriteFileWithRenamedDocument = async (
  span: Span,
  was: string,
  written: string,
  fromPath: string,
  toPath: string,
  tagName: string,
): Promise<Result<OpenJournal, Trouble>> => {
  const selected = getOrUndefined(opened())
  if (selected === undefined) return Err({ kind: "no-journal" })
  const attachment = selected.source.attachments.find((one) => one.path === fromPath)
  if (attachment === undefined) return Err({ kind: "file-missing", path: fromPath })
  if (!safeDocumentPath(toPath)) return Err({ kind: "unsupported-file" })
  if (toPath === fromPath) return rewriteFile(span.path, replaceAt(selected.source.files[span.path] ?? "", span, written))
  if (selected.source.files[toPath] !== undefined || selected.source.attachments.some((one) => one.path === toPath)) {
    return Err({ kind: "unsupported-file" })
  }

  let blob: Blob | undefined
  try {
    blob = await loadAttachment(selected.bookId, fromPath)
  } catch (cause) {
    return Err({ kind: "unreachable", detail: String(cause) })
  }
  if (blob === undefined) return Err({ kind: "file-missing", path: fromPath })

  return atTheJournal.through(async () => {
    const current = getOrUndefined(opened())
    if (current === undefined) return Err({ kind: "no-journal" })
    if (current.bookId !== selected.bookId) return Err({ kind: "missing-transaction" })
    const file = current.source.files[span.path]
    if (file === undefined) return Err({ kind: "file-missing", path: span.path })
    if (textAt(file, span) !== was) return Err({ kind: "missing-transaction" })
    if (current.source.files[toPath] !== undefined || current.source.attachments.some((one) => one.path === toPath)) {
      return Err({ kind: "unsupported-file" })
    }

    const transactions = await everyEntry(0, [])
    if (!transactions.ok) return transactions
    const files = renameDocumentReferences(
      current.source.files,
      transactions.value,
      tagName,
      fromPath,
      toPath,
      { span, text: written },
    )
    if (!files.ok) {
      return files.error.kind === "file-missing"
        ? Err({ kind: "file-missing", path: files.error.path })
        : Err({ kind: "unsupported-file" })
    }

    const source: Source = {
      ...current.source,
      files: files.value,
      attachments: current.source.attachments.map((one) =>
        one.path === fromPath
          ? toPath === (one.renamedFrom ?? fromPath)
            ? { path: toPath, type: one.type, size: blob.size }
            : { ...one, path: toPath, size: blob.size, renamedFrom: one.renamedFrom ?? fromPath }
          : one,
      ),
    }
    const read = await openSource(source)
    if (!read.ok) return read
    return remember(
      { ...current, source, summary: read.value },
      [{ path: toPath, blob }],
    )
  })
}

export const acknowledgeAttachmentRename = async (bookId: string, path: string, fromPath: string): Promise<void> => {
  const current = getOrUndefined(opened())
  if (current === undefined || current.bookId !== bookId) return
  const attachments = current.source.attachments.map((one) =>
    one.path === path && one.renamedFrom === fromPath
      ? { path: one.path, type: one.type, size: one.size }
      : one,
  )
  if (attachments.every((one, index) => one === current.source.attachments[index])) return
  const open = { ...current, source: { ...current.source, attachments } }
  setOpened(Some(open))
  await keepOnThisDevice(open)
}

const keepDocument = async (
  current: OpenJournal,
  source: Source,
  file: File,
  path: string,
): Promise<Result<OpenJournal, Trouble>> => {
  if (!safeDocumentPath(path)) return Err({ kind: "unsupported-file" })
  const attachment = { path, type: file.type || "application/octet-stream", size: file.size }
  const attachments = source.attachments.some((one) => one.path === path)
    ? source.attachments
    : [...source.attachments, attachment]
  try {
    await putAttachments(current.bookId, [{ ...attachment, blob: file }])
  } catch (cause) {
    return Err({ kind: "unreachable", detail: String(cause) })
  }
  const written = await openIfItReads({ ...source, attachments })
  if (!written.ok) await forgetAttachment(current.bookId, path).catch(() => undefined)
  return written
}

/**
 * Change several files at once, as one thing hledger either reads or does not.
 *
 * Taking an entry out of one file and writing another into a second is one act
 * to the person doing it, and it has to be one to hledger as well: two writes
 * would leave a moment where the first had happened and the second had not, and
 * whichever of them the journal could not read would decide which half stayed.
 */
export const rewriteFiles = async (
  written: Readonly<Record<string, string>>,
): Promise<Result<OpenJournal, Trouble>> => {
  const current = getOrUndefined(opened())
  if (current === undefined) return Err({ kind: "no-journal" })

  const missing = Object.keys(written).find((path) => current.source.files[path] === undefined)
  if (missing !== undefined) return Err({ kind: "file-missing", path: missing })

  return change(current, { ...current.source.files, ...written })
}

/**
 * The same, for files that may not be there yet.
 *
 * The only write here that does not refuse an unknown path, which is the whole
 * of the difference: `rewriteFile` is for text somebody is replacing, and a path
 * it does not recognise is a typo about to blank a file nobody meant to touch.
 * This is for a file being made — a companion the journal declares, written the
 * first time — where not recognising the path is the ordinary case.
 *
 * Several at once for the same reason `rewriteFiles` takes several: making the
 * file and declaring it in the journal is one act to whoever asked, and it has
 * to be one to hledger too, or a companion could end up written and undeclared
 * — which is a file that will not come back from the repository.
 */
export const putFiles = async (
  written: Readonly<Record<string, string>>,
  documents: readonly { readonly path: string; readonly file: File }[] = [],
): Promise<Result<OpenJournal, Trouble>> => {
  const current = getOrUndefined(opened())
  if (current === undefined) return Err({ kind: "no-journal" })
  const unsafe = documents.find(({ path }) => !safeDocumentPath(path))
  if (unsafe !== undefined) return Err({ kind: "unsupported-file" })
  const attachments = documents.map(({ path, file }) => ({
    path,
    type: file.type || "application/octet-stream",
    size: file.size,
  }))
  const paths = new Set(attachments.map(({ path }) => path))
  const source = {
    ...current.source,
    files: { ...current.source.files, ...written },
    attachments: [
      ...current.source.attachments.filter(({ path }) => !paths.has(path)),
      ...attachments,
    ],
  }
  return openIfItReads(source, documents.map(({ path, file }) => ({ path, blob: file })))
}

/** The entry path as hledger sees it, back to the key the files are held under. */
const entryName = (source: Source): string => source.entry.replace(/^\//, "")

/** The file new transactions are written to under this book's settings. */
export const transactionFileFor = (source: Source): string => {
  const config = bookConfigFromFiles(source.files)
  return config.ok && !config.value.useTransactionsJournal ? entryName(source) : TRANSACTIONS
}

/** The text of the file new entries are added to: empty where it is not started yet. */
export const transactionsText = (): string | undefined => {
  const current = getOrUndefined(opened())
  return current === undefined
    ? undefined
    : (current.source.files[transactionFileFor(current.source)] ?? "")
}

/**
 * The commodity this journal writes a bare figure in, if it declares one.
 *
 * Asked of the open journal rather than passed from screen to screen, because
 * every road to the file — a panel, a proposal, a capability with no screen at
 * all — has to write the same figure, and the journal is the one thing all of
 * them already have.
 */
export const declaredCommodity = (): DefaultCommodity | undefined =>
  getOrUndefined(opened())?.summary.defaultCommodity

/** Open the journal that ships with the app, so a first visit has something to look at. */
export const openDemo = (): Promise<Result<OpenJournal, Trouble>> => {
  return startBook({
    label: t("welcome.demoLabel"),
    files: laidOut(demoJournal()),
    attachments: [],
    entry: `/${MAIN}`,
  })
}

/**
 * Open files chosen from disk.
 *
 * All of them go into the filesystem hledger reads, not only the entry, so a
 * journal split across files with `include` works: hledger resolves those names
 * itself against the same directory.
 */
export const openFiles = async (chosen: FileList): Promise<Result<OpenJournal, Trouble>> =>
  openChosenFiles([...chosen].map((file) => [filePath(file), file] as const))

/** Load only the companion named by the current view. */
export const loadAttachment = async (book: string, path: string): Promise<Blob | undefined> =>
  (await attachmentOf(book, path)) ?? (await attachmentLoaders.get(book)?.(path))

/** Register a remote fallback; the fetched blob is cached by the caller. */
export const registerAttachmentLoader = (book: string, load: (path: string) => Promise<Blob | undefined>): void => {
  attachmentLoaders.set(book, load)
}

/** The journal files in the current source that can be opened as entries. */
export const entryCandidates = (source: Source): readonly string[] => {
  const included = new Set(Object.values(source.files).flatMap(includedBy))
  const paths = Object.keys(source.files).filter(
    (path) => path !== SELECTION && /\.(journal|hledger|ledger)$/i.test(path) && !included.has(path),
  )
  const current = source.entry.replace(/^\//, "")
  return [current, ...paths.filter((path) => path !== current)]
}

/** The entries currently combined in the open book. */
export const selectedEntries = (source: Source): readonly string[] =>
  source.selectedEntries ?? [source.entry.replace(/^\//, "")]

/** Read one or more entries from the same set of files, without making another book. */
export const switchEntries = async (paths: readonly string[]): Promise<Result<OpenJournal, Trouble>> => {
  const current = getOrUndefined(opened())
  if (current === undefined) return Err({ kind: "no-journal" })
  if (paths.length === 0) return Err({ kind: "no-journal" })
  const absent = paths.find((path) => current.source.files[path] === undefined)
  if (absent !== undefined) return Err({ kind: "file-missing", path: absent })
  const entry = paths[0]!
  const source = {
    ...current.source,
    entry: `/${entry}`,
    selectedEntries: paths.length > 1 ? [...paths] : undefined,
  }
  const read = await attempt(source)
  if (!read.ok) {
    setTrouble(Some(read.error))
    return Err(read.error)
  }
  return remember({ ...current, source, summary: read.value })
}

/**
 * Open selected files, optionally treating every entry file as one book.
 *
 * File selection can intentionally combine entries. A directory cannot: it may
 * contain independent books alongside the files included by the selected one.
 */
const openChosenFiles = async (
  chosen: readonly (readonly [string, File])[],
  combineEntries: boolean = true,
): Promise<Result<OpenJournal, Trouble>> => {
  const usable = chosen.filter(([path]) => !isHiddenPath(path) || isHledgerLatestPath(path))
  const contents = await Promise.all(
    usable.filter(([path]) => !isAttachment(path)).map(async ([path, file]) => [path, await readText(file)] as const),
  )
  const decoded = Object.fromEntries(contents)
  const documentPaths = new Set(documentPathsInFiles(decoded, documentSettingsFromFiles(decoded).tag))
  const binary = usable.filter(([path]) => isAttachment(path) || documentPaths.has(path))
  const binaryPaths = new Set(binary.map(([path]) => path))
  const allFiles = Object.fromEntries(contents.filter(([path]) => !binaryPaths.has(path)))
  const names = contents.map(([name]) => name)
  const entries = names.filter(looksLikeJournalFile)
  const included = new Set(Object.values(allFiles).flatMap(includedBy))
  const standalone = entries.filter((path) => !included.has(path))
  const entry = (combineEntries ? entries[0] : standalone[0]) ?? entries[0]
  if (entry === undefined) return Err({ kind: "unsupported-file" })
  const companions = companionsIn(allFiles[entry] ?? "")
  const latest = new Set([
    ...companions.filter(isHledgerLatestPath),
    ...hledgerLatestPaths(Object.keys(allFiles)),
  ])
  const files = Object.fromEntries(Object.entries(allFiles).filter(([path]) => !isHledgerLatestPath(path) || latest.has(path)))
  const selected = combineEntries && entries.length > 1 ? entries : undefined
  const opened = await startBook({
    label: selected === undefined ? entry : `${entry} (+${entries.length - 1} more)`,
    files,
    attachments: binary.map(([path, file]) => ({ path, type: file.type || "application/octet-stream", size: file.size })),
    entry: `/${entry}`,
    selectedEntries: selected,
  })
  if (opened.ok) {
    await mapLimited(binary, 2, async ([path, file]) => putAttachments(opened.value.bookId, [{ path, type: file.type || "application/octet-stream", size: file.size, blob: file }]))
  }
  return opened
}

const filePath = (file: File): string => file.webkitRelativePath.replace(/^[^/]+\//, "") || file.name

const isAttachment = (path: string): boolean => /\.(pdf|png|jpe?g|gif|webp|bmp)$/i.test(path)

interface FolderFile {
  readonly kind: "file"
  readonly name: string
  readonly getFile: () => Promise<File>
}

interface FolderDirectory {
  readonly kind: "directory"
  readonly name: string
  readonly values: () => AsyncIterableIterator<FolderFile | FolderDirectory>
}

type FolderPicker = () => Promise<FileSystemDirectoryHandle & FolderDirectory>

const folderPicker = (): FolderPicker | undefined => {
  const picker = (window as { showDirectoryPicker?: FolderPicker }).showDirectoryPicker
  return picker?.bind(window)
}

export const canOpenFolder = (): boolean => folderPicker() !== undefined

const versionsForSource = (
  chosen: readonly (readonly [string, File])[],
  source: Source,
): Promise<Readonly<Record<string, LocalFileVersion>>> => {
  const imported = new Set([...Object.keys(source.files), ...source.attachments.map(({ path }) => path)])
  return versionsOf(chosen.filter(([path]) => imported.has(path)).map(([path, file]) => ({ path, file })))
}

/** Open every file below a chosen folder, preserving the paths hledger includes. */
export const openFolder = async (): Promise<Result<OpenJournal, Trouble> | undefined> => {
  const choose = folderPicker()
  if (choose === undefined) return undefined
  try {
    const root = await choose()
    const chosen = await filesBelow(root)
    const result = await openChosenFiles(chosen, false)
    return result.ok
      ? remember({ ...result.value, local: { handle: root, base: result.value.source.files, versions: await versionsForSource(chosen, result.value.source) } })
      : result
  } catch (cause) {
    return isCancelled(cause) ? undefined : Err({ kind: "unreachable", detail: String(cause) })
  }
}

const filesBelow = async (
  folder: FolderDirectory,
  prefix: string = "",
): Promise<readonly (readonly [string, File])[]> => {
  const children: (FolderFile | FolderDirectory)[] = []
  for await (const child of folder.values()) children.push(child)
  const files = await Promise.all(
    children.filter((child) => child.kind === "directory"
      ? !isHiddenPath(child.name)
      : !isHiddenPath(child.name) || isHledgerLatestPath(child.name)).map(async (child) =>
      child.kind === "file"
        ? ([[prefix + child.name, await child.getFile()]] as const)
        : filesBelow(child, `${prefix + child.name}/`),
    ),
  )
  return files.flat()
}

const isCancelled = (cause: unknown): boolean => cause instanceof DOMException && cause.name === "AbortError"

/** Only these file names are handed to hledger as journal entries. */
const looksLikeJournalFile = (name: string): boolean =>
  /\.(journal|hledger|ledger)$/i.test(name)

/** Disk operations are explicit and serialized; browser edits remain safe until sent. */
const localWork = createRoot(() => createGate())
export const localBusy = localWork.busy

export type LocalTrouble = LocalFailure | { readonly at: "unsaved" } | { readonly at: "hledger"; readonly trouble: Trouble }

/** Files that differ from the disk baseline, without prompting for permission. */
export const localFolderHasPending = async (book: OpenJournal): Promise<boolean> => {
  if (book.local === undefined) return false
  const textPending = changedPaths(book.local.base, book.source.files).length > 0
  const binaryPending = await Promise.all(book.source.attachments.filter(({ path }) => !isHiddenPath(path)).map(async ({ path, size }) => {
    const blob = await attachmentOf(book.bookId, path)
    const baseline = book.local?.versions?.[path]
    if (blob === undefined || baseline === undefined) return true
    return size !== baseline.size || await fingerprintOf(blob) !== baseline.fingerprint
  }))
  return textPending || binaryPending.some(Boolean)
}

export const changedOnDisk = async (book: OpenJournal): Promise<Result<readonly string[], LocalTrouble>> => {
  if (book.local === undefined) return Err({ at: "not-linked" })
  try {
    const folder = book.local.handle as FileSystemDirectoryHandle & {
      readonly queryPermission: (options: { readonly mode: "read" }) => Promise<PermissionState>
    }
    if (await folder.queryPermission({ mode: "read" }) !== "granted") return Err({ at: "permission" })
    const chosen = await filesBelow(folder as FileSystemDirectoryHandle & FolderDirectory)
    const contents = await Promise.all(chosen.filter(([path]) => (!isHiddenPath(path) || isHledgerLatestPath(path)) && !isAttachment(path))
      .map(async ([path, file]) => [path, await readText(file)] as const))
    const decoded = Object.fromEntries(contents)
    const managedLatest = [
      ...companionsAcross(decoded).filter(isHledgerLatestPath),
      ...hledgerLatestPaths(Object.keys(decoded)),
    ]
    const documentPaths = new Set(documentPathsInFiles(decoded, documentSettingsFromFiles(decoded).tag))
    const attachmentPaths = new Set(chosen.filter(([path]) => isAttachment(path) || documentPaths.has(path)).map(([path]) => path))
    const files = Object.fromEntries(contents.filter(([path]) => !attachmentPaths.has(path) && !isHiddenPath(path, managedLatest)))
    const diskByPath = new Map(chosen.map(([path, file]) => [path, file]))
    const knownAttachments = new Set([
      ...book.source.attachments.map(({ path }) => path).filter((path) => !isHiddenPath(path)),
      ...attachmentPaths,
    ])
    const binaryChanges = await Promise.all([...knownAttachments].map(async (path) => {
      const onDisk = diskByPath.get(path)
      const baseline = book.local?.versions?.[path]
      if (onDisk === undefined) return path
      if (baseline !== undefined) {
        return JSON.stringify(await localFileVersion(onDisk)) === JSON.stringify(baseline) ? undefined : path
      }
      const kept = await attachmentOf(book.bookId, path)
      if (kept === undefined) return path
      const [diskBytes, keptBytes] = await Promise.all([onDisk.arrayBuffer(), kept.arrayBuffer()])
      const expected = new Uint8Array(keptBytes)
      return new Uint8Array(diskBytes).every((byte, index) => byte === expected[index]) ? undefined : path
    }))
    return Ok([...new Set([
      ...differences(book.local.base, files),
      ...binaryChanges.flatMap((path) => path === undefined ? [] : [path]),
    ])])
  } catch (cause) {
    return Err({ at: "filesystem", cause })
  }
}

/** Write only changed files and keep the baseline after each successful filesystem write. */
export const saveToLocalFolder = (onlyPaths?: readonly string[]): Promise<Result<void, LocalTrouble>> => localWork.through(async () => {
  const open = getOrUndefined(opened())
  if (open?.local === undefined) return Err({ at: "not-linked" })
  const selected = onlyPaths === undefined ? undefined : new Set(onlyPaths)
  const companions = await Promise.all(open.source.attachments.filter(({ path }) =>
    !isHiddenPath(path) && (selected === undefined || selected.has(path)),
  ).map(async ({ path }) => {
    const blob = await loadAttachment(open.bookId, path)
    return blob === undefined ? undefined : { path, blob }
  }))
  const missing = open.source.attachments.find((attachment) =>
    !isHiddenPath(attachment.path) && (selected === undefined || selected.has(attachment.path)) &&
    !companions.some((one) => one?.path === attachment.path),
  )
  if (missing !== undefined) return Err({ at: "changed", path: missing.path })
  const result = await saveLocalFolder(open.local, open.source.files, async (local) => {
    const current = getOrUndefined(opened())
    const updated = { ...(current?.bookId === open.bookId ? current : open), local }
    if (current?.bookId === open.bookId) setOpened(Some(updated))
    await keepOnThisDevice(updated)
  }, companions.flatMap((one) => one === undefined ? [] : [one]), onlyPaths)
  return result.ok ? Ok(undefined) : result
})

/** Replacing pending changes requires the screen to ask explicitly; hledger still validates the disk copy. */
export const reloadLocalFolder = (how: "clean" | "discard" = "clean"): Promise<Result<void, LocalTrouble>> => localWork.through(async () => {
  const open = getOrUndefined(opened())
  if (open?.local === undefined) return Err({ at: "not-linked" })
  if (how === "clean" && changedPaths(open.local.base, open.source.files).length > 0) return Err({ at: "unsaved" })
  const permitted = await permitLocalFolder(open.local)
  if (!permitted.ok) return permitted
  try {
    const chosen = await filesBelow(open.local.handle as FileSystemDirectoryHandle & FolderDirectory)
    const contents = await Promise.all(chosen.filter(([path]) => (!isHiddenPath(path) || isHledgerLatestPath(path)) && !isAttachment(path))
      .map(async ([path, file]) => [path, await readText(file)] as const))
    const decoded = Object.fromEntries(contents)
    const managedLatest = [
      ...companionsAcross(decoded).filter(isHledgerLatestPath),
      ...hledgerLatestPaths(Object.keys(decoded)),
    ]
    const documentPaths = new Set(documentPathsInFiles(decoded, documentSettingsFromFiles(decoded).tag))
    const attachments = chosen.filter(([path]) => isAttachment(path) || documentPaths.has(path))
    const attachmentPaths = new Set(attachments.map(([path]) => path))
    const files = Object.fromEntries(contents.filter(([path]) => !attachmentPaths.has(path) && !isHiddenPath(path, managedLatest)))
    const source = { ...open.source, files, attachments: attachments.map(([path, file]) => ({ path, type: file.type || "application/octet-stream", size: file.size })) }
    return atTheJournal.through(async (): Promise<Result<void, LocalTrouble>> => {
      if (getOrUndefined(opened()) !== open) return Err({ at: "unsaved" })
      const read = await openSource(source)
      if (!read.ok) return Err({ at: "hledger", trouble: read.error })
      if (getOrUndefined(opened()) !== open) {
        const current = getOrUndefined(opened())
        if (current !== undefined) await openSource(current.source)
        return Err({ at: "unsaved" })
      }
      const result = await remember({
        ...open,
        source,
        summary: read.value,
        local: {
          handle: open.local!.handle,
          base: files,
          versions: await versionsForSource(chosen, source),
        },
      })
      if (!result.ok) return Err({ at: "hledger", trouble: result.error })
      await mapLimited(attachments, 2, async ([path, file]) => putAttachments(open.bookId, [{ path, type: file.type || "application/octet-stream", size: file.size, blob: file }]))
      return Ok(undefined)
    })
  } catch (cause) {
    return Err({ at: "filesystem", cause })
  }
})
