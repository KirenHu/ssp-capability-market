const origEmit = process.emitWarning.bind(process);
process.emitWarning = (warning, ...args) => {
  const msg = typeof warning === 'string' ? warning : warning?.message || '';
  if (msg.includes('SQLite is an experimental feature')) return;
  return origEmit(warning, ...args);
};
