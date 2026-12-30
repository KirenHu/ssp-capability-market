/** Silence Node 22 built-in node:sqlite ExperimentalWarning so CLI/MCP streams stay spotless. */
const origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...rest) => {
  const msg = typeof warning === 'string' ? warning : warning?.message || '';
  if (/SQLite is an experimental feature/i.test(msg)) return;
  return origEmitWarning(warning, ...rest);
};
