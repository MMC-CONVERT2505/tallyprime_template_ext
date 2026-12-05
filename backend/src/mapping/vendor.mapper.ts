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
 * Zoho Books "Vendor" import columns actually populated by this project —
 * taken from the real template (Master and Invoice or Bill/Vendor.xlsx,
 * sheet "Vendor"). See customer.mapper.ts's doc comment for the same
 * "populate what Tally can genuinely supply, leave the rest blank" rule;
 * Vendor additionally gets Bank Name/Bank Account Number, which Customer.xlsx
 * has no columns for at all. Vendor.xlsx has no "Credit Limit" column
 * (unlike Customer.xlsx) — that's an AR-side concept.
 *
 * Source Of Supply/Billing Attention/Payment Terms/Payment Terms Label/
 * Contact First Name (added 2026-09-10) — see customer.mapper.ts's
 * identical fields' doc comment.
 */
export interface ZohoVendorRow {
  'Display Name': string;
  /** Added 2026-09-05 — see customer.mapper.ts's identical field. */
  'Company Name': string;
  'Source Of Supply': string;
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
  /** Added 2026-09-05 — see customer.mapper.ts's identical field / the
   *  splitBillingAddress doc comment for why this is now its own column
   *  instead of getting silently dropped from the joined address. */
  'Billing Street2': string;
  'Billing State': string;
  'Billing Country': string;
  'Billing Code': string;
  'Opening Balance': number | '';
  Status: string;
  /** Added 2026-09-05 — see customer.mapper.ts's identical field. */
  Notes: string;
  'Bank Name': string;
  'Bank Account Number': string;
  /** Added 2026-09-05 — see customer.mapper.ts's identical fields. */
  Website: string;
  'Conact Display Name': string;
  /** Everything below added 2026-11-11 — see customer.mapper.ts's identical
   *  columns' doc comment for the full live-verification evidence and the
   *  two requested fields deliberately NOT present ("Company Bank"/"Buyer/
   *  Lessee Type"). */
  'Master ID': number | '';
  Fax: string;
  'CC Email': string;
  'Default WhatsApp No': string;
  /** Replaced the single combined "Additional Addresses" cell 2026-11-21 —
   *  see CustomerMapper's identical change / splitAdditionalAddresses' doc
   *  comment for the multi-entry-join convention and why "Additional
   *  Address Contact Details" exists (preserves the label/contact-person/
   *  phone/GSTIN/etc. data the old combined cell also carried). */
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
  'Tally Notes': string;
  'IFSC Code': string;
  'Account Holder Name': string;
  Branch: string;
  'SWIFT Code': string;
  'BSR Code': string;
  'Transaction Type': string;
  /** See customer.mapper.ts's identical column's doc comment — same
   *  reasoning, same live verification (0 genuine overrides across all
   *  8,195 real ledgers on this company). */
  'TDS Percentage': number | '';
  /** Added 2026-11-14 — see customer.mapper.ts's identical columns' doc
   *  comment (same TallyLedger fields, same live verification against the
   *  real "3C SALES & SERVICE PRIVATE LIMITED" vendor this was requested
   *  from: GSTDETAILS.LIST confirmed genuinely empty via a wildcard dump,
   *  wired up anyway for any vendor that does have a rate configured). */
  'Tax Rate': number | '';
  'Taxability Type': string;
  /** Added 2026-11-14 — see customer.mapper.ts's identical columns' doc
   *  comment (same live verification: "Natur Tec India Pvt Ltd
   *  (COMPOSTABLE GRANULE )", hsnCode "39206999"). */
  'HSN/SAC': string;
  'HSN/SAC Description': string;
}

/** Hardcoded — see customer.mapper.ts's identical constant doc comment for
 *  why (CURRENCYNAME confirmed live not to resolve at the Ledger level). */
const DEFAULT_CURRENCY_CODE = 'INR';

export class VendorMapper {
  constructor(private readonly hierarchy: GroupHierarchyResolver) {}

  /** Only ledgers resolving to Sundry Creditors — the exact inverse of
   *  LedgerMapper's EXCLUDED_DIRECT_PARENTS carve-out for this group. */
  toVendorRows(ledgers: TallyLedger[]): ZohoVendorRow[] {
    return ledgers
      .filter((l) => this.hierarchy.resolveToStandardGroup(l.parent) === 'Sundry Creditors')
      .map((l) => this.toVendorRow(l));
  }

  private toVendorRow(ledger: TallyLedger): ZohoVendorRow {
    const address = splitBillingAddress(ledger.billingAddress);
    const paymentTerms = resolvePaymentTerms(ledger.creditPeriod);
    const additionalAddress = splitAdditionalAddresses(ledger.additionalAddresses);
    return {
      'Display Name': ledger.name,
      'Company Name': ledger.name,
      'Source Of Supply': ledger.gstPlaceOfSupply ?? '',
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
      Status: 'Active',
      Notes: ledger.description ?? '',
      'Bank Name': ledger.bankName ?? '',
      'Bank Account Number': ledger.bankAccountNumber ?? '',
      Website: ledger.website ?? '',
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
      'Transaction Type': ledger.transactionType ?? '',
      'TDS Percentage': ledger.tdsSpecialRate ? ledger.tdsSpecialRate : '',
      'Tax Rate': ledger.gstRate ?? '',
      'Taxability Type': ledger.gstTaxability ?? '',
      'HSN/SAC': ledger.hsnCode ?? '',
      'HSN/SAC Description': ledger.hsnDescription ?? '',
    };
  }
}
