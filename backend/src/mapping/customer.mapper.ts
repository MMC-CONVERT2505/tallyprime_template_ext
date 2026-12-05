import { TallyLedger } from '../tally/interfaces/tally.interfaces';
import { GroupHierarchyResolver } from './group-hierarchy.resolver';
import {
  formatYesNo,
  resolveDefaultWhatsAppNumber,
  resolveGstTreatment,
  resolveOpeningBalanceMagnitude,
  resolvePaymentTerms,
  splitAdditionalAddresses,
  splitBillingAddress,
} from './ledger-contact.shared';

/**
 * Zoho Books "Customer" import columns actually populated by this project —
 * taken from the real template (Master and Invoice or Bill/Customer.xlsx,
 * sheet "Customer"), which has 65 columns total; only the subset a Tally
 * Sundry Debtors ledger can genuinely supply is listed here. Everything else
 * (Salutation/First/Last Name split, Payment Terms, portal fields — Tally's
 * ledger master has no equivalent) is left blank at write time, not guessed.
 *
 * Website/Credit Limit/Conact Display Name (added 2026-09-05) — see
 * TallyLedger.website's doc comment: real fields, genuinely sparse for this
 * company's data (1/1409 ledgers), correct for any company that fills them
 * in. LedgerContact is a single free-text name — written to Display Name
 * only, not split into First/Last (Tally doesn't structure it that way).
 *
 * Place Of Contact/Billing Attention/Payment Terms/Payment Terms Label/
 * Contact First Name (added 2026-09-10) — cross-referenced against Zoho's
 * own official Tally migration tool, then VERIFIED live against real
 * ledger data; see TallyLedger.gstPlaceOfSupply/mailingName/creditPeriod's
 * doc comments for the exact field names/population counts. Contact First
 * Name reuses the same LEDGERCONTACT value already written to "Conact
 * Display Name" — matching Zoho's own official tool's convention of
 * putting the whole flat name there rather than splitting it; Last Name
 * stays blank (no split is performed).
 */
export interface ZohoCustomerRow {
  'Display Name': string;
  /** Added 2026-09-05 — same value as Display Name. Every ledger this
   *  project extracts as a Customer is a Sundry Debtor, which in real Tally
   *  data is overwhelmingly a registered business name (confirmed against
   *  this project's own live company data — "Rakuten Mobile Inc", "Apeiro
   *  Limited", ...), not an individual; Tally's ledger master has no
   *  separate legal-entity-name field to distinguish the two. */
  'Company Name': string;
  'Place Of Contact': string;
  'Currency Code': string;
  'Contact First Name': string;
  EmailID: string;
  Phone: string;
  MobilePhone: string;
  'Payment Terms': number | '';
  'Payment Terms Label': string;
  'GST Treatment': string;
  'GST Identification Number (GSTIN)': string;
  'PAN Number': string;
  'Billing Attention': string;
  'Billing Address': string;
  /** Added 2026-09-05 — Tally's ADDRESS.LIST is multi-line; the first line
   *  goes to Billing Address, everything after it here instead of being
   *  silently dropped — see splitBillingAddress's doc comment. */
  'Billing Street2': string;
  'Billing State': string;
  'Billing Country': string;
  'Billing Code': string;
  'Opening Balance': number | '';
  Status: string;
  /** Added 2026-09-05 — ledger.description was already fetched (it powers
   *  COA.xlsx) but never written here; Customer.xlsx has no "Description"
   *  column of its own, and Notes is the closest real Zoho equivalent. */
  Notes: string;
  Website: string;
  'Credit Limit': number | '';
  'Conact Display Name': string;
  /**
   * Everything below added 2026-11-11 — review-only columns appended past
   * Zoho's own real Customer.xlsx template header row (same mechanism as
   * ledger.mapper.ts's COA additions), requested against real Sundry
   * Debtor/Creditor ledger screenshots. See TallyLedger's corresponding
   * fields (same names) for the full live-verification evidence; see
   * EnvelopeBuilder.buildLedgersRequest's doc comment for the TDL
   * investigation behind each one. Two requested fields are NOT present
   * here: "Company Bank" (confirmed UI chrome, not a real data field — an
   * empty-dropdown placeholder reading "End of List") and "Buyer/Lessee
   * Type" (searched exhaustively across two real ledgers with TCS actually
   * configured, no matching field found anywhere in Tally's full native
   * field set for either).
   */
  'Master ID': number | '';
  Fax: string;
  'CC Email': string;
  'Default WhatsApp No': string;
  /**
   * Replaced the single combined "Additional Addresses" cell 2026-11-21 —
   * each location field now gets its own column (see
   * splitAdditionalAddresses' doc comment for the multi-entry-join
   * convention); "Additional Address Contact Details" keeps the label/
   * contact-person/phone/GSTIN/etc. data the old combined cell also carried,
   * rather than discarding it.
   */
  'Additional Address': string;
  'Additional City': string;
  'Additional State': string;
  'Additional Country': string;
  'Additional Pincode': string;
  'Additional Address Contact Details': string;
  'Is TDS Deductible': string;
  'TDS Deductee Type': string;
  'TDS Special Rate': number | '';
  'Deduct TDS in Same Voucher': string;
  'Is TCS Applicable': string;
  'Apply Cost Centres for Ledgers': string;
  'MSME Enterprise Type': string;
  'UDYAM Registration Number': string;
  'MSME Activity Type': string;
  /** NARRATION — Tally's own "Notes" row on the Ledger Alteration screen,
   *  distinct from the `Notes` column above (which carries ledger.description
   *  — an existing, deliberate choice predating this pass; see this
   *  interface's own earlier doc comment for why. Kept both rather than
   *  overloading one column and silently dropping the other's data). */
  'Tally Notes': string;
  'IFSC Code': string;
  'Account Holder Name': string;
  Branch: string;
  'SWIFT Code': string;
  'BSR Code': string;
  'Bank Name': string;
  'Bank Account Number': string;
  'Transaction Type': string;
  /**
   * Added 2026-11-12 — writes into Zoho's own REAL "TDS Percentage" column
   * (already present in the template, previously left blank — see this
   * interface's own doc comment on why writing a misleading 0 was avoided).
   * Only populated when tdsSpecialRate is a genuine, explicit NON-ZERO
   * override — VERIFIED live across all 8,195 real ledgers on this company:
   * tdsSpecialRate is uniformly 0 (not one genuine override configured
   * anywhere), and Tally's raw XML always carries "0" rather than an empty
   * tag for this field, so 0 can't be told apart from "never configured" —
   * writing it as a flat percentage would wrongly claim "0% TDS always
   * applies" when it really means "no ledger-level override; the rate
   * depends on the Nature of Payment selected per voucher," something this
   * project has no data for (same reasoning as 'Buyer/Lessee Type's — see
   * this file's own doc comment — but here the GUARD is conditional instead
   * of omitting the column entirely, since a genuine override WOULD be
   * meaningful real data if a company ever configures one).
   */
  'TDS Percentage': number | '';
  /**
   * Added 2026-11-14 — a Sundry Debtor CAN carry its own GST rate/
   * taxability exactly like an expense ledger does for COA (see
   * ledger.mapper.ts's identical 'GST Rate'/'Taxability Type' columns);
   * TallyLedger.gstRate/gstTaxability are already fetched for every ledger
   * regardless of group, just never surfaced here before. Blank on both of
   * this company's two real Customer screenshots this was requested from
   * ("3C SALES & SERVICE PRIVATE LIMITED"/"ADMORE ENTERPRISES") — confirmed
   * via a wildcard NATIVEMETHOD=* dump that GSTDETAILS.LIST is genuinely
   * empty on both — but wired up the same way as every other field here so
   * it reports a real value for any ledger that does have one configured.
   */
  'Tax Rate': number | '';
  'Taxability Type': string;
  /**
   * Added 2026-11-14 alongside 'Tax Rate'/'Taxability Type' — genuinely
   * rare on a Sundry Debtor (0/3,431 real customer ledgers on this company
   * have one; VERIFIED live on a real VENDOR instead, "Natur Tec India Pvt
   * Ltd (COMPOSTABLE GRANULE )", hsnCode "39206999", gstRate/gstTaxability
   * both null for that same ledger — HSN and a GST rate are independently
   * configurable in Tally, not a package deal), but a real column was
   * simply missing for it until now.
   */
  'HSN/SAC': string;
  'HSN/SAC Description': string;
}

/**
 * Every Customer/Vendor row is hardcoded to INR — Zoho's own official Tally
 * migration tool reads a ledger's real currency from a flat CURRENCYNAME
 * field, but that field name was tried live 2026-09-12 (COREDGE.IO INDIA
 * PRIVATE LIMITED) and does NOT resolve at the Ledger level: it came back as
 * the literal string "?" (Tally's own sentinel for an unresolvable
 * expression) for all 1,409 real ledgers, not blank/omitted the way a
 * genuinely nonexistent NATIVEMETHOD does elsewhere in this project. A few
 * plausible alternate names (LEDGERCURRENCYNAME, FORINGCURRNAME,
 * USEFORFOREX) were also tried and silently ignored by Tally (not
 * recognized at all). Left hardcoded rather than guessing a fourth name —
 * this company's real ledgers are believed to be INR-denominated by
 * default anyway (only specific vouchers, not ledgers, carry a foreign
 * currency here — see TallyVoucher.currencyCode).
 */
const DEFAULT_CURRENCY_CODE = 'INR';

export class CustomerMapper {
  constructor(private readonly hierarchy: GroupHierarchyResolver) {}

  /** Only ledgers resolving to Sundry Debtors — the exact inverse of
   *  LedgerMapper's EXCLUDED_DIRECT_PARENTS carve-out for this group. */
  toCustomerRows(ledgers: TallyLedger[]): ZohoCustomerRow[] {
    return ledgers
      .filter((l) => this.hierarchy.resolveToStandardGroup(l.parent) === 'Sundry Debtors')
      .map((l) => this.toCustomerRow(l));
  }

  private toCustomerRow(ledger: TallyLedger): ZohoCustomerRow {
    const address = splitBillingAddress(ledger.billingAddress);
    const paymentTerms = resolvePaymentTerms(ledger.creditPeriod);
    const additionalAddress = splitAdditionalAddresses(ledger.additionalAddresses);
    return {
      'Display Name': ledger.name,
      'Company Name': ledger.name,
      'Place Of Contact': ledger.gstPlaceOfSupply ?? '',
      'Currency Code': DEFAULT_CURRENCY_CODE,
      'Contact First Name': ledger.contactPersonName ?? '',
      EmailID: ledger.email ?? '',
      Phone: ledger.phone ?? '',
      MobilePhone: ledger.mobile ?? '',
      'Payment Terms': paymentTerms.days,
      'Payment Terms Label': paymentTerms.label,
      'GST Treatment': resolveGstTreatment(ledger.gstin, ledger.gstRegistrationType),
      'GST Identification Number (GSTIN)': ledger.gstin ?? '',
      'PAN Number': ledger.panNumber ?? '',
      'Billing Attention': ledger.mailingName ?? '',
      'Billing Address': address.line1,
      'Billing Street2': address.line2,
      'Billing State': ledger.billingState ?? '',
      'Billing Country': ledger.billingCountry ?? '',
      'Billing Code': ledger.billingPincode ?? '',
      'Opening Balance': resolveOpeningBalanceMagnitude(ledger.openingBalance),
      // No per-ledger active/inactive flag exists in TallyLedger yet — see
      // stock-item.mapper.ts's identical reasoning for defaulting to Active.
      Status: 'Active',
      Notes: ledger.description ?? '',
      Website: ledger.website ?? '',
      'Credit Limit': ledger.creditLimit ?? '',
      'Conact Display Name': ledger.contactPersonName ?? '',
      'Master ID': ledger.masterId ?? '',
      Fax: ledger.fax ?? '',
      'CC Email': ledger.emailCc ?? '',
      'Default WhatsApp No': resolveDefaultWhatsAppNumber(ledger),
      'Additional Address': additionalAddress.address,
      'Additional City': additionalAddress.city,
      'Additional State': additionalAddress.state,
      'Additional Country': additionalAddress.country,
      'Additional Pincode': additionalAddress.pincode,
      'Additional Address Contact Details': additionalAddress.contactDetails,
      'Is TDS Deductible': formatYesNo(ledger.isTdsApplicable),
      'TDS Deductee Type': ledger.tdsDeducteeType ?? '',
      'TDS Special Rate': ledger.tdsSpecialRate ?? '',
      'Deduct TDS in Same Voucher': formatYesNo(ledger.deductTdsInSameVoucher),
      'Is TCS Applicable': formatYesNo(ledger.isTcsApplicable),
      'Apply Cost Centres for Ledgers': formatYesNo(ledger.applyCostCentres),
      'MSME Enterprise Type': ledger.msmeEnterpriseType ?? '',
      'UDYAM Registration Number': ledger.msmeUdyamRegistrationNumber ?? '',
      'MSME Activity Type': ledger.msmeActivityType ?? '',
      'Tally Notes': ledger.notes ?? '',
      'IFSC Code': ledger.ifscCode ?? '',
      'Account Holder Name': ledger.accountHolderName ?? '',
      Branch: ledger.branchName ?? '',
      'SWIFT Code': ledger.swiftCode ?? '',
      'BSR Code': ledger.bsrCode ?? '',
      'Bank Name': ledger.bankName ?? '',
      'Bank Account Number': ledger.bankAccountNumber ?? '',
      'Transaction Type': ledger.transactionType ?? '',
      'TDS Percentage': ledger.tdsSpecialRate ? ledger.tdsSpecialRate : '',
      'Tax Rate': ledger.gstRate ?? '',
      'Taxability Type': ledger.gstTaxability ?? '',
      'HSN/SAC': ledger.hsnCode ?? '',
      'HSN/SAC Description': ledger.hsnDescription ?? '',
    };
  }
}
