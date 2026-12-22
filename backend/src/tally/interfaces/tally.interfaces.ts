/**
 * Normalized shapes returned by the mapping layer. These are deliberately clean
 * and predictable — the messy, unpredictable Tally XML never escapes the parser.
 */

export interface TallyCompany {
  name: string;
  /** Financial-year start, as reported by Tally (may be absent). */
  startingFrom?: string | null;
  /** Books begin date (may be absent). */
  booksFrom?: string | null;
  guid?: string | null;
  /**
   * F11/F12 Stock Item feature toggles — COMPANY-wide settings, the same
   * value for every Stock Item in the company (they control whether a
   * per-item field is even shown/editable in Tally's UI at all, not a
   * per-item decision themselves — see TallyStockItem.maintainInBatches/
   * costTrackingEnabled's doc comments for the per-item counterparts).
   * Added 2026-11-14 at explicit request to surface these screenshot-shown
   * Configuration values somewhere, since they don't belong as a repeated
   * constant on every Stock Item row.
   *
   * VERIFIED live via a wildcard NATIVEMETHOD=* probe of the Company object
   * itself (AJP IMPEX PRIVATE LIMITED (From 25 )): ISBATCHWISEON/
   * ISCOSTTRACKINGON/ISTCSON all resolved ("Yes"/"Yes"/"Yes") — the SAME
   * field names Tally reuses at the Stock Item level, just scoped to
   * Company here. Three sibling screenshot toggles ("Provide Notes for
   * Stock Items", "Provide Units of Measurement (UoM) for Stock Items",
   * "Provide Rate of Duty") have NO corresponding field anywhere in this
   * same wildcard dump — not a guess, a company-wide feature-toggle object
   * with hundreds of real ISXXXXON-style flags was fully enumerated and
   * none of the three resemble these three names or their obvious synonyms
   * (UOM/UNITOFMEASURE/NOTES/DUTY all absent). Genuinely unexposed via this
   * Tally installation's HTTP/TDL interface, not an oversight.
   */
  stockItemsUseBatches?: boolean | null;
  stockItemsUseCostTracking?: boolean | null;
  tcsDetailsEnabled?: boolean | null;
}

export interface TallyLedger {
  name: string;
  parent: string | null;
  description: string | null;
  openingBalance: number | null;
  closingBalance: number | null;
  /** Incrementing id Tally bumps on every change — the key to incremental sync. */
  alterId: number | null;
  /**
   * Non-null for Tally's own system-computed ledgers (e.g. "Profit & Loss
   * A/c") — Tally's RESERVEDNAME attribute, empty/absent for every ordinary
   * user-created ledger. These aren't real transactional accounts; "Profit &
   * Loss A/c" is a live rollup of every income/expense voucher in the
   * company's history. Asking Tally for its *period-scoped* balance (even
   * alone, batch size 1) reliably wedges Tally's engine — confirmed live: a
   * single-ledger request for it never returned and left Tally spinning one
   * CPU core for 5+ minutes; the identical request for an ordinary ledger
   * returns in under 100ms. See MasterExtractionService.fetchLedgersBatched,
   * which excludes these from period-scoped batches entirely.
   */
  reservedName: string | null;
  /**
   * Fields below power Customer.xlsx/Vendor.xlsx export (Sundry Debtors/
   * Creditors ledgers) and a fuller COA export — Tally doesn't expose these
   * on the cheap Name+AlterID pass, only on the full Lean Ledgers collection.
   * TDL field names (see EnvelopeBuilder.buildLedgersRequest) are VERIFIED
   * live (2026-08-22, COREDGE.IO INDIA PRIVATE LIMITED), not guessed — that
   * method's doc comment has the exact corrections made from the original
   * best-effort pass (gstin and bankName/bankAccountNumber both needed
   * fixing; everything else was already right).
   */
  gstin: string | null;
  /**
   * LEDGSTREGDETAILS.LIST -> GSTREGISTRATIONTYPE, read from the same entry
   * `gstin` resolves to (or, when no entry has a GSTIN at all, the last
   * entry that at least has a registration type) — added 2026-09-10, cross-
   * referenced against Zoho's own official Tally migration tool, then
   * VERIFIED live: real values "Regular" (616 ledgers)/"Unregistered/
   * Consumer" (470)/"Unknown" (32) across 1,409 real ledgers. Powers the
   * corrected resolveGstTreatment (see ledger-contact.shared.ts) — this
   * project previously inferred GST Treatment from GSTIN presence alone,
   * which silently mapped every "Unregistered/Consumer" ledger to Zoho's
   * "consumer" instead of the correct "business_none".
   */
  gstRegistrationType: string | null;
  /**
   * LEDGSTREGDETAILS.LIST -> PLACEOFSUPPLY, same source entry as gstin/
   * gstRegistrationType — added 2026-09-10, VERIFIED live: populated for
   * 1,048 of 1,409 real ledgers. Powers Customer.xlsx's "Place Of Contact"
   * and Vendor.xlsx's "Source Of Supply", both previously blank.
   */
  gstPlaceOfSupply: string | null;
  panNumber: string | null;
  email: string | null;
  phone: string | null;
  mobile: string | null;
  /** Mailing address lines, joined with '\n' — Tally reports this as a
   *  multi-line list, not a single field. */
  billingAddress: string | null;
  billingState: string | null;
  billingCountry: string | null;
  billingPincode: string | null;
  /**
   * A vendor's real payment bank details (used for NEFT/RTGS), sourced from
   * PAYMENTDETAILS.LIST — corrected 2026-09-05. An earlier pass claimed no
   * separate bank-name field existed in Tally at all; that was wrong — it
   * was true only of the legacy flat BANKDETAILS field (account number
   * only, no name), which this project also still reads as a fallback. See
   * EnvelopeBuilder.buildLedgersRequest's doc comment for the live evidence.
   */
  bankName: string | null;
  bankAccountNumber: string | null;
  /**
   * IFSCODE/PAYMENTFAVOURING from the same PAYMENTDETAILS.LIST entry as
   * bankName/bankAccountNumber (see its doc comment). VERIFIED live:
   * IFSCODE "HDFC0000968", PAYMENTFAVOURING "Accelero Consultants" (the
   * payee name tied to the bank account). Optional — unlike this
   * interface's other fields — so this raw-data-only restoration
   * (2026-10-30, after the field was accidentally dropped by reverting an
   * unrelated Zoho-export expansion) doesn't force every object literal
   * that builds a TallyLedger to also list it.
   */
  ifscCode?: string | null;
  accountHolderName?: string | null;
  /**
   * BRANCHNAME/SWIFTCODE/BANKBSRCODE — a DIFFERENT, flat field set from
   * ifscCode/accountHolderName/bankName above (which come from
   * PAYMENTDETAILS.LIST, a vendor's e-payment favouring info). This is the
   * ledger's OWN configured "Bank Account Details" (Tally's Bank
   * Configuration feature, used for reconciliation/cheque printing) — added
   * 2026-11-04, VERIFIED live against a real bank ledger ("AU SF BANK
   * A/C-2502263464485927", AJP IMPEX PRIVATE LIMITED (From 25 )) whose
   * PAYMENTDETAILS.LIST was entirely empty yet this flat field set was
   * fully populated: BRANCHNAME "Golf Course Road", IFSCODE "AUBL0002634",
   * SWIFTCODE "AUBLINBBXXX", BANKACCHOLDERNAME "AJP IMPEX PVT LTD",
   * BANKBSRCODE "002634" — matching Tally's own UI exactly. ifscCode/
   * accountHolderName above now fall back to this same flat pair
   * (IFSCODE/BANKACCHOLDERNAME) when PAYMENTDETAILS.LIST has neither — see
   * TallyResponseParser.mapLedgers.
   *
   * "Client Code" (clientCode below) was INITIALLY concluded unextractable
   * after a dozen guessed NATIVEMETHOD candidates returned nothing — WRONG,
   * corrected 2026-11-14: a direct wildcard NATIVEMETHOD=* dump against this
   * same live ledger turned up a genuine `<CLIENTCODE/>` tag (self-closing,
   * i.e. present but empty) — CLIENTCODE was actually one of the candidates
   * already tried; it was dismissed because it came back empty, same mistake
   * "Bank Name" made below before BANKINGCONFIGBANK was found. A follow-up
   * company-wide scan (all 8,195 real ledgers on this company, fetching just
   * Name/Parent/MasterID/CLIENTCODE/HASCLIENTCODE) confirmed CLIENTCODE is
   * genuinely unset on every single one right now — a real data gap in this
   * company's Tally records, not an export gap — so clientCode now reads the
   * real field (see response.parser.ts's mapLedgers) instead of hardcoding
   * null, and will report a value the moment any ledger has one.
   *
   * "Bank Name" ("AU Small Finance Bank (India)" on this ledger) was
   * ALSO concluded unresolvable here at the time — WRONG, corrected
   * 2026-11-13: BANKINGCONFIGBANK is the real field, simply not among the
   * candidates tried against this one ledger. Proven on a SECOND real bank
   * ledger ("BANK OF BARODA-01070200001187", MasterID 3847, whose
   * PAYMENTDETAILS.LIST was genuinely empty): BANKINGCONFIGBANK resolved to
   * "Bank of Baroda (India)", exactly matching Tally's "Bank Account
   * Details" screen. `bankName` now falls back to it — see
   * TallyResponseParser.mapLedgers. Lesson: a "confirmed unexportable"
   * finding from ONE real ledger doesn't generalize without testing a
   * second one.
   */
  branchName?: string | null;
  swiftCode?: string | null;
  bsrCode?: string | null;
  /** "Client Code" — see branchName's doc comment above: CLIENTCODE is a
   *  real, valid NATIVEMETHOD, just genuinely unset on every real ledger
   *  this company has (verified company-wide, not just the one ledger it
   *  was first tested against). Reads a real value the moment any ledger
   *  has one. */
  clientCode?: string | null;
  /**
   * Tally's persistent MASTERID — same confidence/semantics as every other
   * MasterID in this file (TallyGroup/TallyStockGroup). Added 2026-11-04,
   * VERIFIED live: e.g. 2559/38264 for the two real ledgers this pass was
   * requested from.
   */
  masterId?: number | null;
  /**
   * A Ledger's "(alias)" — see TallyResponseParser.readLedgerAlias's doc
   * comment for why this needs its own reader (NOT the flat ALIAS
   * NATIVEMETHOD TallyStockItem.alias uses — confirmed that returns nothing
   * for a Ledger). VERIFIED live: "5927" for a real bank ledger.
   */
  alias?: string | null;
  /**
   * A Ledger can carry its OWN HSN/GST classification exactly like a Stock
   * Item or Stock Group (see TallyStockGroup's doc comment for the shared
   * subsystem) — some companies post GST-rated income/expense directly
   * through a ledger (e.g. a specific switch/socket product line) rather
   * than via a Stock Item. Added 2026-11-04, VERIFIED live against a real
   * ledger ("20101 10 AMP 1 WAY SWITCH -FIANA"): HSN "8536", description
   * "SOCKET" (hsnDescription), Taxability "Taxable", CGST 14 + SGST/UTGST
   * 14 + IGST 28 (gstRate), Type of Supply "Services" (itemType). Same
   * readers as TallyStockItem/TallyStockGroup, unmodified — not a separate
   * guess.
   */
  hsnCode?: string | null;
  /** The HSN entry's own description (e.g. "SOCKET"), from the same
   *  HSNDETAILS.LIST entry as hsnCode — see this interface's doc comment. */
  hsnDescription?: string | null;
  gstRate?: number | null;
  gstTaxability?: string | null;
  itcIneligible?: boolean | null;
  gstRateDetails?: TallyGstRateDetail[];
  /** CGST/SGST-UTGST/IGST, flattened out of gstRateDetails above into
   *  readable columns — see TallyGroup.cgstRate's doc comment for the full
   *  reasoning (same fix, same scope: this Ledger's own value, not a
   *  cascaded one). Added 2026-11-14. */
  cgstRate?: number | null;
  sgstRate?: number | null;
  igstRate?: number | null;
  /**
   * SRCOFHSNDETAILS/SRCOFGSTDETAILS — Tally's own "where this classification
   * comes from" label (e.g. "Specify Details Here" for an explicit override,
   * "As per Company/Group" for one that inherits). Added 2026-11-10,
   * VERIFIED live against this exact Ledger ("20101 10 AMP 1 WAY SWITCH
   * -FIANA", MasterID 2559): both "Specify Details Here", matching Tally's
   * own "Ledger Alteration" screen exactly (the "HSN/SAC Details"/"GST Rate
   * Details" labels directly above HSN/SAC and Taxability Type). Requested
   * for a Ledger that complained these fields were still missing from the
   * COA export sheet despite being extractable — see ledger.mapper.ts's
   * ZohoAccountRow for where this actually surfaces.
   */
  hsnSourceOfDetails?: string | null;
  gstSourceOfDetails?: string | null;
  /**
   * HSNCLASSIFICATIONNAME — the named "Classification" master a HSN/SAC
   * entry can reference instead of specifying HSN/SAC directly (Tally's
   * "HSN/SAC Details" screen shows it as a row named "Classification",
   * directly below "HSN/SAC Details" and above "Source of details"/"HSN/
   * SAC"/"Description" — same position for the GST Rate Details screen).
   * Added 2026-11-12, VERIFIED present (empty) live via a wildcard
   * NATIVEMETHOD=* probe of Stock Group "Buffing Pad(SG)" (MasterID 13341):
   * this company has zero GST Classification masters defined
   * (<GSTCLASSIFICATION>0</GSTCLASSIFICATION> in the same response's
   * CMPINFO), so every real value on this company is empty — the field
   * itself, and the reader, are confirmed correct; a non-null example would
   * need a company that actually uses GST Classification masters.
   */
  hsnClassificationName?: string | null;
  /**
   * ISREVERSECHARGEAPPLICABLE — "Applicable for Reverse Charge" on the GST
   * Rate Details screen. Added 2026-11-12, VERIFIED present (empty/No) live
   * on Stock Group "Buffing Pad(SG)" (MasterID 13341) — this company has no
   * reverse-charge items, so a genuinely "Yes" example is still unconfirmed,
   * same caveat as hsnClassificationName above.
   *
   * Originally read INDEPENDENTLY of whether this record has its own
   * explicit TAXABILITY (same reasoning as itcIneligible below) — reverted
   * 2026-11-14 alongside itcIneligible's identical fix (see TallyGroup.
   * itcIneligible's doc comment for the live evidence): gated behind the
   * same explicit-TAXABILITY check as gstRate/gstTaxability now, since an
   * inheriting entry's flags on this screen turned out not to be trustworthy
   * real data, just a Tally-internal inheritance artifact.
   *
   * NOTE on a field this project could NOT find: Tally's screens also show
   * a deeper "Source of details" row (e.g. "Not Available" for HSN, "Company"
   * for GST Rate on this same Stock Group) — DISTINCT from
   * hsnSourceOfDetails/gstSourceOfDetails above (which map to the top-level
   * "HSN/SAC Details"/"GST Rate Details" cascade selector, confirmed by this
   * same doc comment's own live evidence). This secondary "Source of
   * details" value does not appear in the wildcard NATIVEMETHOD=* Collection
   * dump, nor in the "GST Rate Setup" report (whose only columns are
   * GSTMASTERDISPNAME/GSTRATEAPPLFROM/GSTRATETAXTYPE/GSTRATEIGSTRATE/
   * HSNSACAPPLFROM/HSNSACCODE — no source/classification column at all), nor
   * under a guessed "HSN/SAC Setup" report name (Tally: "Could not find
   * Report 'HSN/SAC Setup'!"). Same class of finding as the chart-of-
   * accounts Group GST cascade value (see TallyGroup's doc comment): Tally's
   * UI resolves and displays it, but does not expose it via TDL Collection
   * or any discovered report — not implemented here because it genuinely
   * cannot be, not because it wasn't tried.
   */
  reverseChargeApplicable?: boolean | null;
  /** "Services"/"Goods" — see TallyStockItem.itemType's doc comment; same
   *  GSTTYPEOFSUPPLY field, same reader. */
  itemType?: 'goods' | 'service' | null;
  /**
   * GSTTYPEOFSUPPLY's own raw text ("Services"/"Goods"/blank), alongside
   * itemType's normalized 'goods'|'service' enum above — added 2026-11-14
   * for the COA function, which wants Tally's own display text under this
   * exact name rather than a lowercased union value. Same source field as
   * itemType, read a second way, not a separate NATIVEMETHOD.
   */
  typeOfSupply?: string | null;
  /**
   * GSTAPPLICABLE — "GST Applicability" (Applicable/Not Applicable),
   * added 2026-11-14 for the COA function. A flat, top-level field
   * alongside TDSAPPLICABLE/TCSAPPLICABLE — NOT nested in GSTDETAILS.LIST,
   * and a genuinely different field from the existing isTdsApplicable-style
   * ISGSTAPPLICABLE flag (confirmed both present and distinct on the same
   * real ledger: GSTAPPLICABLE="Applicable", ISGSTAPPLICABLE="No"— see
   * EnvelopeBuilder.buildLedgersRequest's doc comment for the live
   * verification, MasterID 2559).
   */
  gstApplicability?: string | null;
  /**
   * Website/CreditLimit/LedgerContact — added 2026-09-05, VERIFIED live
   * (COREDGE.IO INDIA PRIVATE LIMITED): real, flat native Ledger fields, all
   * genuinely populated for only 1 of 1409 real ledgers on this company (a
   * single fully-filled-out test customer) — sparse real data, not a wrong
   * field name (confirmed correct by that one match). Powers Customer.xlsx/
   * Vendor.xlsx's "Website" column (both templates), Customer.xlsx's
   * "Credit Limit" (Vendor.xlsx has no such column), and both templates'
   * "Conact Display Name" (LedgerContact is a single free-text name, not
   * split into First/Last — Tally doesn't structure it that way, so it's
   * written to Display Name only rather than guessing a split).
   */
  website: string | null;
  creditLimit: number | null;
  contactPersonName: string | null;
  /**
   * Flat MAILINGNAME field — added 2026-09-10, cross-referenced against
   * Zoho's own official Tally migration tool (maps to Customer/Vendor
   * "Billing Attention"), then VERIFIED live: populated for 1,269 of 1,409
   * real ledgers, and genuinely differs from the ledger's own `name` in 4
   * real cases (not just a duplicate — real, independently-settable data).
   */
  mailingName: string | null;
  /**
   * Flat BILLCREDITPERIOD field on the LEDGER master itself — the party's
   * own *default* credit period, distinct from TallyLedgerEntry.
   * billCreditPeriodDays (a per-voucher override read from
   * BILLALLOCATIONS.LIST). Added 2026-09-10, cross-referenced against
   * Zoho's own official Tally migration tool (maps to Customer/Vendor
   * "Payment Terms"/"Payment Terms Label"), then VERIFIED live: a real,
   * correctly-named field (an earlier pass tried "CREDITPERIOD", which
   * truly doesn't exist) but sparse — only 1 of 1,409 real ledgers
   * ("Sachin") has it set, to "20". Kept as raw text rather than parsed to
   * a number here — see resolvePaymentTerms in ledger-contact.shared.ts,
   * which mirrors Zoho's own tool's "only process a ' Days' suffix, leave
   * anything else blank" handling.
   */
  creditPeriod: string | null;
  /**
   * TDS/TCS/MSME/contact fields — added 2026-11-11 for Customer.xlsx/
   * Vendor.xlsx, VERIFIED live against real Sundry Debtor/Creditor ledgers —
   * see EnvelopeBuilder.buildLedgersRequest's doc comment for the full
   * evidence behind each field below. Optional, like every other field
   * added to this widely-consumed interface after its initial definition.
   */
  isTdsApplicable?: boolean | null;
  /** e.g. "Individual/HUF - Resident" (MasterID 2668). */
  tdsDeducteeType?: string | null;
  /** Per-party TDS rate override — 0 (not blank) when unset, same
   *  convention as every other real Tally ledger seen with this field. */
  tdsSpecialRate?: number | null;
  /** Whether this party has a "Deduct TDS in Same Voucher" rule configured
   *  (DEDUCTINSAMEVCHRULES.LIST non-empty) — not the rule's own internal
   *  NATUREOFPAYMENT detail, which this project doesn't need. */
  deductTdsInSameVoucher?: boolean | null;
  isTcsApplicable?: boolean | null;
  /**
   * "Apply Cost Centres for Ledgers" — PER-LEDGER (ISCOSTCENTRESON), not the
   * company-wide F11 feature toggle of the same display name.
   */
  applyCostCentres?: boolean | null;
  fax?: string | null;
  /** CC email address(es) — EMAILCC, confirmed populated on 35 real ledgers. */
  emailCc?: string | null;
  /** This project's best match for the Ledger Alteration screen's "Notes"
   *  row — NARRATION, confirmed populated with a real, sensible value
   *  ("New Property-Plot CP-3", MasterID 15623). */
  notes?: string | null;
  /** DEFAULTTRANSACTIONTYPE from the same PAYMENTDETAILS.LIST entry
   *  bankName/ifscCode/accountHolderName already read — e.g. "Inter Bank
   *  Transfer" (MasterID 2566). */
  transactionType?: string | null;
  /** MSMEREGISTRATIONDETAILS.LIST — confirmed real (MasterID 39271): e.g.
   *  "Micro"/"UDYAM-HR-05-0023635"/"Manufacturing". */
  msmeEnterpriseType?: string | null;
  msmeUdyamRegistrationNumber?: string | null;
  msmeActivityType?: string | null;
  /**
   * CONTACTDETAILS.LIST's "which of this ledger's OTHER contact numbers is
   * flagged as the default WhatsApp contact" label (e.g. "Primary Mobile
   * No.") — NOT a second phone number; see
   * TallyResponseParser.readDefaultWhatsAppLabel's doc comment for why.
   */
  defaultWhatsAppContactLabel?: string | null;
  /** LEDMULTIADDRESSLIST.LIST — Tally's "Set/alter multiple mailing
   *  details" feature (e.g. a genuine branch office address), confirmed
   *  populated on 62 real ledgers. Empty array, not null, when unset — same
   *  "don't fabricate a distinction the data doesn't carry" convention as
   *  gstRateDetails. */
  additionalAddresses?: { addressName: string | null; address: string | null }[];
  /**
   * This Ledger's own PARENT's parent — e.g. "Indirect Expenses" for a
   * ledger under "Office Exp" — matches the second line of Tally's own
   * "Under" display exactly, and is named `under` (not "grandparent") on
   * this interface per explicit request so the Excel column reads "Under"
   * rather than invented internal jargon. Same mechanism/semantics as
   * TallyGroup.under/TallyStockGroup.grandparent (that one keeps its
   * original name — out of this rename's requested scope). Added
   * 2026-11-13 for the raw "COA" function; as of the same day,
   * MasterExtractionService.getLedgers itself now computes this too (via
   * the best-effort enrichLedgersWithUnder, a one-off Groups fetch), so the
   * PLAIN Ledgers card carries it as well, not just COA — VERIFIED live
   * against "10502 WH 20amp Skt Petra" (MasterID 39702), closing the exact
   * gap a user screenshot flagged (Tally's own "Under: Office Exp (Indirect
   * Expenses)" second line missing from the extracted data). Stays
   * undefined only if that best-effort Groups fetch itself fails — see
   * enrichLedgersWithUnder's doc comment.
   */
  under?: string | null;
  /** See BASE_CURRENCY_CODE's doc comment in response.parser.ts. Added
   *  2026-11-13 across every master type per explicit request — no
   *  reliable native per-record or company-level currency-code source
   *  exists in this Tally installation. */
  currencyCode?: string;
}

/**
 * A Group is Tally's account-hierarchy node — never a Zoho entity on its own,
 * but required to resolve which standard chart-of-accounts group a custom
 * sub-group (e.g. "Employee", "Reimbursement Payable") ultimately rolls up
 * to. See src/mapping/group-hierarchy.resolver.ts.
 *
 * masterId/gstRate/gstTaxability/itcIneligible added 2026-11-04, requested
 * against a real Group screen (Tally's own "Advance for Land-CP3" Group
 * alteration view, Under "Loans & Advances (Asset)") showing a Master Id and
 * a GST Rate & Related Details block (Taxability Type "Taxable", GST Rate
 * "18%"). MasterID is a standard NATIVEMETHOD on every Tally master object
 * (Ledger, Group, StockItem, ...) — high confidence, same footing as Name/
 * Parent/AlterID above. The GST fields reuse the EXACT SAME GSTDETAILS.LIST
 * shape (TAXABILITY, STATEWISEDETAILS.LIST -> RATEDETAILS.LIST -> IGST,
 * GSTINELIGIBLEITC) already VERIFIED live for TallyStockItem — see
 * TallyResponseParser.readLatestGstDetails, which is shared, unmodified,
 * between both — because Tally's GST classification is one feature that
 * cascades Company -> Group -> Stock Item/Ledger through the identical
 * nested list at every level, not a Group-specific reimplementation.
 *
 * VERIFIED live 2026-11-04 against a real company (AJP IMPEX PRIVATE LIMITED
 * (From 25 ), 382 real Groups, via a direct TYPE=Group Collection probe — not
 * guessed): MasterID is populated for every single Group, exactly as
 * expected for a standard NATIVEMETHOD. GSTDETAILS.LIST is real and
 * correctly read, but for THIS company it is universally the generic
 * inherited shape — every Group's GSTDETAILS.LIST entry (confirmed: all 382)
 * carries only SRCOFGSTDETAILS "As per Company/Group" with no TAXABILITY and
 * no RATEDETAILS.LIST rate value, meaning gstRate/gstTaxability/
 * itcIneligible/gstRateDetails resolve to null/[] for every real Group on
 * this company. This confirms, rather than just predicts, the documented
 * inheritance limitation below: Tally's XML export for a master object
 * returns only what's DIRECTLY stored on that object (same pattern as
 * TallyLedger.gstin's LEDGSTREGDETAILS.LIST), never a cascaded/resolved
 * value — so a Group that inherits its classification from Company rather
 * than overriding it will correctly export with no explicit rate, even
 * though Tally's UI may show a resolved non-null value for it. This is a
 * real, expected limitation of the Collection/NATIVEMETHOD export mechanism,
 * not a parsing bug — computing the cascaded value would require walking the
 * group hierarchy up to Company ourselves, out of scope for this pass.
 *
 * The fields below are kept (not removed) despite being null in practice for
 * this specific company — the field names and parsing are correct, real
 * Tally NATIVEMETHODs, and a DIFFERENT company whose Groups carry an
 * explicit "Specify Details Here" override (rather than this company's
 * universal "As per Company/Group" inheritance) would see them populated.
 * If you need this company's REAL, currently-populated GST classification,
 * see TallyStockGroup below instead — the live probe that produced the
 * finding above also confirmed Stock Groups on this same company genuinely
 * do carry their own explicit rates (e.g. "Garbage Bags in Kgs." -> Taxable,
 * CGST 9 + SGST/UTGST 9 + IGST 18, HSN 3923).
 */
export interface TallyGroup {
  name: string;
  parent: string | null;
  alterId: number | null;
  /** Tally's persistent MASTERID — a stable identity distinct from AlterID
   *  (which only tracks change count). VERIFIED live: populated for all 382
   *  real Groups on the test company. */
  masterId: number | null;
  /** This Group's OWN GST rate, when explicitly set on it (not inherited —
   *  see this interface's doc comment). A single combined percentage, same
   *  convention as TallyStockItem.gstRate (IGST read directly; GST law
   *  guarantees it equals CGST+SGST for the same classification). */
  gstRate: number | null;
  /** "Taxable"/"Exempt"/"Nil Rated" — this Group's own explicit GST
   *  Taxability Type, when set. See this interface's doc comment for why
   *  this is null for a Group that inherits its classification instead. */
  gstTaxability: string | null;
  /**
   * GSTINELIGIBLEITC — "input tax credit ineligible" flag. Null for a Group
   * that inherits its GST classification (no explicit TAXABILITY), same as
   * gstRate/gstTaxability/gstRateDetails above. Same field/semantics as
   * TallyStockItem.itcIneligible.
   *
   * HISTORY (for anyone finding an old reference to this being read
   * independently of TAXABILITY): briefly changed 2026-11-10 after a live
   * probe of "Advance for Land-CP3" (an inheriting Group) showed its
   * GSTDETAILS.LIST entry genuinely carries GSTINELIGIBLEITC="Yes" despite
   * having no TAXABILITY tag — presumed at the time to be real data the old
   * "skip any entry without TAXABILITY" loop was wrongly discarding.
   * REVERTED 2026-11-14: proven wrong by a live wildcard dump + a
   * full-company scan (125 real Stock Groups on AJP IMPEX PRIVATE LIMITED
   * (From 25 )) — "Buffing Pad(SG)" (100% inheriting) carries
   * GSTINELIGIBLEITC="Yes", while "Garbage Bags in Kgs." (its own explicit
   * classification) carries a completely BLANK tag; 122 of 125 real Stock
   * Groups showed "Yes" and every single one was purely inheriting — the
   * opposite of what a real "blocked from ITC" decision looks like in
   * practice (blocked credits are the rare exception, not 97.6% of a
   * company's stock). GSTINELIGIBLEITC="Yes" on an inheriting entry is a
   * Tally-internal inheritance artifact, not a real per-record flag — gating
   * it behind the same explicit-TAXABILITY check as every other GST field
   * here is the correct, lesson-learned behavior, not a regression.
   */
  itcIneligible: boolean | null;
  /** Per-duty-head breakdown (CGST/SGST-UTGST/IGST/Cess/State Cess) behind
   *  the single `gstRate` scalar above — see TallyStockGroup.gstRateDetails'
   *  doc comment for the live-verified shape (same reader, same structure).
   *  Empty when this Group has no explicit classification of its own. */
  gstRateDetails: TallyGstRateDetail[];
  /**
   * CGST/SGST-UTGST/IGST, flattened out of gstRateDetails above into
   * readable columns — same "don't put a JSON blob in one Excel cell" fix
   * as TallyStockGroup.effectiveCgstRate's doc comment. Unlike that field,
   * NOT named "effective" — there is no cascade/resolved variant for a
   * chart-of-accounts Group (see this interface's doc comment on why GST
   * classification doesn't meaningfully cascade here the way it does for
   * Stock Groups); this is purely this Group's OWN value, same scope as
   * gstRate/gstTaxability above, just split by duty head. Added 2026-11-14
   * after a user report that the one existing gstRateDetails column was
   * unreadable (a stringified JSON blob) in a real Excel export. Optional
   * for the same fixture-compatibility reason as hsnCode etc. below.
   */
  cgstRate?: number | null;
  sgstRate?: number | null;
  igstRate?: number | null;
  /** See TallyLedger.gstApplicability's doc comment — same field, same
   *  flat top-level placement, here on Group. Added 2026-11-14. */
  gstApplicability?: string | null;
  /**
   * HSN/SAC classification — added 2026-11-10 (previously Groups didn't even
   * request HSNDETAILS.LIST, unlike Ledger/StockItem/StockGroup, which all
   * share this same subsystem). Optional, unlike this interface's other GST
   * fields, to avoid forcing every existing TallyGroup object literal/
   * fixture to update. See TallyStockGroup.hsnCode's doc comment for the
   * shared reader/shape.
   */
  hsnCode?: string | null;
  hsnDescription?: string | null;
  /** See TallyLedger.hsnSourceOfDetails/gstSourceOfDetails' doc comment —
   *  same fields, same live-verified "Specify Details Here"/"As per
   *  Company/Group" values, here confirmed against this exact Group
   *  ("Advance for Land-CP3", MasterID 15622): both "As per Company/Group". */
  hsnSourceOfDetails?: string | null;
  gstSourceOfDetails?: string | null;
  /** See TallyLedger.hsnClassificationName/reverseChargeApplicable's doc
   *  comment — same fields, same shared reader. Added 2026-11-12. */
  hsnClassificationName?: string | null;
  reverseChargeApplicable?: boolean | null;
  /**
   * This Group's own PARENT's parent — e.g. "Current Assets" for "Advance
   * for Land-CP3" (whose own `parent` is "Loans & Advances (Asset)") —
   * matching the second line of Tally's own "Under" display exactly
   * (shown directly beneath the parent name, in parens, on the Group
   * Alteration screen). Named `under` (not "grandparent") per explicit
   * request, so the Excel column reads "Under" rather than invented
   * internal jargon — same rename as TallyLedger.under. Added 2026-11-11;
   * computed by MasterExtractionService.getGroups from the full Groups
   * fetch (a single Group's own TDL response has no way to look up another
   * Group's parent), same mechanism already proven for LedgerMapper's
   * "Under" column — see GroupHierarchyResolver.getParent. Distinct from
   * companyDominantGstTaxability/companyDominantGstRate below: THOSE
   * approximate a cascaded value this project confirmed Tally computes
   * (live-labeled "System Inferred" in Tally's own UI) but never exports
   * for a chart-of-accounts Group — `under` is just one more level of a
   * field Tally DOES export (PARENT), nothing resolved or guessed.
   */
  under?: string | null;
  /**
   * NOT this Group's own GST classification — see gstTaxability/gstRate
   * above for that (correctly null here for a Group that inherits, like
   * every real Group in this company). This is the single most common
   * (Taxability, Rate) pair across the company's own real Stock Item/Group
   * GST Rate Setup data, approximating what Tally's UI itself computes and
   * labels "System Inferred" when showing GST Rate & Related Details for a
   * Group with no classification of its own. Added 2026-11-14, VERIFIED
   * live: this company's dominant classification is Taxable/18%, matching
   * exactly what Tally's own screen showed for "Advance for Land-CP3"
   * (MasterID 15622) — but a company-wide aggregate, NOT verified correct
   * for any specific Group (would be actively misleading, not just blank,
   * on a Group with no real GST relevance at all — e.g. "Bank Accounts",
   * "Capital Account"). Computed by MasterExtractionService.getGroups; see
   * computeDominantGstClassification's doc comment for the full
   * investigation. Populated uniformly (same value on every Group row)
   * since there's no per-Group signal to differentiate it — unlike
   * TallyStockGroup's effectiveGstRate, which DOES resolve per-record via
   * the same report (Stock Groups appear in it by name; chart-of-accounts
   * Groups never do).
   */
  companyDominantGstTaxability?: string | null;
  companyDominantGstRate?: number | null;
  companyDominantCgstRate?: number | null;
  companyDominantSgstRate?: number | null;
  companyDominantIgstRate?: number | null;
  /** See BASE_CURRENCY_CODE's doc comment in response.parser.ts. Added
   *  2026-11-13 across every master type per explicit request — no
   *  reliable native per-record or company-level currency-code source
   *  exists in this Tally installation. */
  currencyCode?: string;
}

/** One duty head's rate from a Group/StockItem/StockGroup's GSTDETAILS.LIST
 *  -> STATEWISEDETAILS.LIST -> RATEDETAILS.LIST — see
 *  TallyResponseParser.readLatestGstDetails' doc comment for the live
 *  evidence. `rate` is null for a duty head Tally reports as
 *  "Not Applicable" (confirmed live: "Cess" on a real item/group with no
 *  GSTRATE tag at all) — a real, meaningful distinction from "0%", not a
 *  missing value. */
export interface TallyGstRateDetail {
  /** e.g. "CGST", "SGST/UTGST", "IGST", "Cess", "State Cess". */
  dutyHead: string;
  rate: number | null;
  /**
   * GSTRATEVALUATIONTYPE on this same duty-head row — e.g. "Based on Value"
   * for CGST/SGST/IGST/State Cess, "Not Applicable" for a Cess head nobody
   * configured. VERIFIED live on Stock Group "Buffing Pad(SG)" (MasterID
   * 13341, AJP IMPEX PRIVATE LIMITED (From 25 )): CGST/SGST/IGST/State Cess
   * all "Based on Value", Cess "Not Applicable" — matches the "Cess
   * Valuation Type" row on Tally's own Stock Group alteration screen.
   * Optional to avoid forcing every existing TallyGstRateDetail object
   * literal/fixture across Ledger/Group/StockItem/StockGroup to update.
   */
  valuationType?: string | null;
}

/**
 * A Cost Centre is Tally's project/department/branch-style allocation tag —
 * maps to Zoho Books' "Reporting Tag" (Master and Invoice or Bill/Class.xlsx).
 *
 * masterId/category added 2026-11-05, VERIFIED live against a real company
 * (AJP IMPEX PRIVATE LIMITED (From 25 ), 116 real Cost Centres, e.g. "100 ML
 * MOULD" -> MasterID 13695, Category "Primary Cost Category") — part of a
 * systematic audit of every remaining master type after MasterID was found
 * missing from all of them, not just the ones a specific screenshot had
 * flagged.
 */
export interface TallyCostCentre {
  name: string;
  parent: string | null;
  alterId: number | null;
  /** Tally's persistent MASTERID — same confidence as every other MasterID
   *  in this file. VERIFIED live (e.g. 13695). */
  masterId: number | null;
  /** Which Cost Category this Cost Centre rolls up to — VERIFIED live: a
   *  real, flat CATEGORY field, e.g. "Primary Cost Category". A company
   *  using multiple Cost Categories (this one doesn't — all 116 Cost
   *  Centres roll up to the single default "Primary Cost Category") would
   *  need this to tell them apart; see TallyCostCategory. */
  category: string | null;
}

/**
 * The remaining standard Tally master types beyond Ledger/Group/StockItem/
 * CostCentre — added 2026-09-19 for comprehensive extraction (every master
 * this project's TDL Collection mechanism can reach, not just the ones the
 * current 9 Zoho templates need). Field names for all of these were VERIFIED
 * live against COREDGE.IO INDIA PRIVATE LIMITED before being added — see
 * EnvelopeBuilder's corresponding build*Request doc comments.
 */
/**
 * masterId/hsnCode/gstRate/gstTaxability/itcIneligible/gstRateDetails added
 * 2026-11-04, VERIFIED live against a real company (AJP IMPEX PRIVATE
 * LIMITED (From 25 )) via a direct TYPE=StockGroup Collection probe — not
 * guessed. Unlike TallyGroup (see its own doc comment: universally inherited/
 * null on this same company), Stock Groups on this company genuinely DO
 * carry their own explicit GST classification — confirmed real, non-null
 * example: "Garbage Bags in Kgs." (MasterID 6364, HSN "3923", Taxability
 * "Taxable", CGST 9 + SGST/UTGST 9 + IGST 18). This is almost certainly where
 * a Tally "Under / Master ID / GST Rate / Taxability Type / GST Rate
 * Details" screen's data actually comes from for this kind of company, not
 * the chart-of-accounts Group master.
 *
 * Fields/parsing mirror TallyStockItem's already-established HSNDETAILS.LIST/
 * GSTDETAILS.LIST handling exactly (same TallyResponseParser.readLatestHsn/
 * readLatestGstDetails, unmodified) — Tally's GST/HSN classification is one
 * shared subsystem reused identically across StockItem/StockGroup/Group, not
 * a per-master-type reimplementation.
 */
export interface TallyStockGroup {
  name: string;
  parent: string | null;
  alterId: number | null;
  /** Tally's persistent MASTERID — VERIFIED live (e.g. 6364 for "Garbage
   *  Bags in Kgs."), same confidence as every other MasterID in this file. */
  masterId: number | null;
  /** This Stock Group's own HSN/SAC classification, when set directly on it
   *  (not inherited) — VERIFIED live, e.g. "3923". See this interface's doc
   *  comment for a real non-null example. */
  hsnCode: string | null;
  /** The HSN entry's own description, from the same HSNDETAILS.LIST entry
   *  as hsnCode — added 2026-11-04 alongside TallyLedger.hsnDescription
   *  (same reader). Not yet independently confirmed non-null for a real
   *  Stock Group specifically (hsnCode's own verification didn't also check
   *  this sub-field), but is the exact same entry/mechanism, so expect the
   *  same confidence. */
  hsnDescription: string | null;
  /** Combined GST percentage (IGST read directly — see
   *  TallyResponseParser.readLatestGstDetails' doc comment for why this
   *  equals CGST+SGST under GST law). VERIFIED live: 18 for "Garbage Bags in
   *  Kgs." (CGST 9 + SGST/UTGST 9). */
  gstRate: number | null;
  /** "Taxable"/"Exempt"/"Nil Rated". VERIFIED live: "Taxable". */
  gstTaxability: string | null;
  /** GSTINELIGIBLEITC — "input tax credit ineligible" flag, read
   *  INDEPENDENTLY of whether this Stock Group has its own TAXABILITY (fixed
   *  2026-11-10 — see TallyGroup.itcIneligible's doc comment for the live
   *  bug this corrects, same shared reader). Same field/semantics as
   *  TallyStockItem.itcIneligible. */
  itcIneligible: boolean | null;
  /** Per-duty-head breakdown behind the combined `gstRate` above — see
   *  TallyGstRateDetail's doc comment. VERIFIED live for "Garbage Bags in
   *  Kgs.": CGST 9, SGST/UTGST 9, IGST 18, Cess null ("Not Applicable"),
   *  State Cess null. */
  gstRateDetails: TallyGstRateDetail[];
  /**
   * Added 2026-11-06 — Tally's own RESOLVED/cascaded Taxability/Rate/HSN for
   * a Stock Group that INHERITS its classification (gstTaxability/gstRate
   * above are correctly null for these, matching what's actually stored —
   * this is the separate, additional value Tally's UI computes and
   * displays anyway). Backfilled from the "GST Rate Setup" report — see
   * TallyResponseParser.mapGstRateSetupReport's doc comment for the full
   * investigation (including why no equivalent exists for chart-of-accounts
   * Groups). Equal to gstTaxability/gstRate/hsnCode when this Stock Group
   * has its own explicit classification (nothing to resolve); only
   * genuinely DIFFERENT from them for an inheriting one.
   *
   * Extended 2026-11-12: MasterExtractionService.getStockGroups now walks UP
   * this Stock Group's own parent chain (not just this Stock Group's own
   * name) looking for the first ancestor with either its own explicit
   * classification or a "GST Rate Setup" report entry — VERIFIED live the
   * report only covers 1330 of this company's ~5492 real Stock Item/Group
   * masters (an opaque Tally-internal scoping, not a bug), so a deeply
   * nested, fully-inheriting Stock Group (e.g. "Buffing Pad(SG)" -> "Saint
   * Gobin" -> "3M") used to stay unresolved even though "3M" itself (also
   * fully inheriting) IS in the report and resolves to Taxable/18% — exactly
   * the value Tally's own "Under" display cascades down to every descendant.
   * Still null/null/null only when NO ancestor up to "Primary" resolves
   * anything (the rare case of something Tally itself hasn't resolved).
   */
  effectiveGstTaxability: string | null;
  effectiveGstRate: number | null;
  effectiveHsnCode: string | null;
  /**
   * Added 2026-11-12 — the per-duty-head breakdown behind effectiveGstRate,
   * for the same screenshot-driven requirement that needs "CGST Rate"/"SGST/
   * UTGST Rate" as their own columns, not just the combined percentage.
   * Resolution order per Stock Group: (1) this group's OWN gstRateDetails,
   * when non-empty (real data, no guessing); (2) failing that, walk UP the
   * parent chain the same way effectiveGstRate does, using the FIRST
   * ancestor's own non-empty gstRateDetails if one exists; (3) failing
   * that too, DERIVE a synthetic CGST/SGST/IGST breakdown from
   * effectiveGstRate using GST law's CGST+SGST=IGST equivalence for the same
   * classification (CGST = SGST/UTGST = effectiveGstRate / 2, IGST =
   * effectiveGstRate) — the ONLY source for a resolved/inherited rate (the
   * "GST Rate Setup" report) exposes a single combined percentage, never a
   * real per-duty-head split, confirmed live via its own column list
   * (GSTMASTERDISPNAME/GSTRATEAPPLFROM/GSTRATETAXTYPE/GSTRATEIGSTRATE/
   * HSNSACAPPLFROM/HSNSACCODE — no CGST/SGST/Cess columns at all), and a
   * live wildcard probe of the Company master itself found no company-level
   * default rate either (only ISGSTON/ISGSTCLASSIFON-style feature toggles).
   * Cess/State Cess are DELIBERATELY OMITTED from the derived case (empty,
   * not fabricated as 0) — unlike CGST/SGST, GST law gives no guarantee a
   * derived Cess value would be correct, and this project found no real
   * data source for it once a Stock Group's own chain is exhausted. VERIFIED
   * live: "Buffing Pad(SG)" (MasterID 13341, fully inheriting through
   * "Saint Gobin" and "3M") resolves to CGST 9 / SGST-UTGST 9 / IGST 18 this
   * way, matching Tally's own "Under" display exactly — but its "Cess
   * Valuation Type"/"Cess Rate"/"Applicable for Reverse Charge"/"Eligible
   * for Input Tax Credit" shown on that same screen have NO equivalent
   * resolvable source found anywhere (same category as the Source-of-
   * details limitation documented on TallyLedger.reverseChargeApplicable) —
   * do not expect this field to carry them.
   */
  effectiveGstRateDetails: TallyGstRateDetail[];
  /**
   * Added 2026-11-13 — same CGST/SGST/IGST values as effectiveGstRateDetails
   * above, pulled out as their own flat columns. effectiveGstRateDetails is
   * an array of objects — a raw Tally Direct Excel download (dynamic
   * headers, no per-type formatting) has nowhere good to put that but a
   * single cell of stringified JSON, which defeats the entire point of a
   * screenshot-driven requirement asking for "CGST Rate"/"SGST/UTGST Rate"/
   * "IGST Rate" as their own readable columns (confirmed live: that's
   * exactly what showed up in a real download — the flat
   * effectiveGstRate/effectiveGstTaxability columns were fine, but CGST/SGST
   * were unreadably buried in one JSON blob). Null when
   * effectiveGstRateDetails has no entry for that duty head (not fabricated
   * as 0) — same "Not Applicable" vs "0%" distinction TallyGstRateDetail.rate
   * already preserves.
   */
  effectiveCgstRate?: number | null;
  effectiveSgstRate?: number | null;
  effectiveIgstRate?: number | null;
  /**
   * Added 2026-11-14 — same flattening treatment as effectiveCgstRate/
   * effectiveSgstRate/effectiveIgstRate above, for the exact "Cess
   * Valuation Type"/"Cess Rate" screenshot requirement that drove those
   * three. The data was already there (see TallyGstRateDetail.valuationType's
   * doc comment — VERIFIED live on this same "Buffing Pad(SG)" ledger), just
   * never pulled out of effectiveGstRateDetails into its own readable
   * columns the way the other three duty heads were. Null whenever
   * effectiveGstRateDetails has no "Cess" entry at all — e.g. for "Buffing
   * Pad(SG)" itself (MasterID 13341), which resolves to a SYNTHETIC CGST/
   * SGST/IGST split (step 3 of effectiveGstRateDetails' own resolution —
   * Cess is deliberately never guessed there), not fabricated here either.
   * Genuinely populated for a Stock Group with its own (or an ancestor's)
   * real classification — e.g. "Garbage Bags in Kgs." resolves to rate null/
   * valuationType "Not Applicable" (a real "Cess doesn't apply" fact, not a
   * missing value).
   */
  effectiveCessRate?: number | null;
  effectiveCessValuationType?: string | null;
  /** See TallyLedger.hsnSourceOfDetails/gstSourceOfDetails' doc comment —
   *  same fields, same shared reader. Added 2026-11-10. */
  hsnSourceOfDetails?: string | null;
  gstSourceOfDetails?: string | null;
  /** See TallyLedger.hsnClassificationName/reverseChargeApplicable's doc
   *  comment — same fields, same shared reader. Added 2026-11-12. */
  hsnClassificationName?: string | null;
  reverseChargeApplicable?: boolean | null;
  /**
   * This Stock Group's own PARENT's parent — e.g. "3M" for "Buffing
   * Pad(SG)" (whose own `parent` is "Saint Gobin") — matching the second
   * line of Tally's own "Under" display exactly (shown in parens directly
   * beneath the parent name on the Stock Group Alteration screen). Added
   * 2026-11-12; same mechanism as TallyGroup.grandparent (see its doc
   * comment) — computed by MasterExtractionService.getStockGroups from the
   * full Stock Groups fetch's own name->parent map, since a single Stock
   * Group's own TDL response has no way to look up another one's parent.
   */
  grandparent?: string | null;
  /** See BASE_CURRENCY_CODE's doc comment in response.parser.ts. Added
   *  2026-11-13 across every master type per explicit request — no
   *  reliable native per-record or company-level currency-code source
   *  exists in this Tally installation. */
  currencyCode?: string;
}

/** masterId added 2026-11-05 — see TallyCostCentre's doc comment for the
 *  audit this was part of. VERIFIED live (e.g. 551 for "15gm"). */
export interface TallyStockCategory {
  name: string;
  parent: string | null;
  alterId: number | null;
  masterId: number | null;
}

/** VERIFIED live: 7 real units on this company (Nos, Kg, Years, TB, ...).
 *  masterId added 2026-11-05 — see TallyCostCentre's doc comment. */
export interface TallyUnit {
  name: string;
  /** Tally's own display/report name — can differ from `name` (its internal
   *  symbol), e.g. NAME "TB" / ORIGINALNAME "TBRaw" confirmed live. */
  originalName: string | null;
  isSimpleUnit: boolean | null;
  decimalPlaces: number | null;
  alterId: number | null;
  masterId: number | null;
}

/** VERIFIED live: 3 real currencies configured on this company (INR, USD,
 *  UAE Dirham) — this company genuinely transacts in more than one currency,
 *  confirmed independently by TallyVoucher.currencyCode's own USD findings.
 *  masterId added 2026-11-05 — see TallyCostCentre's doc comment. */
export interface TallyCurrency {
  name: string;
  originalName: string | null;
  /** The real currency code/name Zoho's own tool reads this from — e.g. "USD",
   *  "INR" — despite the field name, this is NOT a stock-item-style symbol. */
  expandedSymbol: string | null;
  decimalPlaces: number | null;
  alterId: number | null;
  masterId: number | null;
}

/**
 * masterId/address added 2026-11-05 — see TallyCostCentre's doc comment for
 * the audit this was part of. VERIFIED live against a real company with TWO
 * real Godowns (not just the single default this project's earlier,
 * narrower finding — "matches this project's existing finding that Godowns
 * are unused" — assumed): "Main Location" (the Tally-created default, no
 * address) and "X Godown", which DOES carry a real, populated address
 * ("Plot NO. 50, SEC.34", "GURGAON HARYANA") that this project was
 * previously dropping entirely. Reuses TallyResponseParser.readAddressList
 * unmodified — same ADDRESS.LIST shape already proven for TallyLedger.
 */
export interface TallyGodown {
  name: string;
  parent: string | null;
  alterId: number | null;
  masterId: number | null;
  /** Multi-line address, joined with '\n' — see this interface's doc
   *  comment for a real non-null example. Null for a Godown with no address
   *  set (e.g. the default "Main Location"). */
  address: string | null;
}

/** VERIFIED live: 1 real Cost Category ("Primary Cost Category", the
 *  Tally-created default) — this company's Cost Centres (already extracted
 *  via TallyCostCentre) all roll up to this one category. masterId added
 *  2026-11-05 — see TallyCostCentre's doc comment. */
export interface TallyCostCategory {
  name: string;
  alterId: number | null;
  masterId: number | null;
}

/**
 * VERIFIED live: 37 real Voucher Types configured on this company — a mix of
 * standard Tally types and several company-created custom ones (e.g. "TAX
 * INVOICE", "PERFORMA INVOICE", "Credit Note-1", "Invoice Before Booked").
 * This is the MASTER list (what's configured) — distinct from what actually
 * appears in TallyVoucher.voucherType across real vouchers (what's actually
 * used).
 *
 * masterId/numberingMethod/isDeemedPositive added 2026-11-05, VERIFIED live
 * — see TallyCostCentre's doc comment for the audit this was part of.
 */
export interface TallyVoucherType {
  name: string;
  parent: string | null;
  alterId: number | null;
  masterId: number | null;
  /** How Tally auto-numbers vouchers of this type — real observed values:
   *  "None" (manual numbering), "Automatic". */
  numberingMethod: string | null;
  /** Tally's own sign convention for this voucher type — whether a ledger
   *  entry's amount sign is treated as "deemed positive" by default. Kept
   *  as Tally's own raw boolean, not reinterpreted into a Dr/Cr label this
   *  project doesn't have independent confirmation of the correct mapping
   *  for. */
  isDeemedPositive: boolean | null;
}

export interface TallyLedgerEntry {
  ledgerName: string;
  /**
   * Tally's raw amount. Its sign already encodes Dr/Cr, but the convention is
   * only reliable when read together with `isDeemedPositive`. Already
   * currency-converted to INR when the underlying entry was foreign — see
   * parseTallyForeignAmount's doc comment.
   */
  amount: number | null;
  isDeemedPositive: boolean | null;
  /** true = Debit, false = Credit, null = could not determine. */
  isDebit: boolean | null;
  /**
   * BILLALLOCATIONS.LIST -> BILLCREDITPERIOD (days), added 2026-09-05 — powers
   * Invoice.xlsx/Bill.xlsx's "Due Date" (voucher date + this many days). Real
   * Tally field, VERIFIED live to exist (82 real bill allocations read
   * against COREDGE.IO INDIA PRIVATE LIMITED), but empty for every one of
   * them — this company's "On Account" billing doesn't set an explicit
   * credit period, so Due Date stays blank for its data even though the
   * field/parsing is correct for a company that does set one.
   */
  billCreditPeriodDays: number | null;
  /**
   * BILLALLOCATIONS.LIST's own NAME/AMOUNT per allocation — every entry
   * kept, unlike billCreditPeriodDays above (a payment/credit can apply
   * against more than one bill). Best-effort, not yet live-verified against
   * a genuinely non-empty case for the same reason billCreditPeriodDays
   * isn't (see its doc comment). Optional, same reasoning as
   * TallyLedger.ifscCode above.
   */
  billAllocations?: { name: string | null; amount: number | null }[];
  /**
   * GSTOVRDNCLASSIFICATION/GSTOVRDNINELIGIBLEITC on ALLLEDGERENTRIES.LIST —
   * added 2026-11-12. Confirmed REAL via Tally's own official TDL developer
   * reference (help.tallysolutions.com/article/DeveloperReference/
   * tdlreference/gst_schema.htm — "Voucher Ledger Entry" schema additions),
   * then live-verified against a real posted Invoice (AJP/26-27/167,
   * AlterID 776587): both resolve (empty on that voucher's ledger entries —
   * a sales invoice has nothing to override). This is the TRANSACTION-level
   * home for "Eligible for Input Tax Credit"/classification-override data —
   * see TallyStockGroup.effectiveGstRateDetails' doc comment for why no
   * equivalent exists on a Stock Group MASTER: Tally's real schema stores
   * ITC eligibility/classification per transaction line, not per master,
   * confirmed by this same official doc also placing
   * GSTOvrdnIsRevChargeAppl on the VOUCHER object (see
   * TallyVoucher.isReverseChargeApplicable) rather than any master.
   */
  gstOverrideClassification?: string | null;
  gstIneligibleItc?: boolean | null;
}

export interface TallyStockItem {
  name: string;
  parent: string | null;
  description: string | null;
  baseUnit: string | null;
  /** Quantity, not currency — Tally reports this as "<qty> <unit>" (e.g. "100 Nos"). */
  openingBalance: number | null;
  openingValue: number | null;
  /** Quantity, not currency — see openingBalance. */
  closingBalance: number | null;
  closingValue: number | null;
  alterId: number | null;
  /** Alternate/short name, maps to Zoho Item.xlsx's "Alias Name" column. */
  alias: string | null;
  /**
   * HSN/GST fields powering Item.xlsx's tax columns. TDL field names (see
   * EnvelopeBuilder.buildStockItemsRequest) are VERIFIED live (2026-09-04,
   * COREDGE.IO INDIA PRIVATE LIMITED), not guessed — the original
   * best-effort flat HSNCODE/GSTRATE fields were WRONG (confirmed: they
   * returned nothing for every item in a live company, including items with
   * a real HSN/GST classification visible in Tally's own UI); both actually
   * live in repeating, date-effective lists (HSNDETAILS.LIST/
   * GSTDETAILS.LIST) — see TallyResponseParser.mapStockItems's
   * readLatestHsn/readLatestGstRate. `gstRate` is a single combined
   * percentage (e.g. 18); GST law guarantees the inter-state (IGST) rate
   * equals the intra-state (CGST+SGST) rate for the same HSN, so one field
   * covers both — confirmed both against the real Item.xlsx template's own
   * sample data (which pairs e.g. "GST18"/18/Group with "IGST18"/18/Group
   * for the same row) AND live (a real item carried CGST 9 + SGST/UTGST 9
   * alongside IGST 18).
   */
  hsnCode: string | null;
  /** The HSN entry's own description, from the same HSNDETAILS.LIST entry
   *  as hsnCode — added 2026-11-04 alongside TallyLedger.hsnDescription
   *  (same reader). Optional (unlike this interface's other HSN/GST fields,
   *  added fresh) so existing TallyStockItem object literals/fixtures don't
   *  all need updating to keep compiling. */
  hsnDescription?: string | null;
  gstRate: number | null;
  /**
   * Tally's own GSTDETAILS.LIST → TAXABILITY value ("Taxable"/"Exempt"/"Nil
   * Rated" — read from the same latest entry as gstRate/hsnCode). Added
   * 2026-09-05, VERIFIED live: of 35 real stock items, 8 were "Taxable" (a
   * gstRate too) and 10 were explicitly "Exempt" (correctly no rate) — the
   * remaining 17 have no GSTDETAILS.LIST at all (never GST-classified,
   * consistent with this company using Stock Items for internal cost
   * tracking on subscriptions/licenses, not physical GST-rated goods).
   * Powers Item.xlsx's Taxable/Taxability Type columns.
   */
  gstTaxability: string | null;
  /**
   * GSTDETAILS.LIST → GSTINELIGIBLEITC ("input tax credit ineligible" flag,
   * Yes/No) — added 2026-09-05 alongside gstTaxability, same source entry.
   * Powers Bill.xlsx's "ITC Eligibility" column (inverted: Tally flags
   * ITC-INeligible, Zoho asks for ITC-Eligible).
   */
  itcIneligible: boolean | null;
  /**
   * Flat GSTTYPEOFSUPPLY field — added 2026-09-10, cross-referenced against
   * Zoho's own official Tally migration tool (maps to Item.xlsx's "Product
   * Type"), then VERIFIED live: of 35 real stock items, 28 are "Services"
   * and only 6 are "Goods" (1 blank). This project previously hardcoded
   * every item's Item Type to 'goods' everywhere it's written (Item.xlsx
   * and every Invoice/Bill/Credit Note line item), which was wrong for the
   * majority of this company's real items.
   */
  itemType: 'goods' | 'service' | null;
  /**
   * GSTTYPEOFSUPPLY's own raw text ("Services"/"Goods"/blank), alongside
   * itemType's normalized enum above — see TallyLedger.typeOfSupply's doc
   * comment (same field, same reader, added there first). Added 2026-11-14
   * — Stock Item had the normalized itemType but never this raw text,
   * unlike Ledger/Group/StockGroup, which all have both.
   */
  typeOfSupply?: string | null;
  /**
   * Flat COSTINGMETHOD field — added 2026-09-12, cross-referenced against
   * Zoho's own official Tally migration tool (maps to Item.xlsx's
   * "Inventory Valuation Method"), then VERIFIED live: populated for all 35
   * real items ("Avg. Cost"). Passed through as Tally's own text, not
   * mapped to a guessed Zoho enum.
   */
  inventoryValuationMethod: string | null;
  /**
   * SALESLIST.LIST/PURCHASELIST.LIST -> first entry's LEDGERNAME — the
   * item's own default Sales/Purchase account allocation. Added 2026-09-12,
   * cross-referenced against Zoho's own official Tally migration tool (maps
   * to Item.xlsx's "Account"/"Purchase Account" — corrects an earlier mix-up
   * that attributed those blank columns to the unconfigured Price List
   * fields, STANDARDPRICELIST.LIST/STANDARDCOSTLIST.LIST, a different Tally
   * concept). VERIFIED live that these lists are real and correctly fetched
   * (no error) but empty for all 35 real items — this company has no
   * default Sales/Purchase ledger configured on any Stock Item. The
   * LEDGERNAME child-field read here follows the same convention already
   * independently verified for ACCOUNTINGALLOCATIONS.LIST elsewhere in this
   * project, not a confirmed example of this specific list populated.
   */
  salesAccount: string | null;
  purchaseAccount: string | null;
  /** Per-duty-head breakdown behind `gstRate` above — see
   *  TallyGstRateDetail's doc comment. Added 2026-11-04 alongside the same
   *  field on TallyGroup/TallyStockGroup (shared reader, same shape);
   *  optional (unlike those two, added fresh) so existing TallyStockItem
   *  object literals/fixtures don't all need updating to keep compiling. */
  gstRateDetails?: TallyGstRateDetail[];
  /**
   * Tally's own RESOLVED/cascaded GST classification — see
   * TallyStockGroup.effectiveGstTaxability's doc comment for the full
   * inheritance story (same "GST Rate Setup" report, same mechanism; a
   * Stock Item inherits from its Stock Group exactly the way a Stock Group
   * inherits from Company). Added 2026-11-07 alongside that field; optional
   * here for the same reason as gstRateDetails above (existing TallyStockItem
   * fixtures don't all need updating). getStockItems populates this —
   * calling TallyResponseParser.mapStockItems directly leaves it undefined.
   */
  effectiveGstTaxability?: string | null;
  effectiveGstRate?: number | null;
  effectiveHsnCode?: string | null;
  /** See TallyLedger.hsnSourceOfDetails/gstSourceOfDetails' doc comment —
   *  same fields, same shared reader. Added 2026-11-10. */
  hsnSourceOfDetails?: string | null;
  gstSourceOfDetails?: string | null;
  /** See TallyLedger.hsnClassificationName/reverseChargeApplicable's doc
   *  comment — same fields, same shared reader. Added 2026-11-12. */
  hsnClassificationName?: string | null;
  reverseChargeApplicable?: boolean | null;
  /**
   * MasterID — added 2026-11-13 after a systematic audit found this was the
   * ONE master type in this project with no MasterID at all (every other
   * one — Ledger/Group/StockGroup/CostCentre/Unit/Currency/Godown/
   * CostCategory/VoucherType — already had it). VERIFIED live: 6480 for
   * "130ML HANDSOME PAPER CUP". Like those others, this does NOT appear
   * under a NATIVEMETHOD=* wildcard dump and must be requested explicitly
   * by name — see EnvelopeBuilder.buildStockItemsRequest's doc comment.
   */
  masterId?: number | null;
  /**
   * The Stock Item's own Category assignment (e.g. "Not Applicable" when
   * unset) — Tally's Stock Item Alteration screen's "Category" field,
   * mirroring TallyCostCentre.category. Added 2026-11-13, VERIFIED live
   * against MasterID 6480 (CATEGORY — confirmed real, resolves even though
   * not populated for that specific item).
   */
  category?: string | null;
  /**
   * ISBATCHWISEON — "Maintain in batches", a real PER-ITEM Yes/No toggle.
   * Added 2026-11-13. NOT the same as Tally's F12 "Maintain Stock Items in
   * Batches" company-wide Configuration toggle (which only controls whether
   * this per-item field is even shown/editable in Tally's own UI for ANY
   * item) — that's a separate, company-level concern this project doesn't
   * expose per Stock Item row; see MasterExtractionService's doc comment
   * for the full distinction.
   */
  maintainInBatches?: boolean | null;
  /**
   * ISCOSTTRACKINGON — "Enable cost tracking", a real PER-ITEM Yes/No
   * toggle. Added 2026-11-13. Same company-wide-toggle-vs-per-item
   * distinction as maintainInBatches above (F12's "Is Cost Tracking
   * applicable for Stock Items" is the company-wide gate, this is the
   * item's own setting).
   */
  costTrackingEnabled?: boolean | null;
  /**
   * Count of this Stock Item's own BOM entries (ComponentList.List, Tally's
   * "Alter components (BOM)" feature) — a count, not the raw nested list,
   * to avoid the same JSON-blob-in-one-Excel-cell problem documented on
   * TallyStockGroup.effectiveCgstRate. 0 (not null) when the item has no
   * BOM configured — this is real, confirmed-fetchable data, just empty for
   * the one item tested live (MasterID 6480). Added 2026-11-13.
   */
  bomComponentCount?: number | null;
  /**
   * Whether this Stock Item has its own configured Standard Cost rates
   * (StandardCostList.List — Tally's "Provide Standard Buying... Rates" for
   * THIS item specifically, a different, per-item concept from the F12
   * company-wide toggle of a similar name). Presence only, not the raw
   * rate history (same JSON-blob reasoning as bomComponentCount). Added
   * 2026-11-13, confirmed real but empty for the one item tested live.
   */
  hasStandardCostRates?: boolean | null;
  /** StandardPriceList.List — "...and Selling Rates", the Standard Price
   *  counterpart to hasStandardCostRates above. Same scope/caveats. */
  hasStandardSellingRates?: boolean | null;
  /**
   * OPENINGRATE — this item's opening rate per unit (e.g. "0.26/nos"),
   * DISTINCT from openingBalance (quantity) and openingValue (total
   * amount) above; parseTallyAmount already strips the trailing "/nos"
   * unit suffix (it keeps only digit/sign/decimal-point characters), same
   * as every other quantity/rate field in this project. Added 2026-11-13,
   * VERIFIED live (MasterID 6480: 0.26).
   */
  openingRate?: number | null;
  /**
   * This Stock Item's OWN CGST/SGST/UTGST/IGST rate, flattened out of
   * gstRateDetails into readable columns — same "don't put a JSON blob in
   * one Excel cell" fix as TallyStockGroup.effectiveCgstRate's doc comment,
   * and the same own-value-only scope as this interface's existing
   * gstRate/gstTaxability (NOT cascaded from a parent Stock Group — that's
   * effectiveGstRate above). getStockItems additionally backfills these
   * from the resolved effectiveGstRate (CGST=SGST=half, IGST=full) when the
   * item has no gstRateDetails of its own to inherit from, using the same
   * CGST+SGST=IGST legal-equivalence this interface's gstRate doc comment
   * already relies on. Added 2026-11-13.
   */
  effectiveCgstRate?: number | null;
  effectiveSgstRate?: number | null;
  effectiveIgstRate?: number | null;
  /** See BASE_CURRENCY_CODE's doc comment in response.parser.ts. Added
   *  2026-11-13 across every master type (Ledger/Group/StockGroup/
   *  StockItem) per explicit request — no reliable native per-record or
   *  company-level currency-code source exists in this Tally installation
   *  (see that constant's doc comment for the full investigation). */
  currencyCode?: string;
}

export interface TallyInventoryEntry {
  stockItemName: string;
  quantity: number | null;
  rate: number | null;
  /** Already currency-converted to INR when the underlying line was foreign
   *  — see parseTallyForeignAmount's doc comment. */
  amount: number | null;
  /**
   * Flat DISCOUNT field on ALLINVENTORYENTRIES.LIST — added 2026-09-05,
   * VERIFIED live: already arrives as part of the same list this project has
   * fetched all along (no new FETCH/NATIVEMETHOD needed), just never parsed.
   * Powers Invoice.xlsx/Credit Note.xlsx's "Discount"/"Entity Discount
   * Amount" and Bill.xlsx's discount-adjacent columns. A percentage, per
   * Tally's own convention for this field (0 when no discount applies).
   */
  discountPercent: number | null;
  /**
   * ACCOUNTINGALLOCATIONS.LIST -> LEDGERNAME (first/primary entry) — added
   * 2026-09-05, VERIFIED live: the actual Sales/Purchase/expense ledger this
   * inventory line posted against (e.g. "Subscription Fee of Testing
   * Tools"), nested one level inside the already-fetched inventory entry.
   * Powers Invoice.xlsx/Bill.xlsx/Credit Note.xlsx's "Account" column, which
   * previously had no Tally source at all.
   */
  accountLedgerName: string | null;
  /** See TallyLedgerEntry.gstOverrideClassification/gstIneligibleItc's doc
   *  comment — same fields, same source, here on ALLINVENTORYENTRIES.LIST
   *  instead of ALLLEDGERENTRIES.LIST (confirmed live on the same real
   *  Invoice AJP/26-27/167's "Buffing Pad - Red Buffer Pads 17\", Code-
   *  5100" line — resolves, empty on that sales-side line). */
  gstOverrideClassification?: string | null;
  gstIneligibleItc?: boolean | null;
}

export interface TallyVoucher {
  date: string | null;
  voucherType: string | null;
  voucherNumber: string | null;
  partyLedgerName: string | null;
  narration: string | null;
  reference: string | null;
  alterId: number | null;
  ledgerEntries: TallyLedgerEntry[];
  inventoryEntries: TallyInventoryEntry[];
  /**
   * Power Invoice.xlsx/Bill.xlsx/Credit Note.xlsx's GST columns. Both are
   * flat scalar fields on the voucher (unlike the per-line GST detail this
   * project deliberately avoids parsing — see invoice.mapper.ts's doc
   * comment), so higher confidence than TallyLedger/TallyStockItem's
   * enrichment fields, but still unverified against a live Tally instance —
   * see EnvelopeBuilder.buildVouchersRequest's doc comment.
   */
  partyGstin: string | null;
  placeOfSupply: string | null;
  /**
   * Flat GSTREGISTRATIONTYPE field — added 2026-09-10, cross-referenced
   * against Zoho's own official Tally migration tool (maps to Invoice/
   * Bill/Credit Note's "GST Treatment"), then VERIFIED live against 602
   * real sampled vouchers: "Regular" (334)/"Unregistered/Consumer" (113)/
   * blank (123)/"Unknown" (31). This project previously inferred GST
   * Treatment from partyGstin presence alone (see resolveGstTreatment in
   * ledger-contact.shared.ts), which silently mapped every "Unregistered/
   * Consumer" voucher to Zoho's "consumer" instead of "business_none".
   */
  partyGstRegistrationType: string | null;
  /**
   * Flat GSTREGISTRATION field (the GST registration/branch a voucher was
   * recorded against) — added 2026-09-10, cross-referenced against Zoho's
   * own official Tally migration tool (maps to "Branch"/"Branch Name"),
   * then VERIFIED live: populated on 601 of 602 sampled vouchers, always
   * "Uttar Pradesh Registration" for this company (its one GST
   * registration). Replaces the previously-tried DispatchFromName, which
   * this project's own docs already flag as always returning just the
   * company's legal name rather than a real branch.
   */
  gstRegistration: string | null;
  /**
   * Detected from the party ledger entry's own AMOUNT text — added
   * 2026-09-05 alongside parseTallyForeignAmount. Null (meaning "assume
   * INR") whenever that entry's amount carries no recognized foreign
   * currency symbol; VERIFIED live that ~5% of this company's real vouchers
   * genuinely are foreign-currency (USD). Powers Invoice.xlsx/Bill.xlsx/
   * Credit Note.xlsx's "Currency Code"/"Exchange Rate" columns, which were
   * previously always hardcoded to 'INR'/blank regardless of the voucher's
   * actual currency.
   */
  currencyCode: string | null;
  /** INR per 1 unit of currencyCode — null whenever currencyCode is null. */
  exchangeRate: number | null;
  /**
   * ISREVERSECHARGEAPPLICABLE — a flat field on the Voucher object itself.
   * Added 2026-11-12. Confirmed REAL via Tally's own official TDL developer
   * reference (GSTOvrdnIsRevChargeAppl — the "Voucher Object" schema
   * addition for GST — documents this concept as living on the voucher,
   * not any master), then live-verified under the same ISREVERSECHARGE-
   * APPLICABLE name already proven for master objects (TallyLedger/
   * TallyGroup/TallyStockItem/TallyStockGroup's reverseChargeApplicable):
   * resolves cleanly on a real posted Invoice (AJP/26-27/167, AlterID
   * 776587) as "No". This is the one place "Applicable for Reverse Charge"
   * genuinely lives in Tally's data model for a transaction — see
   * TallyStockGroup.effectiveGstRateDetails' doc comment for why no
   * master-level equivalent was found despite exhaustive live probing.
   */
  isReverseChargeApplicable?: boolean | null;
}

/** Envelope-level metadata Tally returns alongside data (line/error counts). */
export interface TallyResponseMeta {
  isEmpty: boolean;
  /** Raw <LINEERROR>/description text if Tally flagged an error. */
  error?: string;
}
