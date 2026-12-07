import { expect, test, type Page } from "@playwright/test"

import type { Choai } from "~/core/api/install"

declare global {
  interface Window {
    choai: Choai
  }
}

const openTheDemo = async (page: Page): Promise<void> => {
  await page.goto("/")
  await page.getByRole("button", { name: "Try the demo" }).click()
  await expect.poll(async () => {
    const open = await page.evaluate(() => window.choai.journal.summary({}))
    return open.ok ? open.value.transactions : 0
  }).toBe(9)
}

test("native hledger import proposes transactions and .latest together", async ({ page }) => {
  await openTheDemo(page)
  const before = await page.evaluate(() => window.choai.journal.text({}))
  const result = await page.evaluate(async () => {
    const served = (path: string): Promise<unknown> => import(/* @vite-ignore */ `/src/core/${path}.ts`)
    const importer = (await served("statement/hledger-import")) as typeof import("~/core/statement/hledger-import")
    const proposals = (await served("journal/proposals")) as typeof import("~/core/journal/proposals")
    const csvPath = "imports/csv/statement.csv"
    const rulesPath = "imports/rules/statement.csv.rules"
    const files = {
      [csvPath]: "date,description,amount\n2026-04-04,Coffee,-4.50\n",
      [rulesPath]: [
        "fields date, description, amount",
        "date-format %Y-%m-%d",
        "skip 1",
        "account1 assets:bank:checking",
        "account2 expenses:food",
        "",
      ].join("\n"),
    }
    const kept = await importer.keepImportFiles(files)
    if (!kept.ok) return { at: "store-input" as const, error: kept.error }
    const first = await importer.readCsvWithRules(csvPath, rulesPath)
    if (!first.ok) return { at: "first-import" as const, error: first.error }
    const textBeforeAccepting = await window.choai.journal.text({})
    const latestWasNotPersisted = first.value.previousCheckpoint === undefined &&
      textBeforeAccepting.ok && !textBeforeAccepting.value.text.includes("Coffee")
    const made = await proposals.propose([{
      is: "hledger-import",
      csvPath,
      rulesPath,
      checkpointPath: first.value.checkpointPath,
      checkpointText: first.value.checkpoint,
      transactionCount: first.value.transactions.length,
      text: first.value.transactions.map(({ text }) => text).join(""),
      confidence: 1,
    }])
    if (!made.ok) return { at: "propose" as const, error: made.error }
    const accepted = await proposals.apply(made.value.id)
    if (!accepted.ok) return { at: "accept" as const, error: accepted.error }
    const savedCheckpoint = accepted.value.source.files[first.value.checkpointPath]
    const second = await importer.readCsvWithRules(csvPath, rulesPath)
    return {
      offered: proposals.textOf(made.value.items[0]!, undefined),
      count: accepted.value.summary.transactions,
      latestWasNotPersisted,
      savedCheckpoint,
      secondCount: second.ok ? second.value.transactions.length : -1,
      secondError: second.ok ? undefined : second.error,
    }
  })

  expect(result).toMatchObject({
    offered: expect.stringContaining("Coffee"),
    count: 10,
    latestWasNotPersisted: true,
    savedCheckpoint: "2026-04-04\n",
    secondCount: 0,
  })
  expect(await page.evaluate(() => window.choai.journal.text({}))).not.toEqual(before)
})

test("CSV preview lets each generated entry be selected independently", async ({ page }) => {
  await openTheDemo(page)
  const csvPath = "imports/csv/statement.csv"
  const rulesPath = "imports/rules/statement.csv.rules"
  const saved = await page.evaluate(async ({ csvPath, rulesPath }) => {
    const served = (path: string): Promise<unknown> => import(/* @vite-ignore */ `/src/core/${path}.ts`)
    const importer = (await served("statement/hledger-import")) as typeof import("~/core/statement/hledger-import")
    return importer.keepImportFiles({
      [csvPath]: "date,description,amount\n2026-04-04,Coffee,-4.50\n2026-04-05,Books,-12.00\n",
      [rulesPath]: [
        "fields date, description, amount",
        "date-format %Y-%m-%d",
        "skip 1",
        "account1 assets:bank:checking",
        "account2 expenses:food",
        "",
      ].join("\n"),
    })
  }, { csvPath, rulesPath })
  expect(saved.ok).toBe(true)
  const beforeProposal = await page.evaluate(() => window.choai.journal.text({}))

  await page.getByRole("button", { name: "Import CSV" }).click()
  await page.getByLabel("CSV file").selectOption(csvPath)
  await page.getByLabel("Rules file").selectOption(rulesPath)
  await page.getByRole("button", { name: "Preview entries" }).click()
  await expect(page.getByText("2026-04-04 · Coffee")).toBeVisible()
  await expect(page.getByText("2026-04-05 · Books")).toBeVisible()

  const firstSummary = page.getByText("2026-04-04 · Coffee")
  await firstSummary.click()
  const firstPayee = page.getByLabel("Payee")
  await expect(firstPayee).toBeVisible()
  expect(await firstPayee.getAttribute("list")).not.toBeNull()
  await expect.poll(() => firstPayee.evaluate((input) => {
    const list = input.getAttribute("list")
    return list === null ? 0 : document.getElementById(list)?.querySelectorAll("option").length ?? 0
  })).toBeGreaterThan(0)
  await firstPayee.fill("Edited coffee")
  await firstSummary.click()

  const secondSummary = page.getByText("2026-04-05 · Books")
  await secondSummary.click()
  const secondPayee = page.getByLabel("Payee")
  await expect(secondPayee).toHaveValue("Books")
  await secondSummary.click()
  await firstSummary.click()
  await expect(page.getByLabel("Payee")).toHaveValue("Edited coffee")
  await firstSummary.click()

  const booksEntry = page.getByRole("checkbox", { name: "Import entry 2: 2026-04-05 · Books" })
  await expect(booksEntry).toBeChecked()
  await booksEntry.uncheck()
  await expect(page.getByText("1 of 2 selected")).toBeVisible()

  await expect(await page.evaluate(() => window.choai.journal.text({}))).toEqual(beforeProposal)
  await page.getByRole("button", { name: "Import 1 entries" }).click()
  await expect(page.getByRole("status")).toHaveText("1 added; 1 skipped.")
  await expect.poll(async () => {
    const summary = await page.evaluate(() => window.choai.journal.summary({}))
    return summary.ok ? summary.value.transactions : 0
  }).toBe(10)
  const importedText = await page.evaluate(() => window.choai.journal.text({}))
  expect(importedText).toContain("Edited coffee")
  expect(importedText).not.toContain("2026-04-05 Books")

  const checkpointed = await page.evaluate(async ({ csvPath, rulesPath }) => {
    const served = (path: string): Promise<unknown> => import(/* @vite-ignore */ `/src/core/${path}.ts`)
    const importer = (await served("statement/hledger-import")) as typeof import("~/core/statement/hledger-import")
    return importer.readCsvWithRules(csvPath, rulesPath)
  }, { csvPath, rulesPath })
  expect(checkpointed.ok && checkpointed.value.transactions).toHaveLength(0)
})
