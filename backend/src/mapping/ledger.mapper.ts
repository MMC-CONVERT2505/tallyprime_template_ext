import { TallyGstRateDetail, TallyLedger } from '../tally/interfaces/tally.interfaces';
import { ACCOUNT_TYPE_BY_STANDARD_GROUP, DEFAULT_ACCOUNT_TYPE } from './account-type.map';
import { GroupHierarchyResolver } from './group-hierarchy.resolver';

/**
 * Zoho Books "Chart of Accounts" import columns — taken from the real
 * template (Master and Invoice or Bill/COA.xlsx, sheet "sample_accounts"),
 * not guessed. `Account Code`/`Account #` have no Tally-side source and are
 * always left blank rather than fabricated. `Currency` defaults to 'INR' — a
 * currency code, not a financial value — since every company this project
 * targets is India/GST-context; this project doesn't extract a currency
 * master (no Zoho template exists for one either, see zoho-entity.map.ts).
 *
 * Everything from `Master ID` onward is NOT part of Zoho's own import
 * template — these are extra, review-only columns added 2026-11-10 in
 * response to a user report that this exact data (MasterID, GST/HSN
 * classification, bank configuration) was already captured on `TallyLedger`
 * but never surfaced here, the sheet they actually open to review a COA
 * export. Each one is named after Tally's own "Ledger Alteration" screen
 * label it corresponds to (VERIFIED live against two real records: Ledger
 * "20101 10 AMP 1 WAY SWITCH -FIANA"/MasterID 2559, Group "Advance for
 * Land-CP3"/MasterID 15622 — see TallyLedger.hsnSourceOfDetails' doc
 * comment), not invented. `Description` above stays the ledger's own free-
 * text narration (the real Zoho column) — HSN's description is a DIFFERENT
 * piece of data and gets its own `HSN/SAC Description` column below rather
 * than overloading that one.
 *
 * `Client Code` — a field Tally's own UI shows on this same Bank Account
 * Details screen — is still deliberately NOT a column here: CLIENTCODE is
 * now confirmed a real, readable field (see TallyLedger.clientCode's doc
 * comment), but every one of this company's 8,195 real ledgers has it
 * unset, so a column here would always be blank in practice. The Direct
 * Tally COA function (raw TallyLedger passthrough, not this Zoho mapping)
 * already surfaces it under its native name for whoever wants to check.
 */
export interface ZohoAccountRow {
  'Account Name': string;
  'Account Code': string;
  Description: string;
  'Account Type': string;
  'Parent Account': string;
  'Account #': string;
  Currency: string;
  'Opening Balance': number | '';
  'Debit or Credit': string;
  'Master ID': number | '';
  /** Immediate parent group, with its own parent in parens when one exists
   *  — matches Tally's own "Under: X / (Y)" display exactly (e.g. "Bank
   *  Accounts (Current Assets)"). Distinct from `Parent Account` above
   *  (the real Zoho import column, kept as the bare single-level name so
   *  Zoho's importer sees exactly what it expects). */
  Under: string;
  /** SRCOFHSNDETAILS — "Specify Details Here" (this ledger has its own
   *  explicit HSN) or "As per Company/Group" (inherits). */
  'HSN/SAC Details': string;
  'HSN/SAC': string;
  'HSN/SAC Description': string;
  /** SRCOFGSTDETAILS — same two values as HSN/SAC Details, independently
   *  settable. */
  'GST Rate Details': string;
  'Taxability Type': string;
  'GST Rate': number | '';
  /** Per-duty-head breakdown behind the single GST Rate above (e.g. "CGST
   *  9%, SGST/UTGST 9%, IGST 18%") — extra detail beyond what Tally's UI
   *  shows as a single screen field, kept for reviewers who want the split. */
  'GST Rate Breakdown': string;
  'Type of Supply': string;
  'IFSC Code': string;
  'Account Holder Name': string;
  Branch: string;
  'SWIFT Code': string;
  'BSR Code': string;
  'Bank Name': string;
  'Bank Account Number': string;
}

const DEFAULT_CURRENCY_CODE = 'INR';

/** Ledgers whose direct parent is one of these become Customer/Vendor/Tax
 *  instead — matches the reference tool's entity_cr filter exactly:
 *  `PARENT not in ('Duties & Taxes', 'Sundry Debtors', 'Sundry Creditors')`.
 *  Customer/Vendor mappers (customer.mapper.ts/vendor.mapper.ts) are the
 *  inverse of this same classification — see resolveAccountClassification. */
const EXCLUDED_DIRECT_PARENTS = new Set(['Sundry Debtors', 'Sundry Creditors', 'Duties & Taxes']);

export class LedgerMapper {
  constructor(private readonly hierarchy: GroupHierarchyResolver) {}

  /** Only the ledgers that belong in the Zoho "Account" (Chart of Accounts)
   *  import — Customer/Vendor/Tax-bound ledgers are silently excluded here,
   *  not mis-mapped, since those targets have their own mappers. */
  toAccountRows(ledgers: TallyLedger[]): ZohoAccountRow[] {
    return ledgers
      .filter((l) => !EXCLUDED_DIRECT_PARENTS.has(l.parent ?? ''))
      .map((l) => this.toAccountRow(l));
  }

  private toAccountRow(ledger: TallyLedger): ZohoAccountRow {
    const accountType = this.resolveAccountType(ledger);
    const amount = ledger.openingBalance;

    return {
      'Account Name': ledger.name,
      'Account Code': '',
      Description: ledger.description ?? '',
      'Account Type': accountType,
      'Parent Account': ledger.parent ?? '',
      'Account #': '',
      Currency: DEFAULT_CURRENCY_CODE,
      // Tally's OPENINGBALANCE sign already encodes Dr/Cr (negative = Debit,
      // per the reference DSL's own inline comment) — Zoho wants the
      // magnitude and the sign split into a separate column. The real
      // template has a single Opening Balance column for every account type
      // (bank/cash included) — no split "Payment Account OB" column exists.
      'Opening Balance': amount !== null ? Math.abs(amount) : '',
      'Debit or Credit': amount !== null ? (amount < 0 ? 'Debit' : 'Credit') : '',
      'Master ID': ledger.masterId ?? '',
      Under: this.formatUnder(ledger.parent),
      'HSN/SAC Details': ledger.hsnSourceOfDetails ?? '',
      'HSN/SAC': ledger.hsnCode ?? '',
      'HSN/SAC Description': ledger.hsnDescription ?? '',
      'GST Rate Details': ledger.gstSourceOfDetails ?? '',
      'Taxability Type': ledger.gstTaxability ?? '',
      'GST Rate': ledger.gstRate ?? '',
      'GST Rate Breakdown': this.formatGstRateBreakdown(ledger.gstRateDetails),
      'Type of Supply': this.formatItemType(ledger.itemType),
      'IFSC Code': ledger.ifscCode ?? '',
      'Account Holder Name': ledger.accountHolderName ?? '',
      Branch: ledger.branchName ?? '',
      'SWIFT Code': ledger.swiftCode ?? '',
      'BSR Code': ledger.bsrCode ?? '',
      'Bank Name': ledger.bankName ?? '',
      'Bank Account Number': ledger.bankAccountNumber ?? '',
    };
  }

  private resolveAccountType(ledger: TallyLedger): string {
    const standardGroup = this.hierarchy.resolveToStandardGroup(ledger.parent);
    return (standardGroup && ACCOUNT_TYPE_BY_STANDARD_GROUP[standardGroup]) ?? DEFAULT_ACCOUNT_TYPE;
  }

  /** "Bank Accounts (Current Assets)" — immediate parent plus its own
   *  parent in parens, matching Tally's own "Under" display exactly. Just
   *  the immediate parent when it has no parent of its own (a standard
   *  root group); blank when the ledger itself has no parent. */
  private formatUnder(parent: string | null): string {
    if (!parent) return '';
    const grandparent = this.hierarchy.getParent(parent);
    return grandparent ? `${parent} (${grandparent})` : parent;
  }

  private formatItemType(itemType: TallyLedger['itemType']): string {
    if (itemType === 'goods') return 'Goods';
    if (itemType === 'service') return 'Services';
    return '';
  }

  /** "CGST 9%, SGST/UTGST 9%, IGST 18%" — a duty head Tally reports as "Not
   *  Applicable" (no rate at all, see TallyGstRateDetail's doc comment)
   *  renders as "<head>: N/A" rather than being silently dropped. */
  private formatGstRateBreakdown(details: TallyGstRateDetail[] | undefined): string {
    if (!details || details.length === 0) return '';
    return details.map((d) => (d.rate !== null ? `${d.dutyHead} ${d.rate}%` : `${d.dutyHead}: N/A`)).join(', ');
  }
}
