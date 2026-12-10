// FAITHFUL port of the transaction-import parser + classifier from app.js
// (parseBalanceHints ~4561, stripBalanceHintLines ~4599, parseTransactionRows 4534,
// parseLooseTransactionText 4614, parseCsvLine 4664, parseImportDate/parseImportAmount
// 4687-4740, importExclusionReason 4742, normalizeMerchantForKey 4804,
// classifyTransaction 4834, buildImportRows 4483). Parsing regexes/heuristics are
// preserved verbatim; global state access is replaced with an injected ParseContext.
import { roundCurrency, normalizeMerchant, toIsoDate } from "$lib/format";
import { IMPORT_CONFIDENCE, IMPORT_STATUSES } from "./types";
import type { BalanceHints, ClassifyResult, ImportRow, MerchantRule, ParseContext } from "./types";
import { BUILTIN_MERCHANT_RULES } from "./merchant-data";

// Intermediate row shape produced by the raw row/loose-text parsers, before
// classification and exclusion mapping in buildImportRows.
interface ParsedRow {
  sourceLine: string;
  rawDate?: string;
  dateIso: string;
  amount: number;
  description: string;
  error?: string;
}

// The `base` skeleton buildImportRows constructs before classification. Mirrors the
// ImportRow shape (importExclusionReason only reads dateIso + amount off it).
interface BaseRow extends ImportRow {}

// === balance hints ===
// A balance hint is a label/value pair ("Available", "Total owing"). Rows that
// start with a date are always transactions, so a description such as
// "UNPAID ITEM FEE" is not mistaken for the unpaid-balance hint.
function looksLikeTransactionRow(line: string): boolean {
  const trimmed = line.trim().replace(/^"/, "");
  return (
    /^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b/.test(trimmed) ||
    /^\d{4}-\d{2}-\d{2}\b/.test(trimmed) ||
    /^\d{1,2}\s+[a-z]{3,9}\s+\d{4}\b/i.test(trimmed)
  );
}

export function parseBalanceHints(source: string): BalanceHints {
  const lines = source.split(/\r?\n/).map((line) => line.trim());
  return lines.reduce<BalanceHints>(
    (hints, line, index) => {
      if (looksLikeTransactionRow(line)) return hints;
      const label = line.toLowerCase();
      if (label.includes("available")) {
        const amount = parseLooseAmount(line);
        const nextAmount = Number.isNaN(amount) ? parseLooseAmount(nextNonEmptyLine(lines, index)) : amount;
        if (!Number.isNaN(nextAmount)) hints.available = Math.abs(nextAmount);
      }
      if (label.includes("total owing") || label.includes("unpaid")) {
        const amount = parseLooseAmount(line);
        const nextAmount = Number.isNaN(amount) ? parseLooseAmount(nextNonEmptyLine(lines, index)) : amount;
        if (!Number.isNaN(nextAmount)) hints.unpaid = Math.abs(nextAmount);
      }
      return hints;
    },
    { available: null, unpaid: null },
  );
}

function nextNonEmptyLine(lines: string[], index: number): string {
  return lines.slice(index + 1).find((line) => line.trim()) || "";
}

export function stripBalanceHintLines(source: string): string {
  const lines = source.split(/\r?\n/);
  const skip = new Set<number>();
  lines.forEach((line, index) => {
    if (looksLikeTransactionRow(line)) return;
    const label = line.trim().toLowerCase();
    if (!label.includes("available") && !label.includes("total owing") && !label.includes("unpaid")) return;
    skip.add(index);
    if (Number.isNaN(parseLooseAmount(line))) {
      const nextIndex = lines.findIndex((candidate, candidateIndex) => candidateIndex > index && candidate.trim());
      if (nextIndex > index) skip.add(nextIndex);
    }
  });
  return lines.filter((_, index) => !skip.has(index)).join("\n");
}

// === row parsing ===
// Column roles are detected from the header so layout changes (for example the
// bank's "Transaction Date","Description","Amount","Balance" export) do not
// silently shift values into the wrong field. Balance is informational only.
type ColumnRole = "date" | "description" | "amount" | "debit" | "credit" | "balance";
type ColumnMap = Partial<Record<ColumnRole, number>>;

const HEADER_ROLE_PATTERNS: Array<{ role: ColumnRole; pattern: RegExp }> = [
  { role: "balance", pattern: /\bbalance\b/ },
  { role: "debit", pattern: /\b(debit|withdrawal|withdrawals|money out|paid out)\b/ },
  { role: "credit", pattern: /\b(credit|deposit|deposits|money in|paid in)\b/ },
  { role: "date", pattern: /\b(date|posted|posting)\b/ },
  { role: "description", pattern: /\b(description|details|narrative|merchant|particulars|reference)\b/ },
  { role: "amount", pattern: /\bamount\b/ },
];

function detectHeaderColumns(line: string): ColumnMap | null {
  const labels = parseCsvLine(line);
  if (labels.length < 2) return null;
  const columns: ColumnMap = {};
  labels.forEach((label, index) => {
    const key = label.toLowerCase().replace(/[^a-z]+/g, " ").trim();
    if (!key) return;
    const match = HEADER_ROLE_PATTERNS.find(({ role, pattern }) => columns[role] === undefined && pattern.test(key));
    if (match) columns[match.role] = index;
  });
  const hasDate = columns.date !== undefined;
  const hasAmount = columns.amount !== undefined || columns.debit !== undefined || columns.credit !== undefined;
  return hasDate && hasAmount ? columns : null;
}

function columnValue(values: string[], index: number | undefined): string {
  return index === undefined ? "" : String(values[index] || "").trim();
}

function parseMappedAmount(values: string[], columns: ColumnMap): number {
  if (columns.amount !== undefined) return parseImportAmount(columnValue(values, columns.amount));
  // Separate debit/credit columns: debits are spending, credits are payments/refunds.
  const debit = parseImportAmount(columnValue(values, columns.debit));
  if (!Number.isNaN(debit) && debit !== 0) return -Math.abs(debit);
  const credit = parseImportAmount(columnValue(values, columns.credit));
  if (!Number.isNaN(credit) && credit !== 0) return Math.abs(credit);
  return NaN;
}

function fallbackDescription(values: string[], skip: Array<number | undefined>): string {
  return values.find((value, index) => !skip.includes(index) && value && Number.isNaN(parseImportAmount(value))) || "";
}

function parseMappedRow(line: string, columns: ColumnMap): ParsedRow {
  const values = parseCsvLine(line);
  const rawDate = columnValue(values, columns.date);
  const dateIso = parseImportDate(rawDate);
  const amount = parseMappedAmount(values, columns);
  const description =
    columnValue(values, columns.description) ||
    fallbackDescription(values, [columns.date, columns.amount, columns.debit, columns.credit, columns.balance]) ||
    line;
  return {
    sourceLine: line,
    rawDate,
    dateIso,
    amount,
    description,
    error: Number.isNaN(amount) ? "unsupported row format" : "",
  };
}

function parseTransactionRows(source: string): ParsedRow[] {
  const transactionSource = stripBalanceHintLines(source);
  const lines = transactionSource.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

  // Header row wins over loose-text heuristics: a CSV export always has one.
  const headerColumns = lines.length ? detectHeaderColumns(lines[0]) : null;
  if (headerColumns) return lines.slice(1).map((line) => parseMappedRow(line, headerColumns));

  // The bank's copyable statement view groups transactions under day headings.
  const webRows = parseWebStatementText(lines);
  if (webRows) return webRows;

  const looseRows = parseLooseTransactionText(transactionSource);
  if (looseRows.length) return looseRows;

  return lines.map((line) => {
    const columns = parseCsvLine(line);
    if (columns.length < 3) {
      return { sourceLine: line, error: "unsupported row format", rawDate: columns[0] || "", amount: 0, description: line, dateIso: "" };
    }
    const dateIso = parseImportDate(columns[0]);
    // Legacy layout is date,amount,description. Rows pasted without a header may
    // already use date,description,amount,balance; detect that per row so an
    // unchanged paste still works after the bank's format switch.
    const legacyAmount = parseImportAmount(columns[1]);
    const shifted = Number.isNaN(legacyAmount) && !Number.isNaN(parseImportAmount(columns[2]));
    const amount = shifted ? parseImportAmount(columns[2]) : legacyAmount;
    return {
      sourceLine: line,
      rawDate: columns[0],
      dateIso,
      amount,
      description: (shifted ? columns[1] : columns[2] || columns[3]) || line,
      error: Number.isNaN(amount) ? "unsupported row format" : "",
    };
  });
}

function parseLooseTransactionText(source: string): ParsedRow[] {
  const lines = source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const rows: ParsedRow[] = [];
  let current: {
    rawDate: string;
    dateIso: string;
    amount: number;
    descriptionParts: string[];
    sourceLines: string[];
  } | null = null;

  const flush = () => {
    if (!current) return;
    const description = cleanLooseDescription(current.descriptionParts.join(" "));
    rows.push({
      sourceLine: current.sourceLines.join(" "),
      rawDate: current.rawDate,
      dateIso: current.dateIso,
      amount: current.amount,
      description: description || current.sourceLines.join(" "),
      error: Number.isNaN(current.amount) ? "unsupported row format" : "",
    });
    current = null;
  };

  lines.forEach((line) => {
    const dateIso = parseImportDate(line);
    if (dateIso) {
      flush();
      current = {
        rawDate: line,
        dateIso,
        amount: NaN,
        descriptionParts: [],
        sourceLines: [line],
      };
      return;
    }

    if (!current) return;
    current.sourceLines.push(line);
    const amount = parseLooseAmount(line);
    if (!Number.isNaN(amount)) {
      current.amount = amount;
      return;
    }
    current.descriptionParts.push(line);
  });

  flush();
  return rows.filter((row) => row.dateIso || row.description || !Number.isNaN(row.amount));
}

// === statement web copy ===
// The bank's statement page can only be copied as text in this shape:
//   Wed 25 Nov 2026	Amount
//
//   PENDING: BP AA (Doncaster)
//   -90.81 dollars-$90.81
// A day heading opens a group and a "dollars" line closes one transaction, so
// several transactions under the same day stay separate.
//
// The page now spells the sign out and names the currency before "dollars":
//   PENDING: E Orthodontics
//   Negative 60.00 Australian dollars-$60.00
// Both shapes must close a transaction, otherwise every amount line is read as
// description text and the whole day collapses into a single row.
const WEB_AMOUNT_LINE =
  /^(?:[+-]?\$?\d[\d,]*(?:\.\d{2})?|(?:negative|positive)\s+\$?\d[\d,]*(?:\.\d{2})?)\s*(?:australian\s+)?dollars?\b/i;

function parseWebStatementText(lines: string[]): ParsedRow[] | null {
  if (!lines.some((line) => WEB_AMOUNT_LINE.test(line.trim()))) return null;
  if (!lines.some((line) => webDayDate(line))) return null;

  const rows: ParsedRow[] = [];
  let rawDate = "";
  let dateIso = "";
  let descriptionParts: string[] = [];

  lines.forEach((line) => {
    const dayIso = webDayDate(line);
    if (dayIso) {
      rawDate = line.split("\t")[0].trim();
      dateIso = dayIso;
      descriptionParts = [];
      return;
    }
    if (!dateIso) return;

    const amountLine = line.trim();
    if (/^(amount|description|balance)$/i.test(amountLine)) return;
    if (WEB_AMOUNT_LINE.test(amountLine)) {
      if (!descriptionParts.length) return;
      const amount = parseWebAmount(amountLine);
      rows.push({
        sourceLine: [...descriptionParts, amountLine].join(" "),
        rawDate,
        dateIso,
        amount,
        description: cleanLooseDescription(descriptionParts.join(" ")) || amountLine,
        error: Number.isNaN(amount) ? "unsupported row format" : "",
      });
      descriptionParts = [];
      return;
    }
    descriptionParts.push(amountLine);
  });

  return rows;
}

// Day headings may keep the "Amount" column title after a tab or a space.
function webDayDate(line: string): string {
  const firstCell = line.split("\t")[0].trim().replace(/\s+amount$/i, "");
  return parseImportDate(firstCell);
}

function parseWebAmount(line: string): number {
  const text = String(line);
  // The line repeats the amount with its sign ("... dollars-$70.78"); that copy
  // keeps the sign even when the leading text spells it out, so prefer it.
  const trailing = text.match(/([+-])\$?(\d[\d,]*(?:\.\d{2})?)\s*$/);
  if (trailing) return parseImportAmount(`${trailing[1]}${trailing[2]}`);
  const spelled = text.match(/^(negative|positive)\s+\$?(\d[\d,]*(?:\.\d{2})?)/i);
  if (spelled) return parseImportAmount(`${/^neg/i.test(spelled[1]) ? "-" : ""}${spelled[2]}`);
  const match = text.match(/^[+-]?\$?[\d,]+(?:\.\d{2})?/);
  return match ? parseImportAmount(match[0]) : NaN;
}

function parseCsvLine(line: string): string[] {
  const columns: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    const next = line[index + 1];
    if (character === '"' && next === '"' && inQuotes) {
      current += '"';
      index += 1;
    } else if (character === '"') {
      inQuotes = !inQuotes;
    } else if (character === "," && !inQuotes) {
      columns.push(current.trim());
      current = "";
    } else {
      current += character;
    }
  }
  columns.push(current.trim());
  return columns.map((value) => value.replace(/^"|"$/g, "").trim());
}

// === date / amount parsers ===
function parseImportDate(value: string): string {
  const trimmed = String(value || "").trim();
  const dmy = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (dmy) return toIsoDate(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]));
  const iso = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return toIsoDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  // The bank's copyable statement view prefixes the day name ("Wed 25 Nov 2026").
  const weekday = trimmed.match(/^(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\s+(\d{1,2})\s+([a-z]{3,9})\s+(\d{4})\b/i);
  if (weekday) return toIsoDate(Number(weekday[3]), monthNameToNumber(weekday[2]), Number(weekday[1]));
  const named = trimmed.match(/^(\d{1,2})\s+([a-z]{3,9})\s+(\d{4})$/i);
  if (named) return toIsoDate(Number(named[3]), monthNameToNumber(named[2]), Number(named[1]));
  return "";
}

function monthNameToNumber(value: string): number {
  const key = String(value || "").slice(0, 3).toLowerCase();
  return (
    {
      jan: 1,
      feb: 2,
      mar: 3,
      apr: 4,
      may: 5,
      jun: 6,
      jul: 7,
      aug: 8,
      sep: 9,
      oct: 10,
      nov: 11,
      dec: 12,
    } as Record<string, number>
  )[key] || 0;
}

function parseImportAmount(value: string): number {
  const cleaned = String(value || "")
    .replace(/[\u2212\u2013\u2014]/g, "-")
    .replace(/[$,\s"]/g, "");
  if (!cleaned) return NaN;
  const bracketed = cleaned.match(/^\((.+)\)$/);
  return Number(bracketed ? `-${bracketed[1]}` : cleaned);
}

function parseLooseAmount(value: string): number {
  const match = String(value || "").match(/[+-]?\$?\s*\d[\d,]*(?:\.\d{2})?/);
  return match ? parseImportAmount(match[0]) : NaN;
}

function cleanLooseDescription(value: string): string {
  return String(value || "")
    .replace(/Open transaction details/gi, "")
    .replace(/\bPENDING\s*[:-]\s*/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

// === exclusion ===
// The original monthExistsForImportDate(dateIso, range) / currentWeek() global lookups
// are replaced by ctx.monthExistsForImportDate(dateIso) and ctx.range. All other
// exclusion reasons (bad format, non-expense/credit, missing date, out of range) are
// preserved verbatim.
function importExclusionReason(base: BaseRow, row: ParsedRow, ctx: ParseContext): string {
  if (row.error) return row.error;
  if (!base.dateIso) return "invalid date";
  if (!Number.isFinite(base.amount)) return "unsupported row format";
  if (base.amount >= 0) return "positive amount / payment / refund";
  if (!ctx.monthExistsForImportDate(base.dateIso)) return "month not created";
  if (!ctx.range.start || !ctx.range.end) return "no matching existing period";
  if (base.dateIso < ctx.range.start || base.dateIso > ctx.range.end) return "outside selected period";
  return "";
}

// === merchant normalize / classify ===
// Layer 1: user-defined merchant category memory.
// Conservative normalisation for the user-rule lookup key.
// Strips: payment prefixes, store numbers (4+ digits), Australian state codes,
// trailing "AUS"/"AU", repeated spaces. Preserves merchant identity words.
export function normalizeMerchantForKey(value: string): string {
  return String(value || "")
    .toLowerCase()
    // strip leading payment / noise prefixes
    .replace(/^paypal\s*\*+\s*/i, "")
    .replace(/^sq\s*\*+\s*/i, "")
    .replace(/^pending\s*-\s*/i, "")
    .replace(/^open transaction details\s*/i, "")
    // strip trailing "##..." suffix
    .replace(/##.*$/, "")
    // strip standalone 4+ digit store numbers (e.g. "3931", "7735")
    .replace(/\b\d{4,}\b/g, "")
    // strip Australian state codes when they appear as standalone tokens
    .replace(/\b(vic|nsw|qld|sa|wa|tas|act|nt)\b/g, "")
    // strip trailing country token
    .replace(/\baus?$/g, "")
    // collapse repeated spaces + trim
    .replace(/\s+/g, " ")
    .trim();
}

// Find a user-saved merchant rule for the given raw description.
// Returns the rule object or null. Lookup is exact-match on the normalised key.
function findUserMerchantRule(rawDescription: string, ctx: ParseContext): MerchantRule | null {
  const key = normalizeMerchantForKey(rawDescription);
  if (!key) return null;
  const rules = Array.isArray(ctx.userRules) ? ctx.userRules : [];
  return rules.find((rule) => rule.merchantKey === key) || null;
}

export function classifyTransaction(normalizedMerchant: string, rawDescription: string, ctx: ParseContext): ClassifyResult {
  // Layer 1: user-defined merchant rules (highest priority)
  if (rawDescription) {
    const userRule = findUserMerchantRule(rawDescription, ctx);
    if (userRule) {
      return {
        categoryKey: userRule.categoryKey,
        confidence: IMPORT_CONFIDENCE.HIGH,
        reason: "user rule",
        requiresReview: false,
      };
    }
  }
  // Layer 2: built-in rule-based categorisation
  const rule = BUILTIN_MERCHANT_RULES.find((item) => normalizedMerchant.includes(normalizeMerchant(item.pattern)));
  if (!rule) {
    return {
      categoryKey: "shoppingDining",
      confidence: IMPORT_CONFIDENCE.LOW,
      reason: "low confidence",
      requiresReview: true,
    };
  }
  return {
    categoryKey: rule.categoryKey,
    confidence: rule.confidence,
    reason: rule.pattern,
    requiresReview: !!rule.requiresReview || rule.categoryKey === "incidentals",
  };
}

// === row assembly ===
export function buildImportRows(source: string, ctx: ParseContext): ImportRow[] {
  const parsedRows = parseTransactionRows(source);
  const duplicateKeys = new Set<string>();
  return parsedRows.map((row, index) => {
    const base: BaseRow = {
      id: `import-${Date.now()}-${index}`,
      sourceLine: row.sourceLine,
      dateIso: row.dateIso,
      displayDate: row.dateIso || row.rawDate || "-",
      amount: row.amount,
      expenseAmount: row.amount < 0 ? roundCurrency(Math.abs(row.amount)) : 0,
      description: row.description || row.sourceLine,
      normalizedMerchant: normalizeMerchant(row.description || row.sourceLine),
      categoryKey: "",
      confidence: IMPORT_CONFIDENCE.LOW,
      reason: "",
      status: IMPORT_STATUSES.EXCLUDED,
    };

    const exclusionReason = importExclusionReason(base, row, ctx);
    if (exclusionReason) {
      return { ...base, reason: exclusionReason };
    }

    const duplicateKey = `${base.dateIso}|${base.normalizedMerchant}|${base.expenseAmount}`;
    const duplicateReason = duplicateKeys.has(duplicateKey) ? "duplicate candidate" : "";
    duplicateKeys.add(duplicateKey);

    const classification = classifyTransaction(base.normalizedMerchant, base.description, ctx);
    const status =
      classification.requiresReview || classification.confidence === IMPORT_CONFIDENCE.LOW
        ? IMPORT_STATUSES.REVIEW
        : IMPORT_STATUSES.INCLUDED;
    const reason =
      classification.requiresReview && classification.categoryKey === "incidentals"
        ? "incidentals require confirmation"
        : duplicateReason ||
          (classification.confidence === IMPORT_CONFIDENCE.LOW
            ? "low confidence"
            : classification.reason);

    return {
      ...base,
      categoryKey: classification.categoryKey,
      confidence: classification.confidence,
      reason,
      status,
    };
  });
}
