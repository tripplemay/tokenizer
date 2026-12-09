"use client";

export type ChartA11ySummaryProps = {
  title: string;
  summary: string;
  toggleLabel: string;
  caption: string;
  columns: string[];
  rows: Array<Array<string | number>>;
};

export function ChartA11ySummary({
  title,
  summary,
  toggleLabel,
  caption,
  columns,
  rows
}: ChartA11ySummaryProps) {
  return (
    <div className="mt-2">
      <p className="sr-only" data-chart-summary={title}>
        {summary}
      </p>
      {rows.length > 0 ? (
        <details className="text-xs text-gray-600 dark:text-gray-300">
          <summary className="cursor-pointer select-none py-1 font-medium hover:text-navy-700 dark:hover:text-white">
            {toggleLabel}
          </summary>
          <div className="mt-2 max-h-60 overflow-x-auto overflow-y-auto rounded-lg border border-gray-200 dark:border-white/10">
            <table className="w-full border-collapse text-left text-xs">
              <caption className="sr-only">{caption}</caption>
              <thead className="bg-gray-50 text-gray-700 dark:bg-navy-900/60 dark:text-gray-200">
                <tr>
                  {columns.map((col, idx) => (
                    <th key={`${col}-${idx}`} scope="col" className="px-2.5 py-1.5 font-semibold whitespace-nowrap">
                      {col}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-white/10">
                {rows.map((row, rowIdx) => (
                  <tr key={`${row[0] ?? rowIdx}-${rowIdx}`} className="hover:bg-gray-50/60 dark:hover:bg-white/5">
                    {row.map((cell, cellIdx) =>
                      cellIdx === 0 ? (
                        <th key={cellIdx} scope="row" className="px-2.5 py-1.5 font-medium whitespace-nowrap text-navy-700 dark:text-white">
                          {cell}
                        </th>
                      ) : (
                        <td key={cellIdx} className="px-2.5 py-1.5 whitespace-nowrap tabular-nums">
                          {cell}
                        </td>
                      )
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      ) : null}
    </div>
  );
}
