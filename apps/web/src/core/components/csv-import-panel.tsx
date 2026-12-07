import { For, Index, Show, createEffect, createMemo, createSignal, type JSX } from "solid-js"

import { EntryForm } from "~/core/compose/EntryForm"
import { EntryText } from "~/core/compose/EntryText"
import { emptyDraft, todayISO, type Draft } from "~/core/compose/draft"
import { applySurfaceEdit, asText, canBeForm, toForm, toText, writtenOf, type Surface } from "~/core/compose/surface"
import { Button } from "~/core/components/ui/button"
import { ImportIcon } from "~/core/lib/ui/icons"
import { TroubleNote } from "~/core/components/trouble-note"
import { dock } from "~/core/dock"
import { declaredCommodity, journal } from "~/core/journal/store"
import { bookSettings, documents } from "~/core/journal/book-settings"
import { addressOfSourceFile } from "~/core/address/address"
import { useMoves } from "~/core/address/moves"
import { getOrUndefined } from "~/core/lib/monad"
import { readText } from "~/core/lib/text"
import { t } from "~/core/i18n"
import { apply, drop, propose, SURE } from "~/core/journal/proposals"
import { differsFrom, unsavedText } from "~/core/journal/unsaved-text"
import {
  csvPathsIn,
  keepImportFiles,
  readCsvWithRules,
  rulesCandidatesFor,
  rulesPathFor,
  rulesTemplate,
  type ImportPreview,
} from "~/core/statement/hledger-import"
import { selectedCsv, selectCsv } from "~/core/statement/import-selection"
import type { Trouble } from "~/core/hledger/wire"

export function CsvImportPanel(): JSX.Element {
  const moves = useMoves()
  const [rulesPath, setRulesPath] = createSignal<string | undefined>(undefined)
  const [preview, setPreview] = createSignal<ImportPreview | undefined>(undefined)
  const [selectedRows, setSelectedRows] = createSignal<ReadonlySet<number>>(new Set())
  const [trouble, setTrouble] = createSignal<Trouble | undefined>(undefined)
  const [working, setWorking] = createSignal(false)
  const [said, setSaid] = createSignal<string | undefined>(undefined)
  const open = () => getOrUndefined(journal())
  const settings = () => {
    const result = bookSettings()
    return result.ok ? result.value.imports : { csvFolder: "", rulesFolder: "" }
  }
  const files = () => open()?.source.files ?? {}
  const csvPaths = createMemo(() => csvPathsIn(files(), settings().csvFolder))
  const rulesPaths = createMemo(() => Object.keys(files()).filter((path) => path.toLowerCase().endsWith(".rules") &&
    (settings().rulesFolder === "" || path.startsWith(`${settings().rulesFolder}/`))).sort())
  const csvPath = selectedCsv
  const selectedRules = (): string | undefined => rulesPath() ?? (csvPath() === undefined ? undefined : rulesPathFor(csvPath()!, files(), settings().rulesFolder))
  const unsavedRules = (): string | undefined => {
    const path = selectedRules()
    return path === undefined ? undefined : unsavedText(path)
  }
  const rulesAreUnsaved = (): boolean => {
    const path = selectedRules()
    const current = open()?.source.files[path ?? ""]
    return path !== undefined && differsFrom(path, current ?? "")
  }

  createEffect(() => {
    const path = csvPath()
    setPreview(undefined)
    setTrouble(undefined)
    setRulesPath(path === undefined || open() === undefined ? undefined : rulesPathFor(path, files(), settings().rulesFolder))
  })

  const chooseCsv = async (file: File | undefined): Promise<void> => {
    if (file === undefined) return
    const folder = settings().csvFolder
    const path = `${folder === "" ? "" : `${folder}/`}${file.name}`
    const saved = await keepImportFiles({ [path]: await readText(file) }, [path])
    if (!saved.ok) {
      setTrouble({ kind: "read-failed", detail: saved.error.kind === "already-exists" ? `${path} already exists` : saved.error.path ?? saved.error.kind })
      return
    }
    setSaid(undefined)
    selectCsv(path)
  }

  const chooseRules = async (file: File | undefined): Promise<void> => {
    if (file === undefined) return
    const folder = settings().rulesFolder
    const path = `${folder === "" ? "" : `${folder}/`}${file.name}`
    const saved = await keepImportFiles({ [path]: await readText(file) })
    if (!saved.ok) {
      setTrouble({ kind: "read-failed", detail: saved.error.kind === "already-exists" ? `${path} already exists` : saved.error.path ?? saved.error.kind })
      return
    }
    setRulesPath(path)
    setPreview(undefined)
    setSaid(undefined)
  }

  const createRules = async (): Promise<void> => {
    const csv = csvPath()
    if (csv === undefined) return
    const path = rulesCandidatesFor(csv, settings().rulesFolder)[0]
    if (path === undefined) return
    const stored = await keepImportFiles({ [path]: rulesTemplate() })
    if (!stored.ok) {
      setTrouble({ kind: "read-failed", detail: stored.error.path ?? stored.error.kind })
      return
    }
    setRulesPath(path)
    selectCsv(csv)
    dock.close()
    moves.goTo(addressOfSourceFile(path))
  }

  const test = async (): Promise<void> => {
    const csv = csvPath()
    const rules = selectedRules()
    if (csv === undefined || rules === undefined) return
    setWorking(true)
    setTrouble(undefined)
    setSaid(undefined)
    setPreview(undefined)
    const result = await readCsvWithRules(csv, rules, unsavedRules())
    setWorking(false)
    if (!result.ok) setTrouble(result.error)
    else {
      setPreview(result.value)
      setSelectedRows(new Set(result.value.transactions.map((_, index) => index)))
    }
  }

  const editTransactionText = (at: number, text: string): void => {
    setPreview((before) => before === undefined ? undefined : {
      ...before,
      transactions: before.transactions.map((transaction, index) => index === at ? { ...transaction, text } : transaction),
    })
  }
  const selectedTransactions = (): ImportPreview["transactions"] =>
    preview()?.transactions.filter((_, index) => selectedRows().has(index)) ?? []
  const selectedCount = (): number => selectedTransactions().length
  const selectAllRows = (): void => {
    setSelectedRows(new Set(preview()?.transactions.map((_, index) => index) ?? []))
  }
  const clearSelectedRows = (): void => {
    setSelectedRows(new Set<number>())
  }
  const selectRow = (index: number, checked: boolean): void => {
    setSelectedRows((before) => {
      const next = new Set(before)
      if (checked) next.add(index)
      else next.delete(index)
      return next
    })
  }

  const importSelected = async (): Promise<void> => {
    const made = preview()
    if (made === undefined || rulesAreUnsaved()) return
    const chosen = selectedTransactions()
    setWorking(true)
    setTrouble(undefined)
    const offered = await propose([{
      is: "hledger-import",
      csvPath: made.csvPath,
      rulesPath: made.rulesPath,
      checkpointPath: made.checkpointPath,
      checkpointText: made.checkpoint,
      transactionCount: chosen.length,
      text: chosen.map(({ text }) => text).join(""),
      confidence: SURE,
      why: t("csvImport.origin", { csv: made.csvPath, rules: made.rulesPath }),
    }])
    if (!offered.ok) {
      setWorking(false)
      setTrouble({ kind: "unreachable", detail: offered.error.at })
      return
    }
    const applied = await apply(offered.value.id)
    setWorking(false)
    if (!applied.ok) {
      drop(offered.value.id)
      setTrouble({ kind: "unreachable", detail: applied.error.at })
      return
    }
    setSaid(t(chosen.length === made.transactions.length ? "csvImport.done" : "csvImport.doneWithSkips", {
      imported: chosen.length,
      skipped: made.transactions.length - chosen.length,
      count: chosen.length,
    }))
    setPreview(undefined)
    setSelectedRows(new Set<number>())
  }

  return (
    <div class="flex h-full flex-col gap-3 overflow-y-auto p-3 text-sm">
      <p class="text-xs text-muted-foreground">{t("csvImport.lead")}</p>
      <Show when={!open()}><p class="text-xs text-amber-600">{t("receipts.noBook")}</p></Show>
      <div class="flex flex-wrap gap-2">
        <label class="inline-flex h-8 cursor-pointer items-center rounded-md border border-input px-3 text-xs font-medium hover:bg-accent">
          {t("csvImport.chooseCsv")}
          <input class="hidden" type="file" accept=".csv,text/csv" disabled={!open()} onChange={(event) => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ""
            void chooseCsv(file)
          }} />
        </label>
        <label class="inline-flex h-8 cursor-pointer items-center rounded-md border border-input px-3 text-xs font-medium hover:bg-accent">
          {t("csvImport.chooseRules")}
          <input class="hidden" type="file" accept=".rules,text/plain" disabled={!open()} onChange={(event) => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ""
            void chooseRules(file)
          }} />
        </label>
      </div>
      <Show when={csvPaths().length > 0}>
        <label class="flex flex-col gap-1 text-xs">
          {t("csvImport.csvFile")}
          <select class="h-8 rounded-md border border-input bg-background px-2" value={csvPath() ?? ""} onChange={(event) => {
            setSaid(undefined)
            selectCsv(event.currentTarget.value || undefined)
          }}>
            <option value="">{t("csvImport.chooseExisting")}</option>
            <For each={csvPaths()}>{(path) => <option value={path}>{path}</option>}</For>
          </select>
        </label>
      </Show>
      <Show when={csvPath()}>
        {(path) => <>
          <Show when={selectedRules()} fallback={
            <div class="flex flex-col gap-2 rounded-md border border-border p-2">
              <p class="text-xs">{t("csvImport.noRules", { csv: path() })}</p>
              <Button size="sm" variant="outline" onClick={() => void createRules()}>{t("csvImport.createRules")}</Button>
            </div>
          }>
            {(rules) => <>
              <label class="flex flex-col gap-1 text-xs">
                {t("csvImport.rulesFile")}
                <select class="h-8 rounded-md border border-input bg-background px-2" value={rules()} onChange={(event) => {
                  setRulesPath(event.currentTarget.value || undefined)
                  setPreview(undefined)
                  setSaid(undefined)
                }}>
                  <For each={rulesPaths()}>{(path) => <option value={path}>{path}</option>}</For>
                </select>
              </label>
              <div class="flex flex-wrap gap-2">
                <Button size="sm" disabled={working()} onClick={() => void test()}>{working() ? t("csvImport.testing") : t("csvImport.test")}</Button>
                <Button size="sm" variant="outline" onClick={() => {
                  dock.close()
                  moves.goTo(addressOfSourceFile(rules()))
                }}>{t("csvImport.editRules")}</Button>
              </div>
            </>}
          </Show>
        </>}
      </Show>
      <Show when={said()}>{(message) => <p role="status" class="text-sm text-green-700 dark:text-green-400">{message()}</p>}</Show>
      <Show when={trouble()}>{(cause) => <TroubleNote trouble={cause()} />}</Show>
      <Show when={preview()}>
        {(result) => <>
          <Show when={result().transactions.length === 0}>
            <p class="text-xs text-muted-foreground">{t("csvImport.empty")}</p>
          </Show>
          <Show when={result().transactions.length > 0}>
            <fieldset disabled={working()} class="m-0 flex min-w-0 flex-col gap-3 border-0 p-0">
              <p class="text-xs text-muted-foreground">{t("csvImport.uncheckedAreSkipped")}</p>
              <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span>{t("csvImport.selection", { selected: selectedCount(), total: result().transactions.length })}</span>
                <div class="flex gap-2">
                  <Button size="sm" variant="ghost" onClick={selectAllRows}>{t("csvImport.selectAll")}</Button>
                  <Button size="sm" variant="ghost" onClick={clearSelectedRows}>{t("csvImport.selectNone")}</Button>
                </div>
              </div>
              <Index each={result().transactions}>{(transaction, index) => (
                <CsvTransaction
                  date={transaction().transaction.tdate}
                  description={transaction().transaction.tdescription}
                  number={index + 1}
                  selected={selectedRows().has(index)}
                  text={transaction().text}
                  onChange={(text) => editTransactionText(index, text)}
                  onSelect={(checked) => selectRow(index, checked)}
                />
              )}</Index>
            </fieldset>
          </Show>
          <Show when={rulesAreUnsaved()}>
            <p class="text-xs text-amber-600">{t("csvImport.saveRulesFirst")}</p>
          </Show>
          <Button
            disabled={working() || rulesAreUnsaved() || (selectedCount() === 0 && result().checkpoint === (result().previousCheckpoint ?? ""))}
            onClick={() => void importSelected()}
          >
            <ImportIcon class="h-4 w-4" />
            {working()
              ? t("csvImport.importing")
              : selectedCount() === 0
                ? result().transactions.length === 0
                  ? t("csvImport.continue")
                  : t("csvImport.skip", { count: result().transactions.length })
                : t("csvImport.import", { count: selectedCount() })}
          </Button>
        </>}
      </Show>
    </div>
  )
}

function CsvTransaction(props: {
  date: string
  description: string
  number: number
  selected: boolean
  text: string
  onChange: (text: string) => void
  onSelect: (checked: boolean) => void
}): JSX.Element {
  const [expanded, setExpanded] = createSignal(false)
  return (
    <div class="flex items-start gap-2 rounded-md border border-border p-2">
      <input
        type="checkbox"
        class="mt-1"
        aria-label={t("csvImport.selectEntry", {
          number: props.number,
          date: props.date,
          description: props.description,
        })}
        checked={props.selected}
        onChange={(event) => props.onSelect(event.currentTarget.checked)}
      />
      <details class="min-w-0 flex-1" onToggle={(event) => setExpanded(event.currentTarget.open)}>
        <summary class="cursor-pointer text-xs">{props.date} · {props.description}</summary>
        <Show when={expanded()}>
          <CsvEntryEditor text={props.text} onChange={props.onChange} />
        </Show>
      </details>
    </div>
  )
}

function CsvEntryEditor(props: { text: string; onChange: (text: string) => void }): JSX.Element {
  const commodity = declaredCommodity
  const [surface, setSurface] = createSignal<Surface>(toForm(asText(props.text), commodity()))
  const text = (): string => writtenOf(surface(), commodity())
  const draft = (): Draft => {
    const shown = surface()
    return shown.shows === "form" ? shown.draft : emptyDraft(todayISO())
  }
  const update = (shown: Surface): void => {
    setSurface(shown)
    props.onChange(writtenOf(shown, commodity()))
  }

  return (
    <Show
      when={surface().shows === "form"}
      fallback={
        <EntryText
          text={text()}
          onText={(value) => update(asText(value))}
          onForm={() => update(toForm(surface(), commodity()))}
          keptAsText={!canBeForm(text(), commodity())}
        />
      }
    >
      <EntryForm
        draft={draft}
        onEdit={(edit) => update(applySurfaceEdit(surface(), edit))}
        hiddenEntryTags={[documents().tag]}
      >
        <Button variant="ghost" size="sm" class="self-start px-1" onClick={() => update(toText(surface(), commodity()))}>
          {t("compose.asText")}
        </Button>
      </EntryForm>
    </Show>
  )
}
