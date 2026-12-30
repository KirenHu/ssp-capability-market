import { readFile } from 'node:fs/promises';
import { Language, Parser } from '../../../../vendor/node_modules/web-tree-sitter/web-tree-sitter.js';
import { languageForPath } from "../languages.js";
import { measureScopes } from "./measure.js";
import { SCORING_RULES } from "./types.js";
let initialization;
const grammars = new Map();
export async function analyzeSource(path, source) {
    const language = languageForPath(path);
    if (language === undefined)
        return undefined;
    initialization ??= Promise.all([
        Parser.init(),
        readFile(new URL('./grammars/manifest.json', import.meta.url), 'utf8'),
    ]).then(([, manifest]) => JSON.parse(manifest));
    const manifest = await initialization;
    const grammar = manifest.languages[language];
    let loading = grammars.get(language);
    if (!loading) {
        loading = Language.load(new URL(`./grammars/${grammar.filename}`, import.meta.url));
        grammars.set(language, loading);
    }
    const parser = new Parser();
    try {
        parser.setLanguage(await loading);
        const tree = parser.parse(source);
        if (!tree)
            throw new Error(`Tree-sitter returned no tree for ${path}`);
        try {
            const identity = {
                path,
                language,
                engine: {
                    name: 'noema-tree-sitter',
                    rules: SCORING_RULES,
                    runtime_version: manifest.runtime_version,
                    grammar: { package_name: grammar.package_name, version: grammar.version },
                },
            };
            if (tree.rootNode.hasError)
                return { status: 'not_analyzed', reason: 'parse_error' };
            return { ...identity, status: 'ok', scopes: measureScopes(tree.rootNode, source, path, language) };
        }
        finally {
            tree.delete();
        }
    }
    finally {
        parser.delete();
    }
}
