import { useMemo } from 'react';
import type { TallyStockItem, TallyVoucher } from '../api';
import { DataTable, type Row } from './ResultView';

/**
 * Voucher-aware counterpart to ResultView — added 2026-11-19 to fix "bills
 * not appearing in multiple lines" in the Tally Direct Vouchers card.
 * ResultView's generic DataTable renders one row per top-level array entry
 * and collapses any nested array/object cell (ledgerEntries,
 * inventoryEntries, and the billAllocations nested inside each ledger
 * entry) into a collapsed `<details>`/raw JSON dump — exactly why a ledger
 * entry with several real bill-wise allocations never showed as separate
 * rows even though TallyResponseParser.readBillAllocations already reads
 * every one of them.
 *
 * CHANGED 2026-11-21 at explicit request — originally fanned each voucher
 * out into 3 separate tables (Voucher Header/Ledger Entries/Inventory
 * Entries); the user wanted one combined table instead, matching the same
 * change made to the "Download Excel" button's output (the backend's
 * voucher-debug-sheets.builder.ts — kept as an independent, parallel TS
 * port rather than a shared module, same reasoning as before: no shared
 * frontend/backend code today, not worth introducing for one function), so
 * what's on screen always matches exactly what gets downloaded. One row per
 * inventory line (a voucher with 5 items gets 5 rows, every voucher field
 * repeated on each); a voucher with zero inventory lines still gets exactly
 * one row (item columns blank), never dropped. Ledger entries (which can't
 * share that row grain) surface as Bill Type/Name/Credit Days/Due Date/
 * Amount columns (from the first ledger entry that actually carries a bill
 * allocation) plus a "Ledger Entries" column listing every posting as
 * readable text — see voucher-debug-sheets.builder.ts's doc comment for the
 * full reasoning, identical here.
 */

/** Same real-field-based key as the backend's voucherKey — alterId is
 *  already fetched for every real voucher; the index fallback only fires
 *  for a voucher genuinely missing one, and is visibly marked as synthetic. */
function voucherKey(voucher: TallyVoucher, index: number): string {
  const type = voucher.voucherType ?? 'UnknownType';
  const number = voucher.voucherNumber ?? 'UnknownNumber';
  const alterId = voucher.alterId != null ? String(voucher.alterId) : `noAlterId-${index}`;
  return `${type}::${number}::${alterId}`;
}

/** Tally's DATE is YYYYMMDD with no separators — same conversion as the
 *  backend's tallyDateToJsDate (voucher-line.shared.ts), ported rather than
 *  shared (no shared frontend/backend module today). */
function tallyDateToJsDate(date: string | null | undefined): Date | null {
  if (!date || !/^\d{8}$/.test(date)) return null;
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(4, 6));
  const day = Number(date.slice(6, 8));
  return new Date(Date.UTC(year, month - 1, day, 12));
}

/** Voucher date + a bill's own credit-period day count -> Due Date —
 *  COMPUTED, not a raw Tally field (BILLALLOCATIONS.LIST only ever carries
 *  a day count, never an absolute due date). Same port of the backend's
 *  addDaysToTallyDate used by voucher-debug-sheets.builder.ts, so the
 *  on-screen preview matches the Excel download exactly. */
function addDaysToTallyDate(date: string | null | undefined, days: number | null | undefined): Date | null {
  const base = tallyDateToJsDate(date);
  if (!base || days == null) return null;
  const due = new Date(base.getTime());
  due.setUTCDate(due.getUTCDate() + days);
  return due;
}

type LedgerEntry = TallyVoucher['ledgerEntries'][number];

/** Every ledger entry as one readable segment — "LedgerName: Amount" for a
 *  plain posting, "LedgerName: Amount (BillType BillName, ...)" when it
 *  carries one or more bill allocations — joined with "; ". Same port of
 *  the backend's formatLedgerEntriesSummary (voucher-debug-sheets.builder.ts),
 *  never a raw JSON dump. */
function formatLedgerEntriesSummary(entries: LedgerEntry[]): string {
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
 * CGST/SGST/UTGST/IGST ledger-name pattern-matching — ported from the
 * backend's voucher-tax.shared.ts (summarizeLedgerEntries), same patterns,
 * trimmed to just the GST/TDS/TCS amount columns this table shows (the
 * backend's own nonTaxLedgerTotal/partyBillCreditPeriodDays aren't surfaced
 * here). Added 2026-11-24 answering a user-supplied Debit Note field
 * checklist's "GST Amount" item — VERIFIED against the real Debit Note
 * screenshot this feature was built from (DN/26-27/5, AJP IMPEX PRIVATE
 * LIMITED (From 25 )): "Output CGST @ 9%" 829.80 + "Output SGST @ 9%"
 * 829.80 sums to exactly 1,659.60, matching the voucher's own displayed
 * total, with GST Kind 'GST' (not 'IGST', matching the screenshot's own
 * CGST/SGST line items).
 */
const GST_LEDGER_PATTERN = /\b(igst|cgst|sgst|utgst)\b/i;
const IGST_LEDGER_PATTERN = /\bigst\b/i;
const TDS_LEDGER_PATTERN = /\btds\b/i;
const TCS_LEDGER_PATTERN = /\btcs\b/i;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function summarizeTaxLedgers(entries: LedgerEntry[]): {
  gstAmount: number | null;
  gstKind: 'IGST' | 'GST' | null;
  tdsLedger: string | null;
  tdsAmount: number | null;
  tcsLedger: string | null;
  tcsAmount: number | null;
} {
  let gstAmount = 0;
  let sawGst = false;
  let gstKind: 'IGST' | 'GST' | null = null;
  let tdsLedger: string | null = null;
  let tdsAmount = 0;
  let tcsLedger: string | null = null;
  let tcsAmount = 0;

  for (const entry of entries) {
    if (entry.amount === null) continue;
    const abs = Math.abs(entry.amount);
    if (GST_LEDGER_PATTERN.test(entry.ledgerName)) {
      gstAmount += abs;
      sawGst = true;
      if (gstKind !== 'IGST') gstKind = IGST_LEDGER_PATTERN.test(entry.ledgerName) ? 'IGST' : 'GST';
    } else if (TDS_LEDGER_PATTERN.test(entry.ledgerName)) {
      tdsLedger = entry.ledgerName;
      tdsAmount += abs;
    } else if (TCS_LEDGER_PATTERN.test(entry.ledgerName)) {
      tcsLedger = entry.ledgerName;
      tcsAmount += abs;
    }
  }

  return {
    gstAmount: sawGst ? round2(gstAmount) : null,
    gstKind,
    tdsLedger,
    tdsAmount: tdsLedger ? round2(tdsAmount) : null,
    tcsLedger,
    tcsAmount: tcsLedger ? round2(tcsAmount) : null,
  };
}

/** The first ledger entry that actually carries a bill allocation — not
 *  assumed to be the party entry specifically. Same port of the backend's
 *  findPrimaryBillAllocation. */
function findPrimaryBillAllocation(entries: LedgerEntry[]): {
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

function flatten(vouchers: TallyVoucher[], stockItems: TallyStockItem[]): Row[] {
  const itemIndex = new Map(stockItems.map((item) => [item.name, item]));
  const rows: Row[] = [];

  vouchers.forEach((voucher, index) => {
    const key = voucherKey(voucher, index);
    const { ledgerEntries, inventoryEntries, ...scalarFields } = voucher;
    const primaryBill = findPrimaryBillAllocation(ledgerEntries);
    const taxSummary = summarizeTaxLedgers(ledgerEntries);

    const base: Row = {
      'Voucher Key': key,
      ...scalarFields,
      'Ledger Entry Count': ledgerEntries.length,
      'Inventory Entry Count': inventoryEntries.length,
      'Bill Type': primaryBill?.billType ?? null,
      'Bill Name': primaryBill?.billName ?? null,
      'Bill Credit Days': primaryBill?.billCreditPeriodDays ?? null,
      'Due Date': addDaysToTallyDate(voucher.date, primaryBill?.billCreditPeriodDays),
      'Bill Amount': primaryBill?.billAmount ?? null,
      'GST Amount': taxSummary.gstAmount,
      'GST Kind': taxSummary.gstKind,
      'TDS Ledger': taxSummary.tdsLedger,
      'TDS Amount': taxSummary.tdsAmount,
      'TCS Ledger': taxSummary.tcsLedger,
      'TCS Amount': taxSummary.tcsAmount,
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

  return rows;
}

/**
 * `stockItems`, when supplied (pass the Stock Items card's own result —
 * TallyDirectPanel already fetches it separately), joins HSN/SAC/GST Rate/
 * Type of Supply onto each row by stock item name — see this file's
 * buildVoucherDebugSheets counterpart (backend) for why this data lives on
 * the Stock Item master, not the voucher transaction line. Omitted (or
 * empty) just leaves those columns out, never fabricated.
 */
export function VoucherResultView({
  vouchers,
  stockItems = [],
}: {
  vouchers: TallyVoucher[];
  stockItems?: TallyStockItem[];
}) {
  const rows = useMemo(() => flatten(vouchers, stockItems), [vouchers, stockItems]);

  return (
    <div className="voucher-result-view">
      <h4>Vouchers ({rows.length})</h4>
      <DataTable rows={rows} />
    </div>
  );
}
