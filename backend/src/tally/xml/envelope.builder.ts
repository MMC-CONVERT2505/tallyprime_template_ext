import { Injectable } from '@nestjs/common';
import { SV_EXPORT_FORMAT_XML, TALLY_REPORTS } from '../tally.constants';
import { escapeXml } from './xml.utils';

export interface ReportRequestOptions {
  reportName: string;
  company?: string;
  fromDate?: string; // YYYYMMDD
  toDate?: string; // YYYYMMDD
  voucherType?: string;
  /** Extra <SVKEY>value</SVKEY> static variables, already-safe scalar values. */
  extraStaticVariables?: Record<string, string>;
}

/**
 * Builds Tally request envelopes. Two families:
 *
 *  1. Report export ("Export Data" / REQUESTDESC) — asks Tally for one of its
 *     named reports (Day Book, Voucher Register…). Simple, but returns Tally's
 *     full report shape.
 *
 *  2. Custom Collection (TALLYREQUEST=Export, TYPE=Collection) — we define a TDL
 *     Collection inline and list EXACTLY the fields we want. This is the pattern
 *     that scales for extraction: no discarding 90% of a bloated default report.
 *
 * All caller-supplied strings are XML-escaped, so a company like "AT&T Ltd" or a
 * voucher type with an "&" cannot break the envelope.
 */
@Injectable()
export class EnvelopeBuilder {
  /** Report-export style request (REQUESTDESC + STATICVARIABLES). */
  buildReportRequest(opts: ReportRequestOptions): string {
    const staticVars: string[] = [`<SVEXPORTFORMAT>${SV_EXPORT_FORMAT_XML}</SVEXPORTFORMAT>`];

    if (opts.company) {
      staticVars.push(`<SVCURRENTCOMPANY>${escapeXml(opts.company)}</SVCURRENTCOMPANY>`);
    }
    if (opts.fromDate) {
      staticVars.push(`<SVFROMDATE>${escapeXml(opts.fromDate)}</SVFROMDATE>`);
    }
    if (opts.toDate) {
      staticVars.push(`<SVTODATE>${escapeXml(opts.toDate)}</SVTODATE>`);
    }
    if (opts.voucherType) {
      staticVars.push(`<VOUCHERTYPENAME>${escapeXml(opts.voucherType)}</VOUCHERTYPENAME>`);
    }
    for (const [key, value] of Object.entries(opts.extraStaticVariables ?? {})) {
      staticVars.push(`<${key}>${escapeXml(value)}</${key}>`);
    }

    return this.wrap(`
      <HEADER>
        <TALLYREQUEST>Export Data</TALLYREQUEST>
      </HEADER>
      <BODY>
        <EXPORTDATA>
          <REQUESTDESC>
            <REPORTNAME>${escapeXml(opts.reportName)}</REPORTNAME>
            <STATICVARIABLES>
              ${staticVars.join('\n              ')}
            </STATICVARIABLES>
          </REQUESTDESC>
        </EXPORTDATA>
      </BODY>`);
  }

  /** Collection-style request: `collectionXml` is a full <COLLECTION>…</COLLECTION>. */
  buildCollectionRequest(
    id: string,
    collectionXml: string,
    company?: string,
    extraStaticVariables?: Record<string, string>,
  ): string {
    const staticVars: string[] = [`<SVEXPORTFORMAT>${SV_EXPORT_FORMAT_XML}</SVEXPORTFORMAT>`];
    if (company) {
      staticVars.push(`<SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>`);
    }
    for (const [key, value] of Object.entries(extraStaticVariables ?? {})) {
      staticVars.push(`<${key}>${escapeXml(value)}</${key}>`);
    }

    return this.wrap(`
      <HEADER>
        <VERSION>1</VERSION>
        <TALLYREQUEST>Export</TALLYREQUEST>
        <TYPE>Collection</TYPE>
        <ID>${escapeXml(id)}</ID>
      </HEADER>
      <BODY>
        <DESC>
          <STATICVARIABLES>
            ${staticVars.join('\n            ')}
          </STATICVARIABLES>
          <TDL>
            <TDLMESSAGE>
              ${collectionXml}
            </TDLMESSAGE>
          </TDL>
        </DESC>
      </BODY>`);
  }

  /**
   * Lists companies currently loaded in Tally. Needs no company scope, so it is
   * the ideal connectivity probe AND a discovery call (you learn the exact
   * company-name strings you must match elsewhere).
   *
   * ISBATCHWISEON/ISCOSTTRACKINGON/ISTCSON added 2026-11-14 — see
   * TallyCompany.stockItemsUseBatches' doc comment for the live verification
   * (wildcard NATIVEMETHOD=* probe of the Company object, same field names
   * Tally reuses at the Stock Item level) and the three sibling screenshot
   * toggles confirmed absent from that same dump.
   */
  buildCompaniesRequest(): string {
    const collection = `
      <COLLECTION NAME="List of Companies" ISINITIALIZE="Yes">
        <TYPE>Company</TYPE>
        <NATIVEMETHOD>Name</NATIVEMETHOD>
        <NATIVEMETHOD>StartingFrom</NATIVEMETHOD>
        <NATIVEMETHOD>BooksFrom</NATIVEMETHOD>
        <NATIVEMETHOD>Guid</NATIVEMETHOD>
        <NATIVEMETHOD>ISBATCHWISEON</NATIVEMETHOD>
        <NATIVEMETHOD>ISCOSTTRACKINGON</NATIVEMETHOD>
        <NATIVEMETHOD>ISTCSON</NATIVEMETHOD>
      </COLLECTION>`;
    return this.buildCollectionRequest(TALLY_REPORTS.LIST_OF_COMPANIES, collection);
  }

  /**
   * Lean ledger master export: Name, Parent, Description, Opening/Closing
   * balance and AlterID — instead of Tally's bloated default Ledger report.
   * Fetching balances requires the company scope so Tally can compute them.
   *
   * fromDate/toDate (YYYYMMDD) set SVFROMDATE/SVTODATE, the same period
   * variables a report export uses — Tally computes OpeningBalance/
   * ClosingBalance relative to that period, not just "whatever's current."
   * Omit both to get Tally's current-period balances (previous behavior).
   *
   * `alterIdRange`, when supplied, scopes the collection to
   * `from <= AlterID <= to` (inclusive both ends) via a named TDL filter
   * formula — see MasterExtractionService's batched fetch, which splits a
   * large company's ledger list into several of these instead of one
   * unbounded request. Batched by AlterID (a plain integer Tally bumps on
   * every change to a record — already one of the fields fetched here), not
   * by name: two name-based approaches were tried and both broke on real
   * data — an alphabetical range mismatched Tally's own string collation
   * against JavaScript's sort order (a batch returned zero records, another
   * more than its slice), and exact-name matching silently missed ~4% of
   * records whose names contained a literal `&#13;&#10;` marker (Tally's
   * own encoding of an embedded CR/LF someone pasted into a name field,
   * which doesn't round-trip through a TDL string literal the same way it's
   * compared internally). A plain numeric ID has none of that ambiguity.
   * Omitted entirely for a small collection: byte-identical to the
   * unfiltered request that ran before batching existed.
   *
   * MAILINGNAME/BILLCREDITPERIOD added 2026-09-10, cross-referenced against
   * Zoho's own official Tally migration tool (ZFMigrationTool-v1.9's
   * xml_to_csv_config.yml maps these exact field names to Customer/Vendor
   * "Billing Attention" and "Payment Terms"), then VERIFIED live against
   * COREDGE.IO INDIA PRIVATE LIMITED:
   *   - MAILINGNAME: a flat scalar, populated for 1,269 of 1,409 real
   *     ledgers (differs from the ledger's own NAME in 4 real cases —
   *     genuine data, not just a duplicate of Name).
   *   - BILLCREDITPERIOD: also a flat scalar at this (ledger-master) level —
   *     distinct from the per-voucher BILLALLOCATIONS.LIST -> BILLCREDITPERIOD
   *     already fetched below inside AllLedgerEntries.List, which powers Due
   *     Date. This is the ledger's own default credit period. Correctly
   *     named (an earlier pass tried the wrong name, CREDITPERIOD, which
   *     truly doesn't exist) but sparse — only 1 of 1,409 real ledgers has
   *     it set ("Sachin", 20 days) — genuinely populated, not empty
   *     everywhere.
   *
   * IMPORTANT (live-verified 2026-09-11): this Ledger collection's own
   * <!-- --> comments inside the COLLECTION body have a real limit — TWO
   * inline comments here work fine (both pre-existing, verified repeatedly),
   * but adding a THIRD made Tally return the bare "Unknown Request, cannot
   * be processed" error (not even a proper ENVELOPE) — reproduced and
   * isolated by bisection: the exact same request with the third comment's
   * TEXT moved out to this JSDoc instead (fields unchanged) succeeds. Same
   * family of TDL-parser fragility as buildStockItemsRequest's doc comment
   * below — any new field's rationale belongs here, in a real TS comment,
   * never as a third inline XML comment in this specific collection. This is
   * exactly why the 2026-11-04 fields below are documented HERE, not as a
   * third inline comment.
   *
   * MasterID/LANGUAGENAME.LIST/IFSCODE/BRANCHNAME/SWIFTCODE/
   * BANKACCHOLDERNAME/BANKBSRCODE/GSTTYPEOFSUPPLY/HSNDETAILS.LIST/
   * GSTDETAILS.LIST added 2026-11-04, VERIFIED live against two real
   * ledgers on AJP IMPEX PRIVATE LIMITED (From 25 ) — not guessed, and
   * tested cautiously via a minimal-risk AlterID-scoped probe (never a
   * name-based filter — see TransactionExtractionService's own established
   * reasoning for why, and MasterExtractionService.fetchLedgersBatched's for
   * the AlterID-batching precedent this reused):
   *   - MasterID: standard NATIVEMETHOD, same confidence as every other
   *     MasterID in this project.
   *   - LANGUAGENAME.LIST: requested explicitly for safety even though every
   *     live response saw it included by default — same "don't trust an
   *     implicit default field set" lesson buildVouchersRequest's own doc
   *     comment already documents for a different master type. Holds a
   *     Ledger's alias as a SECOND entry (see
   *     TallyResponseParser.readLedgerAlias's doc comment) — NOT the flat
   *     ALIAS NATIVEMETHOD TallyStockItem uses, confirmed that returns
   *     nothing at all for a Ledger.
   *   - IFSCODE/BRANCHNAME/SWIFTCODE/BANKACCHOLDERNAME/BANKBSRCODE: a
   *     SEPARATE, flat field set from PAYMENTDETAILS.LIST's own nested
   *     IFSCODE/PAYMENTFAVOURING (a vendor's e-payment favouring info, a
   *     different Tally concept) — confirmed live on a real bank ledger
   *     whose PAYMENTDETAILS.LIST was entirely empty yet this flat set was
   *     fully populated, matching Tally's own "Bank Account Details" screen
   *     exactly (Branch "Golf Course Road", IFS Code "AUBL0002634", SWIFT
   *     Code "AUBLINBBXXX", A/c Holder's Name "AJP IMPEX PVT LTD", BSR Code
   *     "002634"). Tally's UI also shows "Client Code" and "Bank Name"
   *     ("AU Small Finance Bank (India)") on this same screen; at the time
   *     neither's real field name was found despite testing over a dozen
   *     plausible candidates against this one live ledger.
   *   - BANKINGCONFIGBANK: the real "Bank Name" field — added 2026-11-13
   *     after the above conclusion was proven INCOMPLETE on a SECOND real
   *     bank ledger ("BANK OF BARODA-01070200001187", MasterID 3847): this
   *     field resolved to "Bank of Baroda (India)", exactly matching
   *     Tally's own "Bank Account Details" screen, while that ledger's
   *     PAYMENTDETAILS.LIST was genuinely empty (so the bankName fallback
   *     below never fired for it).
   *   - CLIENTCODE: the real "Client Code" field — added 2026-11-14 after a
   *     direct wildcard NATIVEMETHOD=* dump against this same AU SF BANK
   *     ledger turned up a genuine (if empty) CLIENTCODE tag — the earlier
   *     "no field resembles client at all" conclusion in TallyLedger.
   *     clientCode's doc comment missed it because it came back empty, not
   *     because the name was never tried (CLIENTCODE was one of the dozen
   *     candidates). A follow-up company-wide scan (all 8,195 real ledgers,
   *     fetching just Name/Parent/MasterID/CLIENTCODE/HASCLIENTCODE)
   *     confirmed it's genuinely unset everywhere right now — wired up
   *     anyway so it reports a real value the moment any ledger has one,
   *     instead of staying hardcoded null.
   *   - GSTTYPEOFSUPPLY/HSNDETAILS.LIST/GSTDETAILS.LIST: a Ledger can carry
   *     its own HSN/GST classification exactly like a Stock Item — confirmed
   *     live on a real ledger ("20101 10 AMP 1 WAY SWITCH -FIANA") used to
   *     post GST-rated income directly, HSN "8536"/description "SOCKET"/
   *     Taxable/CGST 14+SGST 14+IGST 28/"Services". Same fields, same
   *     readers as buildStockItemsRequest's — reused unmodified.
   *
   * TDS/TCS/MSME/contact fields below added 2026-11-11 for Customer.xlsx/
   * Vendor.xlsx — VERIFIED live against real Sundry Debtor/Creditor ledgers
   * on this exact company, not guessed:
   *   - ISTDSAPPLICABLE/ISTCSAPPLICABLE: a flat Yes/No, populated on every
   *     one of 8,195 real ledgers (5 genuinely "Yes" for TCS, 2 for TDS).
   *   - TDSDEDUCTEETYPE: real value "Individual/HUF - Resident" confirmed
   *     (MasterID 2668) — the sibling TDSDEDUCTEETYPEMST field tested
   *     alongside it was NEVER populated on any of the 8,195 (an internal
   *     master-reference id, not the display text), so only this one is
   *     fetched.
   *   - TDSDEDUCTEESPECIALRATE: a per-party TDS rate override, 0 by default
   *     (every real ledger has SOME value, never blank).
   *   - DEDUCTINSAMEVCHRULES.LIST: confirmed real and populated (2 real
   *     ledgers) — carries a NATUREOFPAYMENT sub-field; this project only
   *     needs "is this rule configured at all" (see TallyLedger.
   *     deductTdsInSameVoucher's doc comment), so no narrower NATIVEMETHOD
   *     is fetched for its internals.
   *   - LEDGERFAX/EMAILCC/NARRATION: flat fields, confirmed populated (9/
   *     35/1 real ledgers respectively) — NARRATION is this project's best
   *     match for the Ledger Alteration screen's "Notes" row (a real,
   *     sensible value was found there: "New Property-Plot CP-3").
   *   - ISCOSTCENTRESON: confirmed real, PER-LEDGER (not the company-wide
   *     F11 feature toggle of the same display name) — "Apply Cost Centres
   *     for Ledgers" on this specific ledger's own configuration.
   *   - MSMEREGISTRATIONDETAILS.LIST: confirmed real and populated
   *     (MasterID 39271) — ENTERPRISETYPE "Micro"/UDYAMREGNUMBER "UDYAM-
   *     HR-05-0023635"/MSMEACTIVITYTYPE "Manufacturing", exactly the "Type
   *     of Enterprise"/"UDYAM Registration Number"/"Activity Type" fields
   *     requested. The flat legacy MSMEREGNUMBER field (tested alongside
   *     it) was never populated on any real ledger — dead on this Tally
   *     version, same pattern as BANKDETAILS above.
   *   - CONTACTDETAILS.LIST: confirmed real, populated on 5,593/8,195 real
   *     ledgers — NOT a second phone number as the UI label might suggest;
   *     it's a marker of WHICH of this ledger's existing contact numbers
   *     (e.g. "Primary Mobile No.") is flagged ISDEFAULTWHATSAPPNUM — see
   *     TallyLedger.defaultWhatsAppContactLabel's doc comment.
   *   - LEDMULTIADDRESSLIST.LIST: confirmed real, populated on 62/8,195 real
   *     ledgers (e.g. a genuine "BRANCH OFFICE:-" with its own address/GST
   *     registration type) — Tally's "Set/alter multiple mailing details"
   *     feature.
   *   - Searched exhaustively (two real ledgers: one with historical TCS
   *     category data, one with ISTCSAPPLICABLE currently "Yes") for a
   *     "Buyer/Lessee Type" TCS classification field — none found anywhere
   *     in either ledger's COMPLETE native field set (probed with a
   *     wildcard `*` NATIVEMETHOD, not a guessed subset). Not implemented;
   *     a genuine gap in what this Tally version's TDL surface exposes for
   *     this specific concept, not an oversight.
   *   - GSTAPPLICABLE: added 2026-11-14 for the COA function's "GST
   *     Applicability" field — VERIFIED live against "20101 10 AMP 1 WAY
   *     SWITCH -FIANA" (MasterID 2559): resolves to "Applicable" (after
   *     stripping Tally's own internal level-marker prefix, same as every
   *     other enum-style field this project reads). A flat, top-level
   *     field alongside TDSAPPLICABLE/TCSAPPLICABLE — NOT nested in
   *     GSTDETAILS.LIST, and a genuinely different field from
   *     ISGSTAPPLICABLE (confirmed both present and distinct on the same
   *     ledger: GSTAPPLICABLE="Applicable", ISGSTAPPLICABLE="No").
   */
  buildLedgersRequest(
    company: string,
    fromDate?: string,
    toDate?: string,
    alterIdRange?: { from: number; to: number },
  ): string {
    const collection = `
      <COLLECTION NAME="Lean Ledgers" ISINITIALIZE="Yes">
        <TYPE>Ledger</TYPE>
        <NATIVEMETHOD>Name</NATIVEMETHOD>
        <NATIVEMETHOD>Parent</NATIVEMETHOD>
        <NATIVEMETHOD>Description</NATIVEMETHOD>
        <NATIVEMETHOD>OpeningBalance</NATIVEMETHOD>
        <NATIVEMETHOD>ClosingBalance</NATIVEMETHOD>
        <NATIVEMETHOD>AlterID</NATIVEMETHOD>
        <!--
          Fields below power Customer.xlsx/Vendor.xlsx (GSTIN/PAN/contact/
          address/bank) — VERIFIED live 2026-08-22 against a real Tally
          instance (COREDGE.IO INDIA PRIVATE LIMITED), not guessed. Two
          names were wrong in an earlier pass and corrected here:
            - GSTIN is NOT a flat field (GSTREGISTRATIONNUMBER never
              existed) — it lives inside LEDGSTREGDETAILS.LIST, a REPEATING
              list of a party's GST registrations over time (state changes,
              re-registrations), each entry optionally carrying GSTIN/
              PLACEOFSUPPLY/APPLICABLEFROM/GSTREGISTRATIONTYPE. A ledger can
              have entries with no GSTIN at all (pre-GST history) mixed with
              ones that do — response.parser.ts picks the last entry that
              actually has one.
            - BankDetails is a flat scalar (just an account number) — this
              claimed no separate bank-name field existed at all, which was
              WRONG: corrected 2026-09-05, see PAYMENTDETAILS.LIST below.
          EMAIL/LEDGERPHONE/LEDGERMOBILE/ADDRESS.LIST/LEDSTATENAME/
          COUNTRYNAME/PINCODE/INCOMETAXNUMBER were all confirmed correct as
          originally written — real values observed for ledgers that had
          them filled in Tally (most don't; that's sparse real-world data,
          not a wrong field name).

          PAYMENTDETAILS.LIST added 2026-09-05, VERIFIED live against 452
          real Sundry Creditor ledgers: the flat BANKDETAILS field above is
          effectively dead for vendor payment bank details on this Tally
          version (0/452 populated) — a vendors real payment bank info
          (used for NEFT/RTGS, entered via Tally is e-payment setup) lives
          in this separate, REPEATING list instead (entered via Tally e-payment
          setup), each entry carrying BANKNAME/ACCOUNTNUMBER/IFSCODE/
          PAYMENTFAVOURING/TRANSACTIONNAME (dozens of real vendors confirmed
          populated here). Kept alongside
          the legacy BANKDETAILS field as a fallback, not a replacement —
          see response.parser.ts's readPaymentDetails.
        -->
        <NATIVEMETHOD>LEDGSTREGDETAILS.LIST</NATIVEMETHOD>
        <NATIVEMETHOD>INCOMETAXNUMBER</NATIVEMETHOD>
        <NATIVEMETHOD>EMAIL</NATIVEMETHOD>
        <NATIVEMETHOD>LEDGERPHONE</NATIVEMETHOD>
        <NATIVEMETHOD>LEDGERMOBILE</NATIVEMETHOD>
        <NATIVEMETHOD>ADDRESS.LIST</NATIVEMETHOD>
        <NATIVEMETHOD>LEDSTATENAME</NATIVEMETHOD>
        <NATIVEMETHOD>COUNTRYNAME</NATIVEMETHOD>
        <NATIVEMETHOD>PINCODE</NATIVEMETHOD>
        <NATIVEMETHOD>BANKDETAILS</NATIVEMETHOD>
        <NATIVEMETHOD>PAYMENTDETAILS.LIST</NATIVEMETHOD>
        <!--
          Website/CreditLimit/LedgerContact added 2026-09-05, VERIFIED live —
          see TallyLedger.website's doc comment. Genuinely sparse (1/1409
          real ledgers populated) but confirmed correct field names, not a
          guess: that one ledger returned real values for all three.
        -->
        <NATIVEMETHOD>WEBSITE</NATIVEMETHOD>
        <NATIVEMETHOD>CREDITLIMIT</NATIVEMETHOD>
        <NATIVEMETHOD>LEDGERCONTACT</NATIVEMETHOD>
        <NATIVEMETHOD>MAILINGNAME</NATIVEMETHOD>
        <NATIVEMETHOD>BILLCREDITPERIOD</NATIVEMETHOD>
        <NATIVEMETHOD>MasterID</NATIVEMETHOD>
        <NATIVEMETHOD>LANGUAGENAME.LIST</NATIVEMETHOD>
        <NATIVEMETHOD>IFSCODE</NATIVEMETHOD>
        <NATIVEMETHOD>BRANCHNAME</NATIVEMETHOD>
        <NATIVEMETHOD>SWIFTCODE</NATIVEMETHOD>
        <NATIVEMETHOD>BANKACCHOLDERNAME</NATIVEMETHOD>
        <NATIVEMETHOD>BANKBSRCODE</NATIVEMETHOD>
        <NATIVEMETHOD>BANKINGCONFIGBANK</NATIVEMETHOD>
        <NATIVEMETHOD>CLIENTCODE</NATIVEMETHOD>
        <NATIVEMETHOD>GSTAPPLICABLE</NATIVEMETHOD>
        <NATIVEMETHOD>GSTTYPEOFSUPPLY</NATIVEMETHOD>
        <NATIVEMETHOD>HSNDETAILS.LIST</NATIVEMETHOD>
        <NATIVEMETHOD>GSTDETAILS.LIST</NATIVEMETHOD>
        <NATIVEMETHOD>ISTDSAPPLICABLE</NATIVEMETHOD>
        <NATIVEMETHOD>TDSDEDUCTEETYPE</NATIVEMETHOD>
        <NATIVEMETHOD>TDSDEDUCTEESPECIALRATE</NATIVEMETHOD>
        <NATIVEMETHOD>DEDUCTINSAMEVCHRULES.LIST</NATIVEMETHOD>
        <NATIVEMETHOD>ISTCSAPPLICABLE</NATIVEMETHOD>
        <NATIVEMETHOD>ISCOSTCENTRESON</NATIVEMETHOD>
        <NATIVEMETHOD>LEDGERFAX</NATIVEMETHOD>
        <NATIVEMETHOD>EMAILCC</NATIVEMETHOD>
        <NATIVEMETHOD>NARRATION</NATIVEMETHOD>
        <NATIVEMETHOD>MSMEREGISTRATIONDETAILS.LIST</NATIVEMETHOD>
        <NATIVEMETHOD>CONTACTDETAILS.LIST</NATIVEMETHOD>
        <NATIVEMETHOD>LEDMULTIADDRESSLIST.LIST</NATIVEMETHOD>
        ${this.alterIdRangeFilterRef(alterIdRange)}
      </COLLECTION>${this.alterIdRangeFormula(alterIdRange)}`;
    return this.buildCollectionRequest(
      'Lean Ledgers',
      collection,
      company,
      this.periodVariables(fromDate, toDate),
    );
  }

  /**
   * Cheap Name+AlterID ledger collection — no balances, no period
   * variables, so Tally doesn't compute anything per row. Used to get a
   * total count and the AlterID list before deciding how (or whether) to
   * batch the full fetch.
   */
  buildLedgerNamesRequest(company: string): string {
    const collection = `
      <COLLECTION NAME="Ledger Names" ISINITIALIZE="Yes">
        <TYPE>Ledger</TYPE>
        <NATIVEMETHOD>Name</NATIVEMETHOD>
        <NATIVEMETHOD>AlterID</NATIVEMETHOD>
      </COLLECTION>`;
    return this.buildCollectionRequest('Ledger Names', collection, company);
  }

  /**
   * Group master export: Name, Parent, AlterID, MasterID, and this Group's
   * own (not cascaded/inherited — see TallyGroup's doc comment) GST
   * classification. Groups have no Zoho counterpart of their own — the
   * Name/Parent/AlterID fields exist purely to resolve which standard Tally
   * chart-of-accounts group a custom sub-group (created by the user, e.g.
   * "Employee" or "Reimbursement Payable") ultimately rolls up to (see
   * src/mapping/group-hierarchy.resolver.ts); MasterID/GSTDETAILS.LIST were
   * added 2026-11-04 for direct Group-level GST reporting.
   *
   * MasterID: a standard NATIVEMETHOD on every Tally master object — same
   * confidence as Name/Parent/AlterID above, not independently flagged.
   *
   * GSTDETAILS.LIST: reuses the identical field (same TDL list name,
   * TallyResponseParser.readLatestGstDetails unmodified) already VERIFIED
   * live for TallyStockItem — see TallyGroup's own doc comment for why this
   * is a reasonable, grounded reuse (not a blind guess), and for the
   * CONFIRMED (not just predicted) finding specific to Group on this real
   * company: every one of its 382 Groups inherits its GST classification
   * from Company rather than overriding it, so GSTDETAILS.LIST comes back
   * with no TAXABILITY/rate for any of them, even though Tally's UI may show
   * a resolved non-null rate. Kept (not removed) because the field is real
   * and correct for a company whose Groups DO carry an explicit override —
   * see buildStockGroupsRequest's doc comment for where this company's own
   * real, currently-populated classification actually lives instead.
   *
   * No inline XML comment added inside this <COLLECTION> body — see
   * buildStockItemsRequest's doc comment for the live-confirmed fragility
   * (a comment between two <NATIVEMETHOD> tags has made Tally reject an
   * otherwise-valid request outright on this project's own Tally build).
   *
   * HSNDETAILS.LIST added 2026-11-10 — Groups were the only one of
   * Ledger/StockItem/StockGroup/Group not requesting this at all, despite
   * carrying it (VERIFIED live against "Advance for Land-CP3", MasterID
   * 15622: a real HSNDETAILS.LIST entry with SRCOFHSNDETAILS "As per
   * Company/Group", same inheritance shape as GSTDETAILS.LIST). Reused
   * unmodified, same reader as every other master type.
   *
   * GSTAPPLICABLE added 2026-11-14 alongside the same field on
   * buildLedgersRequest — see that doc comment for the live verification
   * (confirmed present, empty, on "Advance for Land-CP3").
   */
  buildGroupsRequest(company: string): string {
    const collection = `
      <COLLECTION NAME="Lean Groups" ISINITIALIZE="Yes">
        <TYPE>Group</TYPE>
        <NATIVEMETHOD>Name</NATIVEMETHOD>
        <NATIVEMETHOD>Parent</NATIVEMETHOD>
        <NATIVEMETHOD>AlterID</NATIVEMETHOD>
        <NATIVEMETHOD>MasterID</NATIVEMETHOD>
        <NATIVEMETHOD>HSNDETAILS.LIST</NATIVEMETHOD>
        <NATIVEMETHOD>GSTDETAILS.LIST</NATIVEMETHOD>
        <NATIVEMETHOD>GSTAPPLICABLE</NATIVEMETHOD>
      </COLLECTION>`;
    return this.buildCollectionRequest('Lean Groups', collection, company);
  }

  /**
   * Lean stock item master export: Name, Parent (Stock Group), BaseUnits,
   * Opening/Closing balance (quantity) and value, and AlterID. Same "lean, not
   * Tally's bloated default report" pattern as buildLedgersRequest.
   *
   * fromDate/toDate: see buildLedgersRequest's doc comment — same
   * SVFROMDATE/SVTODATE period-scoping applies to stock quantities/values.
   * `alterIdRange`: see buildLedgersRequest's doc comment — same numeric batching mechanism.
   *
   * HSNDETAILS.LIST/GSTDETAILS.LIST — VERIFIED live (2026-09-04, COREDGE.IO
   * INDIA PRIVATE LIMITED). The original best-effort flat HSNCODE/GSTRATE
   * fields were WRONG — confirmed via a raw probe against a real
   * HSN-classified, GST-applicable stock item: the flat GSTHSNCODE field
   * itself came back as the literal string "Not Found", and HSNCODE/GSTRATE
   * as requested here returned nothing for every one of a live company's 35
   * stock items. Modern TallyPrime keeps both as REPEATING, date-effective
   * lists instead (an item's HSN/rate can be reclassified over time) — the
   * same shape LEDGSTREGDETAILS.LIST already uses for ledger GSTIN, just one
   * level deeper for GST (STATEWISEDETAILS.LIST -> RATEDETAILS.LIST, one row
   * per duty head: CGST/SGST-UTGST/IGST/Cess/State Cess). See
   * TallyResponseParser.mapStockItems's readLatestHsn/readLatestGstRate for
   * how these are read back down to the single flat hsnCode/gstRate
   * TallyStockItem needs.
   *
   * GSTTYPEOFSUPPLY added 2026-09-10 — VERIFIED live against Zoho's own
   * official Tally migration tool (ZFMigrationTool-v1.9, whose
   * xml_to_csv_config.yml maps this exact field to Zoho's Item "Product
   * Type"), then confirmed against this company's real data: 28 of 35 real
   * stock items are "Services", only 6 are "Goods" — a flat scalar field,
   * not a list. This project previously hardcoded every item's Item Type to
   * 'goods', which was wrong for the majority of this company's real items.
   *
   * COSTINGMETHOD/SALESLIST.LIST/PURCHASELIST.LIST added 2026-09-12, cross-
   * referenced against Zoho's own official Tally migration tool (maps to
   * Item.xlsx's "Inventory Valuation Method"/"Account"/"Purchase Account"),
   * then VERIFIED live:
   *   - COSTINGMETHOD: a flat scalar, populated for all 35 real items
   *     ("Avg. Cost"). Powers "Inventory Valuation Method", previously blank.
   *   - SALESLIST.LIST/PURCHASELIST.LIST: confirmed real, correctly-named,
   *     repeating lists (no error, no silently-dropped tag) — but empty for
   *     all 35 real items (no item on this company has a default Sales/
   *     Purchase ledger configured), so their internal shape couldn't be
   *     confirmed against a populated example. TallyResponseParser reads a
   *     LEDGERNAME child from the first entry, by the same convention
   *     already independently verified for ACCOUNTINGALLOCATIONS.LIST
   *     elsewhere in this file — not a blind guess, but flagged here as the
   *     one part of this addition not directly confirmed. This corrects an
   *     earlier mix-up: this project's own docs previously attributed
   *     Item.xlsx's blank "Account"/"Purchase Account" columns to the
   *     unconfigured Price List fields (STANDARDPRICELIST.LIST/
   *     STANDARDCOSTLIST.LIST) — a different Tally concept entirely from
   *     these two default-ledger-allocation lists.
   *
   * IMPORTANT: this fields list must NOT carry an inline XML comment inside
   * the <COLLECTION> body — confirmed live: a multi-line `<!-- ... -->`
   * comment placed between two <NATIVEMETHOD> tags here (an earlier version
   * of this exact fix) made Tally reject the ENTIRE request with a bare
   * "Unknown Request, cannot be processed" RESPONSE (not even a proper
   * ENVELOPE) — reproduced and isolated by removing only the comment (same
   * NATIVEMETHOD list otherwise byte-identical), which then succeeded.
   * Tally's TDL parser is not a fully-compliant XML parser (see this file's
   * other doc comments on `$$Date:` literal syntax, unescaped `&`, etc.), so
   * any explanation of a request's fields belongs in a TypeScript comment
   * outside this template literal — like this one — never inside the wire
   * payload itself.
   */
  /**
   * MasterID/Category/IsBatchWiseOn/IsCostTrackingOn/ComponentList/
   * StandardCostList/StandardPriceList/OpeningRate added 2026-11-12,
   * VERIFIED live against "130ML HANDSOME PAPER CUP" (MasterID 6480) in
   * AJP IMPEX PRIVATE LIMITED (From 25 ) — these do NOT appear under the
   * NATIVEMETHOD=* wildcard dump and must be requested explicitly by name
   * (same quirk as Ledger/StockGroup MasterID). PartNo/PartNumber were also
   * probed and confirmed to NOT resolve at all under this Tally build (no
   * tag is emitted, not even empty) — genuinely unexportable here, not a
   * request bug.
   */
  buildStockItemsRequest(
    company: string,
    fromDate?: string,
    toDate?: string,
    alterIdRange?: { from: number; to: number },
  ): string {
    const collection = `
      <COLLECTION NAME="Lean Stock Items" ISINITIALIZE="Yes">
        <TYPE>StockItem</TYPE>
        <NATIVEMETHOD>Name</NATIVEMETHOD>
        <NATIVEMETHOD>Parent</NATIVEMETHOD>
        <NATIVEMETHOD>Description</NATIVEMETHOD>
        <NATIVEMETHOD>BaseUnits</NATIVEMETHOD>
        <NATIVEMETHOD>OpeningBalance</NATIVEMETHOD>
        <NATIVEMETHOD>OpeningValue</NATIVEMETHOD>
        <NATIVEMETHOD>OpeningRate</NATIVEMETHOD>
        <NATIVEMETHOD>ClosingBalance</NATIVEMETHOD>
        <NATIVEMETHOD>ClosingValue</NATIVEMETHOD>
        <NATIVEMETHOD>AlterID</NATIVEMETHOD>
        <NATIVEMETHOD>ALIAS</NATIVEMETHOD>
        <NATIVEMETHOD>MasterID</NATIVEMETHOD>
        <NATIVEMETHOD>Category</NATIVEMETHOD>
        <NATIVEMETHOD>IsBatchWiseOn</NATIVEMETHOD>
        <NATIVEMETHOD>IsCostTrackingOn</NATIVEMETHOD>
        <NATIVEMETHOD>ComponentList.List</NATIVEMETHOD>
        <NATIVEMETHOD>StandardCostList.List</NATIVEMETHOD>
        <NATIVEMETHOD>StandardPriceList.List</NATIVEMETHOD>
        <NATIVEMETHOD>HSNDETAILS.LIST</NATIVEMETHOD>
        <NATIVEMETHOD>GSTDETAILS.LIST</NATIVEMETHOD>
        <NATIVEMETHOD>GSTTYPEOFSUPPLY</NATIVEMETHOD>
        <NATIVEMETHOD>COSTINGMETHOD</NATIVEMETHOD>
        <NATIVEMETHOD>SALESLIST.LIST</NATIVEMETHOD>
        <NATIVEMETHOD>PURCHASELIST.LIST</NATIVEMETHOD>
        ${this.alterIdRangeFilterRef(alterIdRange)}
      </COLLECTION>${this.alterIdRangeFormula(alterIdRange)}`;
    return this.buildCollectionRequest(
      'Lean Stock Items',
      collection,
      company,
      this.periodVariables(fromDate, toDate),
    );
  }

  /** Cheap Name+AlterID stock item collection — see buildLedgerNamesRequest's doc comment. */
  buildStockItemNamesRequest(company: string): string {
    const collection = `
      <COLLECTION NAME="Stock Item Names" ISINITIALIZE="Yes">
        <TYPE>StockItem</TYPE>
        <NATIVEMETHOD>Name</NATIVEMETHOD>
        <NATIVEMETHOD>AlterID</NATIVEMETHOD>
      </COLLECTION>`;
    return this.buildCollectionRequest('Stock Item Names', collection, company);
  }

  /**
   * Cost Centre master export: Name, Parent, AlterID — same lean shape as
   * buildGroupsRequest. Maps to Zoho Books' "Reporting Tag" import
   * (Master and Invoice or Bill/Class.xlsx).
   *
   * MasterID/Category added 2026-11-05, VERIFIED live against a real company
   * (AJP IMPEX PRIVATE LIMITED (From 25 ), 116 real Cost Centres) — part of a
   * systematic audit that found MasterID missing from every remaining master
   * type below, not just the ones a specific screenshot had flagged. Category
   * is a real, populated flat field (the Cost Category this Cost Centre
   * rolls up to, e.g. "Primary Cost Category") — see TallyCostCentre's doc
   * comment.
   */
  buildCostCentresRequest(company: string): string {
    const collection = `
      <COLLECTION NAME="Lean Cost Centres" ISINITIALIZE="Yes">
        <TYPE>CostCentre</TYPE>
        <NATIVEMETHOD>Name</NATIVEMETHOD>
        <NATIVEMETHOD>Parent</NATIVEMETHOD>
        <NATIVEMETHOD>AlterID</NATIVEMETHOD>
        <NATIVEMETHOD>MasterID</NATIVEMETHOD>
        <NATIVEMETHOD>Category</NATIVEMETHOD>
      </COLLECTION>`;
    return this.buildCollectionRequest('Lean Cost Centres', collection, company);
  }

  /**
   * Remaining standard master types (added 2026-09-19 for comprehensive
   * extraction — see TallyStockGroup/StockCategory/Unit/Currency/Godown/
   * CostCategory/VoucherType's doc comments). Every field name below was
   * VERIFIED live against COREDGE.IO INDIA PRIVATE LIMITED, one Collection
   * request per type (this Tally build's TDL parser has shown it can be
   * fragile with multiple <COLLECTION> blocks in a single TDLMESSAGE — see
   * buildLedgersRequest's doc comment on inline-comment fragility for the
   * same family of issue — so each of these stays its own request, matching
   * every other build*Request method in this file). None of these are large
   * enough on any real company to need AlterID batching the way Ledgers/
   * Stock Items do.
   */
  /**
   * MasterID/HSNDETAILS.LIST/GSTDETAILS.LIST added 2026-11-04, VERIFIED live
   * against a real company (AJP IMPEX PRIVATE LIMITED (From 25 )) via a
   * direct TYPE=StockGroup Collection probe — not guessed. Unlike the
   * analogous fields on buildGroupsRequest (confirmed universally inherited/
   * null for that master type on this same company — see TallyGroup's doc
   * comment), Stock Groups genuinely carry their own explicit GST
   * classification here (e.g. "Garbage Bags in Kgs." -> HSN 3923, Taxable,
   * CGST 9 + SGST/UTGST 9 + IGST 18). Same field names/shape already
   * VERIFIED live for buildStockItemsRequest — reused unmodified, not a
   * separate guess, since Tally's HSN/GST classification is one shared
   * subsystem across StockItem/StockGroup/Group.
   *
   * No inline XML comment added inside this <COLLECTION> body — see
   * buildStockItemsRequest's doc comment for the live-confirmed fragility
   * this avoids.
   */
  buildStockGroupsRequest(company: string): string {
    const collection = `
      <COLLECTION NAME="Lean Stock Groups" ISINITIALIZE="Yes">
        <TYPE>StockGroup</TYPE>
        <NATIVEMETHOD>Name</NATIVEMETHOD>
        <NATIVEMETHOD>Parent</NATIVEMETHOD>
        <NATIVEMETHOD>AlterID</NATIVEMETHOD>
        <NATIVEMETHOD>MasterID</NATIVEMETHOD>
        <NATIVEMETHOD>HSNDETAILS.LIST</NATIVEMETHOD>
        <NATIVEMETHOD>GSTDETAILS.LIST</NATIVEMETHOD>
      </COLLECTION>`;
    return this.buildCollectionRequest('Lean Stock Groups', collection, company);
  }

  /** MasterID added 2026-11-05 — see buildCostCentresRequest's doc comment
   *  for the audit this was part of. VERIFIED live (e.g. 551 for "15gm"). */
  buildStockCategoriesRequest(company: string): string {
    const collection = `
      <COLLECTION NAME="Lean Stock Categories" ISINITIALIZE="Yes">
        <TYPE>StockCategory</TYPE>
        <NATIVEMETHOD>Name</NATIVEMETHOD>
        <NATIVEMETHOD>Parent</NATIVEMETHOD>
        <NATIVEMETHOD>AlterID</NATIVEMETHOD>
        <NATIVEMETHOD>MasterID</NATIVEMETHOD>
      </COLLECTION>`;
    return this.buildCollectionRequest('Lean Stock Categories', collection, company);
  }

  /** MasterID added 2026-11-05 — see buildCostCentresRequest's doc comment. */
  buildUnitsRequest(company: string): string {
    const collection = `
      <COLLECTION NAME="Lean Units" ISINITIALIZE="Yes">
        <TYPE>Unit</TYPE>
        <NATIVEMETHOD>Name</NATIVEMETHOD>
        <NATIVEMETHOD>OriginalName</NATIVEMETHOD>
        <NATIVEMETHOD>IsSimpleUnit</NATIVEMETHOD>
        <NATIVEMETHOD>DecimalPlaces</NATIVEMETHOD>
        <NATIVEMETHOD>AlterID</NATIVEMETHOD>
        <NATIVEMETHOD>MasterID</NATIVEMETHOD>
      </COLLECTION>`;
    return this.buildCollectionRequest('Lean Units', collection, company);
  }

  /** MasterID added 2026-11-05 — see buildCostCentresRequest's doc comment. */
  buildCurrenciesRequest(company: string): string {
    const collection = `
      <COLLECTION NAME="Lean Currencies" ISINITIALIZE="Yes">
        <TYPE>Currency</TYPE>
        <NATIVEMETHOD>Name</NATIVEMETHOD>
        <NATIVEMETHOD>OriginalName</NATIVEMETHOD>
        <NATIVEMETHOD>ExpandedSymbol</NATIVEMETHOD>
        <NATIVEMETHOD>DecimalPlaces</NATIVEMETHOD>
        <NATIVEMETHOD>AlterID</NATIVEMETHOD>
        <NATIVEMETHOD>MasterID</NATIVEMETHOD>
      </COLLECTION>`;
    return this.buildCollectionRequest('Lean Currencies', collection, company);
  }

  /**
   * MasterID/ADDRESS.LIST added 2026-11-05 — see buildCostCentresRequest's
   * doc comment for the audit this was part of. ADDRESS.LIST is a real,
   * populated field: confirmed live a real Godown ("X Godown") carries a
   * genuine address ("Plot NO. 50, SEC.34", "GURGAON HARYANA") that this
   * project was previously dropping entirely. Same shape/reader as
   * TallyLedger's ADDRESS.LIST (TallyResponseParser.readAddressList,
   * unmodified).
   */
  buildGodownsRequest(company: string): string {
    const collection = `
      <COLLECTION NAME="Lean Godowns" ISINITIALIZE="Yes">
        <TYPE>Godown</TYPE>
        <NATIVEMETHOD>Name</NATIVEMETHOD>
        <NATIVEMETHOD>Parent</NATIVEMETHOD>
        <NATIVEMETHOD>AlterID</NATIVEMETHOD>
        <NATIVEMETHOD>MasterID</NATIVEMETHOD>
        <NATIVEMETHOD>ADDRESS.LIST</NATIVEMETHOD>
      </COLLECTION>`;
    return this.buildCollectionRequest('Lean Godowns', collection, company);
  }

  /** MasterID added 2026-11-05 — see buildCostCentresRequest's doc comment. */
  buildCostCategoriesRequest(company: string): string {
    const collection = `
      <COLLECTION NAME="Lean Cost Categories" ISINITIALIZE="Yes">
        <TYPE>CostCategory</TYPE>
        <NATIVEMETHOD>Name</NATIVEMETHOD>
        <NATIVEMETHOD>AlterID</NATIVEMETHOD>
        <NATIVEMETHOD>MasterID</NATIVEMETHOD>
      </COLLECTION>`;
    return this.buildCollectionRequest('Lean Cost Categories', collection, company);
  }

  /**
   * MasterID/NumberingMethod/ISDEEMEDPOSITIVE added 2026-11-05, VERIFIED
   * live against a real company's 37 real Voucher Types — see
   * buildCostCentresRequest's doc comment for the audit this was part of.
   */
  buildVoucherTypesRequest(company: string): string {
    const collection = `
      <COLLECTION NAME="Lean Voucher Types" ISINITIALIZE="Yes">
        <TYPE>VoucherType</TYPE>
        <NATIVEMETHOD>Name</NATIVEMETHOD>
        <NATIVEMETHOD>Parent</NATIVEMETHOD>
        <NATIVEMETHOD>AlterID</NATIVEMETHOD>
        <NATIVEMETHOD>MasterID</NATIVEMETHOD>
        <NATIVEMETHOD>NumberingMethod</NATIVEMETHOD>
        <NATIVEMETHOD>ISDEEMEDPOSITIVE</NATIVEMETHOD>
      </COLLECTION>`;
    return this.buildCollectionRequest('Lean Voucher Types', collection, company);
  }

  /**
   * Vouchers for a date range. A `TYPE=Voucher` Collection request — NOT the
   * "Day Book" report export this used to be. Confirmed live 2026-08-25
   * against a real TallyPrime instance (COREDGE.IO INDIA PRIVATE LIMITED):
   * the Day Book report export ignores SVFROMDATE/SVTODATE outright on this
   * build — three requests with different, non-overlapping date ranges (one
   * spanning 2000-2026, one narrowed to the exact 2-month window the data
   * actually lived in) all came back with the exact same single stale
   * voucher, byte-for-byte identical response every time. This matches (and
   * explains) the "Tally's report engine doesn't appear to fully reset
   * internal state between back-to-back Export Data requests" behavior
   * TransactionExtractionService.dedupeVouchers already documented for the
   * chunked path — the whole-range/single-request path was hitting the same
   * underlying issue, just badly enough to return ~1 record instead of a few
   * leaked duplicates.
   *
   * A Collection evaluates its own request independently instead of sharing
   * that report-engine session state, and its `$Date` range is enforced via
   * an explicit <FILTER> formula (dateRangeFormula) rather than a static
   * variable — verified live against the same data: an unfiltered Collection
   * correctly returned all 601 real vouchers in range, and the same
   * Collection with this date FILTER correctly narrowed to exactly the
   * subset whose dates fall inside it (confirmed with a 10-day window: only
   * those 10 days' vouchers came back, nothing outside it).
   *
   * `voucherType` is accepted but NOT sent as a request-side filter —
   * VOUCHERTYPENAME never actually narrowed the old Day Book export either
   * (see TransactionExtractionService's class doc comment); the real filter
   * is client-side (TransactionExtractionService.filterByVoucherType),
   * unchanged by this method.
   *
   * Explicit <FETCH> list, NOT omitted — unlike a Report export (Day Book
   * always fully expanded every voucher regardless), a Collection only
   * returns what's asked for, and its *default* field set turned out to
   * depend on the voucher's own view: confirmed live, an "Invoice Voucher
   * View" Sales voucher fetched with no FETCH list at all came back with
   * only ~20 bare scalar fields — no PARTYLEDGERNAME, no ALTERID, no
   * ALLLEDGERENTRIES.LIST/ALLINVENTORYENTRIES.LIST at all — while an
   * "Accounting Voucher View" Journal voucher in the same unfiltered
   * response came back fully expanded. Explicitly fetching each field
   * TallyResponseParser.mapVoucher reads gets the full data back
   * consistently across every voucher type (verified live: the same Sales
   * voucher then included NARRATION/PARTYLEDGERNAME/ALTERID and two
   * populated ALLLEDGERENTRIES.LIST entries).
   *
   * One more constraint, live-verified 2026-08-25/2026-09-03 and independent
   * of everything above: a raw Voucher-type Collection is bounded by
   * whatever "Current Period" the connected Tally session has active
   * (Gateway of Tally, F2/Alt+F2) — NEITHER SVFROMDATE/SVTODATE
   * STATICVARIABLES NOR this method's own $Date FILTER can widen that
   * ceiling from the API side, only narrow further within it. Confirmed by
   * requesting with no filter/type restriction at all: every returned
   * voucher fell inside the connected session's own current period,
   * regardless of the fromDate/toDate this method was called with (a request
   * for e.g. January 2025 legitimately returned zero while the session's
   * Current Period was fixed to an April-2026-onward window). Widening the
   * connected Tally's Current Period to cover the desired range resolves
   * this immediately — confirmed live: the identical request that returned
   * ~601 vouchers before widening returned 13,312 (spanning back to Nov 2020)
   * after — with no code change required. This is an operational/connector-
   * machine setting, not something fixable from this request.
   */
  buildVouchersRequest(
    company: string,
    fromDate: string,
    toDate: string,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- kept for
    // call-site/signature stability; see doc comment above for why it's not
    // threaded into the request itself.
    voucherType?: string,
  ): string {
    const collection = `
      <COLLECTION NAME="Vouchers In Range" ISINITIALIZE="Yes">
        <TYPE>Voucher</TYPE>
        <FETCH>Date</FETCH>
        <FETCH>VoucherTypeName</FETCH>
        <FETCH>VoucherNumber</FETCH>
        <FETCH>PartyLedgerName</FETCH>
        <FETCH>Narration</FETCH>
        <FETCH>Reference</FETCH>
        <FETCH>AlterID</FETCH>
        <FETCH>PartyGSTIN</FETCH>
        <FETCH>PlaceOfSupply</FETCH>
        <!--
          ConsigneeStateName added 2026-09-05, VERIFIED live: a real GST
          e-invoice field that's populated for several real export
          vouchers (foreign customers) where PlaceOfSupply itself comes
          back blank — e.g. Coredge/25-26/107 to "ADI DLT Foundation"
          (Abu Dhabi) has PlaceOfSupply empty but ConsigneeStateName
          "Abu Dhabi". Used as a fallback in mapVoucher, not a
          replacement — PlaceOfSupply wins when Tally does populate it.
        -->
        <FETCH>ConsigneeStateName</FETCH>
        <!--
          GSTRegistrationType/GSTRegistration added 2026-09-10, cross-
          referenced against Zoho's own official Tally migration tool
          (ZFMigrationTool-v1.9's xml_to_csv_config.yml maps these exact
          fields to Invoice/Bill/Credit Note's "GST Treatment" and
          "Branch"), then VERIFIED live against 602 real sampled vouchers:
            - GSTRegistrationType: real distribution Regular (334)/
              Unregistered-Consumer (113)/blank (123)/"Unknown" (31) — this
              project's resolveGstTreatment previously ignored this and
              inferred GST Treatment from PartyGSTIN presence alone, which
              silently mapped every "Unregistered/Consumer" voucher to
              Zoho's "consumer" instead of the correct "business_none".
            - GSTRegistration: populated on 601/602 sampled vouchers,
              always "Uttar Pradesh Registration" for this company (its one
              GST registration/branch) — a real, correctly-scoped field,
              unlike DispatchFromName (tried previously, always just
              returns the company's legal name).
        -->
        <FETCH>GSTRegistrationType</FETCH>
        <FETCH>GSTRegistration</FETCH>
        <!--
          IsReverseChargeApplicable + the two GSTOvrdn* fields below added
          2026-11-12 — found via Tally's own official TDL developer
          reference (GSTOvrdnIsRevChargeAppl on the Voucher object,
          GSTOvrdnClassification/GSTOvrdnIneligibleITC on Voucher Ledger
          Entry), then VERIFIED live against a real posted Invoice
          (AJP/26-27/167, AlterID 776587): ISREVERSECHARGEAPPLICABLE
          resolves "No" at the voucher level; both GSTOvrdn* fields resolve
          (empty on that sales voucher) once requested on
          AllLedgerEntries/AllInventoryEntries via this dotted sub-field
          syntax — confirmed this is how Tally exposes a per-line GST
          override/ITC-ineligibility flag that simply does not exist on any
          master object (see TallyStockGroup's doc comment for the
          exhaustive master-level search this closes out).
        -->
        <FETCH>ISREVERSECHARGEAPPLICABLE</FETCH>
        <FETCH>AllLedgerEntries.List</FETCH>
        <FETCH>AllLedgerEntries.GSTOvrdnClassification</FETCH>
        <FETCH>AllLedgerEntries.GSTOvrdnIneligibleITC</FETCH>
        <FETCH>AllInventoryEntries.List</FETCH>
        <FETCH>AllInventoryEntries.GSTOvrdnClassification</FETCH>
        <FETCH>AllInventoryEntries.GSTOvrdnIneligibleITC</FETCH>
        <FILTER>VoucherDateRangeFilter</FILTER>
      </COLLECTION>${this.dateRangeFormula(fromDate, toDate)}`;
    return this.buildCollectionRequest('Vouchers In Range', collection, company);
  }

  /**
   * Lean Voucher count probe — the same TYPE=Voucher Collection and `$Date`
   * <FILTER> as buildVouchersRequest, but FETCH-ing only Date and
   * VoucherTypeName (the one extra field TransactionExtractionService's
   * client-side voucherType filter needs to count correctly) instead of the
   * full field list (no ledger/inventory entries, no GST fields, …). Used to
   * MEASURE how much data a range actually holds before deciding how to
   * fetch it — see TransactionExtractionService.fetchVouchersChunked's doc
   * comment for why sizing chunks off a real count beats sizing them off a
   * fixed day-window guess. Same lean-probe-before-committing pattern
   * buildLedgerNamesRequest/buildStockItemNamesRequest already use for
   * AlterID-based master batching, applied here to the one axis (date) that
   * actually matters for Vouchers.
   */
  buildVoucherCountProbeRequest(company: string, fromDate: string, toDate: string): string {
    const collection = `
      <COLLECTION NAME="Vouchers In Range" ISINITIALIZE="Yes">
        <TYPE>Voucher</TYPE>
        <FETCH>Date</FETCH>
        <FETCH>VoucherTypeName</FETCH>
        <FILTER>VoucherDateRangeFilter</FILTER>
      </COLLECTION>${this.dateRangeFormula(fromDate, toDate)}`;
    return this.buildCollectionRequest('Vouchers In Range', collection, company);
  }

  /**
   * The named TDL formula buildVouchersRequest's <FILTER> resolves against —
   * inclusive both ends. `$$Date:"D-Mon-YYYY"` is the one literal-construction
   * syntax confirmed live to actually produce a comparable Date value on this
   * TallyPrime build: `$$Date:<yyyymmdd-as-number>` and
   * `$$YYYYMMDD:$Date >= "<yyyymmdd>"` (a plain string compared against a
   * formatter's output) both silently matched zero rows — no LINEERROR, the
   * FILTER just evaluated false for everything. A bare quoted string with no
   * `$$Date:` conversion at all (`$Date >= "1-Apr-2026"`) went the opposite
   * wrong way: a Date-vs-String type mismatch that Tally silently drops
   * instead of erroring on, so the FILTER has no effect and every row comes
   * back — the most dangerous failure mode of the three, since it looks
   * identical to "no filter requested" rather than failing loudly.
   */
  private dateRangeFormula(fromDate: string, toDate: string): string {
    const formula =
      `$Date >= $$Date:"${this.toTallyDateLiteral(fromDate)}" AND ` +
      `$Date <= $$Date:"${this.toTallyDateLiteral(toDate)}"`;
    return `
      <SYSTEM TYPE="Formulae" NAME="VoucherDateRangeFilter">${escapeXml(formula)}</SYSTEM>`;
  }

  /** YYYYMMDD -> Tally's own `$$Date:"D-Mon-YYYY"` literal syntax (English
   *  3-letter month abbreviations — confirmed live independent of Tally's
   *  configured display locale/date format). */
  private toTallyDateLiteral(yyyymmdd: string): string {
    const months = [
      'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
      'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
    ];
    const year = yyyymmdd.slice(0, 4);
    const month = Number(yyyymmdd.slice(4, 6));
    const day = Number(yyyymmdd.slice(6, 8));
    return `${day}-${months[month - 1]}-${year}`;
  }

  /** SVFROMDATE/SVTODATE as an extraStaticVariables map, omitting whichever side is unset. */
  private periodVariables(fromDate?: string, toDate?: string): Record<string, string> {
    const vars: Record<string, string> = {};
    if (fromDate) vars.SVFROMDATE = fromDate;
    if (toDate) vars.SVTODATE = toDate;
    return vars;
  }

  /** <FILTER> reference for an AlterID-range batch, or empty string when unbatched. */
  private alterIdRangeFilterRef(alterIdRange?: { from: number; to: number }): string {
    return alterIdRange ? '<FILTER>AlterIdRangeFilter</FILTER>' : '';
  }

  /**
   * The named TDL formula an AlterID-range <FILTER> reference resolves
   * against — inclusive both ends ($AlterID >= from AND $AlterID <= to),
   * sibling to (not nested inside) the <COLLECTION> it filters, both
   * wrapped in the same <TDLMESSAGE> by buildCollectionRequest. Empty
   * string when unbatched, so the unfiltered request stays byte-identical
   * to before batching existed.
   *
   * A plain integer comparison — no quoting, no collation, no escaping
   * concerns beyond the operators themselves (`<=` contains a literal `<`,
   * invalid raw inside XML text content, same lesson as the name-based
   * approaches this replaced — escaped as part of the whole formula string).
   */
  private alterIdRangeFormula(alterIdRange?: { from: number; to: number }): string {
    if (!alterIdRange) return '';
    const formula = `$AlterID >= ${alterIdRange.from} AND $AlterID <= ${alterIdRange.to}`;
    return `
      <SYSTEM TYPE="Formulae" NAME="AlterIdRangeFilter">${escapeXml(formula)}</SYSTEM>`;
  }

  private wrap(inner: string): string {
    // Single leading declaration; trimmed so the body starts clean.
    return `<?xml version="1.0" encoding="UTF-8"?>\n<ENVELOPE>${inner}\n</ENVELOPE>`;
  }
}
