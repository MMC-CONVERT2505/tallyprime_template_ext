import { TallyLedger } from '../tally/interfaces/tally.interfaces';

/**
 * Small helpers shared by CustomerMapper and VendorMapper — both derive from
 * the same enriched Ledger fetch and need the same two conversions.
 */

/**
 * Zoho's GST Treatment enum, keyed by Tally's own GSTREGISTRATIONTYPE value
 * — cross-referenced against Zoho's own official Tally migration tool
 * (ZFMigrationTool-v1.9's col_value_mapping.yml carries this exact table),
 * then VERIFIED live against COREDGE.IO INDIA PRIVATE LIMITED: this
 * company's real ledgers/vouchers actually carry "Regular" (business_gst),
 * "Unregistered/Consumer" (business_none), and "Unknown" (falls to the
 * catch-all below) — Composition/SEZ/Government-TDS/Deemed-Export/Export
 * rows exist in the table for completeness (a real Tally option this
 * company simply doesn't use) but aren't independently confirmed against
 * this company's own data since it has none of those.
 *
 * This replaces an earlier, cruder version of this function that inferred
 * GST Treatment from GSTIN presence alone (`gstin ? 'business_gst' :
 * 'consumer'`) — that silently mapped every real "Unregistered/Consumer"
 * ledger/voucher (470 of 1,409 ledgers; 113 of 602 sampled vouchers) to
 * Zoho's "consumer" (an end retail individual) instead of the correct
 * "business_none" (a registered business that just isn't GST-registered) —
 * two different Zoho GST treatments with different tax/reporting
 * implications.
 */
const GST_TREATMENT_BY_REGISTRATION_TYPE: Record<string, string> = {
  Regular: 'business_gst',
  Composition: 'business_registered_composition',
  'Unregistered/Consumer': 'business_none',
  'Government entity / TDS': 'tax_deductor',
  'Regular - SEZ': 'business_sez',
  'Regular-Deemed Exporter': 'deemed_export',
  'Regular-Exports (EOU)': 'overseas',
};

/**
 * `registrationType` is Tally's own GSTREGISTRATIONTYPE (see TallyLedger.
 * gstRegistrationType/TallyVoucher.partyGstRegistrationType's doc
 * comments) — the real classification, checked first. Falls back to the
 * GSTIN-presence heuristic only when no registration type was found at all
 * (a ledger/voucher with no LEDGSTREGDETAILS.LIST entry whatsoever), and
 * finally to Zoho's own documented default ("consumer") for anything else,
 * including Tally's literal "Unknown" registration type — matching Zoho's
 * own tool's `_else: "consumer"` catch-all.
 */
export function resolveGstTreatment(
  gstin: string | null,
  registrationType: string | null,
): string {
  if (registrationType && GST_TREATMENT_BY_REGISTRATION_TYPE[registrationType]) {
    return GST_TREATMENT_BY_REGISTRATION_TYPE[registrationType];
  }
  if (!registrationType && gstin) return 'business_gst';
  return 'consumer';
}

/**
 * Mirrors Zoho's own official tool's CxPmtTermsValueHandler: only a value
 * in " Days" form is processed (VERIFIED live: TallyLedger.creditPeriod's
 * one real example, "Sachin", came back as a bare "20" via this project's
 * NATIVEMETHOD fetch — handled here as equivalent to "20 Days" — but
 * Zoho's own reference handler explicitly strips a " Days" suffix too, so
 * a differently-configured ledger/Tally build that emits it that way is
 * also handled). Anything else (a specific date, "Advance", blank) is left
 * blank on both columns rather than guessed — matching this project's
 * "Unused by this company" / Zoho's own documented "we will process only
 * Payment Terms with Days format" limitation.
 */
export function resolvePaymentTerms(creditPeriod: string | null): {
  days: number | '';
  label: string;
} {
  if (!creditPeriod) return { days: '', label: '' };
  const match = /^(\d+)(?:\s*Days)?$/i.exec(creditPeriod.trim());
  if (!match) return { days: '', label: '' };
  const days = Number(match[1]);
  return { days, label: `${days} Days` };
}

/**
 * Tally's OPENINGBALANCE sign encodes Dr/Cr (negative = Debit — see
 * ledger.mapper.ts's identical convention). Zoho's Customer/Vendor Opening
 * Balance column is a plain magnitude with no separate Dr/Cr column, unlike
 * the Chart of Accounts import.
 */
export function resolveOpeningBalanceMagnitude(openingBalance: number | null): number | '' {
  return openingBalance !== null ? Math.abs(openingBalance) : '';
}

/**
 * TallyLedger.billingAddress is every ADDRESS.LIST line already joined with
 * '\n' (see response.parser.ts's readAddressList) — a single field, because
 * that's what this project's other consumers (COA has no address column at
 * all; the combined value was previously the only thing written anywhere).
 * Customer.xlsx/Vendor.xlsx actually have TWO address columns (Billing
 * Address, Billing Street2), matching Tally's own multi-line reality more
 * closely than cramming everything into one cell — added 2026-09-05. The
 * first line is the primary line; any further lines join into Street2 with
 * ", " (a single-line field on the Zoho side, unlike Tally's own list).
 */
export function splitBillingAddress(address: string | null): { line1: string; line2: string } {
  if (!address) return { line1: '', line2: '' };
  const [line1, ...rest] = address.split('\n');
  return { line1: line1 ?? '', line2: rest.join(', ') };
}

/** Tally's own "Yes"/"No" display convention for a boolean field, blank
 *  (not "No") when the field itself was never fetched/absent — added
 *  2026-11-11 for the new TDS/TCS/cost-centre boolean columns shared by
 *  CustomerMapper/VendorMapper. */
export function formatYesNo(value: boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  return value ? 'Yes' : 'No';
}

/** One entry of TallyLedger.additionalAddresses — see that field's own doc
 *  comment for the full live-verification evidence behind each sub-field. */
type AdditionalAddressEntry = {
  addressName: string | null;
  address: string | null;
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
};

export interface SplitAdditionalAddresses {
  address: string;
  city: string;
  state: string;
  country: string;
  pincode: string;
  /** Everything Tally's "Mailing Details for: <name>" screen shows beyond
   *  the 5 location columns (addressName label, contact person/phone/
   *  mobile/fax/email/GSTIN/PAN/TIN/CST) — kept in one column rather than
   *  dropped, same "don't fabricate, don't discard real data" standard as
   *  every other mapper in this project. */
  contactDetails: string;
}

const EMPTY_SPLIT_ADDITIONAL_ADDRESSES: SplitAdditionalAddresses = {
  address: '',
  city: '',
  state: '',
  country: '',
  pincode: '',
  contactDetails: '',
};

/** Joins one sub-field across every address entry — multiple entries
 *  (e.g. two branch offices) join with "; ", same separator already used
 *  for the combined Additional Address Contact Details column below;
 *  entries where this specific sub-field is blank are skipped, not written
 *  as an empty placeholder. */
function joinAcrossEntries(
  entries: AdditionalAddressEntry[],
  pick: (entry: AdditionalAddressEntry) => string | null | undefined,
): string {
  return entries
    .map((e) => pick(e)?.trim())
    .filter((s): s is string => Boolean(s))
    .join('; ');
}

/**
 * TallyLedger.additionalAddresses (LEDMULTIADDRESSLIST.LIST — Tally's "Set/
 * alter multiple mailing details" feature) split into separate Address/
 * City/State/Country/Pincode columns — added 2026-11-21, replacing the
 * single combined "Additional Addresses" cell (formatAdditionalAddresses)
 * at explicit request: each location field needs its own Customer.xlsx/
 * Vendor.xlsx column rather than being crammed into one cell. A ledger
 * with MULTIPLE additional addresses (e.g. two branch offices) joins each
 * field across entries with "; ", in the same entry order, so "Additional
 * City" entry N corresponds to "Additional Address" entry N — the same
 * "flatten a Tally list, don't fabricate a single-entry assumption"
 * convention this project already used for the combined cell. The
 * address's own multi-line text is flattened with ", " first (Zoho's
 * columns are single-line, matching splitBillingAddress's own Street2
 * convention), then joined across entries with "; ".
 *
 * Contact-ish fields (addressName label, contact person/phone/mobile/fax/
 * email/GSTIN/PAN/TIN/CST) — real data this project's earlier combined
 * column captured and that would otherwise be silently dropped by this
 * split — are kept in a 6th `contactDetails` column rather than discarded.
 */
export function splitAdditionalAddresses(
  addresses: AdditionalAddressEntry[] | undefined,
): SplitAdditionalAddresses {
  if (!addresses || addresses.length === 0) return EMPTY_SPLIT_ADDITIONAL_ADDRESSES;

  const contactDetails = addresses
    .map((a) => {
      const name = a.addressName?.trim();
      const bits = [
        a.contactPerson && `Contact: ${a.contactPerson}`,
        a.phone && `Phone: ${a.phone}`,
        a.mobile && `Mobile: ${a.mobile}`,
        a.fax && `Fax: ${a.fax}`,
        a.email && `Email: ${a.email}`,
        a.gstin && `GSTIN: ${a.gstin}`,
        a.panNumber && `PAN: ${a.panNumber}`,
        a.tinNumber && `TIN: ${a.tinNumber}`,
        a.cstNumber && `CST: ${a.cstNumber}`,
      ].filter((s): s is string => Boolean(s));
      return [name, ...bits].filter((s): s is string => Boolean(s)).join(', ');
    })
    .filter((s) => s !== '')
    .join('; ');

  return {
    address: joinAcrossEntries(addresses, (a) => a.address?.replace(/\n/g, ', ')),
    city: joinAcrossEntries(addresses, (a) => a.city),
    state: joinAcrossEntries(addresses, (a) => a.state),
    country: joinAcrossEntries(addresses, (a) => a.country),
    pincode: joinAcrossEntries(addresses, (a) => a.pincode),
    contactDetails,
  };
}

/**
 * Resolves the ACTUAL "Default WhatsApp No" value for Customer.xlsx/
 * Vendor.xlsx — see TallyLedger.defaultWhatsAppNumber's doc comment for the
 * live correction this fixes (the column previously showed the literal
 * label text, e.g. "Primary Mobile No.", with no number).
 *
 * The resolution itself (own PHONENUMBER, a bare-digit label, or falling
 * back to the ledger's own `mobile` for the "Primary Mobile No." label/
 * empty-CONTACTDETAILS cases) moved INTO the parser as of 2026-11-18 (see
 * TallyResponseParser.readDefaultWhatsAppNumber's doc comment) specifically
 * so Tally Direct's own raw Customer/Vendor export shows the resolved
 * number too, not just this Zoho-mapped one — this is now a thin
 * `?? ''` accessor, kept as its own function only so both call sites
 * (customer.mapper.ts/vendor.mapper.ts) share one place to update if that
 * ever changes again.
 */
export function resolveDefaultWhatsAppNumber(
  ledger: Pick<TallyLedger, 'defaultWhatsAppNumber'>,
): string {
  return ledger.defaultWhatsAppNumber ?? '';
}
