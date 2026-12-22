/**
 * Client-side CSV for exporting a table exactly as it is on screen. Same safety
 * rules as the API's csvExport.ts: RFC 4180 quoting, and text a spreadsheet
 * would run as a formula is prefixed with a quote. Numbers pass through.
 */
export type CsvValue = string | number | null | undefined;

function csvCell(value: CsvValue): string {
  if (value == null) return "";
  const text =
    typeof value === "string" && /^[=+\-@\t\r]/.test(value)
      ? `'${value}`
      : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(rows: CsvValue[][]): string {
  return `\uFEFF${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

export function downloadCsv(filename: string, rows: CsvValue[][]): void {
  const url = URL.createObjectURL(
    new Blob([toCsv(rows)], { type: "text/csv;charset=utf-8;" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
