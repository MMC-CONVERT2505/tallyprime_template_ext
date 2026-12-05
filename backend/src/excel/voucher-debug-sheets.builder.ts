import { TallyLedgerEntry, TallyStockItem, TallyVoucher } from '../tally/interfaces/tally.interfaces';
import { addDaysToTallyDate, buildStockItemIndex } from '../mapping/voucher-line.shared';
import { summarizeLedgerEntries } from '../mapping/voucher-tax.shared';

/**
 * One flat sheet per voucher batch — one row per (voucher, inventory line),
 * matching Tally's own voucher entry screen's visual grain (one row per item)
 * rather than the three separately-normalized Header/Ledger Entries/
 * Inventory Entries sheets this originally shipped as (added 2026-11-19 to
 * fix "bills not appearing in multiple lines"). CHANGED 2026-11-21 at
 * explicit request — the 3-sheet split was still correct (it fixed real
 * data loss: a ledger entry's bill allocations, and inventory lines,
 * genuinely were being collapsed into unreadable JSON blobs before), but the
 * user wanted ONE file/ONE table instead of 3 sheets to cross-reference by
 * hand. This keeps the same "no array collapsed into a blob cell" guarantee
 * while landing on one row grain:
 *
 *  - Every scalar TallyVoucher field (raw camelCase keys) repeats on every
 *    row of that voucher — same spread as the old "Voucher Header" sheet.
 *  - One row per inventoryEntries[] item (Quantity/Rate/Per/Disc%/Amount/
 *    Account Ledger Name/Godown/Batch Name/Line Description/GST override,
 *    plus the HSN/SAC/GST Rate/Taxability/Type of Supply join against
 *    `stockItems` when supplied) — a voucher with 5 items gets 5 rows, each
 *    voucher field repeated, same as every existing Zoho mapper (invoice/
 *    bill/credit-note) already does for the SAME reason.
 *  - A voucher with ZERO inventory lines (a ledger-only voucher — Payment/
 *    Receipt/Journal/a service-only Credit Note) still gets exactly ONE
 *    row, item columns blank — never silently dropped, same rule
 *    bill.mapper.ts/credit-note.mapper.ts already apply.
 *  - ledgerEntries[] (which can't share the inventory-line row grain — a
 *    voucher's ledger postings aren't naturally 1:1 with its item lines)
 *    are represented two ways, per explicit request, so nothing is lost:
 *      1. Bill Type/Bill Name/Bill Credit Days/Due Date/Bill Amount —
 *         pulled from the FIRST ledger entry that actually carries a bill
 *         allocation (whichever entry that is — usually the party ledger,
 *         not assumed to be), repeated on every row of the voucher. Covers
 *         the single most load-bearing cross-reference (which invoice this
 *         settles against, when it's due) as real columns, not buried text.
 *      2. A "Ledger Entries" column: every ledger entry as one readable
 *         "LedgerName: Amount (BillType BillName, ...)" segment, joined
 *         with "; " — the same "readable text, not a JSON blob" convention
 *         ExcelGeneratorService.formatDebugCellValue already uses
 *         elsewhere in this project, just written explicitly here instead
 *         of falling through to that generic fallback, so its exact shape
 *         is controlled and tested.
 *
 * GST/TDS/TCS Amount columns added 2026-11-24, answering a user-supplied
 * Debit Note field checklist's "GST Amount" item — reuses
 * voucher-tax.shared.ts's summarizeLedgerEntries UNMODIFIED (the same
 * CGST/SGST/UTGST/IGST ledger-name pattern-matching invoice.mapper.ts/
 * bill.mapper.ts/credit-note.mapper.ts already rely on), not a new,
 * independent implementation — a real import, not the duplicate-rather-
 * than-share convention this file's own header otherwise follows for the
 * full-sync-export.service.ts reuse, since that module exists specifically
 * to be shared this way. VERIFIED against the real Debit Note screenshot
 * this feature was built from (DN/26-27/5, AJP IMPEX PRIVATE LIMITED (From
 * 25 )): "Output CGST @ 9%" 829.80 + "Output SGST @ 9%" 829.80 sums to
 * exactly 1,659.60 — the voucher's own displayed CGST+SGST total — with
 * gstKind 'GST' (intra-state, not IGST), matching the screenshot's own
 * CGST/SGST (not IGST) line items.
 */
export function buildVoucherDebugSheets(
  vouchers: TallyVoucher[],
  stockItems: TallyStockItem[] = [],
): Array<{ name: string; headers: string[]; rows: Record<string, unknown>[] }> {
  const itemIndex = buildStockItemIndex(stockItems);
  const rows: Record<string, unknown>[] = [];

  vouchers.forEach((voucher, index) => {
    const key = voucherKey(voucher, index);
    const { ledgerEntries, inventoryEntries, ...scalarFields } = voucher;
    const primaryBill = findPrimaryBillAllocation(ledgerEntries);
    const taxSummary = summarizeLedgerEntries(ledgerEntries, voucher.partyLedgerName);

    const base: Record<string, unknown> = {
      'Voucher Key': key,
      ...scalarFields,
      'Ledger Entry Count': ledgerEntries.length,
      'Inventory Entry Count': inventoryEntries.length,
      'Bill Type': primaryBill?.billType ?? null,
      'Bill Name': primaryBill?.billName ?? null,
      'Bill Credit Days': primaryBill?.billCreditPeriodDays ?? null,
      'Due Date': addDaysToTallyDate(voucher.date, primaryBill?.billCreditPeriodDays ?? null) || null,
      'Bill Amount': primaryBill?.billAmount ?? null,
      'GST Amount': taxSummary.gstAmount,
      'GST Kind': taxSummary.gstKind,
      'TDS Ledger': taxSummary.tdsName || null,
      'TDS Amount': taxSummary.tdsAmount === '' ? null : taxSummary.tdsAmount,
      'TCS Ledger': taxSummary.tcsName || null,
      'TCS Amount': taxSummary.tcsAmount === '' ? null : taxSummary.tcsAmount,
      'Ledger Entries': formatLedgerEntriesSummary(ledgerEntries),
    };

    if (inventoryEntries.length === 0) {
      rows.push({
        ...base,
        'Stock Item Name': null,
        Quantity: null,
        Rate: null,
        Per: null,
        'Disc %': null,
        'Item Amount': null,
        'Account Ledger Name': null,
        Godown: null,
        'Batch Name': null,
        'Line Description': null,
        'Item GST Override Classification': null,
        'Item GST Ineligible ITC': null,
        ...(stockItems.length > 0
          ? { 'HSN/SAC': null, 'GST Rate %': null, 'GST Taxability': null, 'Type of Supply': null }
          : {}),
      });
      return;
    }

    for (const entry of inventoryEntries) {
      const item = itemIndex.get(entry.stockItemName);
      rows.push({
        ...base,
        'Stock Item Name': entry.stockItemName,
        Quantity: entry.quantity,
        Rate: entry.rate,
        Per: entry.rateUnit ?? null,
        'Disc %': entry.discountPercent,
        'Item Amount': entry.amount,
        'Account Ledger Name': entry.accountLedgerName,
        Godown: entry.godown ?? null,
        'Batch Name': entry.batchName ?? null,
        'Line Description': entry.lineDescription ?? null,
        'Item GST Override Classification': entry.gstOverrideClassification ?? null,
        'Item GST Ineligible ITC': entry.gstIneligibleItc ?? null,
        ...(stockItems.length > 0
          ? {
              'HSN/SAC': item?.hsnCode ?? null,
              'GST Rate %': item?.gstRate ?? null,
              'GST Taxability': item?.gstTaxability ?? null,
              'Type of Supply': item?.typeOfSupply ?? null,
            }
          : {}),
      });
    }
  });

  return [{ name: 'Vouchers', headers: headersOrPlaceholder(rows), rows }];
}

/**
 * Every ledger entry as one readable segment — "LedgerName: Amount" for a
 * plain posting, "LedgerName: Amount (BillType BillName, BillType
 * BillName, ...)" when it carries one or more bill allocations, "LedgerName:
 * Amount [Narration text]" when the entry's own per-ledger-entry narration
 * (TallyLedgerEntry.narration — "Provide Additional Descriptions for
 * Ledgers" — distinct from the voucher's own top-level narration, which is
 * already its own column via the scalar-field spread) is set — joined with
 * "; ". Fixed 2026-11-21: the single-table redesign carried over Bill Type/
 * Name/Credit Days/Amount but dropped this field entirely, a real
 * regression against the old 3-sheet "Ledger Entries" sheet's own
 * "Narration" column. Never a raw JSON dump of the entry/allocation objects
 * (the exact "nested data invisible in Tally Direct" defect this whole
 * builder exists to avoid).
 */
function formatLedgerEntriesSummary(entries: TallyLedgerEntry[]): string {
  return entries
    .map((entry) => {
      const bills = (entry.billAllocations ?? [])
        .map((b) => `${b.billType ?? 'Ref'} ${b.name ?? ''}`.trim())
        .filter((s) => s.length > 0)
        .join(', ');
      const billSuffix = bills ? ` (${bills})` : '';
      const narrationSuffix = entry.narration ? ` [${entry.narration}]` : '';
      return `${entry.ledgerName}: ${entry.amount ?? ''}${billSuffix}${narrationSuffix}`;
    })
    .join('; ');
}

/**
 * The first ledger entry that actually carries a bill allocation — not
 * assumed to be the party entry specifically (a Payment/Receipt can post
 * its bill allocation against a different ledger entry), same "whichever
 * entry really has it" approach as the rest of this project's bill-
 * allocation handling. Only the FIRST allocation of that entry is surfaced
 * as dedicated columns (a voucher settling several bills at once still has
 * every one of them in the "Ledger Entries" text column above — nothing is
 * dropped, just not every allocation gets its own column here).
 */
function findPrimaryBillAllocation(entries: TallyLedgerEntry[]): {
  billType: string | null;
  billName: string | null;
  billCreditPeriodDays: number | null;
  billAmount: number | null;
} | null {
  for (const entry of entries) {
    const allocations = entry.billAllocations ?? [];
    if (allocations.length > 0) {
      const first = allocations[0];
      return {
        billType: first.billType,
        billName: first.name,
        billCreditPeriodDays: first.billCreditPeriodDays,
        billAmount: first.amount,
      };
    }
  }
  return null;
}

/**
 * ExcelGeneratorService.buildDebugWorkbook crashes on a sheet descriptor
 * with an EMPTY headers array (`worksheet.columns` comes back `null` once
 * ExcelJS has no columns defined at all, since `addRow([])` defines none —
 * confirmed live via full-sync-export.service.spec.ts's own existing test
 * fixtures, which legitimately produce a vouchers list with zero inventory
 * lines across the board). Same "(no records)" placeholder convention this
 * project already uses in TallyController.buildDebugWorkbookFor and
 * TallyFullSyncExportService's NO_RECORDS_HEADER, duplicated rather than
 * imported — a one-element array literal isn't worth a cross-module import.
 */
function headersOrPlaceholder(rows: Record<string, unknown>[]): string[] {
  return rows.length > 0 ? deriveHeaders(rows) : ['(no records)'];
}

/** `alterId` is already fetched for every Collection-shaped voucher (the
 *  real VOUCHERS request's own shape) — the `index` fallback only fires for
 *  the rare non-Collection/report-shaped response that lacks one, and is
 *  visibly marked as synthetic in the key text itself, never passed off as
 *  a real Tally field. */
function voucherKey(voucher: TallyVoucher, index: number): string {
  const type = voucher.voucherType ?? 'UnknownType';
  const number = voucher.voucherNumber ?? 'UnknownNumber';
  const alterId = voucher.alterId != null ? String(voucher.alterId) : `noAlterId-${index}`;
  return `${type}::${number}::${alterId}`;
}

/** Same union-of-keys-in-first-seen-order convention as
 *  full-sync-export.service.ts's deriveDynamicHeaders, duplicated rather
 *  than shared — that one is a private method on an unrelated service, not
 *  worth extracting a shared module for one reuse. */
function deriveHeaders(rows: Record<string, unknown>[]): string[] {
  const seen = new Set<string>();
  const headers: string[] = [];
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key);
        headers.push(key);
      }
    }
  }
  return headers;
}
