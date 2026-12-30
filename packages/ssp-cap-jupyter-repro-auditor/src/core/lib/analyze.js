/**
 * Notebook analysis for reproducibility capture.
 *
 * Reads `.ipynb` JSON only — nothing is executed. The analysis records what the
 * saved file says about its own reproducibility: kernel and language version,
 * cell execution order, imports, runtime installs, seeds, absolute paths, and
 * whether outputs were saved. Every finding is a statement about the file, not
 * about whether the analysis is correct.
 *
 * @module jupyter-repro-auditor/analyze
 */
/** TypeError for malformed input. */
export class NotebookError extends Error {
    /** Stable code. */
    code;
    constructor(code, message) {
        super(message);
        this.name = 'NotebookError';
        this.code = code;
    }
}
/** Join a notebook source value (string or string[]). */
function sourceOf(value) {
    if (typeof value === 'string')
        return value;
    if (Array.isArray(value))
        return value.map(part => String(part)).join('');
    return '';
}
/** Parse an .ipynb JSON string. */
export function parseNotebook(text) {
    let parsed;
    try {
        // Jupyter and some editors write a UTF-8 BOM; JSON.parse rejects it even
        // though the notebook itself is valid JSON.
        parsed = JSON.parse(text.replace(/^\uFEFF/u, ''));
    }
    catch (error) {
        throw new NotebookError('INVALID_JSON', `notebook is not valid JSON: ${error.message}`);
    }
    const record = parsed;
    if (typeof record !== 'object' || record === null) {
        throw new NotebookError('NOT_NOTEBOOK', 'the JSON has no cells array; this is not a Jupyter notebook');
    }
    // nbformat 4 stores cells at the top level; nbformat 3 nests them under
    // worksheets[].cells and code cells use `input`/`prompt_number`.
    let rawCells;
    if (Array.isArray(record.cells))
        rawCells = record.cells;
    else if (Array.isArray(record.worksheets)) {
        rawCells = [];
        for (const worksheet of record.worksheets) {
            const worksheetRecord = worksheet;
            if (typeof worksheetRecord !== 'object' || worksheetRecord === null || !Array.isArray(worksheetRecord.cells)) {
                throw new NotebookError('NOT_NOTEBOOK', 'every notebook worksheet must carry a cells array');
            }
            rawCells.push(...worksheetRecord.cells);
        }
    }
    if (rawCells === undefined) {
        throw new NotebookError('NOT_NOTEBOOK', 'the JSON has no cells array; this is not a Jupyter notebook');
    }
    const cells = rawCells.map(value => {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
            throw new NotebookError('NOT_NOTEBOOK', 'every notebook cell must be a JSON object');
        }
        const cell = value;
        const executionCount = typeof cell['execution_count'] === 'number' ? cell['execution_count'] : typeof cell['prompt_number'] === 'number' ? cell['prompt_number'] : undefined;
        return {
            cellType: typeof cell['cell_type'] === 'string' ? cell['cell_type'] : 'code',
            source: sourceOf(cell['source'] ?? cell['input']),
            ...(executionCount === undefined ? {} : { executionCount }),
            outputs: Array.isArray(cell['outputs']) ? cell['outputs'].length : 0,
        };
    });
    const rawMetadata = record.metadata;
    const metadata = typeof rawMetadata === 'object' && rawMetadata !== null && !Array.isArray(rawMetadata) ? rawMetadata : {};
    return {
        ...(typeof record.nbformat === 'number' ? { nbformat: record.nbformat } : {}),
        cells,
        metadata,
    };
}
/** Extract imports from one cell. */
function importsOf(source, cell) {
    const found = [];
    for (const match of source.matchAll(/^\s*import\s+(.+)$/gmu)) {
        for (const part of match[1].split(',')) {
            const module = /^\s*([A-Za-z_][\w.]*)/u.exec(part)?.[1];
            if (module !== undefined)
                found.push({ module, cell });
        }
    }
    for (const match of source.matchAll(/^\s*from\s+([A-Za-z_][\w.]*)/gmu))
        found.push({ module: match[1], cell });
    for (const match of source.matchAll(/(?:^|;)\s*(?:library|require)\(\s*["']?([A-Za-z][\w.]*)/gmu))
        found.push({ module: match[1], cell });
    return found;
}
/** Extract runtime installs. */
function installsOf(source, cell) {
    const found = [];
    for (const match of source.matchAll(/^\s*[!%]\s*(?:pip|conda|mamba)\s+install\s+(.+)$/gmu))
        found.push({ command: match[0].trim(), cell });
    for (const match of source.matchAll(/^\s*install\.packages\(\s*["']([^"']+)["']/gmu))
        found.push({ command: `install.packages(${match[1]})`, cell });
    return found;
}
/** Extract seeds. */
function seedsOf(source, cell) {
    const found = [];
    const patterns = [
        { pattern: 'np.random.seed', regex: /np\.random\.seed\(\s*(\d+)/gu },
        { pattern: 'random.seed', regex: /(?<![\w.])random\.seed\(\s*(\d+)/gu },
        { pattern: 'set.seed', regex: /\bset\.seed\(\s*(\d+)/gu },
        { pattern: 'torch.manual_seed', regex: /torch\.manual_seed\(\s*(\d+)/gu },
        { pattern: 'tf.random.set_seed', regex: /tf\.random\.set_seed\(\s*(\d+)/gu },
        { pattern: 'np.random.default_rng', regex: /default_rng\(\s*(?:seed\s*=\s*)?(\d+)/gu },
        { pattern: 'random_state', regex: /random_state\s*=\s*(\d+)/gu },
    ];
    for (const { pattern, regex } of patterns) {
        for (const match of source.matchAll(regex))
            found.push({ pattern, value: Number(match[1]), cell });
    }
    return found;
}
/** Extract absolute paths. */
function pathsOf(source, cell) {
    const found = [];
    for (const match of source.matchAll(/(?:["'])(\/(?:home|Users|mnt|data)\/[^"'\s]+|[A-Za-z]:[\\/][^"'\s]+)/gu))
        found.push({ path: match[1], cell });
    return found;
}
/**
 * Analyze a notebook.
 * @param notebook - the parsed notebook.
 * @returns counts, findings and issues.
 */
export function analyzeNotebook(notebook) {
    const numbered = notebook.cells.map((cell, index) => ({ cell, number: index + 1 }));
    const codeCells = numbered.filter(entry => entry.cell.cellType === 'code');
    const markdownCells = numbered.filter(entry => entry.cell.cellType === 'markdown');
    const executionOrder = codeCells.map(entry => entry.cell.executionCount).filter((count) => count !== undefined);
    let outOfOrder = false;
    for (let index = 1; index < executionOrder.length; index += 1) {
        if (executionOrder[index] <= executionOrder[index - 1])
            outOfOrder = true;
    }
    // `cell` in findings is the 1-based notebook cell index, which is what a
    // reader can locate in the UI.
    const imports = codeCells.flatMap(entry => importsOf(entry.cell.source, entry.number));
    const installs = codeCells.flatMap(entry => installsOf(entry.cell.source, entry.number));
    const seeds = codeCells.flatMap(entry => seedsOf(entry.cell.source, entry.number));
    const paths = codeCells.flatMap(entry => pathsOf(entry.cell.source, entry.number));
    const kernelSpec = notebook.metadata['kernelspec'];
    const languageInfo = notebook.metadata['language_info'];
    const kernel = {
        ...(typeof kernelSpec?.name === 'string' ? { name: kernelSpec.name } : {}),
        ...(typeof kernelSpec?.display_name === 'string' ? { displayName: kernelSpec.display_name } : {}),
        ...(typeof languageInfo?.name === 'string' ? { language: languageInfo.name } : typeof kernelSpec?.language === 'string' ? { language: kernelSpec.language } : {}),
        ...(typeof languageInfo?.version === 'string' ? { version: languageInfo.version } : {}),
    };
    const issues = [];
    if (Object.keys(kernel).length === 0)
        issues.push({ code: 'no_kernel', severity: 'warning', detail: 'the notebook metadata has no kernel or language information', suggestion: 'save with a kernelspec that names the environment' });
    if (outOfOrder)
        issues.push({ code: 'out_of_order', severity: 'warning', detail: `execution counts are not increasing: ${executionOrder.join(', ')}`, suggestion: 'restart the kernel and run all cells before saving a reproducibility copy' });
    const unexecuted = codeCells.length - executionOrder.length;
    if (unexecuted > 0)
        issues.push({ code: 'unexecuted_cells', severity: 'warning', detail: `${unexecuted} code cell(s) have no execution count`, suggestion: 'run every cell, or remove never-run experiments' });
    if (codeCells.length > 0 && codeCells.every(entry => entry.cell.outputs === 0)) {
        issues.push({ code: 'outputs_missing', severity: 'info', detail: 'no code cell carries saved output', suggestion: 'save with outputs when the notebook is the figure/table record' });
    }
    if (installs.length > 0)
        issues.push({ code: 'runtime_install', severity: 'warning', detail: `${installs.length} cell(s) install packages at runtime`, suggestion: 'pin dependencies in requirements.txt/environment.yml and keep installs out of the analysis notebook' });
    if (codeCells.length > 0 && seeds.length === 0)
        issues.push({ code: 'no_seed', severity: 'warning', detail: 'no random seed literal was found', suggestion: 'set and record a seed for every stochastic step' });
    if (paths.length > 0)
        issues.push({ code: 'absolute_paths', severity: 'warning', detail: `${paths.length} absolute path literal(s) found`, suggestion: 'use paths relative to the project root' });
    if (imports.length === 0 && codeCells.length > 0)
        issues.push({ code: 'no_imports', severity: 'info', detail: 'no import statement was found in code cells', suggestion: 'confirm the notebook is self-describing' });
    return {
        ...(notebook.nbformat === undefined ? {} : { nbformat: notebook.nbformat }),
        ...(Object.keys(kernel).length === 0 ? {} : { kernel }),
        cells: notebook.cells.length,
        codeCells: codeCells.length,
        markdownCells: markdownCells.length,
        executedCells: executionOrder.length,
        executionOrder,
        outOfOrder,
        imports,
        installs,
        seeds,
        paths,
        outputsCleared: codeCells.length > 0 && codeCells.every(entry => entry.cell.outputs === 0),
        issues,
    };
}
//# sourceMappingURL=analyze.js.map