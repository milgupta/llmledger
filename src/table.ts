export interface Column {
  header: string;
  align?: 'left' | 'right';
}

/** Render rows as a plain-text table with aligned columns, for terminal output. */
export function renderTable(columns: Column[], rows: string[][], footer?: string[]): string {
  const all = [columns.map((c) => c.header), ...rows, ...(footer ? [footer] : [])];
  const widths = columns.map((_, i) => Math.max(...all.map((row) => (row[i] ?? '').length)));
  const line = (cells: string[]): string =>
    cells
      .map((cell, i) => {
        const width = widths[i] ?? 0;
        return columns[i]?.align === 'right' ? cell.padStart(width) : cell.padEnd(width);
      })
      .join('  ')
      .trimEnd();
  const rule = widths.map((w) => '-'.repeat(w)).join('  ');
  const out = [line(columns.map((c) => c.header)), rule, ...rows.map(line)];
  if (footer) out.push(rule, line(footer));
  return out.join('\n');
}

export function formatUsd(value: number | null): string {
  if (value === null) return '-';
  const abs = Math.abs(value);
  const digits = abs === 0 ? 2 : abs < 0.01 ? 5 : abs < 1 ? 4 : 2;
  return '$' + value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: digits });
}

export function formatInt(value: number | null): string {
  return value === null ? '-' : Math.round(value).toLocaleString('en-US');
}

export function formatMs(value: number | null): string {
  if (value === null) return '-';
  return value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(2)} s`;
}
