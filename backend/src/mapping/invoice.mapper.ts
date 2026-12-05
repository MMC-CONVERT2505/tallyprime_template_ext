import { TallyVoucher } from '../tally/interfaces/tally.interfaces';
import { deriveIntraStateTax } from './gst-rate.shared';
import { formatYesNo, resolveGstTreatment, resolvePaymentTerms } from './ledger-contact.shared';
import {
  addDaysToTallyDate,
  resolveVoucherCurrency,
  StockItemIndex,
  tallyDateToJsDate,
} from './voucher-line.shared';
import {
  percentageOf,
  round2,
  summarizeLedgerEntries,
  TAX_TYPE_ITEM_AMOUNT,
} from './voucher-tax.shared';

/**
 * Zoho Books "Invoice" import columns actually populated by this project —
 * taken from the real template (Master and Invoice or Bill/Invoice.xlsx,
 * sheet "Invoice"), which has 72 columns total. One output row per Tally
 * inventory line (Zoho's own flat-per-line convention, confirmed against the
 * template's real sample rows — a multi-item invoice repeats the header
 * fields on every line), PLUS — see bill.mapper.ts's doc comment for the
 * live incident this mirrors — a Sales voucher recorded with NO inventory
 * lines at all (a pure ledger/service invoice) still gets exactly one row
 * instead of being silently dropped. Payment Terms, Sales person, Shipping
 * Charge, e-commerce/payment-gateway flags, Branch/Warehouse (no Godown
 * extraction yet — VERIFIED live 2026-09-05 that this project's own test
 * company genuinely has none to extract, see EnvelopeBuilder doc comments)
 * are left blank, not guessed.
 *
 * Currency Code/Exchange Rate (added 2026-09-05, resolveVoucherCurrency) —
 * previously always hardcoded 'INR'; a real foreign-currency voucher now
 * gets its actual transaction currency and rate. Account (added 2026-09-05)
 * is the inventory line's own ACCOUNTINGALLOCATIONS.LIST ledger — the real
 * Sales/revenue account this line posted against, not a guess. Discount
 * (added 2026-09-05) is the inventory line's own flat DISCOUNT percentage,
 * already part of the same list this project has fetched all along. Due
 * Date (added 2026-09-05) is the party ledger entry's bill-wise credit
 * period added to the voucher date — genuinely unset for this project's own
 * test company (see LedgerTaxSummary.partyBillCreditPeriodDays), correct
 * once a company actually sets one.
 *
 * Item Tax/HSN come from the separately-fetched STOCK_ITEMS job
 * (`itemIndex`, keyed by item name), not parsed off the voucher line itself
 * — Tally's per-line GST detail lives in a deeply nested, highly
 * version-dependent structure (ALLINVENTORYENTRIES.LIST -> GSTDETAILS.LIST)
 * this project deliberately doesn't attempt to parse; the item master's own
 * gstRate (already needed for Item.xlsx) is a more reliable source for the
 * same number. This also means only ONE tax value shows per line (Zoho's
 * template distinguishes Intra/Inter State only on the Item import, not on
 * Invoice/Bill/Credit Note) — deriveIntraStateTax is used as the single
 * "Item Tax" column, a documented simplification: correctly identifying an
 * inter-state (IGST) sale needs the seller's own home state, which nothing
 * in this project extracts today. A service-only row has no item to look
 * up, so it uses the voucher's own posted ledger entries instead (same
 * IGST/CGST/SGST pattern-matching as bill.mapper.ts) — genuinely more
 * accurate where available, but kept as a fallback only, to avoid changing
 * the already-tested item-line behavior above.
 *
 * TCS/TDS were added by porting bill.mapper.ts's ledger-entry
 * classification (`voucher-tax.shared.ts`) — this template has the
 * identical columns reading off the identical ALLLEDGERENTRIES.LIST data
 * Bill.xlsx already used; "TDS Section Code" has no Tally source in either
 * template and stays blank.
 *
 * Branch Name (added 2026-09-10) — voucher.gstRegistration, cross-
 * referenced against Zoho's own official Tally migration tool, then
 * VERIFIED live (see TallyVoucher.gstRegistration's doc comment). Item
 * Type (corrected 2026-09-10) previously hardcoded 'goods' for every
 * inventory line; now reads the item master's own real classification
 * (TallyStockItem.itemType, GSTTYPEOFSUPPLY) — VERIFIED live that 28 of 35
 * real items are actually "Services".
 *
 * PurchaseOrder (added 2026-11-16) is a REAL Zoho column this project never
 * populated before — maps to TallyVoucher.buyerOrderNumber (Tally's own
 * "Buyers Order No."). Everything from 'IRN' onward is NOT part of Zoho's
 * own Invoice.xlsx template (same "review-only columns added past the real
 * template" convention as ledger.mapper.ts's COA additions) — each one
 * named after Tally's own "More Details"/"e-Invoice Details" screen label
 * it corresponds to, VERIFIED live against real Invoice AJP/26-27/6
 * (AlterID 686793) — see TallyVoucher's matching field doc comments for the
 * full evidence. 'Per' is this project's own name for the unit half of
 * Tally's RATE field (e.g. "kgs" in "65.00/kgs") — Zoho's template has no
 * column for it; 'Usage unit' above is the ITEM MASTER's base unit, not
 * necessarily what this specific line was actually sold in.
 *
 * Due Date (improved 2026-11-16): previously sourced ONLY from the party
 * ledger entry's BILLALLOCATIONS.LIST credit period, which VERIFIED live
 * as always null/unset for every real voucher checked on this company —
 * now falls back to the voucher's own flat BASICDUEDATEOFPYMT field
 * ("30 Days" on this exact invoice) when that's the case, via the same
 * resolvePaymentTerms helper ledger-contact.shared.ts already uses for a
 * party ledger's own credit period. The bill-wise value still wins when
 * both are present — it's the more specific, per-bill-allocation source.
 *
 * 'Reference No.' and 'Location / Godown' (added 2026-11-17) reopen two
 * fields this project had previously called genuinely unavailable.
 * Reference No. maps to TallyVoucher.reference — the flat REFERENCE field
 * was already being fetched and parsed (bill.mapper.ts/credit-note.mapper.ts
 * already use the same field as "Purchase Order Number"/"Reference#"), it
 * had just never been surfaced on Invoice.xlsx. Location / Godown maps to
 * the new per-line TallyInventoryEntry.godown — VERIFIED live against a
 * full day's real traffic (214 vouchers, 2026-04-01) that it's populated on
 * 887/888 real inventory lines, once the nested BatchAllocations.List is
 * explicitly dotted-FETCHed (same quirk as InvoiceOrderList/InvoiceDelNotes
 * — a bare AllInventoryEntries.List FETCH does not surface it). The earlier
 * "absent" conclusion had only checked 3 individual vouchers, none of which
 * happened to need a non-default Godown.
 *
 * Dispatch Doc No. (BASICSHIPDOCUMENTNO) and the per-line Item Desc
 * override (BASICUSERDESCRIPTION.LIST, e.g. "24*26"/"BLACK" — a genuine
 * per-sale size/colour/variant note distinct from the stock item master's
 * own Description, VERIFIED live: 49 real inventory lines carry one) were
 * also added 2026-11-17. Item Desc now prefers this per-line override when
 * present, falling back to the item master's Description otherwise — more
 * accurate than the master description alone wherever a line actually has
 * one.
 *
 * Cost Centre/Class, Mode of Payment, Terms of Delivery, and Part No.
 * remain genuinely unavailable on Sales vouchers specifically —
 * reconfirmed 2026-11-17 via a full day's wildcard dump (214 vouchers, all
 * voucher types): Cost Centre IS a real, actively-used Tally feature on
 * this company (COSTCENTREALLOCATIONS.LIST -> NAME, e.g. "Electricity
 * Expenses" on a Journal-type voucher), but nested under
 * AllLedgerEntries.CategoryAllocations.List, two levels deep, and never
 * populated on any Sales/Invoice-type voucher in the sampled day — not a
 * missing-field bug, this company simply doesn't tag cost centres on
 * sales. Mode of Payment/Terms of Delivery/Part No. (the latter already
 * proven unexportable at the StockItem master level, see
 * EnvelopeBuilder.buildStockItemsRequest's doc comment) produced zero
 * matching tags anywhere in the same full-day, all-voucher-types dump.
 * Dispatch Doc No. itself DID resolve a real tag (self-closing, same
 * "proven real, just unset" signal as every other field added on that
 * basis) but was empty on all 214 sampled vouchers too.
 *
 * 'Payment Terms'/'Payment Terms Label' (added 2026-11-17) are REAL Zoho
 * columns (#21-22 of the real 72) this project had computed but never
 * actually written: `creditPeriodDays` below already resolves the exact
 * same "Mode/Term of Payment" value Due Date uses (bill-wise credit period,
 * falling back to BASICDUEDATEOFPYMT) — these two columns were simply never
 * wired to it, same oversight class as PurchaseOrder before 2026-11-16.
 * Same resolvePaymentTerms/'<N> Days' convention customer.mapper.ts/
 * vendor.mapper.ts already use for a ledger's own credit period.
 */
export interface ZohoInvoiceRow {
  'Invoice Number': string;
  'Invoice Date': Date | '';
  'Customer Name': string;
  'Branch Name': string;
  'GST Treatment': string;
  'TCS Tax Name': string;
  'TCS Percentage': number | '';
  'TCS Amount': number | '';
  'GST Identification Number (GSTIN)': string;
  'TDS Name': string;
  'TDS Percentage': number | '';
  'TDS Amount': number | '';
  'Place of Supply': string;
  'Due Date': Date | '';
  'Currency Code': string;
  'Exchange Rate': number;
  Account: string;
  'Item Name': string;
  SKU: string;
  'Item Desc': string;
  'Item Type': string;
  'HSN/SAC': string;
  Quantity: number | '';
  'Usage unit': string;
  'Item Price': number | '';
  Discount: number | '';
  'Item Tax': string;
  'Item Tax Type': string;
  'Item Tax %': number | '';
  Notes: string;
  /** REAL Zoho column, previously always blank — see this interface's doc
   *  comment. */
  PurchaseOrder: string;
  /** This project's own name for the unit half of RATE — see this
   *  interface's doc comment. */
  Per: string;
  'IRN': string;
  'IRN Ack Number': string;
  'IRN Ack Date': string;
  'IRN Cancelled': string;
  'IRN Cancel Date': string;
  'IRN Cancel Reason': string;
  'Price Level': string;
  'Buyer Order Date': string;
  'Buyer Name': string;
  'Buyer Address': string;
  'Consignee Name': string;
  'Consignee GSTIN': string;
  'Consignee State': string;
  'Consignee Pincode': string;
  'Consignee Country': string;
  'Dispatch From Name': string;
  'Dispatch From Address': string;
  'Dispatch From State': string;
  'Dispatch From Pincode': string;
  'Dispatch From Place': string;
  'Dispatched Through': string;
  Destination: string;
  'Delivery Note Number': string;
  'Delivery Note Date': string;
  /** TallyVoucher.reference — already fetched/parsed, never previously
   *  surfaced here; see this interface's doc comment. */
  'Reference No.': string;
  /** TallyInventoryEntry.godown, per line — see this interface's doc
   *  comment. */
  'Location / Godown': string;
  /** TallyVoucher.dispatchDocNumber — see this interface's doc comment. */
  'Dispatch Doc No.': string;
  /** REAL Zoho columns, previously always blank — see this interface's doc
   *  comment. */
  'Payment Terms': number | '';
  'Payment Terms Label': string;
}

export class InvoiceMapper {
  constructor(private readonly itemIndex: StockItemIndex) {}

  toInvoiceRows(vouchers: TallyVoucher[]): ZohoInvoiceRow[] {
    return vouchers.flatMap((voucher) => this.toInvoiceRowsForVoucher(voucher));
  }

  private toInvoiceRowsForVoucher(voucher: TallyVoucher): ZohoInvoiceRow[] {
    const summary = summarizeLedgerEntries(voucher.ledgerEntries, voucher.partyLedgerName);
    const currency = resolveVoucherCurrency(voucher);

    // See this file's doc comment — the bill-wise credit period still wins
    // when both resolve; BASICDUEDATEOFPYMT is the fallback that actually
    // has real data on this company.
    const voucherPaymentTerms = resolvePaymentTerms(voucher.dueDateOfPayment ?? null);
    const creditPeriodDays =
      summary.partyBillCreditPeriodDays ?? (voucherPaymentTerms.days === '' ? null : voucherPaymentTerms.days);

    const common: Pick<
      ZohoInvoiceRow,
      | 'Invoice Number'
      | 'Invoice Date'
      | 'Customer Name'
      | 'Branch Name'
      | 'GST Treatment'
      | 'GST Identification Number (GSTIN)'
      | 'Place of Supply'
      | 'Due Date'
      | 'Currency Code'
      | 'Exchange Rate'
      | 'Notes'
      | 'TCS Tax Name'
      | 'TCS Amount'
      | 'TDS Name'
      | 'TDS Amount'
      | 'PurchaseOrder'
      | 'IRN'
      | 'IRN Ack Number'
      | 'IRN Ack Date'
      | 'IRN Cancelled'
      | 'IRN Cancel Date'
      | 'IRN Cancel Reason'
      | 'Price Level'
      | 'Buyer Order Date'
      | 'Buyer Name'
      | 'Buyer Address'
      | 'Consignee Name'
      | 'Consignee GSTIN'
      | 'Consignee State'
      | 'Consignee Pincode'
      | 'Consignee Country'
      | 'Dispatch From Name'
      | 'Dispatch From Address'
      | 'Dispatch From State'
      | 'Dispatch From Pincode'
      | 'Dispatch From Place'
      | 'Dispatched Through'
      | 'Destination'
      | 'Delivery Note Number'
      | 'Delivery Note Date'
      | 'Reference No.'
      | 'Dispatch Doc No.'
      | 'Payment Terms'
      | 'Payment Terms Label'
    > = {
      'Invoice Number': voucher.voucherNumber ?? '',
      'Invoice Date': tallyDateToJsDate(voucher.date) ?? '',
      'Customer Name': voucher.partyLedgerName ?? '',
      'Branch Name': voucher.gstRegistration ?? '',
      'GST Treatment': resolveGstTreatment(voucher.partyGstin, voucher.partyGstRegistrationType),
      'GST Identification Number (GSTIN)': voucher.partyGstin ?? '',
      'Place of Supply': voucher.placeOfSupply ?? '',
      'Due Date': addDaysToTallyDate(voucher.date, creditPeriodDays),
      'Currency Code': currency.currencyCode,
      'Exchange Rate': currency.exchangeRate,
      Notes: voucher.narration ?? '',
      'TCS Tax Name': summary.tcsName,
      'TCS Amount': summary.tcsAmount,
      'TDS Name': summary.tdsName,
      'TDS Amount': summary.tdsAmount,
      PurchaseOrder: voucher.buyerOrderNumber ?? '',
      IRN: voucher.irn ?? '',
      'IRN Ack Number': voucher.irnAckNumber ?? '',
      'IRN Ack Date': voucher.irnAckDate ?? '',
      'IRN Cancelled': formatYesNo(voucher.isIrnCancelled),
      'IRN Cancel Date': voucher.irnCancelDate ?? '',
      'IRN Cancel Reason': voucher.irnCancelReason ?? '',
      'Price Level': voucher.priceLevel ?? '',
      'Buyer Order Date': voucher.buyerOrderDate ?? '',
      'Buyer Name': voucher.buyerName ?? '',
      'Buyer Address': voucher.buyerAddress ?? '',
      'Consignee Name': voucher.consigneeName ?? '',
      'Consignee GSTIN': voucher.consigneeGstin ?? '',
      'Consignee State': voucher.consigneeState ?? '',
      'Consignee Pincode': voucher.consigneePincode ?? '',
      'Consignee Country': voucher.consigneeCountry ?? '',
      'Dispatch From Name': voucher.dispatchFromName ?? '',
      'Dispatch From Address': voucher.dispatchFromAddress ?? '',
      'Dispatch From State': voucher.dispatchFromState ?? '',
      'Dispatch From Pincode': voucher.dispatchFromPincode ?? '',
      'Dispatch From Place': voucher.dispatchFromPlace ?? '',
      'Dispatched Through': voucher.transporterName ?? '',
      Destination: voucher.finalDestination ?? '',
      'Delivery Note Number': voucher.deliveryNoteNumber ?? '',
      'Delivery Note Date': voucher.deliveryNoteDate ?? '',
      'Reference No.': voucher.reference ?? '',
      'Dispatch Doc No.': voucher.dispatchDocNumber ?? '',
      'Payment Terms': creditPeriodDays ?? '',
      'Payment Terms Label': creditPeriodDays !== null ? `${creditPeriodDays} Days` : '',
    };

    if (voucher.inventoryEntries.length > 0) {
      // TCS/TDS percentages are computed against the invoice's total goods
      // value — the sum of its own inventory lines, same base used for the
      // service-row fallback below.
      const base = round2(voucher.inventoryEntries.reduce((sum, l) => sum + (l.amount ?? 0), 0));

      return voucher.inventoryEntries.map((line) => {
        const item = this.itemIndex.get(line.stockItemName);
        // Prefer the resolved/cascaded effectiveHsnCode/effectiveGstRate
        // over the item's own, possibly-null raw field — fixed 2026-11-21,
        // same bug/fix as StockItemMapper (see its doc comment for the
        // live-verified "Steel Dustbin"/"Plastic" example): an item that
        // inherits its classification from its Stock Group previously wrote
        // blank HSN/SAC and Item Tax here even though the backend had
        // already resolved the real value.
        const effectiveHsnCode = item?.effectiveHsnCode ?? item?.hsnCode ?? null;
        const effectiveGstRate = item?.effectiveGstRate ?? item?.gstRate ?? null;
        const tax = deriveIntraStateTax(effectiveGstRate);

        return {
          ...common,
          'TCS Percentage': percentageOf(summary.tcsAmount, base),
          'TDS Percentage': percentageOf(summary.tdsAmount, base),
          Account: line.accountLedgerName ?? '',
          'Item Name': line.stockItemName,
          SKU: item?.alias ?? '',
          'Item Desc': line.lineDescription || item?.description || '',
          'Item Type': item?.itemType ?? 'goods',
          'HSN/SAC': effectiveHsnCode ?? '',
          Quantity: line.quantity ?? '',
          'Usage unit': item?.baseUnit ?? '',
          'Item Price': line.rate ?? '',
          Per: line.rateUnit ?? '',
          Discount: line.discountPercent ?? '',
          'Item Tax': tax.name,
          'Item Tax Type': tax.name ? TAX_TYPE_ITEM_AMOUNT : '',
          'Item Tax %': tax.rate,
          'Location / Godown': line.godown ?? '',
        };
      });
    }

    // No inventory lines — a genuine, ledger-only Sales voucher (service
    // invoice). Emit exactly one row instead of silently dropping the whole
    // invoice — see bill.mapper.ts's doc comment for the live incident this
    // mirrors.
    if (voucher.ledgerEntries.length === 0) return [];

    const base = summary.nonTaxLedgerTotal;
    const taxAmount = summary.gstAmount ?? '';
    const taxPercentage = percentageOf(taxAmount, base);
    const taxName =
      summary.gstKind && taxPercentage !== '' ? `${summary.gstKind}${taxPercentage}` : '';

    return [
      {
        ...common,
        'TCS Percentage': percentageOf(summary.tcsAmount, base),
        'TDS Percentage': percentageOf(summary.tdsAmount, base),
        Account: summary.nonTaxLedgerName,
        'Item Name': '',
        SKU: '',
        'Item Desc': '',
        'Item Type': 'service',
        'HSN/SAC': '',
        Quantity: '',
        'Usage unit': '',
        'Item Price': base || '',
        Per: '',
        Discount: '',
        'Item Tax': taxName,
        'Item Tax Type': taxName ? TAX_TYPE_ITEM_AMOUNT : '',
        'Item Tax %': taxPercentage,
        'Location / Godown': '',
      },
    ];
  }
}
