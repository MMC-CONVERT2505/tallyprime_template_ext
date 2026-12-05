/**
 * Flattens TallyLedger.additionalAddresses (a repeating list — Tally's "Set/
 * alter multiple mailing details" feature) into separate scalar columns for
 * the RAW Tally Direct export AND the Tally Direct in-app table preview
 * (LEDGERS/CUSTOMER/VENDOR/COA job types — see
 * ExtractionsProcessor.dispatchDerivedLedgers for CUSTOMER/VENDOR; the
 * single-job Excel download and the Full Sync combined workbook also call
 * this directly for every other raw job type) — added 2026-11-21 at explicit
 * request: the generic debug-sheet builder
 * (ExcelGeneratorService.formatDebugCellValue/formatPlainObject) and the
 * frontend's generic DataTable (ResultView.tsx's deriveColumns) were both
 * rendering this array field as one unreadable blob/collapsed-JSON cell, the
 * exact same "nested data invisible in Tally Direct" problem
 * voucher-debug-sheets.builder.ts already fixes for VOUCHERS — this is the
 * LEDGERS-shaped counterpart.
 *
 * UPDATE 2026-11-21: the first version of this fix joined every entry's own
 * value for a given field into ONE cell with "; " (e.g. two branch offices'
 * cities both landing in a single "additionalCity" cell as "Gurgaon;
 * Lucknow") — explicitly corrected at the user's request: each additional
 * address now gets its OWN underscore-numbered set of columns instead
 * (additionalAddress_1/additionalCity_1/.../additionalGstRegistrationType_1,
 * then _2 for a second address, and so on) — one address's data is never
 * split across a "; "-joined cell shared with another address's data. A
 * ledger with only 1 additional address gets only the "_1" columns; a
 * (real, confirmed live) ledger with 2 gets "_1" and "_2"; the sheet's
 * actual column count is however many additional addresses the single
 * worst-case ledger in the batch has — rows with fewer entries just leave
 * the higher-numbered columns blank (the same way the generic debug-sheet
 * writer, and the frontend's deriveColumns, already handle any row missing
 * a key other rows have) — there is deliberately no fixed/capped number of
 * slots: the column count scales with the real data, never silently
 * truncating a ledger with more addresses than any test fixture anticipated.
 *
 * Deliberately a DIFFERENT, more exhaustive split than
 * ledger-contact.shared.ts's splitAdditionalAddresses (used by
 * CustomerMapper/VendorMapper for the real, column-count-constrained Zoho
 * Customer.xlsx/Vendor.xlsx templates, which bundles contact-ish fields into
 * one "Additional Address Contact Details" column, joined across entries):
 * the raw Tally Direct export has no fixed-template column constraint, so
 * every sub-field Tally's own "Mailing Details for: <name>" screen shows
 * gets its own column, including GSTIN — a real, valuable value a user
 * screenshot showed being silently buried in the old combined blob.
 */

interface AdditionalAddressEntry {
  addressName?: string | null;
  address?: string | null;
  state?: string | null;
  country?: string | null;
  pincode?: string | null;
  city?: string | null;
  contactPerson?: string | null;
  phone?: string | null;
  mobile?: string | null;
  fax?: string | null;
  email?: string | null;
  panNumber?: string | null;
  tinNumber?: string | null;
  cstNumber?: string | null;
  gstin?: string | null;
  gstRegistrationType?: string | null;
}

/** One address entry's own fields, written under columns suffixed with
 *  "_" + its 1-based position (`n`) — e.g. entry index 0 ->
 *  "additionalAddress_1", entry index 1 -> "additionalAddress_2". Blank (not
 *  omitted) for a sub-field this specific entry doesn't have, so every
 *  "..._N" column group has the same 16 keys regardless of which entry it
 *  came from. */
function flattenOneEntry(entry: AdditionalAddressEntry, n: number): Record<string, string> {
  return {
    [`additionalAddress_${n}`]: (entry.address ?? '').replace(/\n/g, ', '),
    [`additionalCity_${n}`]: entry.city ?? '',
    [`additionalState_${n}`]: entry.state ?? '',
    [`additionalCountry_${n}`]: entry.country ?? '',
    [`additionalPincode_${n}`]: entry.pincode ?? '',
    [`additionalAddressName_${n}`]: entry.addressName ?? '',
    [`additionalContactPerson_${n}`]: entry.contactPerson ?? '',
    [`additionalPhone_${n}`]: entry.phone ?? '',
    [`additionalMobile_${n}`]: entry.mobile ?? '',
    [`additionalFax_${n}`]: entry.fax ?? '',
    [`additionalEmail_${n}`]: entry.email ?? '',
    [`additionalPanNumber_${n}`]: entry.panNumber ?? '',
    [`additionalTinNumber_${n}`]: entry.tinNumber ?? '',
    [`additionalCstNumber_${n}`]: entry.cstNumber ?? '',
    [`additionalGstin_${n}`]: entry.gstin ?? '',
    [`additionalGstRegistrationType_${n}`]: entry.gstRegistrationType ?? '',
  };
}

function flattenEntries(addresses: AdditionalAddressEntry[]): Record<string, string> {
  return addresses.reduce<Record<string, string>>(
    (acc, entry, index) => ({ ...acc, ...flattenOneEntry(entry, index + 1) }),
    {},
  );
}

/**
 * Applied generically to every raw debug-export row (LEDGERS/CUSTOMER/
 * VENDOR/COA and anything else that happens to carry this field) — a row
 * with no `additionalAddresses` array (every other master type: STOCK_ITEMS,
 * GROUPS, ...) passes through completely unchanged, so this is safe to call
 * unconditionally rather than needing a job-type/entity-type name check. A
 * row whose `additionalAddresses` is present but genuinely empty (`[]`) has
 * the raw key removed and contributes zero numbered columns of its own —
 * consistent with every other row, and avoids a stray leftover
 * "additionalAddresses" column existing alongside the numbered ones purely
 * because one row in the batch happened to have none.
 */
export function flattenAdditionalAddressesInRawRows(
  rows: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  return rows.map((row) => {
    const addresses = row.additionalAddresses;
    if (!Array.isArray(addresses)) return row;
    const { additionalAddresses: _ignored, ...rest } = row;
    return { ...rest, ...flattenEntries(addresses as AdditionalAddressEntry[]) };
  });
}
