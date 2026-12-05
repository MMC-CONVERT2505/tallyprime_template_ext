import { Injectable, Logger } from '@nestjs/common';
import { XMLParser } from 'fast-xml-parser';
import { TallyResponseException } from '../exceptions/tally.exceptions';
import {
  TallyCompany,
  TallyCostCategory,
  TallyCostCentre,
  TallyCurrency,
  TallyGodown,
  TallyGroup,
  TallyGstRateDetail,
  TallyInventoryEntry,
  TallyLedger,
  TallyLedgerEntry,
  TallyResponseMeta,
  TallyStockCategory,
  TallyStockGroup,
  TallyStockItem,
  TallyUnit,
  TallyVoucher,
  TallyVoucherType,
} from '../interfaces/tally.interfaces';
import {
  parseTallyAmount,
  parseTallyForeignAmount,
  readInt,
  readText,
  readYesNo,
  sanitizeTallyXml,
  toArray,
  unescapeXml,
} from './xml.utils';

interface ParsedEnvelope {
  envelope: any;
  meta: TallyResponseMeta;
}

/**
 * Fallback currency code stamped onto every Ledger/Group/Stock Group/Stock
 * Item row — see TallyLedger.currencyCode's doc comment for the live
 * investigation (2026-11-13) that ruled out every native source: CURRENCYNAME
 * resolves to the unresolvable "?" sentinel on every tested ledger, the
 * Company master's own wildcard field dump has no BASECURRENCYSYMBOL/
 * SYMBOL-style field, and the CURRENCY collection itself returns 0 records
 * for this company (no foreign-currency masters configured at all). AJP
 * IMPEX PRIVATE LIMITED (From 25 ) is a confirmed Indian company (every real
 * ledger's own GSTIN is India-registered) transacting only in INR — this is
 * a documented business fact standing in for a field Tally genuinely doesn't
 * expose here, not a guessed Zoho-style default. Revisit if a multi-currency
 * company (CURRENCY collection non-empty) is ever connected.
 */
const BASE_CURRENCY_CODE = 'INR';

/**
 * Turns raw Tally XML into clean, typed domain objects. Every method funnels
 * through {@link parse}, which centralises the three things that bite every
 * Tally integration: non-standard `&` escaping, "empty envelope == zero rows
 * (not an error)", and embedded <LINEERROR> payloads returned with HTTP 200.
 */
@Injectable()
export class TallyResponseParser {
  private readonly logger = new Logger(TallyResponseParser.name);

  private readonly parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    // Keep values as strings; we do our own number/sign parsing so we never let
    // the parser silently coerce "-0.00", "007", or a voucher number like
    // "00123" into a lossy JS number.
    parseTagValue: false,
    parseAttributeValue: false,
    trimValues: true,
    // Tally uses tags like ALLLEDGERENTRIES.LIST — the dot is part of the name,
    // not a path separator. fast-xml-parser treats it literally, which is what
    // we want.
    //
    // Added 2026-11-10 — a real bug, found live: `processEntities: true`
    // (the plain boolean) only decodes the 5 predefined XML entities (amp/
    // lt/gt/quot/apos); fast-xml-parser gates NUMERIC character references
    // (`&#13;`, `&#10;`, ...) behind a SEPARATE `htmlEntities` option, which
    // defaults to false. Confirmed live: a real Group's PARENT field
    // ("Miscellaneous Expenses") carries a genuine trailing CRLF that Tally
    // itself emits as `&#13;&#10;` — with htmlEntities left off, that landed
    // in every COA/Groups "Under" column as the literal undecoded text
    // "Miscellaneous Expenses&#13;&#10;" instead of being decoded to real
    // \r\n and then trimmed clean by readText's existing `.trim()` (which IS
    // enough on its own once decoding actually happens — no extra stripping
    // needed here). See xml.utils.ts's TALLY_LEVEL_MARKER doc comment for
    // the one other place this interacts with (Tally's own `&#4;` "Primary"
    // marker, which this change turns from literal text into an actual
    // control character — that regex was updated to match both forms).
    //
    // `processEntities` is now the OBJECT form (not just `true`) to also
    // raise two anti-entity-expansion-DoS limits fast-xml-parser applies
    // regardless of htmlEntities — confirmed live these default limits are
    // FAR too low for this project's real data: a real 8,195-ledger LEDGERS
    // fetch threw "Entity expansion limit exceeded: 1001 > 1000" the moment
    // htmlEntities above started counting every `&#4;`/`&#13;`/`&#10;`
    // across the whole response toward the SAME shared counter the 5
    // standard entities already used — the 1,000-expansion/100,000-char
    // defaults are sane for arbitrary untrusted internet XML (their actual
    // purpose), not for this project's trusted, locally-configured Tally
    // instance, so raised generously rather than disabled outright (still a
    // real, if much higher, ceiling — not Infinity).
    processEntities: { enabled: true, maxTotalExpansions: 1_000_000, maxExpandedLength: 10_000_000 },
    htmlEntities: true,
    ignoreDeclaration: true,
    ignorePiTags: true,
  });

  /**
   * Low-level parse: sanitize -> detect empty -> parse -> detect Tally error.
   * Returns the raw object tree plus metadata. Throws only on genuinely
   * unparseable XML or an explicit Tally error — NOT on an empty result.
   */
  parse(rawXml: string): ParsedEnvelope {
    const xml = sanitizeTallyXml(rawXml ?? '');

    // 1. Empty result. An `<ENVELOPE></ENVELOPE>` (or self-closed) reply means
    //    "zero records in range" and is a perfectly valid, successful response.
    if (this.isEmptyEnvelope(xml)) {
      return { envelope: {}, meta: { isEmpty: true } };
    }

    // 2. Sanity guard: it must actually be a Tally ENVELOPE. Anything else on
    //    port 9001 (an HTML error page from a proxy, a plain-text "Connection
    //    refused", another web server) would otherwise be parsed leniently into
    //    junk and silently return zero records — masking a misconfiguration.
    if (!/<ENVELOPE[\s>]/i.test(xml)) {
      throw new TallyResponseException(
        'unexpected response — not a Tally ENVELOPE (is another server listening on this port?)',
      );
    }

    // 3. Fast-path error detection straight off the raw string, so we still
    //    surface a useful message even if the surrounding XML is malformed.
    const rawError = this.extractLineError(xml);
    if (rawError) {
      throw new TallyResponseException(rawError);
    }

    // 3. Structured parse.
    let tree: any;
    try {
      tree = this.parser.parse(xml);
    } catch (err) {
      const snippet = xml.slice(0, 300);
      this.logger.error(`Failed to parse Tally XML. First 300 chars: ${snippet}`);
      throw new TallyResponseException('response was not valid XML', err);
    }

    const envelope = tree?.ENVELOPE ?? tree ?? {};

    // 4. Error that only surfaces after parsing (nested LINEERROR / DESC).
    const parsedError = this.findParsedError(envelope);
    if (parsedError) {
      throw new TallyResponseException(parsedError);
    }

    const isEmpty = envelope == null || (typeof envelope === 'object' && !envelope.BODY);
    return { envelope, meta: { isEmpty } };
  }

  // ── Domain mappers ────────────────────────────────────────────────────────

  mapCompanies(rawXml: string): TallyCompany[] {
    const { envelope, meta } = this.parse(rawXml);
    if (meta.isEmpty) return [];

    const items = this.collectionItems(envelope, 'COMPANY');
    return items.map((c) => ({
      name: readText(c?.NAME) ?? readText(c?.['@_NAME']) ?? '',
      startingFrom: readText(c?.STARTINGFROM),
      booksFrom: readText(c?.BOOKSFROM),
      guid: readText(c?.GUID),
      // See TallyCompany.stockItemsUseBatches' doc comment.
      stockItemsUseBatches: readYesNo(c?.ISBATCHWISEON),
      stockItemsUseCostTracking: readYesNo(c?.ISCOSTTRACKINGON),
      tcsDetailsEnabled: readYesNo(c?.ISTCSON),
    }));
  }

  mapLedgers(rawXml: string): TallyLedger[] {
    const { envelope, meta } = this.parse(rawXml);
    if (meta.isEmpty) return [];

    const items = this.collectionItems(envelope, 'LEDGER');
    return items.map((l) => {
      const payment = this.readPaymentDetails(l?.['PAYMENTDETAILS.LIST']);
      const gstReg = this.readLatestGstRegDetails(l?.['LEDGSTREGDETAILS.LIST']);
      const gst = this.readLatestGstDetails(l?.['GSTDETAILS.LIST']);
      const mobile = readText(l?.LEDGERMOBILE);
      return {
        name: readText(l?.NAME) ?? readText(l?.['@_NAME']) ?? '',
        parent: readText(l?.PARENT),
        description: readText(l?.DESCRIPTION),
        openingBalance: parseTallyAmount(readText(l?.OPENINGBALANCE)),
        closingBalance: parseTallyAmount(readText(l?.CLOSINGBALANCE)),
        alterId: readInt(l?.ALTERID),
        // Tally always emits this as an XML attribute on <LEDGER>, empty for
        // ordinary ledgers — see TallyLedger.reservedName's doc comment.
        reservedName: readText(l?.['@_RESERVEDNAME']) || null,
        // Field names verified live 2026-08-22 against a real Tally instance
        // — see EnvelopeBuilder.buildLedgersRequest's doc comment for exactly
        // what was wrong (GSTIN, BankDetails) vs. confirmed correct.
        gstin: gstReg.gstin,
        // See TallyLedger.gstRegistrationType/gstPlaceOfSupply's doc comments.
        gstRegistrationType: gstReg.registrationType,
        gstPlaceOfSupply: gstReg.placeOfSupply,
        panNumber: readText(l?.INCOMETAXNUMBER),
        email: readText(l?.EMAIL),
        phone: readText(l?.LEDGERPHONE),
        mobile,
        billingAddress: this.readAddressList(l?.['ADDRESS.LIST']),
        billingState: readText(l?.LEDSTATENAME),
        billingCountry: readText(l?.COUNTRYNAME),
        billingPincode: readText(l?.PINCODE),
        // VERIFIED live 2026-09-05 (452 real Sundry Creditor ledgers) — see
        // EnvelopeBuilder.buildLedgersRequest's doc comment: a vendor's real
        // payment bank details live in PAYMENTDETAILS.LIST, not the legacy
        // flat BANKDETAILS field (dead on this Tally version). Falls back to
        // BANKDETAILS for the account number when the list is empty, in case
        // an older Tally build or a company that never adopted e-payment
        // setup still only has the legacy field.
        // BANKINGCONFIGBANK fallback added 2026-11-13 — see
        // EnvelopeBuilder.buildLedgersRequest's doc comment: the real "Bank
        // Name" field, confirmed live on a ledger whose PAYMENTDETAILS.LIST
        // (payment.bankName's source) was entirely empty.
        bankName: payment.bankName ?? readText(l?.BANKINGCONFIGBANK),
        bankAccountNumber: payment.accountNumber ?? readText(l?.BANKDETAILS),
        // ifscCode/accountHolderName now fall back to a SEPARATE, flat
        // field pair (IFSCODE/BANKACCHOLDERNAME) when PAYMENTDETAILS.LIST
        // has neither — added 2026-11-04, VERIFIED live against a real bank
        // ledger ("AU SF BANK A/C-2502263464485927") whose PAYMENTDETAILS.LIST
        // was entirely empty yet Tally's own "Bank Account Details" screen
        // showed both populated. This is a DIFFERENT mechanism from
        // PAYMENTDETAILS.LIST (a vendor's e-payment favouring info) — it's
        // the ledger's own configured bank-account details (BRANCHNAME/
        // IFSCODE/SWIFTCODE/BANKACCHOLDERNAME/BANKBSRCODE, all flat, same
        // confidence as MasterID). See TallyLedger.branchName's doc comment
        // for the full field list and what's still unconfirmed (Client Code).
        ifscCode: payment.ifscCode ?? readText(l?.IFSCODE),
        accountHolderName: payment.accountHolderName ?? readText(l?.BANKACCHOLDERNAME),
        branchName: readText(l?.BRANCHNAME),
        swiftCode: readText(l?.SWIFTCODE),
        bsrCode: readText(l?.BANKBSRCODE),
        // See TallyLedger.clientCode's doc comment — CLIENTCODE is a real,
        // valid NATIVEMETHOD (confirmed via a wildcard dump), just genuinely
        // empty on every one of this company's 8,195 real ledgers so far.
        clientCode: readText(l?.CLIENTCODE),
        website: readText(l?.WEBSITE),
        creditLimit: parseTallyAmount(readText(l?.CREDITLIMIT)),
        contactPersonName: readText(l?.LEDGERCONTACT),
        // See TallyLedger.mailingName/creditPeriod's doc comments.
        mailingName: readText(l?.MAILINGNAME),
        creditPeriod: readText(l?.BILLCREDITPERIOD),
        // See TallyLedger.masterId/alias/itemType's doc comments.
        masterId: readInt(l?.MASTERID),
        alias: this.readLedgerAlias(l?.['LANGUAGENAME.LIST']),
        itemType: this.readItemType(l?.GSTTYPEOFSUPPLY),
        // See TallyLedger.typeOfSupply's doc comment — Tally's own raw text
        // ("Services"/"Goods"), alongside itemType's normalized enum above.
        typeOfSupply: readText(l?.GSTTYPEOFSUPPLY),
        // See TallyLedger.gstApplicability's doc comment.
        gstApplicability: readText(l?.GSTAPPLICABLE),
        // See TallyLedger.hsnCode's doc comment — a Ledger can carry its own
        // HSN/GST classification exactly like a Stock Item, for companies
        // that post GST-rated income/expense directly through a ledger
        // rather than a Stock Item.
        ...this.readLatestHsn(l?.['HSNDETAILS.LIST']),
        ...gst,
        // See TallyLedger.cgstRate's doc comment — same flattening fix as
        // TallyStockGroup.effectiveCgstRate, applied to this Ledger's own
        // gstRateDetails above.
        cgstRate: gst.gstRateDetails.find((d) => d.dutyHead === 'CGST')?.rate ?? null,
        sgstRate: gst.gstRateDetails.find((d) => d.dutyHead === 'SGST/UTGST')?.rate ?? null,
        igstRate: gst.gstRateDetails.find((d) => d.dutyHead === 'IGST')?.rate ?? null,
        // TDS/TCS/MSME/contact fields below added 2026-11-11 for Customer.xlsx/
        // Vendor.xlsx — see EnvelopeBuilder.buildLedgersRequest's doc comment
        // for the full live-verification evidence behind each one.
        isTdsApplicable: readYesNo(l?.ISTDSAPPLICABLE),
        tdsDeducteeType: readText(l?.TDSDEDUCTEETYPE),
        tdsSpecialRate: parseTallyAmount(readText(l?.TDSDEDUCTEESPECIALRATE)),
        // DEDUCTINSAMEVCHRULES.LIST carries a NATUREOFPAYMENT sub-field per
        // entry — this project only needs "is this rule configured at all"
        // (the UI shows it as a toggle-like "Deduct TDS in Same Voucher"),
        // so presence of any REAL entry is read as true, not the sub-field
        // itself. Uses toObjectEntries, not a bare toArray().length check —
        // a real bug, caught live: an empty `<LIST>   </LIST>` tag (no
        // entries at all) parses to a single whitespace STRING, not an
        // empty array, so toArray(...).length > 0 was true for every one of
        // 8,195 real ledgers, including ones with no TDS configured at all.
        deductTdsInSameVoucher: this.toObjectEntries(l?.['DEDUCTINSAMEVCHRULES.LIST']).length > 0,
        isTcsApplicable: readYesNo(l?.ISTCSAPPLICABLE),
        applyCostCentres: readYesNo(l?.ISCOSTCENTRESON),
        fax: readText(l?.LEDGERFAX),
        emailCc: readText(l?.EMAILCC),
        notes: readText(l?.NARRATION),
        transactionType: payment.transactionType,
        ...this.readMsmeRegistrationDetails(l?.['MSMEREGISTRATIONDETAILS.LIST']),
        defaultWhatsAppContactLabel: this.readDefaultWhatsAppLabel(l?.['CONTACTDETAILS.LIST']),
        // See TallyLedger.defaultWhatsAppNumber's doc comment.
        defaultWhatsAppNumber: this.readDefaultWhatsAppNumber(l?.['CONTACTDETAILS.LIST'], mobile),
        additionalAddresses: this.readAdditionalAddresses(l?.['LEDMULTIADDRESSLIST.LIST']),
        // See BASE_CURRENCY_CODE's doc comment above this class.
        currencyCode: BASE_CURRENCY_CODE,
      };
    });
  }

  /**
   * MSMEREGISTRATIONDETAILS.LIST — confirmed real and populated (MasterID
   * 39271): ENTERPRISETYPE "Micro"/UDYAMREGNUMBER "UDYAM-HR-05-0023635"/
   * MSMEACTIVITYTYPE "Manufacturing", a date-effective list the same shape
   * as HSNDETAILS.LIST/GSTDETAILS.LIST (an MSME registration can be
   * renewed/reclassified over time) — the latest entry that actually has an
   * enterprise type wins, same "don't just take the last entry outright"
   * reasoning as readLatestGstRegDetails.
   */
  private readMsmeRegistrationDetails(msmeDetailsList: unknown): {
    msmeEnterpriseType: string | null;
    msmeUdyamRegistrationNumber: string | null;
    msmeActivityType: string | null;
  } {
    const entries = toArray<any>(msmeDetailsList);
    for (let i = entries.length - 1; i >= 0; i--) {
      const enterpriseType = readText(entries[i]?.ENTERPRISETYPE);
      if (enterpriseType) {
        return {
          msmeEnterpriseType: enterpriseType,
          msmeUdyamRegistrationNumber: readText(entries[i]?.UDYAMREGNUMBER),
          msmeActivityType: readText(entries[i]?.MSMEACTIVITYTYPE),
        };
      }
    }
    return { msmeEnterpriseType: null, msmeUdyamRegistrationNumber: null, msmeActivityType: null };
  }

  /**
   * CONTACTDETAILS.LIST — confirmed real, populated on 5,593/8,195 real
   * ledgers. Tally's UI shows this under "Contact Details"; each entry's
   * NAME is usually a LABEL referencing one of this ledger's OTHER contact
   * fields (e.g. "Primary Mobile No.", matching LEDGERMOBILE), but can also
   * be a real person's name ("Saurabhh Sharma") or a bare number typed
   * directly as the name ("9958505143") — ISDEFAULTWHATSAPPNUM marks which
   * one entry Tally treats as the default WhatsApp contact, exactly what
   * the Ledger Alteration screen's "Default WhatsApp No.: <label>" row
   * displays. Returns that label as-is — display metadata only, see
   * readDefaultWhatsAppNumber for the resolved number.
   */
  private readDefaultWhatsAppLabel(contactDetailsList: unknown): string | null {
    const entries = toArray<any>(contactDetailsList);
    const whatsAppEntry = entries.find((e) => readYesNo(e?.ISDEFAULTWHATSAPPNUM));
    return whatsAppEntry ? readText(whatsAppEntry?.NAME) : null;
  }

  /**
   * See TallyLedger.defaultWhatsAppNumber's doc comment for the full
   * correction this represents. Prefers the CONTACTDETAILS entry's own
   * PHONENUMBER (prefixed with COUNTRYISDCODE when present) — VERIFIED
   * live populated on 715/8,195 real ledgers, including the exact "Primary
   * Mobile No." label case Tally's own UI resolves and displays inline.
   * Falls back to the bare label text when it already IS the number (a
   * real data-entry pattern: a user typing the number straight into the
   * contact's NAME field instead of PHONENUMBER, confirmed live on several
   * real ledgers, e.g. "9958505143") — detected as "mostly digits/+/-/,
   * /spaces", not a strict phone-format regex, since this project doesn't
   * validate phone numbers anywhere else either.
   *
   * `ledgerMobile` param added 2026-11-18 — folds the SAME ledger.mobile
   * fallback resolveDefaultWhatsAppNumber (ledger-contact.shared.ts) used
   * to apply ONLY inside the Zoho Customer/Vendor mappers directly into
   * this raw field, so Tally Direct's own raw Customer/Vendor export shows
   * the resolved number too, not just the Zoho-mapped one. Covers both: an
   * explicit "Primary Mobile No." entry, and a ledger whose
   * CONTACTDETAILS.LIST is entirely empty (VERIFIED live on "3MELECTRO &
   * COMM I (BANGLORE)", MasterID 2569 — genuinely no entries at all, yet
   * Tally's own Ledger Alteration screen still shows "Default WhatsApp
   * No.: Primary Mobile No. (+91-9886662075)", its own implicit default
   * with no record written).
   */
  private readDefaultWhatsAppNumber(
    contactDetailsList: unknown,
    ledgerMobile: string | null,
  ): string | null {
    const entries = toArray<any>(contactDetailsList);
    const whatsAppEntry = entries.find((e) => readYesNo(e?.ISDEFAULTWHATSAPPNUM));

    if (!whatsAppEntry) return ledgerMobile;

    const ownNumber = readText(whatsAppEntry?.PHONENUMBER);
    if (ownNumber) {
      const isdCode = readText(whatsAppEntry?.COUNTRYISDCODE);
      return isdCode ? `${isdCode}-${ownNumber}` : ownNumber;
    }

    const label = readText(whatsAppEntry?.NAME);
    if (label && /^[\d\s+\-,()]+$/.test(label)) {
      return label;
    }
    if (label === 'Primary Mobile No.' && ledgerMobile) {
      return ledgerMobile;
    }
    return null;
  }

  /**
   * LEDMULTIADDRESSLIST.LIST — confirmed real, populated on 62/8,195 real
   * ledgers (Tally's "Set/alter multiple mailing details" feature, e.g. a
   * genuine "BRANCH OFFICE:-" entry with its own address lines). Each
   * entry's own nested ADDRESS.LIST is read via the same readAddressList
   * already proven for the ledger's primary address. Uses toObjectEntries,
   * not a bare toArray() map — same empty-`<LIST>` bug as
   * deductTdsInSameVoucher's doc comment: without it, every ledger with no
   * additional addresses at all got a single bogus
   * `{addressName: null, address: null}` entry instead of `[]`.
   *
   * Expanded 2026-11-18 — see TallyLedger.additionalAddresses' doc comment
   * for the full field list and live population counts (84 real GSTINs,
   * etc.). `phone`/`mobile` are read bare, WITHOUT the COUNTRYISDCODE
   * prefix readDefaultWhatsAppNumber adds for CONTACTDETAILS.LIST's own
   * number — Tally's "Mailing Details" screen shows this address's
   * COUNTRYISDCODE as its own separate field (a country/dial code for the
   * WHOLE address, not specifically either number), not a per-number
   * prefix, so prepending it to one arbitrarily would misrepresent the
   * other.
   */
  private readAdditionalAddresses(
    multiAddressList: unknown,
  ): NonNullable<TallyLedger['additionalAddresses']> {
    return this.toObjectEntries(multiAddressList).map((entry) => ({
      addressName: readText(entry?.ADDRESSNAME),
      address: this.readAddressList(entry?.['ADDRESS.LIST']),
      state: readText(entry?.STATE),
      country: readText(entry?.COUNTRYNAME),
      pincode: readText(entry?.PINCODE),
      city: readText(entry?.CITY),
      contactPerson: readText(entry?.CONTACTPERSON),
      phone: readText(entry?.PHONENUMBER),
      mobile: readText(entry?.MOBILENUMBER),
      fax: readText(entry?.FAXNUMBER),
      email: readText(entry?.EMAIL),
      panNumber: readText(entry?.INCOMETAXNUMBER),
      tinNumber: readText(entry?.VATTINNUMBER),
      cstNumber: readText(entry?.INTERSTATESTNUMBER),
      gstin: readText(entry?.PARTYGSTIN),
      gstRegistrationType: readText(entry?.GSTREGISTRATIONTYPE),
    }));
  }

  /**
   * toArray's safe counterpart for a REPEATING `.LIST` container
   * specifically: fast-xml-parser parses a genuinely empty
   * `<FOO.LIST>   </FOO.LIST>` tag (whitespace, no child entries) into a
   * single whitespace STRING, not an empty array/object — toArray alone
   * wraps that string into a 1-element array, silently miscounting "zero
   * entries" as "one real entry" for any caller that only checks `.length`
   * or maps every element without first confirming it's an object. Found
   * live 2026-11-11: this exact pattern made deductTdsInSameVoucher true
   * and additionalAddresses non-empty for every single one of 8,195 real
   * ledgers, including ones with neither configured at all. Every OTHER
   * repeating-list reader in this file (readLatestHsn/readLatestGstDetails/
   * readPaymentDetails/...) happens to avoid this already — each one reads
   * a specific field off every entry and treats "that field was absent"
   * as "skip this entry", which a whitespace string naturally satisfies —
   * but a reader that only needs "are there any entries at all" (or that
   * maps every entry unconditionally) needs this explicit filter instead.
   */
  private toObjectEntries(list: unknown): any[] {
    return toArray<any>(list).filter((entry) => typeof entry === 'object' && entry !== null);
  }

  /**
   * PAYMENTDETAILS.LIST is a REPEATING list — a vendor can have more than
   * one bank account on file. Each entry carries BANKNAME/ACCOUNTNUMBER/
   * IFSCODE/PAYMENTFAVOURING/TRANSACTIONNAME; TRANSACTIONNAME "Primary"
   * marks the one Tally itself treats as the default for that ledger
   * (confirmed against real data), so that entry wins when present —
   * falling back to the first entry otherwise, never fabricating a
   * preference among equals.
   *
   * ifscCode/accountHolderName read IFSCODE/PAYMENTFAVOURING from the same
   * primary entry — see TallyLedger.ifscCode's doc comment for the live
   * verification. No SWIFT-code equivalent is read here because none
   * exists on this entry at all (confirmed by dumping its full real
   * structure live), not because it was skipped.
   *
   * transactionType (DEFAULTTRANSACTIONTYPE) added 2026-11-11 — confirmed
   * real on the same primary entry, e.g. "Inter Bank Transfer" (MasterID
   * 2566). Distinct from TRANSACTIONNAME above (which is a per-entry label
   * like "Primary" used only to pick the right entry, not display data).
   */
  private readPaymentDetails(paymentDetailsList: unknown): {
    bankName: string | null;
    accountNumber: string | null;
    ifscCode: string | null;
    accountHolderName: string | null;
    transactionType: string | null;
  } {
    const entries = toArray<any>(paymentDetailsList);
    if (entries.length === 0) {
      return {
        bankName: null,
        accountNumber: null,
        ifscCode: null,
        accountHolderName: null,
        transactionType: null,
      };
    }
    const primary =
      entries.find((e) => (readText(e?.TRANSACTIONNAME) ?? '').toLowerCase() === 'primary') ??
      entries[0];
    return {
      bankName: readText(primary?.BANKNAME),
      accountNumber: readText(primary?.ACCOUNTNUMBER),
      ifscCode: readText(primary?.IFSCODE),
      accountHolderName: readText(primary?.PAYMENTFAVOURING),
      transactionType: readText(primary?.DEFAULTTRANSACTIONTYPE),
    };
  }

  /**
   * A Ledger's "(alias)" field is NOT a flat ALIAS NATIVEMETHOD the way
   * TallyStockItem's is — confirmed live 2026-11-04: requesting ALIAS on a
   * Ledger Collection returns nothing at all, even for a ledger with a
   * real, populated alias visible in Tally's UI. It's instead stored as a
   * SECOND entry in the SAME LANGUAGENAME.LIST -> NAME.LIST Tally already
   * always includes alongside every Ledger's primary Name (present in every
   * live response seen, with or without requesting it explicitly) — a
   * ledger's own canonical Name is always the first NAME.LIST entry; a
   * second entry, when present, is the alias. VERIFIED live: real ledger
   * "AU SF BANK A/C-2502263464485927" carries exactly two NAME.LIST
   * entries, the second being "5927", matching Tally's own UI "(alias):
   * 5927" exactly; an ordinary ledger with no alias set (e.g. "20101 10 AMP
   * 1 WAY SWITCH -FIANA") carries exactly one.
   */
  private readLedgerAlias(languageNameList: unknown): string | null {
    const languages = toArray<any>(languageNameList);
    if (languages.length === 0) return null;
    const names = toArray<unknown>(languages[0]?.['NAME.LIST']?.NAME)
      .map((n) => readText(n))
      .filter((n): n is string => n !== null);
    return names.length > 1 ? names[1] : null;
  }

  /** ADDRESS.LIST is a single wrapper tag whose ADDRESS child repeats one
   *  entry per line — confirmed against fast-xml-parser's actual output
   *  (`{ "ADDRESS.LIST": { "ADDRESS": ["line1", "line2"] } }`). Joined with
   *  a newline into the single billingAddress field callers actually want. */
  /**
   * `childKey` added 2026-11-16 — TallyVoucher.buyerAddress/dispatchFromAddress
   * reuse this same multi-line-join logic, but their own repeating child
   * element is named after the LIST itself (BASICBUYERADDRESS.LIST ->
   * <BASICBUYERADDRESS>, DISPATCHFROMADDRESS.LIST -> <DISPATCHFROMADDRESS>),
   * not the generic <ADDRESS> every ledger/group ADDRESS.LIST uses —
   * VERIFIED live against real Invoice AJP/26-27/6. Defaults to 'ADDRESS'
   * so every existing caller is unaffected.
   */
  private readAddressList(addressList: unknown, childKey = 'ADDRESS'): string | null {
    const container = addressList as Record<string, unknown> | null | undefined;
    const lines = toArray<unknown>(container?.[childKey])
      .map((line) => readText(line))
      .filter((line): line is string => line !== null);
    return lines.length > 0 ? lines.join('\n') : null;
  }

  /**
   * LEDGSTREGDETAILS.LIST is a REPEATING list of a party's GST
   * registrations over time (state changes, re-registrations) — confirmed
   * live against a real ledger carrying two entries, one from before its
   * GST registration (no GSTIN) and one after (with it). Not every entry
   * has a GSTIN, and Tally lists them chronologically, so the correct
   * current value is the GSTIN on the LAST entry that actually has one, not
   * just the last entry outright. Each entry also carries
   * GSTREGISTRATIONTYPE/PLACEOFSUPPLY alongside GSTIN — added 2026-09-10,
   * VERIFIED live (see TallyLedger.gstRegistrationType/gstPlaceOfSupply's
   * doc comments) — read from that same GSTIN-bearing entry so all three
   * values describe the same registration, not three different ones. When
   * no entry has a GSTIN at all (e.g. an unregistered party), falls back to
   * the last entry that at least has a registration type, so
   * "Unregistered/Consumer" ledgers (which by definition never have a
   * GSTIN) still get a real registrationType instead of null.
   */
  private readLatestGstRegDetails(gstRegDetails: unknown): {
    gstin: string | null;
    registrationType: string | null;
    placeOfSupply: string | null;
  } {
    const entries = toArray<any>(gstRegDetails);
    for (let i = entries.length - 1; i >= 0; i--) {
      const gstin = readText(entries[i]?.GSTIN);
      if (gstin) {
        return {
          gstin,
          registrationType: readText(entries[i]?.GSTREGISTRATIONTYPE),
          placeOfSupply: readText(entries[i]?.PLACEOFSUPPLY),
        };
      }
    }
    for (let i = entries.length - 1; i >= 0; i--) {
      const registrationType = readText(entries[i]?.GSTREGISTRATIONTYPE);
      if (registrationType) {
        return { gstin: null, registrationType, placeOfSupply: readText(entries[i]?.PLACEOFSUPPLY) };
      }
    }
    return { gstin: null, registrationType: null, placeOfSupply: null };
  }

  /** See TallyGroup's doc comment — masterId/GST fields added 2026-11-04,
   *  the GST fields reusing readLatestGstDetails unmodified (same shape
   *  already VERIFIED live for mapStockItems), NOT yet independently
   *  live-verified for Group. */
  mapGroups(rawXml: string): TallyGroup[] {
    const { envelope, meta } = this.parse(rawXml);
    if (meta.isEmpty) return [];

    const items = this.collectionItems(envelope, 'GROUP');
    return items.map((g) => {
      const gst = this.readLatestGstDetails(g?.['GSTDETAILS.LIST']);
      return {
        name: readText(g?.NAME) ?? readText(g?.['@_NAME']) ?? '',
        parent: readText(g?.PARENT),
        alterId: readInt(g?.ALTERID),
        masterId: readInt(g?.MASTERID),
        ...this.readLatestHsn(g?.['HSNDETAILS.LIST']),
        ...gst,
        // See TallyGroup.cgstRate's doc comment — same flattening fix as
        // TallyStockGroup.effectiveCgstRate, applied to this Group's own
        // gstRateDetails above.
        cgstRate: gst.gstRateDetails.find((d) => d.dutyHead === 'CGST')?.rate ?? null,
        sgstRate: gst.gstRateDetails.find((d) => d.dutyHead === 'SGST/UTGST')?.rate ?? null,
        igstRate: gst.gstRateDetails.find((d) => d.dutyHead === 'IGST')?.rate ?? null,
        // See TallyLedger.gstApplicability's doc comment — same field, same
        // flat top-level placement, here on Group.
        gstApplicability: readText(g?.GSTAPPLICABLE),
        // See BASE_CURRENCY_CODE's doc comment above this class.
        currencyCode: BASE_CURRENCY_CODE,
      };
    });
  }

  /** See TallyCostCentre's doc comment — masterId/category added 2026-11-05,
   *  VERIFIED live against a real company (116 real Cost Centres). */
  mapCostCentres(rawXml: string): TallyCostCentre[] {
    const { envelope, meta } = this.parse(rawXml);
    if (meta.isEmpty) return [];

    const items = this.collectionItems(envelope, 'COSTCENTRE');
    return items.map((c) => ({
      name: readText(c?.NAME) ?? readText(c?.['@_NAME']) ?? '',
      parent: readText(c?.PARENT),
      alterId: readInt(c?.ALTERID),
      masterId: readInt(c?.MASTERID),
      category: readText(c?.CATEGORY),
    }));
  }

  /** See TallyStockGroup's doc comment — masterId/hsnCode/GST fields added
   *  2026-11-04, VERIFIED live against a real company (AJP IMPEX PRIVATE
   *  LIMITED (From 25 ), 125 real Stock Groups), including a confirmed
   *  non-null example ("Garbage Bags in Kgs."). */
  mapStockGroups(rawXml: string): TallyStockGroup[] {
    const { envelope, meta } = this.parse(rawXml);
    if (meta.isEmpty) return [];

    const items = this.collectionItems(envelope, 'STOCKGROUP');
    return items.map((g) => {
      const hsn = this.readLatestHsn(g?.['HSNDETAILS.LIST']);
      const gst = this.readLatestGstDetails(g?.['GSTDETAILS.LIST']);
      return {
        name: readText(g?.NAME) ?? readText(g?.['@_NAME']) ?? '',
        parent: readText(g?.PARENT),
        alterId: readInt(g?.ALTERID),
        masterId: readInt(g?.MASTERID),
        ...hsn,
        ...gst,
        // No cascade resolution available from a single Collection fetch —
        // mirrors the own explicit value here; master-extraction.service's
        // getStockGroups overlays the "GST Rate Setup" report's resolved
        // value when the Stock Group inherits rather than overrides (see
        // TallyStockGroup's doc comment).
        effectiveGstTaxability: gst.gstTaxability,
        effectiveGstRate: gst.gstRate,
        effectiveHsnCode: hsn.hsnCode,
        effectiveGstRateDetails: gst.gstRateDetails,
        // See TallyStockGroup.effectiveCgstRate's doc comment — same
        // breakdown as effectiveGstRateDetails above, as flat columns.
        effectiveCgstRate: gst.gstRateDetails.find((d) => d.dutyHead === 'CGST')?.rate ?? null,
        effectiveSgstRate: gst.gstRateDetails.find((d) => d.dutyHead === 'SGST/UTGST')?.rate ?? null,
        effectiveIgstRate: gst.gstRateDetails.find((d) => d.dutyHead === 'IGST')?.rate ?? null,
        // See BASE_CURRENCY_CODE's doc comment above this class.
        currencyCode: BASE_CURRENCY_CODE,
      };
    });
  }

  /** See TallyStockCategory's doc comment — masterId added 2026-11-05. */
  mapStockCategories(rawXml: string): TallyStockCategory[] {
    const { envelope, meta } = this.parse(rawXml);
    if (meta.isEmpty) return [];

    const items = this.collectionItems(envelope, 'STOCKCATEGORY');
    return items.map((c) => ({
      name: readText(c?.NAME) ?? readText(c?.['@_NAME']) ?? '',
      parent: readText(c?.PARENT),
      alterId: readInt(c?.ALTERID),
      masterId: readInt(c?.MASTERID),
    }));
  }

  /** See TallyUnit's doc comment — masterId added 2026-11-05. */
  mapUnits(rawXml: string): TallyUnit[] {
    const { envelope, meta } = this.parse(rawXml);
    if (meta.isEmpty) return [];

    const items = this.collectionItems(envelope, 'UNIT');
    return items.map((u) => ({
      name: readText(u?.NAME) ?? readText(u?.['@_NAME']) ?? '',
      originalName: readText(u?.ORIGINALNAME),
      isSimpleUnit: readYesNo(u?.ISSIMPLEUNIT),
      decimalPlaces: readInt(u?.DECIMALPLACES),
      alterId: readInt(u?.ALTERID),
      masterId: readInt(u?.MASTERID),
    }));
  }

  /** See TallyCurrency's doc comment — masterId added 2026-11-05. */
  mapCurrencies(rawXml: string): TallyCurrency[] {
    const { envelope, meta } = this.parse(rawXml);
    if (meta.isEmpty) return [];

    const items = this.collectionItems(envelope, 'CURRENCY');
    return items.map((c) => ({
      name: readText(c?.NAME) ?? readText(c?.['@_NAME']) ?? '',
      originalName: readText(c?.ORIGINALNAME),
      expandedSymbol: readText(c?.EXPANDEDSYMBOL),
      decimalPlaces: readInt(c?.DECIMALPLACES),
      alterId: readInt(c?.ALTERID),
      masterId: readInt(c?.MASTERID),
    }));
  }

  /** See TallyGodown's doc comment — masterId/address added 2026-11-05,
   *  VERIFIED live against a real Godown ("X Godown") carrying a genuine
   *  address this project was previously dropping entirely. */
  mapGodowns(rawXml: string): TallyGodown[] {
    const { envelope, meta } = this.parse(rawXml);
    if (meta.isEmpty) return [];

    const items = this.collectionItems(envelope, 'GODOWN');
    return items.map((g) => ({
      name: readText(g?.NAME) ?? readText(g?.['@_NAME']) ?? '',
      parent: readText(g?.PARENT),
      alterId: readInt(g?.ALTERID),
      masterId: readInt(g?.MASTERID),
      address: this.readAddressList(g?.['ADDRESS.LIST']),
    }));
  }

  /** See TallyCostCategory's doc comment — masterId added 2026-11-05. */
  mapCostCategories(rawXml: string): TallyCostCategory[] {
    const { envelope, meta } = this.parse(rawXml);
    if (meta.isEmpty) return [];

    const items = this.collectionItems(envelope, 'COSTCATEGORY');
    return items.map((c) => ({
      name: readText(c?.NAME) ?? readText(c?.['@_NAME']) ?? '',
      alterId: readInt(c?.ALTERID),
      masterId: readInt(c?.MASTERID),
    }));
  }

  /** See TallyVoucherType's doc comment — masterId/numberingMethod/
   *  isDeemedPositive added 2026-11-05, VERIFIED live (37 real Voucher
   *  Types, including several company-custom ones). */
  mapVoucherTypes(rawXml: string): TallyVoucherType[] {
    const { envelope, meta } = this.parse(rawXml);
    if (meta.isEmpty) return [];

    const items = this.collectionItems(envelope, 'VOUCHERTYPE');
    return items.map((v) => ({
      name: readText(v?.NAME) ?? readText(v?.['@_NAME']) ?? '',
      parent: readText(v?.PARENT),
      alterId: readInt(v?.ALTERID),
      masterId: readInt(v?.MASTERID),
      numberingMethod: readText(v?.NUMBERINGMETHOD),
      isDeemedPositive: readYesNo(v?.ISDEEMEDPOSITIVE),
      // See TallyVoucherType.reservedName's doc comment — same @_RESERVEDNAME
      // attribute mechanism as TallyLedger.reservedName above.
      reservedName: readText(v?.['@_RESERVEDNAME']) || null,
    }));
  }

  mapStockItems(rawXml: string): TallyStockItem[] {
    const { envelope, meta } = this.parse(rawXml);
    if (meta.isEmpty) return [];

    const items = this.collectionItems(envelope, 'STOCKITEM');
    return items.map((s) => {
      const gst = this.readLatestGstDetails(s?.['GSTDETAILS.LIST']);
      return {
        name: readText(s?.NAME) ?? readText(s?.['@_NAME']) ?? '',
        parent: readText(s?.PARENT),
        description: readText(s?.DESCRIPTION),
        baseUnit: readText(s?.BASEUNITS),
        openingBalance: parseTallyAmount(readText(s?.OPENINGBALANCE)),
        openingValue: parseTallyAmount(readText(s?.OPENINGVALUE)),
        closingBalance: parseTallyAmount(readText(s?.CLOSINGBALANCE)),
        closingValue: parseTallyAmount(readText(s?.CLOSINGVALUE)),
        alterId: readInt(s?.ALTERID),
        // ALIAS is still a best-effort flat field name — see TallyStockItem's
        // doc comment; HSN/GST fields below are VERIFIED (see
        // EnvelopeBuilder.buildStockItemsRequest's doc comment for the full
        // live-verification evidence).
        alias: readText(s?.ALIAS),
        ...this.readLatestHsn(s?.['HSNDETAILS.LIST']),
        ...gst,
        // See TallyStockItem.itemType's doc comment.
        itemType: this.readItemType(s?.GSTTYPEOFSUPPLY),
        // See TallyStockItem.typeOfSupply's doc comment.
        typeOfSupply: readText(s?.GSTTYPEOFSUPPLY),
        // See TallyStockItem.inventoryValuationMethod/salesAccount/
        // purchaseAccount's doc comments.
        inventoryValuationMethod: readText(s?.COSTINGMETHOD),
        // Reuses readPrimaryAccountLedger's "first entry's LEDGERNAME"
        // convention — already independently verified live for
        // ACCOUNTINGALLOCATIONS.LIST elsewhere in this file.
        salesAccount: this.readPrimaryAccountLedger(s?.['SALESLIST.LIST']),
        purchaseAccount: this.readPrimaryAccountLedger(s?.['PURCHASELIST.LIST']),
        // MasterID/Category/IsBatchWiseOn/IsCostTrackingOn/ComponentList/
        // StandardCostList/StandardPriceList/OpeningRate added 2026-11-13 —
        // see EnvelopeBuilder.buildStockItemsRequest's doc comment for the
        // live verification (MasterID 6480, "130ML HANDSOME PAPER CUP").
        masterId: readInt(s?.MASTERID),
        category: readText(s?.CATEGORY),
        maintainInBatches: readYesNo(s?.ISBATCHWISEON),
        costTrackingEnabled: readYesNo(s?.ISCOSTTRACKINGON),
        // Presence/count only, not the raw nested list — same "don't put a
        // JSON blob in one Excel cell" lesson as effectiveGstRateDetails'
        // flat CGST/SGST/IGST columns below. Uses toObjectEntries, not a
        // bare toArray().length check — same empty-`<LIST>` bug documented
        // on deductTdsInSameVoucher (a whitespace-only list parses to a
        // single string, not an empty array).
        bomComponentCount: this.toObjectEntries(s?.['COMPONENTLIST.LIST']).length,
        hasStandardCostRates: this.toObjectEntries(s?.['STANDARDCOSTLIST.LIST']).length > 0,
        hasStandardSellingRates: this.toObjectEntries(s?.['STANDARDPRICELIST.LIST']).length > 0,
        // Unit-suffixed like openingBalance ("0.26/nos") — parseTallyAmount
        // already strips any trailing non-numeric unit text (confirmed:
        // it keeps only digits/sign/decimal-point characters), same as it
        // does for every other quantity/rate field in this file.
        openingRate: parseTallyAmount(readText(s?.OPENINGRATE)),
        // Own-level CGST/SGST/IGST breakdown — see TallyStockGroup.
        // effectiveCgstRate's doc comment for why a per-duty-head array
        // needs flattening into readable columns; this Stock Item's own
        // gstRateDetails (not a cascaded value — that's effectiveGstRate
        // elsewhere, resolved by getStockItems via the GST Rate Setup
        // report) is the source here.
        effectiveCgstRate: gst.gstRateDetails.find((d) => d.dutyHead === 'CGST')?.rate ?? null,
        effectiveSgstRate: gst.gstRateDetails.find((d) => d.dutyHead === 'SGST/UTGST')?.rate ?? null,
        effectiveIgstRate: gst.gstRateDetails.find((d) => d.dutyHead === 'IGST')?.rate ?? null,
        // See BASE_CURRENCY_CODE's doc comment above this class.
        currencyCode: BASE_CURRENCY_CODE,
      };
    });
  }

  /** GSTTYPEOFSUPPLY — a flat scalar, "Goods"/"Services"/blank. See
   *  TallyStockItem.itemType's doc comment for the live evidence. */
  private readItemType(value: unknown): 'goods' | 'service' | null {
    const text = readText(value);
    if (!text) return null;
    if (text.toLowerCase() === 'services') return 'service';
    if (text.toLowerCase() === 'goods') return 'goods';
    return null;
  }

  /**
   * HSNDETAILS.LIST is a REPEATING, date-effective list — same shape/
   * reasoning as LEDGSTREGDETAILS.LIST (readLatestGstin below): an item's
   * HSN classification can change over time (APPLICABLEFROM), so the
   * correct current value is the HSNCODE on the LAST entry that actually
   * has one, not just whichever entry happens to be last in the list.
   *
   * `description` (the HSN entry's own HSN tag — e.g. "SOCKET" for HSN
   * 8536) added 2026-11-04, VERIFIED live against a real Ledger ("20101 10
   * AMP 1 WAY SWITCH -FIANA", AJP IMPEX PRIVATE LIMITED (From 25 )) —
   * confirmed the SAME entry that carries HSNCODE also carries this, so
   * both are read together rather than independently searching for the
   * latest of each (which could otherwise pair a current code with a
   * stale description from a different APPLICABLEFROM entry).
   *
   * `hsnSourceOfDetails` (SRCOFHSNDETAILS) added 2026-11-10, VERIFIED live
   * against that same Ledger: "Specify Details Here" — Tally's own label for
   * "this object has its own explicit HSN classification" (vs "As per
   * Company/Group" for one that inherits, confirmed on Group "Advance for
   * Land-CP3"). Captured INDEPENDENTLY of whether HSNCODE is present on that
   * entry, unlike hsnCode/hsnDescription above — an inheriting entry has
   * SRCOFHSNDETAILS but no HSNCODE at all (nothing to inherit FROM at this
   * level), so pairing it with the same "has HSNCODE" condition would
   * silently drop it for every inheriting record, the same class of bug
   * fixed in readLatestGstDetails below for GSTINELIGIBLEITC.
   */
  private readLatestHsn(hsnDetailsList: unknown): {
    hsnCode: string | null;
    hsnDescription: string | null;
    hsnSourceOfDetails: string | null;
    hsnClassificationName: string | null;
  } {
    const entries = toArray<any>(hsnDetailsList);
    let hsnSourceOfDetails: string | null = null;
    // HSNCLASSIFICATIONNAME — see TallyLedger.hsnClassificationName's doc
    // comment. Captured independently of HSNCODE presence, same reasoning as
    // hsnSourceOfDetails above (an inheriting entry has no HSNCODE but still
    // carries whatever Classification reference it was given, if any).
    let hsnClassificationName: string | null = null;
    for (let i = entries.length - 1; i >= 0; i--) {
      if (hsnSourceOfDetails === null) {
        hsnSourceOfDetails = readText(entries[i]?.SRCOFHSNDETAILS);
      }
      if (hsnClassificationName === null) {
        hsnClassificationName = readText(entries[i]?.HSNCLASSIFICATIONNAME);
      }
      const code = readText(entries[i]?.HSNCODE);
      if (code) {
        return {
          hsnCode: code,
          hsnDescription: readText(entries[i]?.HSN),
          hsnSourceOfDetails,
          hsnClassificationName,
        };
      }
    }
    return { hsnCode: null, hsnDescription: null, hsnSourceOfDetails, hsnClassificationName };
  }

  /**
   * GSTDETAILS.LIST mirrors HSNDETAILS.LIST's date-effective-list shape one
   * level deeper: each entry holds a STATEWISEDETAILS.LIST (a generic "Any"
   * entry plus optional per-state rate overrides), each of THOSE holding a
   * RATEDETAILS.LIST (one row per duty head — CGST/SGST-UTGST/IGST/Cess/
   * State Cess). This project only needs a single combined percentage (see
   * TallyStockItem.gstRate's doc comment: GST law keeps IGST equal to
   * CGST+SGST for the same HSN, confirmed against real data — a live item
   * carried CGST 9 + SGST/UTGST 9 alongside IGST 18), so IGST is read
   * directly rather than summing the other two. The generic "Any" state
   * entry is preferred over a state-specific override — this project has
   * no single "seller's home state" concept to pick the right override with
   * (same documented limitation as bill.mapper.ts/invoice.mapper.ts's
   * Intra/Inter State simplification) — falling back to whichever state
   * entry IS present for the rare item configured with only a
   * state-specific rate and no generic default.
   *
   * `itcIneligible`/`gstSourceOfDetails` are captured INDEPENDENTLY of
   * whether the entry has TAXABILITY — fixed 2026-11-10 after a live probe
   * of Group "Advance for Land-CP3" (MasterID 15622, an INHERITING group —
   * SRCOFGSTDETAILS "As per Company/Group") showed its one and only
   * GSTDETAILS.LIST entry genuinely carries GSTINELIGIBLEITC="Yes" despite
   * having no TAXABILITY tag at all. The original loop below only looked at
   * GSTINELIGIBLEITC/SRCOFGSTDETAILS on the entry it had already selected
   * via the TAXABILITY check, so this real, present value was silently
   * discarded for every inheriting record on every master type sharing this
   * reader (Ledger/Group/StockItem/StockGroup) — not a parsing error, no
   * exception, just a wrong `null`.
   */
  private readLatestGstDetails(gstDetailsList: unknown): {
    gstRate: number | null;
    gstTaxability: string | null;
    itcIneligible: boolean | null;
    gstRateDetails: TallyGstRateDetail[];
    gstSourceOfDetails: string | null;
    reverseChargeApplicable: boolean | null;
  } {
    const entries = toArray<any>(gstDetailsList);
    let gstSourceOfDetails: string | null = null;
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (gstSourceOfDetails === null) {
        gstSourceOfDetails = readText(entry?.SRCOFGSTDETAILS);
      }
      // TAXABILITY is present on every real GSTDETAILS.LIST entry that
      // carries its OWN rate (Taxable or Exempt, confirmed live 2026-09-05
      // across 35 real items) — used as this entry's "is this the real,
      // current, EXPLICIT one" signal for gstRate/gstTaxability/
      // gstRateDetails/itcIneligible/reverseChargeApplicable below, since an
      // Exempt item correctly has no rate at all (a rate-only check would
      // wrongly skip past it looking for a nonzero value elsewhere). An
      // inheriting entry has no TAXABILITY — gstSourceOfDetails above is
      // already captured by this point regardless (it's the "is this
      // inheriting" LABEL itself, meant to be readable precisely when
      // inheriting).
      //
      // itcIneligible/reverseChargeApplicable were briefly read
      // INDEPENDENTLY of TAXABILITY (2026-11-12 through 2026-11-14) on the
      // theory that an inheriting entry still carries a real decision on
      // these two flags the same way gstSourceOfDetails does — WRONG,
      // reverted 2026-11-14 after a live wildcard dump directly contradicted
      // it: "Buffing Pad(SG)" (MasterID 13341, 100% inheriting, no
      // TAXABILITY at all) carries GSTINELIGIBLEITC="Yes", while "Garbage
      // Bags in Kgs." (MasterID 6364, its OWN explicit TAXABILITY "Taxable")
      // carries a completely BLANK GSTINELIGIBLEITC tag — the exact opposite
      // of what a real per-record "is this blocked from ITC" decision would
      // look like (blocked-credit items are the rare exception in real GST
      // data, not 97.6% of a company's stock groups, which is what reading
      // this independently produced across all 125 real Stock Groups on
      // this company: 122 "Yes"/ineligible, all 122 of them purely
      // inheriting). GSTINELIGIBLEITC="Yes" on an inheriting entry is a
      // Tally-internal inheritance artifact, not a real decision — gating
      // both flags behind the SAME explicit-TAXABILITY check as
      // gstRate/gstTaxability restores the pre-2026-11-12 (correct) null for
      // every purely-inheriting record, while still reading a genuine
      // explicit value correctly (same as before this whole saga, for any
      // record that actually has its own classification).
      const taxability = readText(entry?.TAXABILITY);
      if (!taxability) continue;
      const itcIneligible = readYesNo(entry?.GSTINELIGIBLEITC);
      const reverseChargeApplicable = readYesNo(entry?.ISREVERSECHARGEAPPLICABLE);
      const stateWiseEntries = toArray<any>(entry?.['STATEWISEDETAILS.LIST']);
      const stateWise =
        stateWiseEntries.find((sw) => readText(sw?.STATENAME) === 'Any') ?? stateWiseEntries[0];
      const rateDetails = toArray<any>(stateWise?.['RATEDETAILS.LIST']);
      const igst = rateDetails.find((r) => readText(r?.GSTRATEDUTYHEAD) === 'IGST');
      return {
        gstRate: parseTallyAmount(readText(igst?.GSTRATE)),
        gstTaxability: taxability,
        itcIneligible,
        // Per-duty-head breakdown (CGST/SGST-UTGST/IGST/Cess/State Cess) —
        // added 2026-11-04, VERIFIED live against AJP IMPEX PRIVATE LIMITED
        // (From 25 )'s real Stock Group "Garbage Bags in Kgs." (CGST 9 +
        // SGST/UTGST 9 + IGST 18). Kept as the full breakdown rather than
        // collapsed into the single `gstRate` scalar above — a duty head
        // with no rate configured (e.g. "Cess" showing
        // GSTRATEVALUATIONTYPE "Not Applicable" with no GSTRATE tag at all,
        // confirmed live) is preserved as `rate: null`, not silently
        // dropped, so a caller can tell "this duty head doesn't apply" apart
        // from "this duty head wasn't fetched."
        gstRateDetails: rateDetails.map((r) => ({
          dutyHead: readText(r?.GSTRATEDUTYHEAD) ?? '',
          rate: parseTallyAmount(readText(r?.GSTRATE)),
          // "Cess Valuation Type" etc. on Tally's own screen — see
          // TallyGstRateDetail.valuationType's doc comment.
          valuationType: readText(r?.GSTRATEVALUATIONTYPE),
        })),
        gstSourceOfDetails,
        reverseChargeApplicable,
      };
    }
    // No entry in the list has its own explicit TAXABILITY — a purely
    // inheriting record. itcIneligible/reverseChargeApplicable are
    // deliberately null here too (not read from any entry) — see the loop's
    // own doc comment above for why an inheriting entry's GSTINELIGIBLEITC/
    // ISREVERSECHARGEAPPLICABLE can't be trusted as real data.
    return {
      gstRate: null,
      gstTaxability: null,
      itcIneligible: null,
      gstRateDetails: [],
      gstSourceOfDetails,
      reverseChargeApplicable: null,
    };
  }

  /**
   * "GST Rate Setup" is a named Tally REPORT (not a Collection) — added
   * 2026-11-06 after investigating a real, confirmed gap: a Stock Group/Item
   * that INHERITS its GST classification (GSTDETAILS.LIST's
   * SRCOFGSTDETAILS = "As per Company/Stock Group", no explicit TAXABILITY/
   * rate of its own) correctly parses to null via readLatestGstDetails
   * above — matching what's actually STORED on that object — but Tally's own
   * UI still shows a RESOLVED, cascaded value for it (confirmed live via a
   * real screenshot of Group "Advance for Land-CP3": Source of details
   * "Company", yet Taxability "Taxable"/Rate "18%" displayed).
   *
   * This report is the ONE discovered mechanism that exposes that resolved
   * value in bulk — VERIFIED live: it lists ONLY entries that inherit
   * (confirmed: "Garbage Bags in Kgs.", which has its OWN explicit
   * classification, does NOT appear in it at all; "3M", which inherits,
   * does — with Tally's already-resolved "Taxable"/"18%"). Scope is
   * StockItem/StockGroup ONLY — confirmed this same report does NOT include
   * chart-of-accounts Groups at all (searched for "Advance for Land-CP3"
   * directly in the raw response: absent). No equivalent report was found
   * for Groups/Ledgers despite testing a dozen plausible report names, nor
   * is a company-wide GST default fetchable via any TYPE=Company
   * NATIVEMETHOD, nor via the Group hierarchy (Tally's "Primary" root is a
   * synthetic marker, not a real queryable record) — that specific gap is a
   * genuine, confirmed limitation of the supported TDL export surface, not
   * something this method (or a guessed fallback number) papers over.
   *
   * Shape: a flat, non-nested REPEATING report (Export Data/REQUESTDESC, not
   * a Collection) — every field is a SIBLING of every other record's same
   * field directly under <ENVELOPE>, not grouped per-record the way a
   * Collection's rows are.
   *
   * NOT a simple 4-parallel-array table, though: Tally groups rows by rate
   * bucket and inserts a HEADER row between buckets — VERIFIED live
   * 2026-11-06, AJP IMPEX PRIVATE LIMITED (From 25 ): exactly 9 header rows,
   * one per bucket ("GST Rate-18%", "GST Rate-12%", ..., "Nil Rated",
   * "Exempt", "GST Not Applicable"). A header row carries
   * <GSTRATENAMEWITHCOUNT><GSTRATENAME>GST Rate-18%</GSTRATENAME>
   * </GSTRATENAMEWITHCOUNT> instead of <GSTMASTERDISPNAME> — i.e. it
   * contributes NO entry to the name array — while still emitting (empty)
   * <GSTRATETAXTYPE>/<GSTRATEIGSTRATE>/<HSNSACCODE> tags, which DO land in
   * those arrays. A naive zip-by-index across 4 independent
   * toArray(env.FIELD) arrays is therefore wrong for every record after the
   * first header row, not just mismatched in length — an earlier version of
   * this method only checked the lengths matched and bailed to an empty map
   * when they didn't, which is exactly what happened against this real
   * company (every header row desyncs the counts) and silently discarded
   * the entire backfill in production despite 720 green tests built on
   * synthetic XML that never modeled a header row.
   *
   * Fixed by scanning the raw string directly instead of trusting
   * fast-xml-parser's flattened per-tag arrays (which discard cross-tag
   * positional correlation once a header row desyncs them): find every
   * <GSTMASTERDISPNAME> occurrence (a real record) and every
   * <GSTRATENAMEWITHCOUNT> occurrence (a header row, skipped) in document
   * order, then read each real record's own TAXTYPE/RATE/HSNSACCODE from
   * the slice of raw XML between its <GSTMASTERDISPNAME> and the next such
   * boundary — immune to how many header rows exist or where they fall,
   * since a header row never claims a slot in any real record's own local
   * slice.
   *
   * A name repeating across two different master types (a Stock Item and a
   * Stock Group sharing a name) can't be disambiguated from this report
   * alone — the first entry seen wins; later duplicates are dropped rather
   * than silently overwriting with a possibly-wrong match.
   */
  mapGstRateSetupReport(
    rawXml: string,
  ): Map<string, { taxability: string | null; rate: number | null; hsnCode: string | null }> {
    const result = new Map<string, { taxability: string | null; rate: number | null; hsnCode: string | null }>();
    // Deliberately skips this.parse()/meta.isEmpty here: that flag means "no
    // <BODY> tag", which is the right "zero records" signal for every
    // Collection/Voucher-export shape but a false positive for this report's
    // flat, BODY-less shape (see this method's doc comment) — and this
    // method reads the raw string directly rather than the parsed tree
    // anyway, for the header-row reason documented above.
    const xml = sanitizeTallyXml(rawXml ?? '');

    // Alternation: group 1 captures a real record's name; the second branch
    // (group 1 undefined) matches a rate-bucket header row, kept only to
    // mark its position as a boundary so it ends the PRECEDING record's
    // slice and is skipped as a record itself.
    const boundaryRe = /<GSTMASTERDISPNAME>([^<]*)<\/GSTMASTERDISPNAME>|<GSTRATENAMEWITHCOUNT[\s>]/g;
    const boundaries = [...xml.matchAll(boundaryRe)];

    for (let i = 0; i < boundaries.length; i++) {
      const m = boundaries[i];
      if (m[1] === undefined) continue; // header row, not a real record

      const name = unescapeXml(m[1]).trim();
      if (!name || result.has(name)) continue;

      const sliceStart = m.index! + m[0].length;
      const sliceEnd = i + 1 < boundaries.length ? boundaries[i + 1].index! : xml.length;
      const slice = xml.slice(sliceStart, sliceEnd);

      const taxTypeText = slice.match(/<GSTRATETAXTYPE>([^<]*)<\/GSTRATETAXTYPE>/)?.[1];
      const rateText = slice.match(/<GSTRATEIGSTRATE>([^<]*)<\/GSTRATEIGSTRATE>/)?.[1];
      const hsnText = slice.match(/<HSNSACCODE>([^<]*)<\/HSNSACCODE>/)?.[1];

      // "(Taxable)" / "(Exempt)" -> strip the parens Tally wraps a
      // RESOLVED/inherited value in; an item with its own explicit
      // classification has no parens at all (plain "Taxable").
      const taxabilityText = taxTypeText ? unescapeXml(taxTypeText).trim() : '';
      const taxability = taxabilityText ? taxabilityText.replace(/^\(|\)$/g, '').trim() || null : null;
      // "(18 %)" / "18 %" -> 18; a non-numeric value (e.g. "(Nil Rated)") has no rate.
      const rateMatch = rateText ? unescapeXml(rateText).match(/(-?\d+(?:\.\d+)?)/) : null;
      const rate = rateMatch ? parseFloat(rateMatch[1]) : null;
      const hsnCode = hsnText ? unescapeXml(hsnText).trim() || null : null;

      result.set(name, { taxability, rate, hsnCode });
    }
    return result;
  }

  mapVouchers(rawXml: string): TallyVoucher[] {
    const { envelope, meta } = this.parse(rawXml);
    if (meta.isEmpty) return [];

    // Two possible response shapes, mutually exclusive in practice (each
    // branch finds nothing under the other's path, so running both never
    // double-counts):
    //
    // 1. Report-export shape (a REQUESTDESC-style request, e.g. the old Day
    //    Book export, or the /tally/raw escape hatch aimed at a report) comes
    //    back wrapped as if it were an importable payload — Tally reuses its
    //    "Import Data" XML schema, so records land under
    //    BODY.IMPORTDATA.REQUESTDATA.TALLYMESSAGE.VOUCHER (BODY.DATA.
    //    TALLYMESSAGE kept as a fallback for an older Tally.ERP9 build/
    //    differently-configured report that answers the other way — see this
    //    method's tests). A message may also carry a master (not a voucher),
    //    so only ones that actually contain a <VOUCHER> are kept.
    // 2. Collection-export shape — what EnvelopeBuilder.buildVouchersRequest
    //    actually sends today (a TYPE=Voucher Collection, not a report — see
    //    its doc comment for why). <VOUCHER> sits directly under
    //    BODY.DATA.COLLECTION, no TALLYMESSAGE wrapper at all — the same
    //    shape every other Collection-based master fetch (mapLedgers/
    //    mapGroups/...) already reads via collectionItems.
    const data =
      this.get(envelope, ['BODY', 'IMPORTDATA', 'REQUESTDATA']) ??
      this.get(envelope, ['BODY', 'DATA']);
    const messages = toArray<any>(data?.TALLYMESSAGE);

    const vouchers: TallyVoucher[] = [];
    for (const msg of messages) {
      for (const v of toArray<any>(msg?.VOUCHER)) {
        vouchers.push(this.mapVoucher(v));
      }
    }
    for (const v of this.collectionItems(envelope, 'VOUCHER')) {
      vouchers.push(this.mapVoucher(v));
    }
    return vouchers;
  }

  private mapVoucher(v: any): TallyVoucher {
    const foreignByEntry = new Map<object, ReturnType<typeof parseTallyForeignAmount>>();

    const ledgerEntries: TallyLedgerEntry[] = toArray<any>(v?.['ALLLEDGERENTRIES.LIST'])
      // Some exports use LEDGERENTRIES.LIST instead — fall back to it.
      .concat(v?.['ALLLEDGERENTRIES.LIST'] ? [] : toArray<any>(v?.['LEDGERENTRIES.LIST']))
      // A genuinely empty <…LIST></…LIST> tag (a real voucher with zero
      // entries of this kind) parses to '' via fast-xml-parser, not
      // undefined — toArray('') then wrongly produces a phantom one-element
      // array holding a bare string. VERIFIED live 2026-09-05: every one of
      // this project's real ledger-only Sales vouchers (no stock items) came
      // back with exactly this shape for ALLINVENTORYENTRIES.LIST, silently
      // misclassifying a service invoice as item-based (blank Item
      // Name/Account instead of the correct ledger-derived fallback — see
      // invoice.mapper.ts/bill.mapper.ts's service-row branch). Filtering to
      // real objects here fixes both lists at the source instead of pushing
      // an empty-string check into every mapper.
      .filter((e) => e !== null && typeof e === 'object')
      .map((e) => {
        const foreign = parseTallyForeignAmount(readText(e?.AMOUNT));
        foreignByEntry.set(e, foreign);
        const amount = foreign.amount;
        const isDeemedPositive = readYesNo(e?.ISDEEMEDPOSITIVE);
        return {
          ledgerName: readText(e?.LEDGERNAME) ?? '',
          amount,
          isDeemedPositive,
          isDebit: this.resolveIsDebit(amount, isDeemedPositive),
          billCreditPeriodDays: this.readBillCreditPeriod(e?.['BILLALLOCATIONS.LIST']),
          billAllocations: this.readBillAllocations(e?.['BILLALLOCATIONS.LIST']),
          // See TallyLedgerEntry.gstOverrideClassification/gstIneligibleItc's
          // doc comment.
          gstOverrideClassification: readText(e?.GSTOVRDNCLASSIFICATION),
          gstIneligibleItc: readYesNo(e?.GSTOVRDNINELIGIBLEITC),
          // See TallyLedgerEntry.narration's doc comment.
          narration: readText(e?.NARRATION),
        };
      });

    const inventoryEntries: TallyInventoryEntry[] = toArray<any>(v?.['ALLINVENTORYENTRIES.LIST'])
      .concat(v?.['ALLINVENTORYENTRIES.LIST'] ? [] : toArray<any>(v?.['INVENTORYENTRIES.LIST']))
      // See ledgerEntries' identical filter above — the same empty-tag-to-
      // phantom-entry bug, confirmed live on this same field.
      .filter((e) => e !== null && typeof e === 'object')
      .map((e) => ({
        stockItemName: readText(e?.STOCKITEMNAME) ?? '',
        quantity: parseTallyAmount(readText(e?.ACTUALQTY) ?? readText(e?.BILLEDQTY)),
        rate: parseTallyForeignAmount(readText(e?.RATE)).amount,
        amount: parseTallyForeignAmount(readText(e?.AMOUNT)).amount,
        discountPercent: parseTallyAmount(readText(e?.DISCOUNT)),
        accountLedgerName: this.readPrimaryAccountLedger(e?.['ACCOUNTINGALLOCATIONS.LIST']),
        // See TallyInventoryEntry.gstOverrideClassification/gstIneligibleItc's
        // doc comment.
        gstOverrideClassification: readText(e?.GSTOVRDNCLASSIFICATION),
        gstIneligibleItc: readYesNo(e?.GSTOVRDNINELIGIBLEITC),
        // See TallyInventoryEntry.rateUnit's doc comment.
        rateUnit: this.readRateUnit(e?.RATE),
        // See TallyInventoryEntry.godown's doc comment.
        godown: this.readGodownName(e?.['BATCHALLOCATIONS.LIST']),
        // See TallyInventoryEntry.batchName's doc comment.
        batchName: this.readBatchName(e?.['BATCHALLOCATIONS.LIST']),
        // See TallyInventoryEntry.lineDescription's doc comment.
        lineDescription: this.readAddressList(
          e?.['BASICUSERDESCRIPTION.LIST'],
          'BASICUSERDESCRIPTION',
        ),
      }));

    const partyLedgerName = readText(v?.PARTYLEDGERNAME);
    const currency = this.detectVoucherCurrency(foreignByEntry, partyLedgerName);

    return {
      date: readText(v?.DATE),
      voucherType: readText(v?.VOUCHERTYPENAME) ?? readText(v?.['@_VCHTYPE']),
      voucherNumber: readText(v?.VOUCHERNUMBER),
      partyLedgerName,
      narration: readText(v?.NARRATION),
      reference: readText(v?.REFERENCE),
      alterId: readInt(v?.ALTERID),
      ledgerEntries,
      inventoryEntries,
      partyGstin: readText(v?.PARTYGSTIN),
      // ConsigneeStateName fallback added 2026-09-05, VERIFIED live — see
      // EnvelopeBuilder.buildVouchersRequest's doc comment: several real
      // export vouchers have a blank PlaceOfSupply but a populated
      // ConsigneeStateName (the GST e-invoice ship-to state).
      placeOfSupply: readText(v?.PLACEOFSUPPLY) ?? readText(v?.CONSIGNEESTATENAME),
      // See TallyVoucher.partyGstRegistrationType/gstRegistration's doc comments.
      partyGstRegistrationType: readText(v?.GSTREGISTRATIONTYPE),
      gstRegistration: readText(v?.GSTREGISTRATION),
      currencyCode: currency.currencyCode,
      exchangeRate: currency.exchangeRate,
      // See TallyVoucher.isReverseChargeApplicable's doc comment.
      isReverseChargeApplicable: readYesNo(v?.ISREVERSECHARGEAPPLICABLE),
      // See TallyVoucher's matching doc comments (irn through
      // dueDateOfPayment) for the full live verification.
      irn: readText(v?.IRN),
      irnAckNumber: readText(v?.IRNACKNO),
      irnAckDate: readText(v?.IRNACKDATE),
      isIrnCancelled: readYesNo(v?.IRNCANCELLED),
      irnCancelDate: readText(v?.IRNCANCELDATE),
      irnCancelReason: readText(v?.IRNCANCELREASON),
      irnCancelCode: readText(v?.IRNCANCELCODE),
      priceLevel: readText(v?.PRICELEVEL),
      buyerOrderNumber: readText(toArray<any>(v?.['INVOICEORDERLIST.LIST'])[0]?.BASICPURCHASEORDERNO),
      buyerOrderDate: readText(toArray<any>(v?.['INVOICEORDERLIST.LIST'])[0]?.BASICORDERDATE),
      buyerName: readText(v?.BASICBUYERNAME),
      buyerAddress: this.readAddressList(v?.['BASICBUYERADDRESS.LIST'], 'BASICBUYERADDRESS'),
      consigneeName: readText(v?.CONSIGNEEMAILINGNAME),
      consigneeGstin: readText(v?.CONSIGNEEGSTIN),
      consigneeState: readText(v?.CONSIGNEESTATENAME),
      consigneePincode: readText(v?.CONSIGNEEPINCODE),
      consigneeCountry: readText(v?.CONSIGNEECOUNTRYNAME),
      dispatchFromName: readText(v?.DISPATCHFROMNAME),
      dispatchFromAddress: this.readAddressList(
        v?.['DISPATCHFROMADDRESS.LIST'],
        'DISPATCHFROMADDRESS',
      ),
      dispatchFromState: readText(v?.DISPATCHFROMSTATENAME),
      dispatchFromPincode: readText(v?.DISPATCHFROMPINCODE),
      dispatchFromPlace: readText(v?.DISPATCHFROMPLACE),
      transporterName: readText(v?.TRANSPORTERNAME),
      finalDestination: readText(v?.BASICFINALDESTINATION),
      dueDateOfPayment: readText(v?.BASICDUEDATEOFPYMT),
      // See TallyVoucher.deliveryNoteNumber/deliveryNoteDate's doc comment.
      deliveryNoteNumber: readText(
        toArray<any>(v?.['INVOICEDELNOTES.LIST'])[0]?.BASICSHIPDELIVERYNOTE,
      ),
      deliveryNoteDate: readText(toArray<any>(v?.['INVOICEDELNOTES.LIST'])[0]?.BASICSHIPPINGDATE),
      // See TallyVoucher.dispatchDocNumber's doc comment.
      dispatchDocNumber: readText(v?.BASICSHIPDOCUMENTNO),
      // See TallyVoucher's matching doc comments (effectiveDate through
      // gstNotExported) for the full 2026-11-19 live verification.
      effectiveDate: readText(v?.EFFECTIVEDATE),
      referenceDate: readText(v?.REFERENCEDATE),
      partyMailingName: readText(v?.PARTYMAILINGNAME),
      partyPincode: readText(v?.PARTYPINCODE),
      partyState: readText(v?.STATENAME),
      billOfEntryNumber: readText(v?.BILLOFENTRYNO),
      billOfEntryDate: readText(v?.BILLOFENTRYDATE),
      portCode: readText(v?.PORTCODE),
      placeOfReceiptByShipper: readText(v?.BASICPLACEOFRECEIPT),
      portOfLoading: readText(v?.BASICPORTOFLOADING),
      portOfDischarge: readText(v?.BASICPORTOFDISCHARGE),
      vesselFlightNumber: readText(v?.BASICSHIPVESSELNO),
      countryOfDestination: readText(v?.BASICDESTINATIONCOUNTRY),
      carrierNameAgent: readText(v?.CARRIERNAME),
      lorryReceiptNumber: readText(v?.LORRYRECPTNO),
      billOfLadingNumber: readText(v?.BILLOFLADINGNO),
      billOfLadingDate: readText(v?.BILLOFLADINGDATE),
      eWayBillApplicable: readYesNo(v?.ISEWAYBILLAPPLICABLE),
      eWayBillExcluded: readYesNo(v?.ISEWAYBILLEXCLUDED),
      gstSupplyType: readText(v?.GSTSUPPLYTYPE),
      tcsAdjustmentType: readText(v?.TCSADJUSTMENTTYPE),
      gstNotExported: readYesNo(v?.GSTNOTEXPORTED),
      costCentreName: readText(v?.COSTCENTRENAME),
      partyAddress: this.readAddressList(v?.['ADDRESS.LIST']),
      consigneeCity: readText(v?.CONSIGNEECITY),
      // See TallyVoucher.otherReference's doc comment.
      otherReference: readText(v?.BASICORDERREF),
      partyOrderNumber: readText(v?.PARTYORDERNO),
      partyOrderDate: readText(v?.PARTYORDERDATE),
      // See TallyVoucher.shippingBillNumber/shippingBillDate's doc comment.
      shippingBillNumber: readText(v?.SHIPPINGBILLNO),
      shippingBillDate: readText(v?.SHIPPINGBILLDATE),
    };
  }

  /**
   * BILLALLOCATIONS.LIST is a REPEATING list (a ledger entry can span
   * multiple bills — part-payments, adjustments) — added 2026-09-05. Takes
   * the first entry that actually carries a credit period rather than
   * summing/averaging across bills, since Zoho's Due Date is a single
   * voucher-level value.
   *
   * UPDATE 2026-11-19: this field's own doc comment previously called it
   * "unverified — real data for this project's test company never
   * populates this field at all" — that was WRONG, and the root cause was
   * a request-side gap, not sparse data: EnvelopeBuilder.buildVouchersRequest
   * only fetched the PARENT `AllLedgerEntries.List`, and Tally's default
   * sub-view for a nested BILLALLOCATIONS.LIST entry under that turns out to
   * expose ONLY its AMOUNT — BILLCREDITPERIOD (and NAME, see
   * readBillAllocations below) were silently absent on every real voucher,
   * confirmed by diffing the exact same real Purchase voucher
   * (AJP/26-27/347) with and without an explicit
   * `AllLedgerEntries.BillAllocations.BillCreditPeriod` FETCH. Now that
   * buildVouchersRequest fetches it explicitly, a real Credit Note bill
   * allocation (settling "AJP/24-25/2602") correctly resolves "30 Days".
   */
  private readBillCreditPeriod(billAllocations: unknown): number | null {
    const entries = toArray<any>(billAllocations);
    for (const entry of entries) {
      const days = readInt(entry?.BILLCREDITPERIOD);
      if (days !== null) return days;
    }
    return null;
  }

  /**
   * Same REPEATING-list source as readBillCreditPeriod (BILLALLOCATIONS.LIST)
   * — see that method's doc comment for the 2026-11-19 fetch-gap fix this
   * shares. Unlike readBillCreditPeriod (which only needs the first
   * populated value, since Due Date is a single voucher-level column),
   * every allocation is kept here — a payment/credit can apply against more
   * than one bill, and callers need to know about each one, not just the
   * first (this is the literal fix for "bills not appearing in multiple
   * lines" in the Tally Direct view).
   *
   * `billType` (BILLTYPE — "New Ref"/"Agst Ref"/"Advance"/"On Account") and
   * `billCreditPeriodDays` (BILLCREDITPERIOD, read per-entry rather than
   * only via readBillCreditPeriod's first-populated-wins convenience field)
   * added 2026-11-19, VERIFIED live against two real vouchers: a Purchase
   * voucher's own single allocation reads `{name: "RY/26-27/67", billType:
   * "New Ref", billCreditPeriodDays: null}`; a Credit Note's reads `{name:
   * "AJP/24-25/2602", billType: "Agst Ref", billCreditPeriodDays: 30}` — the
   * "Agst Ref" case is also this project's best available signal for a
   * Credit Note's "Original Invoice No." (see TallyVoucher's doc comment on
   * why no separate ORIGINVOICEDETAILS.LIST-backed field was added instead).
   */
  private readBillAllocations(billAllocations: unknown): {
    name: string | null;
    amount: number | null;
    billType: string | null;
    billCreditPeriodDays: number | null;
  }[] {
    return toArray<any>(billAllocations)
      .filter((entry) => entry !== null && typeof entry === 'object')
      .map((entry) => ({
        name: readText(entry?.NAME),
        amount: parseTallyAmount(readText(entry?.AMOUNT)),
        billType: readText(entry?.BILLTYPE),
        billCreditPeriodDays: readInt(entry?.BILLCREDITPERIOD),
      }));
  }

  /**
   * ACCOUNTINGALLOCATIONS.LIST is a REPEATING list (an inventory line can
   * split its value across more than one ledger, e.g. a partial discount
   * ledger) — added 2026-09-05, VERIFIED live. The first entry is this
   * line's primary posted account; a full multi-ledger breakdown has no
   * single Zoho "Account" column to hold it anyway.
   */
  private readPrimaryAccountLedger(accountingAllocations: unknown): string | null {
    const entries = toArray<any>(accountingAllocations);
    return readText(entries[0]?.LEDGERNAME);
  }

  /** See TallyInventoryEntry.godown's doc comment — BATCHALLOCATIONS.LIST's
   *  first/primary entry carries the real per-line Godown, same "first
   *  entry wins" convention as readPrimaryAccountLedger. */
  private readGodownName(batchAllocations: unknown): string | null {
    const entries = toArray<any>(batchAllocations);
    return readText(entries[0]?.GODOWNNAME);
  }

  /** See TallyInventoryEntry.batchName's doc comment — same
   *  BATCHALLOCATIONS.LIST entry/convention as readGodownName, just its
   *  BATCHNAME sibling tag instead of GODOWNNAME. */
  private readBatchName(batchAllocations: unknown): string | null {
    const entries = toArray<any>(batchAllocations);
    return readText(entries[0]?.BATCHNAME);
  }


  /** See TallyInventoryEntry.rateUnit's doc comment — the unit half of a
   *  RATE value like "65.00/kgs". Null when the raw text has no "/" at
   *  all (no unit recorded), not just when RATE itself is absent. */
  private readRateUnit(rate: unknown): string | null {
    const raw = readText(rate);
    if (!raw || !raw.includes('/')) return null;
    const unit = raw.slice(raw.indexOf('/') + 1).trim();
    return unit || null;
  }

  /**
   * Added 2026-09-05 alongside parseTallyForeignAmount. Prefers the party
   * ledger entry (the one line every voucher has, representing the total)
   * when it resolved a foreign currency; falls back to the first OTHER
   * entry that did, since a voucher's party line can itself be domestic
   * while a specific expense/income line is genuinely foreign (e.g. a
   * dollar-denominated subscription booked against an INR party ledger).
   * Returns {null, null} — "assume INR" — when nothing in the voucher
   * carried a recognized foreign symbol.
   */
  private detectVoucherCurrency(
    foreignByEntry: Map<object, ReturnType<typeof parseTallyForeignAmount>>,
    partyLedgerName: string | null,
  ): { currencyCode: string | null; exchangeRate: number | null } {
    let partyMatch: ReturnType<typeof parseTallyForeignAmount> | null = null;
    for (const [entry, foreign] of foreignByEntry) {
      if (foreign.currencyCode === null) continue;
      if (partyLedgerName && readText((entry as any)?.LEDGERNAME) === partyLedgerName) {
        partyMatch = foreign;
        break;
      }
      if (!partyMatch) partyMatch = foreign;
    }
    return partyMatch
      ? { currencyCode: partyMatch.currencyCode, exchangeRate: partyMatch.exchangeRate }
      : { currencyCode: null, exchangeRate: null };
  }

  /**
   * Dr/Cr resolution. Tally's AMOUNT sign is only meaningful alongside
   * ISDEEMEDPOSITIVE, so never assume "negative == credit":
   *   - deemed-positive ledgers (party in a sale): negative amount == debit.
   *   - We therefore key off ISDEEMEDPOSITIVE when present, and fall back to the
   *     raw sign only when the flag is missing.
   */
  private resolveIsDebit(amount: number | null, isDeemedPositive: boolean | null): boolean | null {
    if (isDeemedPositive !== null) {
      // Convention: a deemed-positive line with a negative amount is a debit.
      if (amount === null) return isDeemedPositive ? false : true;
      return amount < 0;
    }
    if (amount === null) return null;
    return amount < 0; // best-effort fallback
  }

  // ── Navigation helpers ────────────────────────────────────────────────────

  /** Safe nested get across an all-uppercase Tally tag path. */
  private get(obj: any, path: string[]): any {
    return path.reduce((acc, key) => (acc == null ? acc : acc[key]), obj);
  }

  /**
   * Pull the array of objects out of a collection response, regardless of
   * whether Tally nested them under BODY.DATA.COLLECTION or returned a single
   * object vs many.
   */
  private collectionItems(envelope: any, objectTag: string): any[] {
    const collection =
      this.get(envelope, ['BODY', 'DATA', 'COLLECTION']) ??
      this.get(envelope, ['BODY', 'DATA']) ??
      {};
    // Collection may itself be an array (rare) — flatten.
    const collections = toArray<any>(collection);
    const items: any[] = [];
    for (const col of collections) {
      items.push(...toArray<any>(col?.[objectTag]));
    }
    return items;
  }

  // ── Empty / error detection ───────────────────────────────────────────────

  private isEmptyEnvelope(xml: string): boolean {
    const stripped = xml.replace(/<\?xml[^>]*\?>/i, '').trim();
    return /^<ENVELOPE\s*\/>$/i.test(stripped) || /^<ENVELOPE\s*>\s*<\/ENVELOPE>$/i.test(stripped);
  }

  /** Regex scan for <LINEERROR> before/independent of a full parse. */
  private extractLineError(xml: string): string | null {
    const m = xml.match(/<LINEERROR>([\s\S]*?)<\/LINEERROR>/i);
    return m ? m[1].trim() : null;
  }

  /** Structured error lookup after parsing. */
  private findParsedError(envelope: any): string | null {
    const desc = this.get(envelope, ['BODY', 'DESC']);
    const lineError = readText(desc?.LINEERROR);
    if (lineError) return lineError;

    // Some builds report failures via HEADER.STATUS=0 with a DESC message.
    const status = readText(this.get(envelope, ['HEADER', 'STATUS']));
    if (status === '0') {
      const respDesc = readText(this.get(envelope, ['BODY', 'DESC', 'CMPINFO'])) ?? null;
      if (respDesc) return `status 0 (${respDesc})`;
    }
    return null;
  }
}
