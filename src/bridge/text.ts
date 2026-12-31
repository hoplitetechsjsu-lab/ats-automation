import { BridgeBlock } from "./errors";

/**
 * Character policy. Every string that can reach the rendered document must be
 * printable ASCII. The compiler's PDF writer uses a base-14 Helvetica encoding
 * and its text extractor is byte oriented, so non-ASCII text could be altered
 * in rendering or checked incorrectly. The bridge refuses such text; it never
 * transliterates, strips or "fixes" it.
 */
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

export function assertPrintableAscii(label: string, text: string): void {
  if (PRINTABLE_ASCII.test(text)) {
    // Runs of spaces collapse in HTML and PDF extraction, so they could not be rendered exactly as approved.
    if (/ {2,}/.test(text)) throw new BridgeBlock("UNSUPPORTED_CHARACTERS", `${label} contains repeated spaces, which cannot be reproduced faithfully; nothing is rewritten.`, label);
    return;
  }
  const offenders = [...new Set(Array.from(text).filter((char) => !/[\x20-\x7e]/.test(char)).map((char) => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`))];
  throw new BridgeBlock("UNSUPPORTED_CHARACTERS", `${label} contains unsupported characters (${offenders.slice(0, 6).join(", ")}); only printable ASCII is accepted and nothing is rewritten.`, label);
}

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

export function daysBetween(earlier: string, later: string): number {
  return Math.round((Date.parse(`${later}T00:00:00Z`) - Date.parse(`${earlier}T00:00:00Z`)) / 86_400_000);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Independent re-implementation of the display month format (YYYY-MM -> "Mon YYYY"). */
export function displayMonth(value: string): string {
  const match = /^([0-9]{4})-(0[1-9]|1[0-2])$/.exec(value);
  if (!match) throw new BridgeBlock("DATE_FORMAT", `Not a YYYY-MM month: ${value}`);
  return `${MONTHS[Number(match[2]) - 1]} ${match[1]}`;
}

export function displayDates(start: string, end: string | null): string {
  return `${displayMonth(start)} - ${end === null ? "Present" : displayMonth(end)}`;
}
