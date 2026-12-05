import { TallyStockItem } from '../tally/interfaces/tally.interfaces';
import { deriveInterStateTax, deriveIntraStateTax } from './gst-rate.shared';

/**
 * Zoho Books "Item" import columns actually populated by this project today
 * — taken from the real template (Master and Invoice or Bill/Item.xlsx,
 * sheet "Item"), which has 67 columns total; only the subset Tally's
 * currently-extracted StockItem fields can genuinely supply is listed here.
 * Rate/Purchase Rate are left blank rather than guessed — Tally DOES have a
 * Price List feature that could supply them, confirmed live 2026-09-05 to
 * genuinely be unconfigured on this company (STANDARDPRICELIST.LIST/
 * STANDARDCOSTLIST.LIST came back empty for every item, a real field with no
 * data rather than a wrong one).
 *
 * SKU (added 2026-09-05) — the template has both a "SKU" and a separate
 * "Alias Name" column; both get the same TallyStockItem.alias value. Not a
 * duplication invented here — invoice.mapper.ts/bill.mapper.ts/
 * credit-note.mapper.ts already treat this exact field as each of THEIR
 * templates' own "SKU" column, so leaving Item.xlsx's own "SKU" blank while
 * "Alias Name" carries the same value was the actual inconsistency.
 *
 * Account/Purchase Account/Inventory Valuation Method (added 2026-09-12) —
 * see TallyStockItem.salesAccount/purchaseAccount/inventoryValuationMethod's
 * doc comments. An earlier pass wrongly attributed Account/Purchase Account
 * to the unconfigured Price List fields above — they're actually a
 * different Tally concept (SALESLIST.LIST/PURCHASELIST.LIST, the item's
 * default ledger allocation), confirmed real but likewise unconfigured for
 * every item on this company.
 *
 * "Exemption Reason" investigated 2026-09-12, confirmed genuinely absent:
 * fetched GSTDETAILS.LIST's FULL structure live for a real Exempt item
 * (TAXABILITY/SRCOFGSTDETAILS/GSTINELIGIBLEITC/STATEWISEDETAILS.LIST) — no
 * free-text or coded exemption-reason field exists anywhere in it, unlike
 * the sibling fields this project already reads from the same list.
 */
export interface ZohoItemRow {
  'Item Name': string;
  SKU: string;
  'Alias Name': string;
  Description: string;
  'HSN/SAC': string;
  /**
   * Added 2026-11-21 — Tally's own "Source of details" row (shown under
   * "HSN/SAC & Related Details" once the top-level selector reads "As per
   * Company/Stock Group"), from TallyStockItem.effectiveHsnSourceName. New
   * columns, appended past the real template's own 67 — same "review-only
   * columns past the real Zoho header row" precedent this project already
   * uses elsewhere (e.g. ledger.mapper.ts's COA additions).
   */
  'HSN/SAC Source': string;
  'GST Rate Source': string;
  Account: string;
  'Purchase Account': string;
  'Inventory Valuation Method': string;
  'Usage unit': string;
  'Opening Stock': number | '';
  'Opening Stock Value': number | '';
  'Stock On Hand': number | '';
  /**
   * Zoho's real "Item Type" column on this template is a *usage-scope*
   * concept ("Sales and Purchases" / "Sales" / "Purchases"), not goods/
   * service — confirmed against Zoho's own official Tally migration tool
   * (ZFMigrationTool-v1.9's xml_to_csv_config.yml defaults this exact
   * column to `"Sales and Purchases"`) and against the real template's own
   * two separate columns (this one at column 60, "Product Type" below at
   * column 27 — easy to conflate since Tally has no such usage-scope
   * concept at all). An earlier version of this mapper wrote 'goods' here,
   * which was never a valid value for this column. No per-item Sales-only/
   * Purchases-only signal exists in TallyStockItem (Account/Purchase
   * Account are confirmed unconfigured for every item on this company —
   * see the class doc comment), so "Sales and Purchases" is the correct,
   * Zoho-documented default rather than a guess.
   */
  'Item Type': string;
  /**
   * Added 2026-09-10 — the real goods/service classification, from
   * TallyStockItem.itemType (GSTTYPEOFSUPPLY). Previously entirely
   * unmapped (this template column was missed by an earlier audit that
   * conflated it with the "Item Type" column above). VERIFIED live: 28 of
   * 35 real items are "Services", only 6 "Goods" — defaults to 'goods' for
   * the remainder, matching Zoho's own tool's documented default for a
   * blank GSTTYPEOFSUPPLY.
   */
  'Product Type': string;
  /** No per-item active/inactive flag exists in TallyStockItem yet; a stock
   *  item just extracted from a live company is overwhelmingly likely to be
   *  in current use, so 'Active' is a reasonable default rather than an
   *  invented fact — same reasoning as ledger.mapper.ts's Currency default. */
  Status: string;
  /** Added 2026-09-05 — TallyStockItem.gstTaxability ("Taxable"/"Exempt"),
   *  VERIFIED live: 10 of 35 real items were explicitly Exempt, not merely
   *  unclassified — a plain boolean, distinct from the Intra/Inter State Tax
   *  columns below (which correctly stay blank for an Exempt item; no rate
   *  exists to report). */
  Taxable: boolean | '';
  /** Tally's own taxability value, passed through as-is rather than mapped
   *  to a guessed Zoho enum — see gstTaxability's doc comment. */
  'Taxability Type': string;
  'Intra State Tax Name': string;
  'Intra State Tax Rate': number | '';
  'Intra State Tax Type': string;
  'Inter State Tax Name': string;
  'Inter State Tax Rate': number | '';
  'Inter State Tax Type': string;
  /**
   * Added 2026-09-05 — operational defaults, not fabricated facts: every
   * Tally Stock Item, goods or service (see 'Product Type' above), is
   * usable in both sales and purchase transactions by construction, and
   * Zoho's own item-creation UI defaults a new item to sellable,
   * purchasable, and inventory-tracked unless a user explicitly unchecks
   * one — the same "least surprising assumption absent contrary
   * information" reasoning 'Status: Active' already uses. TallyStockItem
   * has no per-item flag to override any of these with real data yet.
   */
  Sellable: boolean;
  Purchasable: boolean;
  'Track Inventory': boolean;
}

export class StockItemMapper {
  toItemRows(items: TallyStockItem[]): ZohoItemRow[] {
    return items.map((item) => this.toItemRow(item));
  }

  private toItemRow(item: TallyStockItem): ZohoItemRow {
    // Prefer the resolved/cascaded value (effectiveHsnCode/effectiveGstRate/
    // effectiveGstTaxability — set by MasterExtractionService.getStockItems'
    // Stock-Group-parent-chain walk) over the item's own, possibly-null raw
    // field. Fixed 2026-11-21: this mapper previously read the RAW fields
    // directly, so any item that inherits its classification from its Stock
    // Group (Tally's own "As per Company/Stock Group" selector — the common
    // case, not an edge case) wrote blank HSN/SAC and Tax columns even
    // though the backend had already resolved the real value. VERIFIED live
    // on Stock Item "Steel Dustbin" (MasterID 6413): own hsnCode/gstRate
    // both null, but its parent Stock Group "Plastic" resolves HSN "3923",
    // Taxable, 18% — exactly what Tally's own UI shows under "Source of
    // details: Plastic". `?? item.x` kept as a fallback for any caller that
    // bypasses getStockItems' enrichment (e.g. calling mapStockItems/this
    // mapper directly in a test) and so never gets the effective* fields at
    // all — same optional-field convention as every other effective* field.
    const effectiveHsnCode = item.effectiveHsnCode ?? item.hsnCode ?? null;
    const effectiveGstRate = item.effectiveGstRate ?? item.gstRate ?? null;
    const effectiveGstTaxability = item.effectiveGstTaxability ?? item.gstTaxability ?? null;
    const intra = deriveIntraStateTax(effectiveGstRate);
    const inter = deriveInterStateTax(effectiveGstRate);

    return {
      'Item Name': item.name,
      SKU: item.alias ?? '',
      'Alias Name': item.alias ?? '',
      Description: item.description ?? '',
      'HSN/SAC': effectiveHsnCode ?? '',
      'HSN/SAC Source': item.effectiveHsnSourceName ?? '',
      'GST Rate Source': item.effectiveGstSourceName ?? '',
      Account: item.salesAccount ?? '',
      'Purchase Account': item.purchaseAccount ?? '',
      'Inventory Valuation Method': item.inventoryValuationMethod ?? '',
      'Usage unit': item.baseUnit ?? '',
      'Opening Stock': item.openingBalance ?? '',
      'Opening Stock Value': item.openingValue ?? '',
      // TallyStockItem.closingBalance was already fetched (CLOSINGBALANCE)
      // but never written to this column — confirmed unused elsewhere in
      // this mapper, so wiring it here is a pure gap-fill, not a behavior
      // change to anything already relying on it.
      'Stock On Hand': item.closingBalance ?? '',
      'Item Type': 'Sales and Purchases',
      'Product Type': item.itemType ?? 'goods',
      Status: 'Active',
      Taxable: effectiveGstTaxability ? effectiveGstTaxability.toLowerCase() === 'taxable' : '',
      'Taxability Type': effectiveGstTaxability ?? '',
      'Intra State Tax Name': intra.name,
      'Intra State Tax Rate': intra.rate,
      'Intra State Tax Type': intra.type,
      'Inter State Tax Name': inter.name,
      'Inter State Tax Rate': inter.rate,
      'Inter State Tax Type': inter.type,
      Sellable: true,
      Purchasable: true,
      'Track Inventory': true,
    };
  }
}
