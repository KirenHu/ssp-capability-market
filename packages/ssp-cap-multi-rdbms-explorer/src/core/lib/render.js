/**
 * Model-facing text renderers for the database tools. The canonical tool
 * value stays structured (and is what the Web UI receives); these functions
 * turn it into compact Markdown that the model can reason over.
 * @module ssp-multi-rdbms-explorer/render
 */

import { formatBytes, formatCount } from './stats.js';

/** @param {string} text */
export function textBlock(text) {
  return [{ type: 'text', text }];
}

/**
 * Render a compact Markdown table.
 * @param {string[]} headers - column headers.
 * @param {unknown[][]} rows - cell values.
 * @param {number} [maxWidth] - per-cell character cap.
 * @returns {string} Markdown table.
 */
export function table(headers, rows, maxWidth = 64) {
  const head = `| ${headers.map((header) => escapeCell(header, 200)).join(' | ')} |`;
  const divider = `| ${headers.map(() => '---').join(' | ')} |`;
  const body = rows.map((row) => `| ${row.map((cell) => escapeCell(cell, maxWidth)).join(' | ')} |`);
  return [head, divider, ...body].join('\n');
}

/**
 * Escape one Markdown table cell.
 * @param {unknown} value - raw cell.
 * @param {number} maxWidth - character cap.
 * @returns {string} safe cell.
 */
export function escapeCell(value, maxWidth = 64) {
  let textValue;
  if (value === null || value === undefined) textValue = '—';
  else if (typeof value === 'object') {
    try {
      textValue = JSON.stringify(value);
    } catch {
      textValue = String(value);
    }
  } else textValue = String(value);
  textValue = textValue.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
  if (textValue.length > maxWidth) textValue = `${textValue.slice(0, maxWidth - 1)}…`;
  return textValue;
}

/** @param {object} value - db_overview result. */
export function renderOverview(value) {
  const lines = [];
  const connection = value.connection;
  lines.push(`# Database overview — ${connectionLabel(connection)}`);
  lines.push('');
  if (value.truncated) lines.push('> Table list truncated by the tool limit.');
  lines.push(
    table(
      ['Schema', 'Table', 'Type', 'Rows', 'Size', 'Cols'],
      value.tables.map((entry) => [
        entry.schema,
        entry.name,
        entry.type,
        entry.rowCount === null ? (entry.estimatedRows === null ? '?' : `~${formatCount(entry.estimatedRows)}`) : `${formatCount(entry.rowCount)}${entry.rowCountExact ? '' : '~'}`,
        entry.sizeBytes === null ? 'n/a' : formatBytes(entry.sizeBytes),
        entry.columnCount ?? '?',
      ]),
    ),
  );
  lines.push('');
  lines.push(
    `Totals: ${formatCount(value.totals.tables)} tables, ${formatCount(value.totals.views)} views, ` +
      `${formatCount(value.totals.rowCount)} rows, ${formatBytes(value.totals.sizeBytes)}.`,
  );
  appendNotes(lines, value.notes);
  appendWarnings(lines, value.warnings);
  return textBlock(lines.join('\n'));
}

/** @param {object} value - db_schema result. */
export function renderSchema(value) {
  const lines = [`# Schema — ${connectionLabel(value.connection)}`];
  if (value.truncated) lines.push('', '> Table list truncated by the tool limit.');
  for (const entry of value.tables) {
    lines.push('', `## ${entry.schema}.${entry.name}`);
    lines.push(
      table(
        ['Column', 'Type', 'Null', 'Default', 'Key', 'Comment'],
        entry.columns.map((column) => [
          column.name,
          column.type,
          column.nullable ? 'yes' : 'no',
          column.default ?? '',
          column.primaryKey ? 'PK' : column.unique ? 'UQ' : column.foreignKey ? 'FK' : '',
          column.comment ?? '',
        ]),
      ),
    );
    if (entry.primaryKey?.length) lines.push('', `Primary key: ${entry.primaryKey.join(', ')}`);
    if (entry.indexes?.length) {
      lines.push('', 'Indexes:');
      for (const index of entry.indexes) {
        lines.push(`- ${index.name}${index.primary ? ' (primary)' : index.unique ? ' (unique)' : ''} [${index.columns.join(', ')}]`);
      }
    }
    if (entry.foreignKeys?.length) {
      lines.push('', 'Foreign keys:');
      for (const fk of entry.foreignKeys) {
        lines.push(`- ${fk.columns.join(', ')} → ${fk.refSchema}.${fk.refTable}(${fk.refColumns.join(', ')})${fk.onDelete ? ` on delete ${fk.onDelete}` : ''}`);
      }
    }
  }
  appendWarnings(lines, value.warnings);
  return textBlock(lines.join('\n'));
}

/** @param {object} value - db_profile result. */
export function renderProfile(value) {
  const lines = [`# Data profile — ${connectionLabel(value.connection)}`];
  if (value.truncated) lines.push('', '> Table list truncated by the tool limit.');
  for (const entry of value.tables) {
    lines.push('');
    lines.push(
      `## ${entry.schema}.${entry.name} — ${formatCount(entry.rowCount)} rows, ${entry.sizeBytes === null ? 'size n/a' : formatBytes(entry.sizeBytes)}` +
        `${entry.sampled ? ` (sampled ${formatCount(entry.scannedRows)} rows: ${entry.sampleReason})` : ` (scanned all ${formatCount(entry.scannedRows)} rows)`}`,
    );
    lines.push(
      table(
        ['Column', 'Type', 'Nulls', 'Distinct', 'Min', 'Max', 'Mean ± SD', 'Top values'],
        entry.columns.map((column) => [
          `${column.name}${column.primaryKey ? ' PK' : column.foreignKey ? ' FK' : ''}`,
          column.type,
          `${formatCount(column.nullCount)} (${percent(column.nullRatio)})`,
          `${formatCount(column.distinct)} (${percent(column.distinctRatio)})`,
          column.min,
          column.max,
          column.mean === undefined ? '' : `${roundCell(column.mean)} ± ${roundCell(column.stdDev)}`,
          (column.topValues ?? [])
            .slice(0, 3)
            .map((item) => `${shortValue(item.value)}×${formatCount(item.count)}`)
            .join(', '),
        ]),
        56,
      ),
    );
    const numericColumns = entry.columns.filter((column) => column.mean !== undefined);
    if (numericColumns.length) {
      lines.push('');
      lines.push('Numeric quantiles:');
      for (const column of numericColumns) {
        lines.push(
          `- **${column.name}**: p25=${roundCell(column.p25)} p50=${roundCell(column.p50)} p75=${roundCell(column.p75)} p90=${roundCell(column.p90)}` +
            (column.histogram ? ` · histogram ${column.histogram.map((bucket) => bucket.count).join('/')}` : ''),
        );
      }
    }
    const topColumns = entry.columns.filter((column) => (column.topValues?.length ?? 0) > 3);
    if (topColumns.length) {
      lines.push('', 'Value distributions (top values):');
      for (const column of topColumns) {
        lines.push(
          `- **${column.name}**: ` +
            column.topValues.map((item) => `${shortValue(item.value)} (${formatCount(item.count)}, ${percent(item.ratio)})`).join(', '),
        );
      }
    }
    const lengthColumns = entry.columns.filter((column) => column.length !== undefined);
    if (lengthColumns.length) {
      lines.push('', 'Text lengths:');
      for (const column of lengthColumns) {
        lines.push(`- **${column.name}**: min ${column.length.min}, avg ${column.length.avg}, max ${column.length.max}`);
      }
    }
    if (entry.sample?.length) {
      lines.push('', 'Sample rows:', '```json', JSON.stringify(entry.sample, null, 2), '```');
    }
  }
  appendNotes(lines, value.notes);
  appendWarnings(lines, value.warnings);
  return textBlock(lines.join('\n'));
}

/** @param {object} value - db_relationships result. */
export function renderRelationships(value) {
  const lines = [`# Relationships — ${connectionLabel(value.connection)}`];
  lines.push('');
  lines.push(`Inspected ${formatCount(value.stats.tables)} tables · ${formatCount(value.stats.declared)} declared · ${formatCount(value.stats.inferred)} inferred`);
  if (value.declared.length) {
    lines.push('', '## Declared foreign keys');
    for (const relationship of value.declared) {
      const stats = relationship.stats;
      lines.push(
        `- **${relationship.from.table}.${relationship.from.columns.join(', ')}** → ` +
          `${relationship.to.table}.${relationship.to.columns.join(', ')} (${relationship.cardinality})` +
          (stats ? ` · orphan rows ${percent(relationship.orphanRate)} · parent coverage ${percent(stats.parentCoverage)}` : ''),
      );
    }
  }
  if (value.inferred.length) {
    lines.push('', '## Inferred relationships');
    for (const relationship of value.inferred) {
      const stats = relationship.stats;
      lines.push(
        `- **${relationship.from.table}.${relationship.from.columns.join(', ')}** → ` +
          `${relationship.to.table}.${relationship.to.columns.join(', ')} (${relationship.cardinality})` +
          ` · score ${relationship.score} (${relationship.confidence})` +
          (stats ? ` · child coverage ${percent(stats.childDistinctCoverage)} · parent coverage ${percent(stats.parentCoverage)}` : ''),
      );
      lines.push(`  - evidence: ${relationship.evidence.join('; ')}`);
    }
  } else {
    lines.push('', 'No inferred relationships passed the confidence threshold. Try `deep: true` or a lower `minConfidence`.');
  }
  if (value.mermaid) {
    lines.push('', '## Mermaid ER diagram', '```mermaid', value.mermaid, '```');
  }
  appendNotes(lines, value.notes);
  appendWarnings(lines, value.warnings);
  return textBlock(lines.join('\n'));
}

/** @param {object} value - db_query result. */
export function renderQuery(value) {
  const lines = [`# Query result — ${connectionLabel(value.connection)}`];
  lines.push('');
  lines.push(`\`\`\`sql\n${value.sql}\n\`\`\``);
  lines.push('');
  if (!value.rows.length) {
    lines.push('No rows returned.');
  } else {
    lines.push(
      table(
        value.columns,
        value.rows.map((row) => value.columns.map((column) => row[column])),
        48,
      ),
    );
    lines.push('');
    lines.push(`${formatCount(value.rowCount)} row(s) in ${value.elapsedMs} ms${value.truncated ? ` — truncated at ${formatCount(value.limit)}` : ''}.`);
  }
  return textBlock(lines.join('\n'));
}

/** @param {object} value - db_connections result. */
export function renderConnections(value) {
  const lines = ['# Configured database connections'];
  if (!value.connections.length) {
    lines.push('', value.note ?? 'No named connections are configured.');
    return textBlock(lines.join('\n'));
  }
  lines.push(
    '',
    table(
      ['Name', 'Driver', 'Target', 'Default', 'Status'],
      value.connections.map((entry) => [
        entry.name,
        entry.driver,
        entry.driver === 'sqlite' ? entry.path : `${entry.host}:${entry.port}/${entry.database ?? ''}`,
        entry.default ? 'yes' : '',
        entry.status ?? '',
      ]),
    ),
  );
  const failures = value.connections.filter((entry) => entry.status === 'error');
  for (const failure of failures) lines.push('', `- **${failure.name}** failed: ${failure.error}`);
  return textBlock(lines.join('\n'));
}

/** @param {object} connection */
function connectionLabel(connection) {
  if (connection.driver === 'sqlite') return `SQLite ${connection.path}`;
  return `${connection.driver} ${connection.host}:${connection.port}/${connection.database ?? ''}`;
}

/** @param {string[]} lines @param {string[]} [notes] */
function appendNotes(lines, notes) {
  if (!notes?.length) return;
  lines.push('', 'Notes:');
  for (const note of notes) lines.push(`- ${note}`);
}

/** @param {string[]} lines @param {string[]} [warnings] */
function appendWarnings(lines, warnings) {
  if (!warnings?.length) return;
  lines.push('', 'Warnings:');
  for (const warning of warnings.slice(0, 20)) lines.push(`- ${warning}`);
  if (warnings.length > 20) lines.push(`- … ${warnings.length - 20} more`);
}

/** @param {unknown} value @param {number} maxWidth */
function shortValue(value, maxWidth = 40) {
  if (value === null) return 'NULL';
  let textValue = typeof value === 'string' ? value : JSON.stringify(value);
  if (textValue === undefined) textValue = String(value);
  textValue = textValue.replace(/\r?\n/g, ' ');
  return textValue.length > maxWidth ? `${textValue.slice(0, maxWidth - 1)}…` : textValue;
}

/** @param {number} value */
function percent(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'n/a';
  return `${Math.round(value * 1000) / 10}%`;
}

/** @param {number} value */
function roundCell(value) {
  if (value === null || value === undefined) return '—';
  if (typeof value !== 'number') return String(value);
  if (Number.isInteger(value)) return formatCount(value);
  return String(Math.round(value * 10000) / 10000);
}
