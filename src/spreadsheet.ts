interface Config {
  [key: string]: unknown;
}

interface WorksheetConfig extends Config {
  columns?: Array<Config | null | undefined>;
}

type WorkbookEvent = (this: unknown, ...args: unknown[]) => unknown;

interface WorkbookConfig extends Config {
  worksheets: WorksheetConfig[];
  onevent: WorkbookEvent;
}

interface Workbook {
  readonly element: SpreadsheetGrid;
  readonly config: WorkbookConfig;
}

interface SpreadsheetGrid extends HTMLElement {
  spreadsheet?: Workbook | null;
  tabs?: unknown;
  quizSequence?: unknown;
  quizExercises?: unknown[];
  releaseWorksheet(): void;
  clearQuizFeedback(): void;
  persistence?: {
    disconnect(): void;
    onEvent(event: string, workbook: Workbook): void;
  };
}

interface SpreadsheetApi {
  mount(id: string, createOptions: () => Config): void;
}

interface SpreadsheetRuntime {
  (element: SpreadsheetGrid, config: WorkbookConfig): void | Promise<unknown>;
  destroy(element: SpreadsheetGrid): void;
  spreadsheet: Workbook[];
}

type SpreadsheetWindow = Window & {
  LiaSpreadsheet?: SpreadsheetApi;
  jspreadsheet?: SpreadsheetRuntime;
};

interface AuthoredSheet {
  readonly config: WorksheetConfig;
  readonly snapshot: WorksheetConfig;
  readonly columns?: Array<Config | null | undefined>;
}

interface AuthoredWorkbook {
  readonly sheets: AuthoredSheet[];
  readonly style: unknown;
}

interface SpreadsheetResetContext {
  readonly grid: SpreadsheetGrid;
  readonly authored: AuthoredWorkbook;
  readonly runtime: SpreadsheetRuntime;
  readonly explicitId?: string;
}

const GRID_SELECTOR = "lia-spreadsheet-grid";
const authoredWorkbooks = new WeakMap<SpreadsheetGrid, AuthoredWorkbook>();
const observedApis = new WeakSet<SpreadsheetApi>();

function cloneConfig<T>(value: T): T {
  if (Array.isArray(value)) return value.map(cloneConfig) as T;
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, cloneConfig(entry)]),
    ) as T;
  }
  return value;
}

function observeMount(): void {
  const api = (window as SpreadsheetWindow).LiaSpreadsheet;
  if (!api || observedApis.has(api)) return;
  observedApis.add(api);
  const mount = api.mount;

  api.mount = function (id, createOptions) {
    let authored: AuthoredWorkbook | undefined;
    mount.call(this, id, () => {
      const options = createOptions();
      const configured = options.worksheets ?? [{ minDimensions: [5, 5] }];
      if (
        !Array.isArray(configured) ||
        (options.sequence == null && !configured.some((sheet) => sheet?.answers !== undefined))
      ) {
        return options;
      }
      const worksheets = configured.slice();
      const map = worksheets.map.bind(worksheets);
      const style = cloneConfig(options.style);

      // SpreadSheet maps prepareCellExercise over this array before it reads
      // IndexedDB. Capture those prepared sheets before either runtime edits them.
      worksheets.map = (prepare, receiver) => {
        const prepared = map(prepare, receiver);
        authored = {
          style,
          sheets: (prepared as WorksheetConfig[]).map((config) => ({
            config,
            snapshot: cloneConfig(config),
            columns: config.columns?.slice(),
          })),
        };
        return prepared;
      };

      return { ...options, worksheets };
    });

    const grid = document.getElementById(id);
    if (authored && grid?.matches(GRID_SELECTOR)) {
      authoredWorkbooks.set(grid as SpreadsheetGrid, authored);
    }
  };
}

export function installSpreadsheetInterop(): void {
  observeMount();
  window.addEventListener("lia-spreadsheet-ready", observeMount);
}

function gridForQuiz(quiz: HTMLElement, explicitId?: string): SpreadsheetGrid | undefined {
  if (!quiz.classList.contains("lia-quiz-generic")) return undefined;

  if (explicitId !== undefined) {
    const scope = quiz.closest("main.lia-slide__content");
    const matches = Array.from(scope?.querySelectorAll<SpreadsheetGrid>(GRID_SELECTOR) ?? [])
      .filter((grid) => grid.id === explicitId);
    if (matches.length === 1) return matches[0];
    throw new Error("Die Arbeitsmappe für dieses Spreadsheet-Quiz ist auf der Folie nicht eindeutig verfügbar.");
  }

  const answers = quiz.querySelector(".lia-quiz__answers");
  const labelId = answers?.getAttribute("aria-labelledby");
  const label = labelId ? quiz.ownerDocument.getElementById(labelId) : null;
  // SpreadSheet's quiz macro emits the workbook followed by the empty
  // paragraph that labels LiaScript's Generic quiz.
  if (!label || label.textContent?.trim() || label.nextElementSibling !== quiz.parentElement) {
    return undefined;
  }
  const mount = label.previousElementSibling;
  const grid = mount?.querySelector<SpreadsheetGrid>(`:scope > ${GRID_SELECTOR}`);
  if (grid && mount?.id === `${grid.id}_mount` && (grid.quizSequence || grid.quizExercises?.length)) {
    return grid;
  }
  return undefined;
}

export function captureSpreadsheetContext(
  quiz: HTMLElement,
  button: HTMLInputElement,
): SpreadsheetResetContext | undefined {
  const root = button.getRootNode();
  const id = root instanceof ShadowRoot ? (root.host as HTMLElement).dataset.liaResetterSpreadsheet : undefined;
  const explicitId = id === undefined ? undefined : `spreadsheet_${id}`;
  const grid = gridForQuiz(quiz, explicitId);
  if (!grid) return undefined;

  const authored = authoredWorkbooks.get(grid);
  const runtime = (window as SpreadsheetWindow).jspreadsheet;
  if (
    !authored || !grid.spreadsheet || typeof runtime !== "function" ||
    typeof runtime.destroy !== "function" || !runtime.spreadsheet.includes(grid.spreadsheet)
  ) {
    throw new Error("Die Arbeitsmappe für dieses Spreadsheet-Quiz ist noch nicht zum Zurücksetzen bereit.");
  }
  return { grid, authored, runtime, explicitId };
}

function restoreProperties(target: Config, snapshot: Config): void {
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, cloneConfig(snapshot));
}

function resetWorksheet({ config, snapshot, columns }: AuthoredSheet): WorksheetConfig {
  const exercise = config.liaCellExercise;
  restoreProperties(config, snapshot);
  // Keep the template's grading and persistence identities attached to the
  // original worksheet and column definitions.
  if (exercise) config.liaCellExercise = exercise;
  const originalColumns = snapshot.columns;
  if (columns && originalColumns) {
    config.columns = columns.map((column, index) => {
      const original = originalColumns[index];
      if (column && original) restoreProperties(column, original);
      return column;
    });
  }
  return config;
}

function rebuildWorkbook(
  grid: SpreadsheetGrid,
  runtime: SpreadsheetRuntime,
  config: WorkbookConfig,
): Promise<Workbook> {
  const onEvent = config.onevent;
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      reject(new Error("Die Arbeitsmappe des Spreadsheet-Quiz wurde nicht rechtzeitig geladen."));
    }, 5_000);
    const fail = (error: unknown) => {
      window.clearTimeout(timeout);
      reject(error);
    };

    try {
      Promise.resolve(runtime(grid, {
        ...config,
        onevent(...args) {
          const result = onEvent.apply(this, args);
          const workbook = grid.spreadsheet;
          if (args[0] === "onload" && workbook && args[1] === workbook) {
            workbook.config.onevent = onEvent;
            window.clearTimeout(timeout);
            resolve(workbook);
          }
          return result;
        },
      })).catch(fail);
    } catch (error) {
      fail(error);
    }
  });
}

export async function resetSpreadsheetContext(
  { grid, authored, runtime, explicitId }: SpreadsheetResetContext,
  quiz: HTMLElement,
): Promise<void> {
  const workbook = grid.spreadsheet;
  if (!workbook || gridForQuiz(quiz, explicitId) !== grid) {
    throw new Error("Die Arbeitsmappe des Spreadsheet-Quiz wurde nach dem Reset nicht wiedergefunden.");
  }

  const config = workbook.config;
  grid.releaseWorksheet();
  grid.clearQuizFeedback();
  grid.persistence?.disconnect();
  runtime.destroy(grid);
  // jSuites reuses an existing tabs controller even after its DOM was removed.
  delete grid.tabs;

  const replacement = await rebuildWorkbook(grid, runtime, {
    ...config,
    ...(authored.style === undefined ? {} : { style: cloneConfig(authored.style) }),
    worksheets: authored.sheets.map(resetWorksheet),
  });

  if (replacement === workbook || replacement.element !== grid) {
    throw new Error("Die Arbeitsmappe des Spreadsheet-Quiz konnte nicht neu aufgebaut werden.");
  }
  grid.persistence?.onEvent("onafterchanges", replacement);
}
