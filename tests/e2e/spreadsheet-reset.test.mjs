import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { chromium } from "playwright";

const LIASCRIPT_URL =
  process.env.LIASCRIPT_STABLE_URL ?? "https://liascript.github.io/course/";
const BASE = "https://lia-resetter.invalid";
const COURSE_URL = `${BASE}/spreadsheet-reset-e2e.md`;
const BUNDLE_URL = `${BASE}/dist/index.js`;
const NAMED_GRID = "#spreadsheet_double";

const EXERCISES = `
# Spreadsheet Reset E2E

\`\`\`json @spreadsheet.quiz
{"sequence":[2,4],"worksheets":[{"data":[["Start"]],"minDimensions":[4,3]}]}
\`\`\`

@resetter

\`\`\`json @spreadsheet.quiz.table(double)
{"worksheets":[{"data":[[2]],"answers":{"B1":4},"readOnly":["A1"]}]}
\`\`\`

Enter double the given number.

<!-- data-show-partial-solution data-solution-button="2" -->
[[!]]
@spreadsheet.quiz.check(double)
***

The answer is 4.

***

@resetter.spreadsheet(double)
`;

async function cellValue(grid, address) {
  return grid.evaluate(
    (element, cell) => element.spreadsheet.worksheets[0].getValue(cell),
    address,
  );
}

async function setCell(grid, address, value) {
  await grid.evaluate(
    (element, entry) => element.spreadsheet.worksheets[0].setValue(...entry),
    [address, value],
  );
}

async function waitForSavedValue(page, expected) {
  await page.waitForFunction(async (value) => {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open("lia-spreadsheet");
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      const key = JSON.stringify([location.pathname + location.search, "spreadsheet_double"]);
      const saved = await new Promise((resolve, reject) => {
        const request = db.transaction("workbooks").objectStore("workbooks").get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      return String(saved?.sheets?.[0]?.data[0][1]) === value;
    } finally {
      db.close();
    }
  }, expected);
}

async function resetQuiz(button) {
  await button.click();
  await button.page().waitForFunction(
    (hostIndex) => {
      const host = document.querySelectorAll("lia-resetter-host")[hostIndex];
      return Boolean(host?.shadowRoot?.querySelector("input[data-state]"));
    },
    await button.evaluate((element) =>
      Array.from(document.querySelectorAll("lia-resetter-host")).indexOf(
        element.getRootNode().host,
      ),
    ),
    { timeout: 10_000 },
  );
  assert.equal(await button.getAttribute("data-state"), "success", await button.getAttribute("title"));
}

test("restores only the selected Spreadsheet quiz, including locally saved cells", { timeout: 120_000 }, async () => {
  const [readme, bundle] = await Promise.all([
    readFile(new URL("../../README.md", import.meta.url), "utf8"),
    readFile(new URL("../../dist/index.js", import.meta.url), "utf8"),
  ]);
  const header = readme.slice(0, readme.indexOf("\n-->") + 4)
    .split("\n")
    .filter((line) => !line.startsWith("import:") || line.includes("LiaTemplates/SpreadSheet"))
    .join("\n")
    .replace("script: ./dist/index.js", `script: ${BUNDLE_URL}`);
  const browser = await chromium.launch({ channel: "chrome", headless: true });

  try {
    const context = await browser.newContext({ serviceWorkers: "block" });
    for (const [url, type, body] of [
      [COURSE_URL, "text/plain", header + "\n" + EXERCISES],
      [BUNDLE_URL, "application/javascript", bundle],
    ]) {
      await context.route(url, (route) => route.fulfill({
        contentType: `${type}; charset=utf-8`,
        headers: { "access-control-allow-origin": "*" },
        body,
      }));
    }

    const page = await context.newPage();
    const grids = page.locator("lia-spreadsheet-grid");
    const sequence = grids.first();
    const named = page.locator(NAMED_GRID);
    const quizzes = page.locator(".lia-quiz-generic");
    const buttons = page.locator("lia-resetter-host input.lia-resetter__button");
    const waitForGrids = () => page.waitForFunction(() =>
      document.querySelectorAll("lia-spreadsheet-grid .jss_worksheet").length === 2,
    );

    await page.goto(`${LIASCRIPT_URL}?${COURSE_URL}#1`, { waitUntil: "domcontentloaded" });
    await waitForGrids();

    await setCell(named, "B1", 3);
    await quizzes.nth(1).locator(".lia-quiz__check").click();
    await named.locator('[data-lia-quiz-result="incorrect"]').waitFor();
    await waitForSavedValue(page, "3");

    // Reload with persisted learner data before attempting any reset.
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForGrids();
    assert.equal(String(await cellValue(named, "B1")), "3");

    await setCell(sequence, "B1", 2);
    await setCell(sequence, "C1", 4);
    await sequence.evaluate((element) => element.spreadsheet.worksheets[0].insertRow());
    await quizzes.first().locator(".lia-quiz__check").click();
    await quizzes.first().and(page.locator(".solved")).waitFor();

    await resetQuiz(buttons.first());
    assert.equal(await cellValue(sequence, "A1"), "Start");
    assert.equal(await cellValue(sequence, "B1"), "");
    assert.equal(await sequence.evaluate((element) => element.spreadsheet.worksheets[0].getData().length), 3);
    assert.equal(String(await cellValue(named, "B1")), "3");

    // The identical correct answer must be accepted after the reset.
    await setCell(sequence, "B1", 2);
    await setCell(sequence, "C1", 4);
    await quizzes.first().locator(".lia-quiz__check").click();
    await quizzes.first().and(page.locator(".solved")).waitFor();

    await quizzes.nth(1).locator(".lia-quiz__check").click();
    await named.locator('[data-lia-quiz-result="incorrect"]').waitFor();
    await resetQuiz(buttons.nth(1));
    assert.equal(await named.locator("[data-lia-quiz-result]").count(), 0);
    assert.equal(String(await cellValue(named, "A1")), "2");
    assert.equal(await cellValue(named, "B1"), "");
    assert.equal(await named.locator('td[data-x="0"][data-y="0"].readonly').count(), 1);
    assert.ok(await quizzes.first().and(page.locator(".solved")).isVisible());
    assert.equal(String(await cellValue(sequence, "C1")), "4");
    await waitForSavedValue(page, "");

    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForGrids();
    assert.equal(await cellValue(named, "B1"), "");
    await setCell(named, "B1", "=A1*2");
    await quizzes.nth(1).locator(".lia-quiz__check").click();
    await quizzes.nth(1).and(page.locator(".solved")).waitFor();
  } finally {
    await browser.close();
  }
});
