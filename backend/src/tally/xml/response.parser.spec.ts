import { TallyResponseException } from '../exceptions/tally.exceptions';
import { TallyResponseParser } from './response.parser';

describe('TallyResponseParser', () => {
  let parser: TallyResponseParser;

  beforeEach(() => {
    parser = new TallyResponseParser();
  });

  describe('empty responses', () => {
    it('treats <ENVELOPE></ENVELOPE> as zero records, not an error', () => {
      expect(parser.parse('<ENVELOPE></ENVELOPE>').meta.isEmpty).toBe(true);
      expect(parser.mapVouchers('<ENVELOPE></ENVELOPE>')).toEqual([]);
      expect(parser.mapCompanies('<ENVELOPE></ENVELOPE>')).toEqual([]);
      expect(parser.mapLedgers('<ENVELOPE></ENVELOPE>')).toEqual([]);
    });

    it('treats a self-closed <ENVELOPE/> (with declaration) as empty', () => {
      const xml = '<?xml version="1.0" encoding="UTF-8"?><ENVELOPE/>';
      expect(parser.parse(xml).meta.isEmpty).toBe(true);
    });
  });

  describe('error responses', () => {
    it('throws on a <LINEERROR> payload returned with HTTP 200', () => {
      const xml =
        '<ENVELOPE><HEADER><STATUS>0</STATUS></HEADER>' +
        "<BODY><DESC><LINEERROR>Could not find Report 'XYZ'!</LINEERROR></DESC></BODY></ENVELOPE>";
      expect(() => parser.parse(xml)).toThrow(TallyResponseException);
      expect(() => parser.parse(xml)).toThrow(/Could not find Report/);
    });

    it('throws when the response is not a Tally envelope (wrong server on the port)', () => {
      expect(() => parser.parse('<html><body>502 Bad Gateway</body></html>')).toThrow(
        TallyResponseException,
      );
      expect(() => parser.parse('Connection refused')).toThrow(TallyResponseException);
    });
  });

  describe('mapCompanies', () => {
    it('handles a single company (object, not array)', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<COMPANY><NAME>ABC Ltd</NAME><STARTINGFROM>20240401</STARTINGFROM></COMPANY>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const companies = parser.mapCompanies(xml);
      expect(companies).toHaveLength(1);
      expect(companies[0]).toMatchObject({ name: 'ABC Ltd', startingFrom: '20240401' });
    });

    it('handles multiple companies (array)', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<COMPANY><NAME>ABC Ltd</NAME></COMPANY>' +
        '<COMPANY><NAME>XYZ &amp; Sons</NAME></COMPANY>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const companies = parser.mapCompanies(xml);
      expect(companies.map((c) => c.name)).toEqual(['ABC Ltd', 'XYZ & Sons']);
    });
  });

  describe('mapLedgers', () => {
    // Regression coverage for a real bug: VERIFIED live 2026-11-10 — a real
    // 8,195-ledger LEDGERS fetch against AJP IMPEX PRIVATE LIMITED (From
    // 25 ) started throwing "Entity expansion limit exceeded: 1001 > 1000"
    // the moment htmlEntities:true (added this same pass, see this parser's
    // config doc comment) started counting every `&#4;`/`&#13;`/`&#10;`
    // across the whole response toward fast-xml-parser's shared, 1,000-
    // expansion anti-DoS counter — a limit sane for arbitrary untrusted
    // internet XML, not a real company's Ledgers collection. 1,100 ledgers
    // here (each with one `&#4;`-prefixed PARENT) comfortably exceeds the
    // OLD default limit while staying cheap to construct/run, proving the
    // raised processEntities.maxTotalExpansions actually takes effect
    // rather than just being present in the options object.
    it('parses a collection whose entity count exceeds fast-xml-parser\'s default 1,000-expansion anti-DoS limit, now that it\'s been raised', () => {
      const COUNT = 1100;
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        Array.from(
          { length: COUNT },
          (_, i) => `<LEDGER><NAME>Ledger ${i}</NAME><PARENT>&#4; Primary</PARENT></LEDGER>`,
        ).join('') +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const ledgers = parser.mapLedgers(xml);
      expect(ledgers).toHaveLength(COUNT);
      expect(ledgers[0].parent).toBe('Primary');
      expect(ledgers[COUNT - 1].parent).toBe('Primary');
    });

    it('parses description, balances and AlterID, tolerating omitted tags', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER><NAME>Cash</NAME><PARENT>Cash-in-Hand</PARENT><DESCRIPTION>Petty cash</DESCRIPTION>' +
        '<OPENINGBALANCE>1000.00</OPENINGBALANCE><CLOSINGBALANCE>-2500.50</CLOSINGBALANCE><ALTERID>42</ALTERID></LEDGER>' +
        '<LEDGER><NAME>Sales</NAME></LEDGER>' + // no parent/description/balances/alterid
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const ledgers = parser.mapLedgers(xml);
      expect(ledgers).toHaveLength(2);
      const enrichmentFieldsBlank = {
        gstin: null,
        gstRegistrationType: null,
        gstPlaceOfSupply: null,
        panNumber: null,
        email: null,
        phone: null,
        mobile: null,
        billingAddress: null,
        billingState: null,
        billingCountry: null,
        billingPincode: null,
        bankName: null,
        bankAccountNumber: null,
        ifscCode: null,
        accountHolderName: null,
        branchName: null,
        swiftCode: null,
        bsrCode: null,
        clientCode: null,
        website: null,
        creditLimit: null,
        contactPersonName: null,
        mailingName: null,
        creditPeriod: null,
        masterId: null,
        alias: null,
        itemType: null,
        typeOfSupply: null,
        gstApplicability: null,
        hsnCode: null,
        hsnDescription: null,
        gstRate: null,
        gstTaxability: null,
        itcIneligible: null,
        gstRateDetails: [],
        cgstRate: null,
        sgstRate: null,
        igstRate: null,
        hsnSourceOfDetails: null,
        gstSourceOfDetails: null,
        hsnClassificationName: null,
        reverseChargeApplicable: null,
        isTdsApplicable: null,
        tdsDeducteeType: null,
        tdsSpecialRate: null,
        deductTdsInSameVoucher: false,
        isTcsApplicable: null,
        applyCostCentres: null,
        fax: null,
        emailCc: null,
        notes: null,
        transactionType: null,
        msmeEnterpriseType: null,
        msmeUdyamRegistrationNumber: null,
        msmeActivityType: null,
        defaultWhatsAppContactLabel: null,
        defaultWhatsAppNumber: null,
        additionalAddresses: [],
        currencyCode: 'INR',
      };
      expect(ledgers[0]).toEqual({
        name: 'Cash',
        parent: 'Cash-in-Hand',
        description: 'Petty cash',
        openingBalance: 1000,
        closingBalance: -2500.5,
        alterId: 42,
        reservedName: null,
        ...enrichmentFieldsBlank,
      });
      expect(ledgers[1]).toEqual({
        name: 'Sales',
        parent: null,
        description: null,
        openingBalance: null,
        closingBalance: null,
        alterId: null,
        reservedName: null,
        ...enrichmentFieldsBlank,
      });
    });

    it('parses PAN/contact/address/bank fields, joining multi-line address into one string', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER><NAME>ABC Traders</NAME>' +
        '<INCOMETAXNUMBER>AAAAA1111A</INCOMETAXNUMBER>' +
        '<EMAIL>ap@abctraders.com</EMAIL>' +
        '<LEDGERPHONE>044-12345678</LEDGERPHONE>' +
        '<LEDGERMOBILE>9876543210</LEDGERMOBILE>' +
        '<ADDRESS.LIST><ADDRESS>50 Kovil Street</ADDRESS><ADDRESS>Anna Nagar</ADDRESS></ADDRESS.LIST>' +
        '<LEDSTATENAME>Tamil Nadu</LEDSTATENAME>' +
        '<COUNTRYNAME>India</COUNTRYNAME>' +
        '<PINCODE>600040</PINCODE>' +
        // Legacy flat scalar — still read as a fallback when
        // PAYMENTDETAILS.LIST is absent (see the tests below for the
        // now-preferred source).
        '<BANKDETAILS>000123456789</BANKDETAILS>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';

      const [ledger] = parser.mapLedgers(xml);
      expect(ledger.panNumber).toBe('AAAAA1111A');
      expect(ledger.email).toBe('ap@abctraders.com');
      expect(ledger.phone).toBe('044-12345678');
      expect(ledger.mobile).toBe('9876543210');
      expect(ledger.billingAddress).toBe('50 Kovil Street\nAnna Nagar');
      expect(ledger.billingState).toBe('Tamil Nadu');
      expect(ledger.billingCountry).toBe('India');
      expect(ledger.billingPincode).toBe('600040');
      // No PAYMENTDETAILS.LIST on this ledger — bankName has no source,
      // bankAccountNumber falls back to the legacy flat field.
      expect(ledger.bankName).toBeNull();
      expect(ledger.bankAccountNumber).toBe('000123456789');
    });

    it('parses Website/CreditLimit/LedgerContact, null when the ledger carries none', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER><NAME>Sachin</NAME>' +
        '<WEBSITE>ssss123.com</WEBSITE>' +
        '<CREDITLIMIT>36000.00</CREDITLIMIT>' +
        '<LEDGERCONTACT>RR Patil</LEDGERCONTACT>' +
        '</LEDGER>' +
        '<LEDGER><NAME>No Extras</NAME></LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';

      const [withExtras, withoutExtras] = parser.mapLedgers(xml);
      expect(withExtras.website).toBe('ssss123.com');
      expect(withExtras.creditLimit).toBe(36000);
      expect(withExtras.contactPersonName).toBe('RR Patil');
      expect(withoutExtras.website).toBeNull();
      expect(withoutExtras.creditLimit).toBeNull();
      expect(withoutExtras.contactPersonName).toBeNull();
    });

    it('prefers PAYMENTDETAILS.LIST over the legacy flat BANKDETAILS field for a vendors real payment bank details', () => {
      // Real shape confirmed live 2026-09-05 against 452 real Sundry
      // Creditor ledgers (COREDGE.IO INDIA PRIVATE LIMITED) — the flat
      // BANKDETAILS field was dead (0/452 populated) while this list
      // carried real bank name/account/IFSC for dozens of vendors.
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER><NAME>Accelero Consultants</NAME>' +
        '<BANKDETAILS>OLD-STALE-NUMBER</BANKDETAILS>' +
        '<PAYMENTDETAILS.LIST>' +
        '<IFSCODE>HDFC0000968</IFSCODE>' +
        '<BANKNAME>HDFC Bank (India)</BANKNAME>' +
        '<ACCOUNTNUMBER>50200048489591</ACCOUNTNUMBER>' +
        '<PAYMENTFAVOURING>Accelero Consultants</PAYMENTFAVOURING>' +
        '<TRANSACTIONNAME>Primary</TRANSACTIONNAME>' +
        '</PAYMENTDETAILS.LIST>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';

      const [ledger] = parser.mapLedgers(xml);
      expect(ledger.bankName).toBe('HDFC Bank (India)');
      expect(ledger.bankAccountNumber).toBe('50200048489591');
      expect(ledger.ifscCode).toBe('HDFC0000968');
      expect(ledger.accountHolderName).toBe('Accelero Consultants');
    });

    it('picks the entry marked Primary when a ledger has multiple PAYMENTDETAILS.LIST entries', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER><NAME>Multi Bank Vendor</NAME>' +
        '<PAYMENTDETAILS.LIST>' +
        '<BANKNAME>Secondary Bank</BANKNAME><ACCOUNTNUMBER>111</ACCOUNTNUMBER>' +
        '<TRANSACTIONNAME>Escrow</TRANSACTIONNAME>' +
        '</PAYMENTDETAILS.LIST>' +
        '<PAYMENTDETAILS.LIST>' +
        '<BANKNAME>Primary Bank</BANKNAME><ACCOUNTNUMBER>222</ACCOUNTNUMBER>' +
        '<TRANSACTIONNAME>Primary</TRANSACTIONNAME>' +
        '</PAYMENTDETAILS.LIST>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';

      const [ledger] = parser.mapLedgers(xml);
      expect(ledger.bankName).toBe('Primary Bank');
      expect(ledger.bankAccountNumber).toBe('222');
    });

    it('falls back to the first PAYMENTDETAILS.LIST entry when none is marked Primary', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER><NAME>No Primary Flag Vendor</NAME>' +
        '<PAYMENTDETAILS.LIST>' +
        '<BANKNAME>First Bank</BANKNAME><ACCOUNTNUMBER>333</ACCOUNTNUMBER>' +
        '</PAYMENTDETAILS.LIST>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';

      const [ledger] = parser.mapLedgers(xml);
      expect(ledger.bankName).toBe('First Bank');
      expect(ledger.bankAccountNumber).toBe('333');
    });

    it('picks the GSTIN off the last LEDGSTREGDETAILS.LIST entry that actually has one, not just the last entry outright', () => {
      // Real shape observed live: a ledger can carry multiple registration
      // history entries (state changes, re-registrations) — some with no
      // GSTIN at all (pre-GST-registration history), listed chronologically.
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER><NAME>NMDC Data Centre</NAME>' +
        '<LEDGSTREGDETAILS.LIST><APPLICABLEFROM>20200401</APPLICABLEFROM>' +
        '<GSTREGISTRATIONTYPE>Regular</GSTREGISTRATIONTYPE></LEDGSTREGDETAILS.LIST>' +
        '<LEDGSTREGDETAILS.LIST><APPLICABLEFROM>20240331</APPLICABLEFROM>' +
        '<GSTREGISTRATIONTYPE>Regular</GSTREGISTRATIONTYPE>' +
        '<PLACEOFSUPPLY>Maharashtra</PLACEOFSUPPLY>' +
        '<GSTIN>27AAGCN6348H1Z6</GSTIN></LEDGSTREGDETAILS.LIST>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';

      const [ledger] = parser.mapLedgers(xml);
      expect(ledger.gstin).toBe('27AAGCN6348H1Z6');
    });

    it('leaves gstin null when a ledger has LEDGSTREGDETAILS.LIST entries but none carry a GSTIN', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER><NAME>No GST Yet</NAME>' +
        '<LEDGSTREGDETAILS.LIST><APPLICABLEFROM>20200401</APPLICABLEFROM></LEDGSTREGDETAILS.LIST>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';

      const [ledger] = parser.mapLedgers(xml);
      expect(ledger.gstin).toBeNull();
    });

    it('leaves gstin null (not throwing) when a ledger has no LEDGSTREGDETAILS.LIST at all', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION><LEDGER><NAME>Plain</NAME></LEDGER></COLLECTION></DATA></BODY></ENVELOPE>';
      const [ledger] = parser.mapLedgers(xml);
      expect(ledger.gstin).toBeNull();
    });

    it('leaves the enrichment fields null when a ledger has no bank/address details on file, rather than throwing', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION><LEDGER><NAME>Plain Ledger</NAME></LEDGER></COLLECTION></DATA></BODY></ENVELOPE>';
      const [ledger] = parser.mapLedgers(xml);
      expect(ledger.billingAddress).toBeNull();
      expect(ledger.bankName).toBeNull();
      expect(ledger.bankAccountNumber).toBeNull();
      expect(ledger.ifscCode).toBeNull();
      expect(ledger.accountHolderName).toBeNull();
    });

    it('captures RESERVEDNAME for Tally system-computed ledgers (e.g. Profit & Loss A/c), null for ordinary ones', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER NAME="Profit &amp; Loss A/c" RESERVEDNAME="Profit &amp; Loss A/c"><ALTERID>7</ALTERID></LEDGER>' +
        '<LEDGER NAME="Cash" RESERVEDNAME=""><ALTERID>8</ALTERID></LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const ledgers = parser.mapLedgers(xml);
      expect(ledgers.map((l) => ({ name: l.name, reservedName: l.reservedName }))).toEqual([
        { name: 'Profit & Loss A/c', reservedName: 'Profit & Loss A/c' },
        { name: 'Cash', reservedName: null },
      ]);
    });

    // masterId/alias/branchName/swiftCode/bsrCode/HSN/GST fields added
    // 2026-11-04 — real, non-synthetic data: VERIFIED live against AJP IMPEX
    // PRIVATE LIMITED (From 25 )'s actual bank ledger "AU SF BANK
    // A/C-2502263464485927" (MasterID 38264, alias "5927", Branch "Golf
    // Course Road", IFS Code "AUBL0002634", SWIFT Code "AUBLINBBXXX", A/c
    // Holder's Name "AJP IMPEX PVT LTD", BSR Code "002634") — tested with an
    // EMPTY PAYMENTDETAILS.LIST, matching the real response exactly, to
    // prove ifscCode/accountHolderName correctly fall back to the flat
    // IFSCODE/BANKACCHOLDERNAME fields rather than staying null.
    it('parses a real bank ledger: masterId, alias (from LANGUAGENAME.LIST, not a flat ALIAS field), and bank-configuration fields with PAYMENTDETAILS.LIST empty', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER NAME="AU SF BANK A/C-2502263464485927" RESERVEDNAME="">' +
        '<BRANCHNAME>Golf Course Road</BRANCHNAME>' +
        '<IFSCODE>AUBL0002634</IFSCODE>' +
        '<BANKACCHOLDERNAME>AJP IMPEX PVT LTD</BANKACCHOLDERNAME>' +
        '<SWIFTCODE>AUBLINBBXXX</SWIFTCODE>' +
        '<BANKBSRCODE>002634</BANKBSRCODE>' +
        '<MASTERID>38264</MASTERID>' +
        '<PAYMENTDETAILS.LIST>     </PAYMENTDETAILS.LIST>' +
        // Real response shape: a self-closing, empty <CLIENTCODE/> tag —
        // CLIENTCODE is a genuine field on this live ledger, just unset
        // (confirmed via a direct wildcard NATIVEMETHOD=* dump, and via a
        // company-wide scan that found it unset on all 8,195 real ledgers).
        '<CLIENTCODE/>' +
        '<LANGUAGENAME.LIST><NAME.LIST><NAME>AU SF BANK A/C-2502263464485927</NAME><NAME>5927</NAME></NAME.LIST></LANGUAGENAME.LIST>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const [ledger] = parser.mapLedgers(xml);
      expect(ledger.masterId).toBe(38264);
      expect(ledger.alias).toBe('5927');
      expect(ledger.branchName).toBe('Golf Course Road');
      expect(ledger.swiftCode).toBe('AUBLINBBXXX');
      expect(ledger.bsrCode).toBe('002634');
      // Fell back to the flat fields, NOT left null, despite PAYMENTDETAILS.LIST being empty.
      expect(ledger.ifscCode).toBe('AUBL0002634');
      expect(ledger.accountHolderName).toBe('AJP IMPEX PVT LTD');
      // Real field, genuinely unset on this live ledger — see the <CLIENTCODE/> comment above.
      expect(ledger.clientCode).toBeNull();
    });

    it('reads a populated CLIENTCODE when Tally has one (no live ledger has one yet, but the field is real)', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER NAME="Some Bank A/c" RESERVEDNAME="">' +
        '<CLIENTCODE>CL-00123</CLIENTCODE>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const [ledger] = parser.mapLedgers(xml);
      expect(ledger.clientCode).toBe('CL-00123');
    });

    it('returns null alias for a ledger with only one LANGUAGENAME.LIST entry (no alias set)', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER NAME="20101 10 AMP 1 WAY SWITCH -FIANA" RESERVEDNAME="">' +
        '<LANGUAGENAME.LIST><NAME.LIST><NAME>20101 10 AMP 1 WAY SWITCH -FIANA</NAME></NAME.LIST></LANGUAGENAME.LIST>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const [ledger] = parser.mapLedgers(xml);
      expect(ledger.alias).toBeNull();
    });

    // VERIFIED live against the same real switch ledger — a Ledger can carry
    // its OWN HSN/GST classification exactly like a Stock Item, for a
    // company that posts GST-rated income/expense directly through a ledger
    // rather than a Stock Item. CGST 14 + SGST/UTGST 14 + IGST 28 matches
    // Tally's own UI exactly ("GST Rate: 28%").
    it('parses a real ledger carrying its own HSN/GST classification like a Stock Item', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER NAME="20101 10 AMP 1 WAY SWITCH -FIANA" RESERVEDNAME="">' +
        '<GSTTYPEOFSUPPLY>Services</GSTTYPEOFSUPPLY>' +
        '<GSTDETAILS.LIST><TAXABILITY>Taxable</TAXABILITY>' +
        '<STATEWISEDETAILS.LIST><STATENAME>Any</STATENAME>' +
        '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>CGST</GSTRATEDUTYHEAD><GSTRATE>14</GSTRATE></RATEDETAILS.LIST>' +
        '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>SGST/UTGST</GSTRATEDUTYHEAD><GSTRATE>14</GSTRATE></RATEDETAILS.LIST>' +
        '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>IGST</GSTRATEDUTYHEAD><GSTRATE>28</GSTRATE></RATEDETAILS.LIST>' +
        '</STATEWISEDETAILS.LIST></GSTDETAILS.LIST>' +
        '<HSNDETAILS.LIST><HSNCODE>8536</HSNCODE><HSN>SOCKET</HSN></HSNDETAILS.LIST>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const [ledger] = parser.mapLedgers(xml);
      expect(ledger.hsnCode).toBe('8536');
      expect(ledger.hsnDescription).toBe('SOCKET');
      expect(ledger.gstTaxability).toBe('Taxable');
      expect(ledger.gstRate).toBe(28);
      expect(ledger.itemType).toBe('service');
      expect(ledger.gstRateDetails).toEqual([
        { dutyHead: 'CGST', rate: 14, valuationType: null },
        { dutyHead: 'SGST/UTGST', rate: 14, valuationType: null },
        { dutyHead: 'IGST', rate: 28, valuationType: null },
      ]);
    });

    // TDS/TCS/MSME/contact fields below added 2026-11-11 for Customer.xlsx/
    // Vendor.xlsx — VERIFIED live against real Sundry Debtor/Creditor
    // ledgers on AJP IMPEX PRIVATE LIMITED (From 25 ), see
    // EnvelopeBuilder.buildLedgersRequest's doc comment for the full
    // evidence. Each example below reproduces the exact real shape found.
    it('parses ISTDSAPPLICABLE/TDSDEDUCTEETYPE/TDSDEDUCTEESPECIALRATE (real ledger "BEST TRANS LOGISTICS", MasterID 44664)', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER><NAME>BEST TRANS LOGISTICS</NAME>' +
        '<ISTDSAPPLICABLE>Yes</ISTDSAPPLICABLE>' +
        '<TDSDEDUCTEETYPE>Individual/HUF - Resident</TDSDEDUCTEETYPE>' +
        '<TDSDEDUCTEESPECIALRATE>0</TDSDEDUCTEESPECIALRATE>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const [ledger] = parser.mapLedgers(xml);
      expect(ledger.isTdsApplicable).toBe(true);
      expect(ledger.tdsDeducteeType).toBe('Individual/HUF - Resident');
      expect(ledger.tdsSpecialRate).toBe(0);
    });

    // A real bug found live: an empty `<DEDUCTINSAMEVCHRULES.LIST>   </...>`
    // tag (no rule configured) parses to a whitespace STRING, not an empty
    // array — a naive toArray(...).length > 0 check was true for every
    // single one of 8,195 real ledgers, including ones with no rule at all.
    it('reports deductTdsInSameVoucher true only when the list genuinely has a rule entry, not for an empty-but-present tag', () => {
      const withRule =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER><NAME>Has Rule</NAME>' +
        '<DEDUCTINSAMEVCHRULES.LIST><NATUREOFPAYMENT>&#4; All Items</NATUREOFPAYMENT></DEDUCTINSAMEVCHRULES.LIST>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const withoutRule =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER><NAME>No Rule</NAME>' +
        '<DEDUCTINSAMEVCHRULES.LIST>   </DEDUCTINSAMEVCHRULES.LIST>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      expect(parser.mapLedgers(withRule)[0].deductTdsInSameVoucher).toBe(true);
      expect(parser.mapLedgers(withoutRule)[0].deductTdsInSameVoucher).toBe(false);
    });

    it('parses ISTCSAPPLICABLE (real ledger "Daalchini Technologies Private Limited(NEW)", MasterID 3288)', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER><NAME>Daalchini Technologies Private Limited(NEW)</NAME>' +
        '<ISTCSAPPLICABLE>Yes</ISTCSAPPLICABLE>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const [ledger] = parser.mapLedgers(xml);
      expect(ledger.isTcsApplicable).toBe(true);
    });

    it('parses ISCOSTCENTRESON/LEDGERFAX/EMAILCC/NARRATION (real ledgers, MasterIDs 16050/2571/2881/15623)', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER><NAME>1000 Ltr Plasto Tank 4 Layer</NAME><ISCOSTCENTRESON>Yes</ISCOSTCENTRESON></LEDGER>' +
        '<LEDGER><NAME>3M ELECTRO &amp; COMMUNICATION INDIA -TAMIL NADU</NAME><LEDGERFAX>91-413-2279403</LEDGERFAX></LEDGER>' +
        '<LEDGER><NAME>Awfis Space Solutions Pvt. Ltd. (Cp)</NAME><EMAILCC>ashutosh.Sharma@awfis.com</EMAILCC></LEDGER>' +
        '<LEDGER><NAME>Land-Plot CP3</NAME><NARRATION>New Property-Plot CP-3</NARRATION></LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const [tank, electro, awfis, land] = parser.mapLedgers(xml);
      expect(tank.applyCostCentres).toBe(true);
      expect(electro.fax).toBe('91-413-2279403');
      expect(awfis.emailCc).toBe('ashutosh.Sharma@awfis.com');
      expect(land.notes).toBe('New Property-Plot CP-3');
    });

    it('picks the latest MSMEREGISTRATIONDETAILS.LIST entry that has an enterprise type (real ledger "AJP IMPEX PRIVATE LIMITED-Bhiwadi", MasterID 39271)', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER><NAME>AJP IMPEX PRIVATE LIMITED-Bhiwadi</NAME>' +
        '<MSMEREGISTRATIONDETAILS.LIST>' +
        '<FROMDATE>20250401</FROMDATE>' +
        '<ENTERPRISETYPE>Micro</ENTERPRISETYPE>' +
        '<UDYAMREGNUMBER>UDYAM-HR-05-0023635</UDYAMREGNUMBER>' +
        '<MSMEACTIVITYTYPE>Manufacturing</MSMEACTIVITYTYPE>' +
        '</MSMEREGISTRATIONDETAILS.LIST>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const [ledger] = parser.mapLedgers(xml);
      expect(ledger.msmeEnterpriseType).toBe('Micro');
      expect(ledger.msmeUdyamRegistrationNumber).toBe('UDYAM-HR-05-0023635');
      expect(ledger.msmeActivityType).toBe('Manufacturing');
    });

    // CONTACTDETAILS.LIST's NAME is a label (e.g. "Primary Mobile No.") that
    // marks WHICH of this ledger's other contact fields is flagged as the
    // default WhatsApp contact — real ledger "1000 Ltr Plasto Tank 4 Layer",
    // MasterID 16050, genuinely has a blank PHONENUMBER of its own (unlike
    // the real populated case below — see TallyLedger.defaultWhatsAppNumber's
    // doc comment for the live correction this distinction fixes).
    it('reads the default WhatsApp contact LABEL from CONTACTDETAILS.LIST; leaves defaultWhatsAppNumber null when PHONENUMBER is genuinely blank', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER><NAME>1000 Ltr Plasto Tank 4 Layer</NAME>' +
        '<CONTACTDETAILS.LIST>' +
        '<NAME>Primary Mobile No.</NAME><PHONENUMBER/><COUNTRYISDCODE>+91</COUNTRYISDCODE>' +
        '<ISDEFAULTWHATSAPPNUM>Yes</ISDEFAULTWHATSAPPNUM>' +
        '</CONTACTDETAILS.LIST>' +
        '</LEDGER>' +
        '<LEDGER><NAME>No WhatsApp Default</NAME>' +
        '<CONTACTDETAILS.LIST>   </CONTACTDETAILS.LIST>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const [withDefault, withoutDefault] = parser.mapLedgers(xml);
      expect(withDefault.defaultWhatsAppContactLabel).toBe('Primary Mobile No.');
      expect(withDefault.defaultWhatsAppNumber).toBeNull();
      expect(withoutDefault.defaultWhatsAppContactLabel).toBeNull();
      expect(withoutDefault.defaultWhatsAppNumber).toBeNull();
    });

    // Added 2026-11-18 — folds the ledger.mobile fallback directly into
    // the parser (previously lived only in the Zoho mapper layer, so Tally
    // Direct's own raw Customer/Vendor export never saw it). Real live
    // shape: an explicit "Primary Mobile No." label with a blank own
    // PHONENUMBER, but this ledger's own LEDGERMOBILE is set.
    it('falls back to this ledger\'s own LEDGERMOBILE for the literal "Primary Mobile No." label when the contact has no number of its own', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER><NAME>Has Mobile</NAME>' +
        '<LEDGERMOBILE>9876543210</LEDGERMOBILE>' +
        '<CONTACTDETAILS.LIST>' +
        '<NAME>Primary Mobile No.</NAME><PHONENUMBER/><COUNTRYISDCODE>+91</COUNTRYISDCODE>' +
        '<ISDEFAULTWHATSAPPNUM>Yes</ISDEFAULTWHATSAPPNUM>' +
        '</CONTACTDETAILS.LIST>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const [ledger] = parser.mapLedgers(xml);
      expect(ledger.defaultWhatsAppNumber).toBe('9876543210');
    });

    // Real live shape — "3MELECTRO & COMM I (BANGLORE)", MasterID 2569:
    // CONTACTDETAILS.LIST is completely empty (never touched at all), yet
    // Tally's own Ledger Alteration screen still shows "Default WhatsApp
    // No.: Primary Mobile No. (+91-9886662075)" — Tally's own implicit
    // default, applied with no explicit record written.
    it('falls back to LEDGERMOBILE when CONTACTDETAILS.LIST is completely empty — Tally\'s own implicit default', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER><NAME>3MELECTRO &amp; COMM I (BANGLORE)</NAME>' +
        '<LEDGERMOBILE>9886662075</LEDGERMOBILE>' +
        '<CONTACTDETAILS.LIST>   </CONTACTDETAILS.LIST>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const [ledger] = parser.mapLedgers(xml);
      expect(ledger.defaultWhatsAppContactLabel).toBeNull();
      expect(ledger.defaultWhatsAppNumber).toBe('9886662075');
    });

    // Real live shape — RICO AUTO INDUSTRIES LTD., MasterID 5266: the
    // CONTACTDETAILS entry's own PHONENUMBER IS populated here (contrary to
    // the "always blank" assumption the test above's fixture models), and
    // matches exactly what Tally's own Ledger Alteration screen shows:
    // "Default WhatsApp No.: Primary Mobile No. (+91-0124-2824000)".
    it('resolves defaultWhatsAppNumber from the contact entry\'s own PHONENUMBER+COUNTRYISDCODE when populated', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER><NAME>RICO AUTO INDUSTRIES LTD.</NAME>' +
        '<CONTACTDETAILS.LIST>' +
        '<NAME>Primary Mobile No.</NAME><PHONENUMBER>0124-2824000</PHONENUMBER>' +
        '<COUNTRYISDCODE>+91</COUNTRYISDCODE><ISDEFAULTWHATSAPPNUM>Yes</ISDEFAULTWHATSAPPNUM>' +
        '</CONTACTDETAILS.LIST>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const [ledger] = parser.mapLedgers(xml);
      expect(ledger.defaultWhatsAppNumber).toBe('+91-0124-2824000');
    });

    // Real live shape — a user typed the number directly into the contact's
    // NAME field instead of a separate PHONENUMBER (confirmed on several
    // real ledgers, e.g. one literally named "9958505143").
    it('resolves defaultWhatsAppNumber from the label itself when it already looks like a bare number', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER><NAME>ADITYA SALES ( DS )</NAME>' +
        '<CONTACTDETAILS.LIST>' +
        '<NAME>9958505143</NAME><COUNTRYISDCODE>+91</COUNTRYISDCODE>' +
        '<ISDEFAULTWHATSAPPNUM>Yes</ISDEFAULTWHATSAPPNUM>' +
        '</CONTACTDETAILS.LIST>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const [ledger] = parser.mapLedgers(xml);
      expect(ledger.defaultWhatsAppNumber).toBe('9958505143');
    });

    it('leaves defaultWhatsAppNumber null for a real person\'s name with no PHONENUMBER of its own, rather than treating the name as a number', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER><NAME>3F RETAIL PRIVATE LIMITED</NAME>' +
        '<CONTACTDETAILS.LIST>' +
        '<NAME>Saurabhh Sharma</NAME>' +
        '<ISDEFAULTWHATSAPPNUM>Yes</ISDEFAULTWHATSAPPNUM>' +
        '</CONTACTDETAILS.LIST>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const [ledger] = parser.mapLedgers(xml);
      expect(ledger.defaultWhatsAppContactLabel).toBe('Saurabhh Sharma');
      expect(ledger.defaultWhatsAppNumber).toBeNull();
    });

    it('reads DEFAULTTRANSACTIONTYPE from the same PAYMENTDETAILS.LIST entry as bankName/ifscCode (real ledger "3C SALES & SERVICE PRIVATE LIMITED", MasterID 2566)', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER><NAME>3C SALES &amp; SERVICE PRIVATE LIMITED</NAME>' +
        '<PAYMENTDETAILS.LIST>' +
        '<IFSCODE>ICIC0001146</IFSCODE><BANKNAME>ICICI Bank (India)</BANKNAME>' +
        '<ACCOUNTNUMBER>114605001857</ACCOUNTNUMBER><TRANSACTIONNAME>Primary</TRANSACTIONNAME>' +
        '<DEFAULTTRANSACTIONTYPE>Inter Bank Transfer</DEFAULTTRANSACTIONTYPE>' +
        '</PAYMENTDETAILS.LIST>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const [ledger] = parser.mapLedgers(xml);
      expect(ledger.transactionType).toBe('Inter Bank Transfer');
    });

    // A real bug found live, same root cause as deductTdsInSameVoucher's:
    // an empty-but-present `<LEDMULTIADDRESSLIST.LIST>   </...>` tag parses
    // to a whitespace string, not `[]` — a naive toArray(...).map(...) gave
    // every ledger with NO additional addresses one bogus
    // `{addressName: null, address: null}` entry instead of an empty array.
    it('reads real multi-entry LEDMULTIADDRESSLIST.LIST (branch addresses), and returns [] (not a bogus entry) when the tag is empty', () => {
      const withBranches =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER><NAME>Has Branches</NAME>' +
        '<LEDMULTIADDRESSLIST.LIST>' +
        '<ADDRESSNAME>BRANCH OFFICE:-</ADDRESSNAME>' +
        '<ADDRESS.LIST><ADDRESS>Garhi Road, Village Basai</ADDRESS><ADDRESS>Gurgaon</ADDRESS></ADDRESS.LIST>' +
        '</LEDMULTIADDRESSLIST.LIST>' +
        '<LEDMULTIADDRESSLIST.LIST>' +
        '<ADDRESSNAME>U.P Bo</ADDRESSNAME>' +
        '<ADDRESS.LIST><ADDRESS>Vijay Roadways Compound</ADDRESS></ADDRESS.LIST>' +
        '</LEDMULTIADDRESSLIST.LIST>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const noBranches =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER><NAME>No Branches</NAME>' +
        '<LEDMULTIADDRESSLIST.LIST>   </LEDMULTIADDRESSLIST.LIST>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const [withLedger] = parser.mapLedgers(withBranches);
      expect(withLedger.additionalAddresses).toMatchObject([
        { addressName: 'BRANCH OFFICE:-', address: 'Garhi Road, Village Basai\nGurgaon' },
        { addressName: 'U.P Bo', address: 'Vijay Roadways Compound' },
      ]);
      const [withoutLedger] = parser.mapLedgers(noBranches);
      expect(withoutLedger.additionalAddresses).toEqual([]);
    });

    // Real live shape — ARYACORP PRIVATE LIMITED ( GURGAON), MasterID
    // unconfirmed but a real populated additional address: this project
    // previously only captured addressName/address, silently dropping
    // state/country/pincode/GSTIN entirely. See TallyLedger.
    // additionalAddresses' doc comment for the live field-count evidence.
    it('reads state/country/pincode/GSTIN/contact fields from LEDMULTIADDRESSLIST.LIST, not just addressName/address', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<LEDGER><NAME>ARYACORP PRIVATE LIMITED</NAME>' +
        '<LEDMULTIADDRESSLIST.LIST>' +
        '<ADDRESS.LIST><ADDRESS>B -108</ADDRESS><ADDRESS>SECTOR 62</ADDRESS></ADDRESS.LIST>' +
        '<PINCODE>122102</PINCODE>' +
        '<COUNTRYNAME>India</COUNTRYNAME>' +
        '<STATE>Haryana</STATE>' +
        '<CITY>Gurgaon</CITY>' +
        '<ADDRESSNAME>ARYACORP PRIVATE LIMITED</ADDRESSNAME>' +
        '<PARTYGSTIN>06AAACA1234B1Z5</PARTYGSTIN>' +
        '<CONTACTPERSON>Mr. Sharma</CONTACTPERSON>' +
        '<PHONENUMBER>9560713609</PHONENUMBER>' +
        '<EMAIL>contact@aryacorp.com</EMAIL>' +
        '<GSTREGISTRATIONTYPE>Regular</GSTREGISTRATIONTYPE>' +
        '</LEDMULTIADDRESSLIST.LIST>' +
        '</LEDGER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const [ledger] = parser.mapLedgers(xml);
      expect(ledger.additionalAddresses).toEqual([
        {
          addressName: 'ARYACORP PRIVATE LIMITED',
          address: 'B -108\nSECTOR 62',
          state: 'Haryana',
          country: 'India',
          pincode: '122102',
          city: 'Gurgaon',
          contactPerson: 'Mr. Sharma',
          phone: '9560713609',
          mobile: null,
          fax: null,
          email: 'contact@aryacorp.com',
          panNumber: null,
          tinNumber: null,
          cstNumber: null,
          gstin: '06AAACA1234B1Z5',
          gstRegistrationType: 'Regular',
        },
      ]);
    });
  });

  describe('mapGroups', () => {
    // Regression coverage for a real bug: VERIFIED live 2026-11-10 against
    // AJP IMPEX PRIVATE LIMITED (From 25 )'s real "Miscellaneous Expenses"
    // Group — its PARENT field (on ledgers under it) genuinely carries a
    // trailing CRLF that Tally's own XML export emits as `&#13;&#10;`. The
    // shared XMLParser previously left this as literal undecoded text
    // ("Miscellaneous Expenses&#13;&#10;") because fast-xml-parser gates
    // numeric character references behind a SEPARATE `htmlEntities` option
    // that defaults to false — fixed by enabling it (see response.parser.ts's
    // parser config doc comment). Covered here via a Group's own NAME field
    // (same tag type, same parser, easier to construct than reproducing the
    // exact ledger that triggered this) — a real decoded-CRLF name must
    // still come out clean after readText's `.trim()`, not as garbage text.
    it('decodes a real trailing CRLF entity in a NAME field into whitespace that then gets trimmed clean, instead of leaving literal "&#13;&#10;" text', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<GROUP><NAME>Miscellaneous Expenses&#13;&#10;</NAME><PARENT>Indirect Expenses</PARENT></GROUP>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const [group] = parser.mapGroups(xml);
      expect(group.name).toBe('Miscellaneous Expenses');
    });

    it('parses name/parent/alterId/masterId, tolerating an omitted parent (top-level group) and no GST classification', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<GROUP><NAME>Employee</NAME><PARENT>Current Liabilities</PARENT><ALTERID>12</ALTERID><MASTERID>15622</MASTERID></GROUP>' +
        '<GROUP><NAME>Current Liabilities</NAME></GROUP>' + // top-level: no parent
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const groups = parser.mapGroups(xml);
      expect(groups).toEqual([
        {
          name: 'Employee',
          parent: 'Current Liabilities',
          alterId: 12,
          masterId: 15622,
          hsnCode: null,
          hsnDescription: null,
          hsnSourceOfDetails: null,
          hsnClassificationName: null,
          gstRate: null,
          gstTaxability: null,
          itcIneligible: null,
          gstRateDetails: [],
          cgstRate: null,
          sgstRate: null,
          igstRate: null,
          gstSourceOfDetails: null,
          reverseChargeApplicable: null,
          gstApplicability: null,
          currencyCode: 'INR',
        },
        {
          name: 'Current Liabilities',
          parent: null,
          alterId: null,
          masterId: null,
          hsnCode: null,
          hsnDescription: null,
          hsnSourceOfDetails: null,
          hsnClassificationName: null,
          gstRate: null,
          gstTaxability: null,
          itcIneligible: null,
          gstRateDetails: [],
          cgstRate: null,
          sgstRate: null,
          igstRate: null,
          gstSourceOfDetails: null,
          reverseChargeApplicable: null,
          gstApplicability: null,
          currencyCode: 'INR',
        },
      ]);
    });

    // Regression coverage for a Group that explicitly carries its OWN GST
    // classification (not inherited from Company — see TallyGroup's doc
    // comment on why an inherited group correctly parses to all-null
    // instead). A SYNTHETIC example, not a real observed Group — VERIFIED
    // live 2026-11-04 against a real company that every one of its 382 real
    // Groups inherits from Company instead (no Group there actually has this
    // shape); this test exists to cover the code path for a company whose
    // Groups DO override, mirroring the exact GSTDETAILS.LIST shape already
    // verified live for mapStockItems/mapStockGroups — same reader, same
    // nested structure, including the full per-duty-head breakdown.
    it('parses a Group that carries its own explicit GST Rate & Related Details', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<GROUP><NAME>Sales - GST 18%</NAME><PARENT>Sales Accounts</PARENT>' +
        '<ALTERID>901</ALTERID><MASTERID>15622</MASTERID>' +
        '<GSTDETAILS.LIST><TAXABILITY>Taxable</TAXABILITY>' +
        '<STATEWISEDETAILS.LIST><STATENAME>Any</STATENAME>' +
        '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>CGST</GSTRATEDUTYHEAD><GSTRATE>9</GSTRATE></RATEDETAILS.LIST>' +
        '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>SGST/UTGST</GSTRATEDUTYHEAD><GSTRATE>9</GSTRATE></RATEDETAILS.LIST>' +
        '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>IGST</GSTRATEDUTYHEAD><GSTRATE>18</GSTRATE></RATEDETAILS.LIST>' +
        '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>Cess</GSTRATEDUTYHEAD></RATEDETAILS.LIST>' +
        '</STATEWISEDETAILS.LIST></GSTDETAILS.LIST>' +
        '</GROUP>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const groups = parser.mapGroups(xml);
      expect(groups).toEqual([
        {
          name: 'Sales - GST 18%',
          parent: 'Sales Accounts',
          alterId: 901,
          masterId: 15622,
          hsnCode: null,
          hsnDescription: null,
          hsnSourceOfDetails: null,
          hsnClassificationName: null,
          gstRate: 18,
          gstTaxability: 'Taxable',
          itcIneligible: null,
          gstRateDetails: [
            { dutyHead: 'CGST', rate: 9, valuationType: null },
            { dutyHead: 'SGST/UTGST', rate: 9, valuationType: null },
            { dutyHead: 'IGST', rate: 18, valuationType: null },
            { dutyHead: 'Cess', rate: null, valuationType: null },
          ],
          cgstRate: 9,
          sgstRate: 9,
          igstRate: 18,
          gstSourceOfDetails: null,
          reverseChargeApplicable: null,
          gstApplicability: null,
          currencyCode: 'INR',
        },
      ]);
    });

    // gstSourceOfDetails/hsnSourceOfDetails are the "is this inheriting"
    // LABEL itself, read independently of TAXABILITY/HSNCODE — reproduced
    // verbatim against the real Group "Advance for Land-CP3" (MasterID
    // 15622): its one GSTDETAILS.LIST entry has SRCOFGSTDETAILS "As per
    // Company/Group" but genuinely no TAXABILITY tag.
    //
    // itcIneligible is DELIBERATELY null here, even though this same entry
    // carries a literal GSTINELIGIBLEITC="Yes" — a 2026-11-10 fix briefly
    // read this independently of TAXABILITY too (same reasoning as the
    // source-of-details fields), on the assumption it was a real captured
    // decision. Reverted 2026-11-14: a live wildcard dump + a full-company
    // scan (125 real Stock Groups on AJP IMPEX PRIVATE LIMITED) proved
    // GSTINELIGIBLEITC="Yes" on an inheriting entry is a Tally-internal
    // inheritance artifact, not a real per-record flag — every one of the
    // 122 inheriting Stock Groups showed "Yes" while the 3 with their own
    // explicit classification showed a genuinely BLANK tag, the opposite of
    // what a real "is this blocked from ITC" decision would look like. See
    // readLatestGstDetails' own doc comment for the full evidence.
    it('reads gstSourceOfDetails/hsnSourceOfDetails from an INHERITING entry, but NOT itcIneligible (a Tally inheritance artifact, not real data)', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<GROUP><NAME>Advance for Land-CP3</NAME><PARENT>Loans &amp; Advances (Asset)</PARENT><MASTERID>15622</MASTERID>' +
        '<HSNDETAILS.LIST><SRCOFHSNDETAILS>As per Company/Group</SRCOFHSNDETAILS></HSNDETAILS.LIST>' +
        '<GSTDETAILS.LIST><SRCOFGSTDETAILS>As per Company/Group</SRCOFGSTDETAILS>' +
        '<GSTINELIGIBLEITC>Yes</GSTINELIGIBLEITC>' +
        '<STATEWISEDETAILS.LIST><STATENAME>Any</STATENAME>' +
        '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>CGST</GSTRATEDUTYHEAD></RATEDETAILS.LIST>' +
        '</STATEWISEDETAILS.LIST></GSTDETAILS.LIST>' +
        '</GROUP>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      expect(parser.mapGroups(xml)).toEqual([
        {
          name: 'Advance for Land-CP3',
          parent: 'Loans & Advances (Asset)',
          alterId: null,
          masterId: 15622,
          hsnCode: null,
          hsnDescription: null,
          hsnSourceOfDetails: 'As per Company/Group',
          hsnClassificationName: null,
          gstRate: null,
          gstTaxability: null,
          itcIneligible: null,
          gstRateDetails: [],
          cgstRate: null,
          sgstRate: null,
          igstRate: null,
          gstSourceOfDetails: 'As per Company/Group',
          reverseChargeApplicable: null,
          gstApplicability: null,
          currencyCode: 'INR',
        },
      ]);
    });
  });

  describe('remaining master types (2026-09-19 comprehensive-extraction pass)', () => {
    it('mapStockGroups parses name/parent/alterId, and treats an empty Collection as zero records rather than an error — VERIFIED live: this company genuinely has none', () => {
      const populated =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<STOCKGROUP><NAME>Finished Goods</NAME><PARENT>Primary</PARENT><ALTERID>10</ALTERID></STOCKGROUP>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      expect(parser.mapStockGroups(populated)).toEqual([
        {
          name: 'Finished Goods',
          parent: 'Primary',
          alterId: 10,
          masterId: null,
          hsnCode: null,
          hsnDescription: null,
          hsnSourceOfDetails: null,
          hsnClassificationName: null,
          gstRate: null,
          gstTaxability: null,
          itcIneligible: null,
          gstRateDetails: [],
          gstSourceOfDetails: null,
          reverseChargeApplicable: null,
          effectiveGstTaxability: null,
          effectiveGstRate: null,
          effectiveHsnCode: null,
          effectiveGstRateDetails: [],
          effectiveCgstRate: null,
          effectiveSgstRate: null,
          effectiveIgstRate: null,
          currencyCode: 'INR',
        },
      ]);

      const empty = '<ENVELOPE><BODY><DATA><COLLECTION>   </COLLECTION></DATA></BODY></ENVELOPE>';
      expect(parser.mapStockGroups(empty)).toEqual([]);
    });

    // masterId/hsnCode/GST fields added 2026-11-04 — real, non-synthetic
    // data: VERIFIED live against AJP IMPEX PRIVATE LIMITED (From 25 )'s
    // actual Stock Group "Garbage Bags in Kgs." (MasterID 6364, HSN "3923",
    // Taxable, CGST 9 + SGST/UTGST 9 + IGST 18, Cess "Not Applicable" with no
    // rate tag at all) — see TallyStockGroup's doc comment.
    it('mapStockGroups parses a real, explicitly GST-classified Stock Group (masterId/hsnCode/gstRate/gstTaxability/gstRateDetails)', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<STOCKGROUP><NAME>Garbage Bags in Kgs.</NAME><PARENT>Consumables</PARENT>' +
        '<ALTERID>315664</ALTERID><MASTERID>6364</MASTERID>' +
        '<GSTDETAILS.LIST><TAXABILITY>Taxable</TAXABILITY>' +
        '<STATEWISEDETAILS.LIST><STATENAME>Any</STATENAME>' +
        '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>CGST</GSTRATEDUTYHEAD><GSTRATE>9</GSTRATE></RATEDETAILS.LIST>' +
        '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>SGST/UTGST</GSTRATEDUTYHEAD><GSTRATE>9</GSTRATE></RATEDETAILS.LIST>' +
        '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>IGST</GSTRATEDUTYHEAD><GSTRATE>18</GSTRATE></RATEDETAILS.LIST>' +
        '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>Cess</GSTRATEDUTYHEAD></RATEDETAILS.LIST>' +
        '</STATEWISEDETAILS.LIST></GSTDETAILS.LIST>' +
        '<HSNDETAILS.LIST><HSNCODE>3923</HSNCODE></HSNDETAILS.LIST>' +
        '</STOCKGROUP>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      expect(parser.mapStockGroups(xml)).toEqual([
        {
          name: 'Garbage Bags in Kgs.',
          parent: 'Consumables',
          alterId: 315664,
          masterId: 6364,
          hsnCode: '3923',
          hsnDescription: null,
          hsnSourceOfDetails: null,
          hsnClassificationName: null,
          gstRate: 18,
          gstTaxability: 'Taxable',
          itcIneligible: null,
          gstRateDetails: [
            { dutyHead: 'CGST', rate: 9, valuationType: null },
            { dutyHead: 'SGST/UTGST', rate: 9, valuationType: null },
            { dutyHead: 'IGST', rate: 18, valuationType: null },
            { dutyHead: 'Cess', rate: null, valuationType: null },
          ],
          gstSourceOfDetails: null,
          reverseChargeApplicable: null,
          effectiveGstTaxability: 'Taxable',
          effectiveGstRate: 18,
          effectiveHsnCode: '3923',
          effectiveGstRateDetails: [
            { dutyHead: 'CGST', rate: 9, valuationType: null },
            { dutyHead: 'SGST/UTGST', rate: 9, valuationType: null },
            { dutyHead: 'IGST', rate: 18, valuationType: null },
            { dutyHead: 'Cess', rate: null, valuationType: null },
          ],
          effectiveCgstRate: 9,
          effectiveSgstRate: 9,
          effectiveIgstRate: 18,
          currencyCode: 'INR',
        },
      ]);
    });

    // masterId added 2026-11-05, VERIFIED live (e.g. 551 for a real "15gm"
    // Stock Category) — part of a systematic audit that found MasterID
    // missing from every one of these remaining master types.
    it('mapStockCategories parses name/parent/alterId/masterId', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<STOCKCATEGORY><NAME>Electronics</NAME><PARENT>Primary</PARENT><ALTERID>20</ALTERID><MASTERID>551</MASTERID></STOCKCATEGORY>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      expect(parser.mapStockCategories(xml)).toEqual([
        { name: 'Electronics', parent: 'Primary', alterId: 20, masterId: 551 },
      ]);
    });

    it('mapUnits parses name/originalName/isSimpleUnit/decimalPlaces/alterId/masterId — VERIFIED live: NAME can differ from ORIGINALNAME (e.g. "TB"/"TBRaw")', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<UNIT><NAME>TB</NAME><ORIGINALNAME>TBRaw</ORIGINALNAME><ISSIMPLEUNIT>Yes</ISSIMPLEUNIT>' +
        '<DECIMALPLACES>0</DECIMALPLACES><ALTERID>6291</ALTERID><MASTERID>304</MASTERID></UNIT>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      expect(parser.mapUnits(xml)).toEqual([
        { name: 'TB', originalName: 'TBRaw', isSimpleUnit: true, decimalPlaces: 0, alterId: 6291, masterId: 304 },
      ]);
    });

    it('mapCurrencies parses name/originalName/expandedSymbol/decimalPlaces/alterId/masterId — VERIFIED live: this company has 3 real currencies (INR/USD/UAE Dirham)', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<CURRENCY><NAME>$</NAME><ORIGINALNAME>$</ORIGINALNAME><EXPANDEDSYMBOL>USD</EXPANDEDSYMBOL>' +
        '<DECIMALPLACES>2</DECIMALPLACES><ALTERID>6495</ALTERID><MASTERID>29</MASTERID></CURRENCY>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      expect(parser.mapCurrencies(xml)).toEqual([
        { name: '$', originalName: '$', expandedSymbol: 'USD', decimalPlaces: 2, alterId: 6495, masterId: 29 },
      ]);
    });

    it('mapGodowns parses name/parent/alterId/masterId, with no address when none is set — VERIFIED live: this company\'s default "Main Location" has none', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<GODOWN><NAME>Main Location</NAME><PARENT>Primary</PARENT><ALTERID>5202</ALTERID><MASTERID>62</MASTERID></GODOWN>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      expect(parser.mapGodowns(xml)).toEqual([
        { name: 'Main Location', parent: 'Primary', alterId: 5202, masterId: 62, address: null },
      ]);
    });

    // address added 2026-11-05 — real, non-synthetic data: VERIFIED live
    // against AJP IMPEX PRIVATE LIMITED (From 25 )'s actual Godown "X
    // Godown", which this project was previously dropping entirely despite
    // it carrying a genuine address.
    it('mapGodowns parses a real Godown\'s multi-line address, joined with newlines', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<GODOWN><NAME>X Godown</NAME><PARENT>Main Location</PARENT><ALTERID>325690</ALTERID><MASTERID>27415</MASTERID>' +
        '<ADDRESS.LIST><ADDRESS>Plot NO. 50, SEC.34</ADDRESS><ADDRESS>GURGAON HARYANA</ADDRESS></ADDRESS.LIST>' +
        '</GODOWN>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      expect(parser.mapGodowns(xml)).toEqual([
        {
          name: 'X Godown',
          parent: 'Main Location',
          alterId: 325690,
          masterId: 27415,
          address: 'Plot NO. 50, SEC.34\nGURGAON HARYANA',
        },
      ]);
    });

    it('mapCostCategories parses name/alterId/masterId (no Parent field — Cost Categories are flat)', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<COSTCATEGORY><NAME>Primary Cost Category</NAME><ALTERID>5201</ALTERID><MASTERID>61</MASTERID></COSTCATEGORY>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      expect(parser.mapCostCategories(xml)).toEqual([
        { name: 'Primary Cost Category', alterId: 5201, masterId: 61 },
      ]);
    });

    it('mapVoucherTypes parses name/parent/alterId/masterId/numberingMethod/isDeemedPositive/reservedName — VERIFIED live: 37 real types configured, including several company-custom ones', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<VOUCHERTYPE NAME="Invoice" RESERVEDNAME="Sales"><NAME>Invoice</NAME><PARENT>Invoice</PARENT><ALTERID>100</ALTERID><MASTERID>42576</MASTERID>' +
        '<NUMBERINGMETHOD>Automatic</NUMBERINGMETHOD><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE></VOUCHERTYPE>' +
        // A custom variant BASED ON "Invoice" — real live shape: its OWN
        // RESERVEDNAME attribute is genuinely empty (only the self-
        // referential root carries it) — see
        // TallyVoucherType.reservedName's doc comment for the live evidence
        // (the actual live bug this whole mechanism exists to fix).
        '<VOUCHERTYPE NAME="TAX INVOICE" RESERVEDNAME=""><NAME>TAX INVOICE</NAME><PARENT>Invoice</PARENT><ALTERID>101</ALTERID><MASTERID>55</MASTERID>' +
        '<NUMBERINGMETHOD>None</NUMBERINGMETHOD><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE></VOUCHERTYPE>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      expect(parser.mapVoucherTypes(xml)).toEqual([
        {
          name: 'Invoice',
          parent: 'Invoice',
          alterId: 100,
          masterId: 42576,
          numberingMethod: 'Automatic',
          isDeemedPositive: true,
          reservedName: 'Sales',
        },
        {
          name: 'TAX INVOICE',
          parent: 'Invoice',
          alterId: 101,
          masterId: 55,
          numberingMethod: 'None',
          isDeemedPositive: false,
          reservedName: null,
        },
      ]);
    });

    // masterId/category added 2026-11-05, VERIFIED live against a real
    // company (116 real Cost Centres, e.g. "100 ML MOULD" -> MasterID
    // 13695, Category "Primary Cost Category").
    it('mapCostCentres parses name/parent/alterId/masterId/category', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<COSTCENTRE><NAME>100 ML MOULD</NAME><PARENT>Primary</PARENT><CATEGORY>Primary Cost Category</CATEGORY>' +
        '<ALTERID>315590</ALTERID><MASTERID>13695</MASTERID></COSTCENTRE>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      expect(parser.mapCostCentres(xml)).toEqual([
        { name: '100 ML MOULD', parent: 'Primary', alterId: 315590, masterId: 13695, category: 'Primary Cost Category' },
      ]);
    });
  });

  describe('mapGstRateSetupReport', () => {
    // The "GST Rate Setup" report is a flat REPEATING report, each record's
    // own tags appearing in document order (NOT grouped into one array per
    // field across every record — an earlier version of this test/method
    // wrongly assumed that shape and both have since been corrected) —
    // VERIFIED live 2026-11-06 against AJP IMPEX PRIVATE LIMITED (From 25 )'s
    // real report output. This sample is lifted directly from that capture:
    // "Vehicle Running & Maintenance Exp" inherits (parens + entity-encoded
    // ampersand), a rate-bucket HEADER row for "GST Rate-18%" follows (no
    // GSTMASTERDISPNAME of its own, but still emits empty TAXTYPE/RATE/HSN
    // tags — the exact shape that silently broke the original zip-by-index
    // implementation on every real company, caught only by live
    // verification, not by the then-720-green test suite), then "1000ml
    // Apple Container" has its OWN explicit classification (no parens, a
    // real HSN).
    it("reads each record's own TAXTYPE/RATE/HSN from the slice between its GSTMASTERDISPNAME and the next record/header boundary, decoding entities and stripping Tally's resolved-value parens", () => {
      const xml =
        '<ENVELOPE>' +
        '<GSTMASTERDISPNAME>Vehicle Running &amp; Maintenance Exp</GSTMASTERDISPNAME>' +
        '<GSTRATEAPPLFROM>1-Apr-23</GSTRATEAPPLFROM>' +
        '<GSTRATETAXTYPE>(Taxable)</GSTRATETAXTYPE>' +
        '<GSTRATEIGSTRATE>(18 %)</GSTRATEIGSTRATE>' +
        '<HSNSACAPPLFROM>1-Apr-23</HSNSACAPPLFROM>' +
        '<HSNSACCODE></HSNSACCODE>' +
        '<GSTRATENAMEWITHCOUNT>' +
        '<GSTRATENAME>GST Rate-18%</GSTRATENAME>' +
        '</GSTRATENAMEWITHCOUNT>' +
        '<GSTRATEAPPLFROM></GSTRATEAPPLFROM>' +
        '<GSTRATETAXTYPE></GSTRATETAXTYPE>' +
        '<GSTRATEIGSTRATE></GSTRATEIGSTRATE>' +
        '<HSNSACAPPLFROM></HSNSACAPPLFROM>' +
        '<HSNSACCODE></HSNSACCODE>' +
        '<GSTMASTERDISPNAME>1000ml Apple Container</GSTMASTERDISPNAME>' +
        '<GSTRATEAPPLFROM>1-Dec-24</GSTRATEAPPLFROM>' +
        '<GSTRATETAXTYPE>Taxable</GSTRATETAXTYPE>' +
        '<GSTRATEIGSTRATE>18 %</GSTRATEIGSTRATE>' +
        '<HSNSACAPPLFROM>1-Dec-24</HSNSACAPPLFROM>' +
        '<HSNSACCODE>39239090</HSNSACCODE>' +
        '</ENVELOPE>';

      const result = parser.mapGstRateSetupReport(xml);

      expect(result).toEqual(
        new Map([
          ['Vehicle Running & Maintenance Exp', { taxability: 'Taxable', rate: 18, hsnCode: null }],
          ['1000ml Apple Container', { taxability: 'Taxable', rate: 18, hsnCode: '39239090' }],
        ]),
      );
      // The header row itself must never surface as a resolved record.
      expect(result.has('GST Rate-18%')).toBe(false);
    });

    it('treats an empty report as zero resolved records rather than an error', () => {
      expect(parser.mapGstRateSetupReport('<ENVELOPE></ENVELOPE>')).toEqual(new Map());
    });

    it('keeps the first entry and drops later duplicates when the same name repeats (e.g. a Stock Item and a Stock Group sharing a name)', () => {
      const xml =
        '<ENVELOPE>' +
        '<GSTMASTERDISPNAME>Acid</GSTMASTERDISPNAME>' +
        '<GSTRATETAXTYPE>(Taxable)</GSTRATETAXTYPE>' +
        '<GSTRATEIGSTRATE>(18 %)</GSTRATEIGSTRATE>' +
        '<HSNSACCODE></HSNSACCODE>' +
        '<GSTMASTERDISPNAME>Acid</GSTMASTERDISPNAME>' +
        '<GSTRATETAXTYPE>(Exempt)</GSTRATETAXTYPE>' +
        '<GSTRATEIGSTRATE>(Nil Rated)</GSTRATEIGSTRATE>' +
        '<HSNSACCODE></HSNSACCODE>' +
        '</ENVELOPE>';
      expect(parser.mapGstRateSetupReport(xml)).toEqual(
        new Map([['Acid', { taxability: 'Taxable', rate: 18, hsnCode: null }]]),
      );
    });
  });

  describe('mapStockItems', () => {
    it('parses quantity/value fields (stripping the unit suffix) and AlterID, tolerating omitted tags', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<STOCKITEM><NAME>Widget A</NAME><PARENT>Finished Goods</PARENT><DESCRIPTION>A widget</DESCRIPTION><BASEUNITS>Nos</BASEUNITS>' +
        '<OPENINGBALANCE>100 Nos</OPENINGBALANCE><OPENINGVALUE>5000.00</OPENINGVALUE>' +
        '<CLOSINGBALANCE>-20 Nos</CLOSINGBALANCE><CLOSINGVALUE>-1000.00</CLOSINGVALUE><ALTERID>7</ALTERID></STOCKITEM>' +
        '<STOCKITEM><NAME>Widget B</NAME></STOCKITEM>' + // no parent/description/balances/alterid
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const items = parser.mapStockItems(xml);
      expect(items).toHaveLength(2);
      expect(items[0]).toEqual({
        name: 'Widget A',
        parent: 'Finished Goods',
        description: 'A widget',
        baseUnit: 'Nos',
        openingBalance: 100,
        openingValue: 5000,
        closingBalance: -20,
        closingValue: -1000,
        alterId: 7,
        alias: null,
        hsnCode: null,
        hsnDescription: null,
        hsnSourceOfDetails: null,
        hsnClassificationName: null,
        gstRate: null,
        gstTaxability: null,
        itcIneligible: null,
        gstRateDetails: [],
        gstSourceOfDetails: null,
        reverseChargeApplicable: null,
        itemType: null,
        typeOfSupply: null,
        inventoryValuationMethod: null,
        salesAccount: null,
        purchaseAccount: null,
        masterId: null,
        category: null,
        maintainInBatches: null,
        costTrackingEnabled: null,
        bomComponentCount: 0,
        hasStandardCostRates: false,
        hasStandardSellingRates: false,
        openingRate: null,
        effectiveCgstRate: null,
        effectiveSgstRate: null,
        effectiveIgstRate: null,
        currencyCode: 'INR',
      });
      expect(items[1]).toEqual({
        name: 'Widget B',
        parent: null,
        description: null,
        baseUnit: null,
        openingBalance: null,
        openingValue: null,
        closingBalance: null,
        closingValue: null,
        alterId: null,
        alias: null,
        hsnCode: null,
        hsnDescription: null,
        hsnSourceOfDetails: null,
        hsnClassificationName: null,
        gstRate: null,
        gstTaxability: null,
        itcIneligible: null,
        gstRateDetails: [],
        gstSourceOfDetails: null,
        reverseChargeApplicable: null,
        itemType: null,
        typeOfSupply: null,
        inventoryValuationMethod: null,
        salesAccount: null,
        purchaseAccount: null,
        masterId: null,
        category: null,
        maintainInBatches: null,
        costTrackingEnabled: null,
        bomComponentCount: 0,
        hasStandardCostRates: false,
        hasStandardSellingRates: false,
        openingRate: null,
        effectiveCgstRate: null,
        effectiveSgstRate: null,
        effectiveIgstRate: null,
        currencyCode: 'INR',
      });
    });

    it('parses Alias/HSN/GST rate from the real nested date-effective lists (not flat HSNCODE/GSTRATE — confirmed live those return nothing)', () => {
      // Real shape confirmed live 2026-09-04 against a real "HSN classified,
      // GST applicable" stock item (COREDGE.IO INDIA PRIVATE LIMITED).
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<STOCKITEM><NAME>Widget A</NAME><ALIAS>WGT-A</ALIAS>' +
        '<HSNDETAILS.LIST><APPLICABLEFROM>20200401</APPLICABLEFROM><HSNCODE>392321</HSNCODE><HSN>Plastics</HSN></HSNDETAILS.LIST>' +
        '<GSTDETAILS.LIST>' +
        '<APPLICABLEFROM>20200401</APPLICABLEFROM>' +
        '<TAXABILITY>Taxable</TAXABILITY>' +
        '<GSTINELIGIBLEITC>No</GSTINELIGIBLEITC>' +
        '<STATEWISEDETAILS.LIST><STATENAME>Any</STATENAME>' +
        '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>CGST</GSTRATEDUTYHEAD><GSTRATE>9</GSTRATE></RATEDETAILS.LIST>' +
        '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>SGST/UTGST</GSTRATEDUTYHEAD><GSTRATE>9</GSTRATE></RATEDETAILS.LIST>' +
        '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>IGST</GSTRATEDUTYHEAD><GSTRATE>18</GSTRATE></RATEDETAILS.LIST>' +
        '</STATEWISEDETAILS.LIST>' +
        '</GSTDETAILS.LIST>' +
        '</STOCKITEM>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const [item] = parser.mapStockItems(xml);
      expect(item.alias).toBe('WGT-A');
      expect(item.hsnCode).toBe('392321');
      expect(item.gstRate).toBe(18);
      expect(item.gstTaxability).toBe('Taxable');
      expect(item.itcIneligible).toBe(false);
    });

    it('marks an Exempt item Taxable=false with no rate, rather than leaving it indistinguishable from "never GST-classified"', () => {
      // Real shape confirmed live 2026-09-05: 10 of 35 real items were
      // explicitly Exempt (correctly no GSTRATE at all), not merely absent.
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<STOCKITEM><NAME>Exempt Service</NAME>' +
        '<GSTDETAILS.LIST>' +
        '<APPLICABLEFROM>20200401</APPLICABLEFROM>' +
        '<TAXABILITY>Exempt</TAXABILITY>' +
        '<GSTINELIGIBLEITC>Yes</GSTINELIGIBLEITC>' +
        '<STATEWISEDETAILS.LIST><STATENAME>Any</STATENAME>' +
        '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>CGST</GSTRATEDUTYHEAD></RATEDETAILS.LIST>' +
        '</STATEWISEDETAILS.LIST>' +
        '</GSTDETAILS.LIST>' +
        '</STOCKITEM>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const [item] = parser.mapStockItems(xml);
      expect(item.gstTaxability).toBe('Exempt');
      expect(item.gstRate).toBeNull();
      expect(item.itcIneligible).toBe(true);
    });

    it('picks the LATEST HSN/GST entry when an item was reclassified, and prefers the generic "Any" state over a state-specific override', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<STOCKITEM><NAME>Widget A</NAME>' +
        '<HSNDETAILS.LIST><APPLICABLEFROM>20200401</APPLICABLEFROM><HSNCODE>OLDCODE</HSNCODE></HSNDETAILS.LIST>' +
        '<HSNDETAILS.LIST><APPLICABLEFROM>20240401</APPLICABLEFROM><HSNCODE>NEWCODE</HSNCODE></HSNDETAILS.LIST>' +
        '<GSTDETAILS.LIST>' +
        '<APPLICABLEFROM>20240401</APPLICABLEFROM>' +
        '<TAXABILITY>Taxable</TAXABILITY>' +
        '<STATEWISEDETAILS.LIST><STATENAME>Karnataka</STATENAME>' +
        '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>IGST</GSTRATEDUTYHEAD><GSTRATE>28</GSTRATE></RATEDETAILS.LIST>' +
        '</STATEWISEDETAILS.LIST>' +
        '<STATEWISEDETAILS.LIST><STATENAME>Any</STATENAME>' +
        '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>IGST</GSTRATEDUTYHEAD><GSTRATE>18</GSTRATE></RATEDETAILS.LIST>' +
        '</STATEWISEDETAILS.LIST>' +
        '</GSTDETAILS.LIST>' +
        '</STOCKITEM>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const [item] = parser.mapStockItems(xml);
      expect(item.hsnCode).toBe('NEWCODE');
      expect(item.gstRate).toBe(18); // generic "Any" entry, not the Karnataka-specific 28% override
    });

    it('returns null HSN/GST rate/taxability for an item with no GST/HSN classification at all (e.g. a service/subscription line item, not real inventory)', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<STOCKITEM><NAME>Cloud Subscription</NAME></STOCKITEM>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const [item] = parser.mapStockItems(xml);
      expect(item.hsnCode).toBeNull();
      expect(item.gstRate).toBeNull();
      expect(item.gstTaxability).toBeNull();
      expect(item.itcIneligible).toBeNull();
    });
  });

  describe('mapVouchers', () => {
    // Real TallyPrime shape for a REQUESTDESC-style report export (Day Book):
    // it reuses its "Import Data" schema, so records land under
    // BODY.IMPORTDATA.REQUESTDATA, not BODY.DATA — captured from a live
    // TallyPrime response, not hand-guessed.
    const salesVoucher =
      '<ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>' +
      '<TALLYMESSAGE><VOUCHER VCHTYPE="Sales">' +
      '<DATE>20250415</DATE><VOUCHERNUMBER>INV-1042</VOUCHERNUMBER>' +
      '<PARTYLEDGERNAME>ABC Traders</PARTYLEDGERNAME><NARRATION>Sold R&D kit</NARRATION>' +
      '<ALLLEDGERENTRIES.LIST><LEDGERNAME>ABC Traders</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-11800.00</AMOUNT></ALLLEDGERENTRIES.LIST>' +
      '<ALLLEDGERENTRIES.LIST><LEDGERNAME>Sales Account</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>10000.00</AMOUNT></ALLLEDGERENTRIES.LIST>' +
      '<ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>Widget A</STOCKITEMNAME><AMOUNT>10000.00</AMOUNT></ALLINVENTORYENTRIES.LIST>' +
      '</VOUCHER></TALLYMESSAGE>' +
      '</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>';

    it('extracts header, ledger entries, and inventory entries', () => {
      const [voucher] = parser.mapVouchers(salesVoucher);
      expect(voucher).toMatchObject({
        date: '20250415',
        voucherType: 'Sales', // read from the VCHTYPE attribute
        voucherNumber: 'INV-1042',
        partyLedgerName: 'ABC Traders',
        narration: 'Sold R&D kit', // bare "&" was sanitized then decoded back
      });
      expect(voucher.ledgerEntries).toHaveLength(2);
      expect(voucher.inventoryEntries).toEqual([
        {
          stockItemName: 'Widget A',
          quantity: null,
          rate: null,
          amount: 10000,
          discountPercent: null,
          accountLedgerName: null,
          gstOverrideClassification: null,
          gstIneligibleItc: null,
          rateUnit: null,
          godown: null,
          batchName: null,
          lineDescription: null,
        },
      ]);
    });

    // Added 2026-11-12 — found via Tally's own official TDL developer
    // reference (GSTOvrdnIsRevChargeAppl on the Voucher object,
    // GSTOvrdnClassification/GSTOvrdnIneligibleITC on Voucher Ledger
    // Entry/Voucher Inventory Entry — see TallyVoucher.
    // isReverseChargeApplicable's doc comment), then VERIFIED live against
    // a real posted Invoice (AJP/26-27/167, AlterID 776587): all three
    // resolve, empty/"No" on that sales voucher (nothing to override on an
    // outward supply). The non-empty case below is SYNTHETIC — this
    // company's real data has no example of an actual override — but uses
    // the exact real tag names/shape confirmed live.
    it('parses ISREVERSECHARGEAPPLICABLE at the voucher level and GSTOVRDNCLASSIFICATION/GSTOVRDNINELIGIBLEITC per ledger/inventory entry', () => {
      const xml =
        '<ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>' +
        '<TALLYMESSAGE><VOUCHER VCHTYPE="Purchase">' +
        '<ISREVERSECHARGEAPPLICABLE>Yes</ISREVERSECHARGEAPPLICABLE>' +
        '<ALLLEDGERENTRIES.LIST><LEDGERNAME>Exempt Expense</LEDGERNAME>' +
        '<GSTOVRDNCLASSIFICATION>Nil Rated</GSTOVRDNCLASSIFICATION>' +
        '<GSTOVRDNINELIGIBLEITC>Yes</GSTOVRDNINELIGIBLEITC></ALLLEDGERENTRIES.LIST>' +
        '<ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>Imported Widget</STOCKITEMNAME>' +
        '<GSTOVRDNCLASSIFICATION>Nil Rated</GSTOVRDNCLASSIFICATION>' +
        '<GSTOVRDNINELIGIBLEITC>Yes</GSTOVRDNINELIGIBLEITC></ALLINVENTORYENTRIES.LIST>' +
        '</VOUCHER></TALLYMESSAGE>' +
        '</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>';
      const [voucher] = parser.mapVouchers(xml);
      expect(voucher.isReverseChargeApplicable).toBe(true);
      expect(voucher.ledgerEntries[0]).toMatchObject({
        gstOverrideClassification: 'Nil Rated',
        gstIneligibleItc: true,
      });
      expect(voucher.inventoryEntries[0]).toMatchObject({
        gstOverrideClassification: 'Nil Rated',
        gstIneligibleItc: true,
      });

      // Real data (salesVoucher, same fixture as the test above): a sales
      // invoice with nothing overridden parses to null/null, not a
      // fabricated false/empty-string.
      const [realVoucher] = parser.mapVouchers(salesVoucher);
      expect(realVoucher.isReverseChargeApplicable).toBeNull();
      expect(realVoucher.inventoryEntries[0]).toMatchObject({
        gstOverrideClassification: null,
        gstIneligibleItc: null,
      });
    });

    it('parses PARTYGSTIN/PLACEOFSUPPLY, null when absent', () => {
      const xmlWithGst =
        '<ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>' +
        '<TALLYMESSAGE><VOUCHER VCHTYPE="Sales">' +
        '<PARTYGSTIN>33AAAAA1111A1Z1</PARTYGSTIN><PLACEOFSUPPLY>Tamil Nadu</PLACEOFSUPPLY>' +
        '</VOUCHER></TALLYMESSAGE>' +
        '</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>';
      const [withGst] = parser.mapVouchers(xmlWithGst);
      expect(withGst.partyGstin).toBe('33AAAAA1111A1Z1');
      expect(withGst.placeOfSupply).toBe('Tamil Nadu');

      const [withoutGst] = parser.mapVouchers(salesVoucher);
      expect(withoutGst.partyGstin).toBeNull();
      expect(withoutGst.placeOfSupply).toBeNull();
    });

    it('falls back to ConsigneeStateName for Place of Supply on a real export voucher with no PlaceOfSupply — a live 2026-09-05 finding (Coredge/25-26/107 to a UAE customer)', () => {
      const xml =
        '<ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>' +
        '<TALLYMESSAGE><VOUCHER VCHTYPE="Sales">' +
        '<VOUCHERNUMBER>Coredge/25-26/107</VOUCHERNUMBER>' +
        '<CONSIGNEESTATENAME>Abu Dhabi</CONSIGNEESTATENAME>' +
        '</VOUCHER></TALLYMESSAGE>' +
        '</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>';
      const [voucher] = parser.mapVouchers(xml);
      expect(voucher.placeOfSupply).toBe('Abu Dhabi');
    });

    it('prefers a real PlaceOfSupply over ConsigneeStateName when both are present', () => {
      const xml =
        '<ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>' +
        '<TALLYMESSAGE><VOUCHER VCHTYPE="Sales">' +
        '<PLACEOFSUPPLY>Tamil Nadu</PLACEOFSUPPLY>' +
        '<CONSIGNEESTATENAME>Abu Dhabi</CONSIGNEESTATENAME>' +
        '</VOUCHER></TALLYMESSAGE>' +
        '</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>';
      const [voucher] = parser.mapVouchers(xml);
      expect(voucher.placeOfSupply).toBe('Tamil Nadu');
    });

    it('resolves Dr/Cr from ISDEEMEDPOSITIVE + amount sign', () => {
      const [voucher] = parser.mapVouchers(salesVoucher);
      const party = voucher.ledgerEntries[0];
      const sales = voucher.ledgerEntries[1];

      // Party (deemed-positive) with a negative amount => Debit.
      expect(party).toMatchObject({ ledgerName: 'ABC Traders', amount: -11800, isDebit: true });
      // Sales (not deemed-positive) with a positive amount => Credit.
      expect(sales).toMatchObject({ ledgerName: 'Sales Account', amount: 10000, isDebit: false });
    });

    it('returns every voucher and skips non-voucher messages', () => {
      const xml =
        '<ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>' +
        '<TALLYMESSAGE><LEDGER><NAME>Some Master</NAME></LEDGER></TALLYMESSAGE>' + // not a voucher
        '<TALLYMESSAGE><VOUCHER VCHTYPE="Receipt"><VOUCHERNUMBER>R-1</VOUCHERNUMBER></VOUCHER></TALLYMESSAGE>' +
        '<TALLYMESSAGE><VOUCHER VCHTYPE="Payment"><VOUCHERNUMBER>P-1</VOUCHERNUMBER></VOUCHER></TALLYMESSAGE>' +
        '</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>';
      const vouchers = parser.mapVouchers(xml);
      expect(vouchers.map((v) => v.voucherNumber)).toEqual(['R-1', 'P-1']);
      expect(vouchers.map((v) => v.voucherType)).toEqual(['Receipt', 'Payment']);
    });

    it('handles a single ledger entry (object, not array)', () => {
      const xml =
        '<ENVELOPE><BODY><IMPORTDATA><REQUESTDATA><TALLYMESSAGE><VOUCHER VCHTYPE="Journal">' +
        '<ALLLEDGERENTRIES.LIST><LEDGERNAME>Only One</LEDGERNAME><AMOUNT>50.00</AMOUNT></ALLLEDGERENTRIES.LIST>' +
        '</VOUCHER></TALLYMESSAGE></REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>';
      const [voucher] = parser.mapVouchers(xml);
      expect(voucher.ledgerEntries).toHaveLength(1);
      expect(voucher.ledgerEntries[0]).toMatchObject({ ledgerName: 'Only One', amount: 50 });
    });

    it('reads every BILLALLOCATIONS.LIST entry on a ledger entry into billAllocations, not just the first', () => {
      const xml =
        '<ENVELOPE><BODY><IMPORTDATA><REQUESTDATA><TALLYMESSAGE><VOUCHER VCHTYPE="Receipt">' +
        '<ALLLEDGERENTRIES.LIST><LEDGERNAME>ABC Traders</LEDGERNAME><AMOUNT>-1800.00</AMOUNT>' +
        '<BILLALLOCATIONS.LIST><NAME>Inv-101</NAME><AMOUNT>-1000.00</AMOUNT></BILLALLOCATIONS.LIST>' +
        '<BILLALLOCATIONS.LIST><NAME>Inv-102</NAME><AMOUNT>-800.00</AMOUNT></BILLALLOCATIONS.LIST>' +
        '</ALLLEDGERENTRIES.LIST>' +
        '</VOUCHER></TALLYMESSAGE></REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>';
      const [voucher] = parser.mapVouchers(xml);
      expect(voucher.ledgerEntries[0].billAllocations).toEqual([
        { name: 'Inv-101', amount: -1000, billType: null, billCreditPeriodDays: null },
        { name: 'Inv-102', amount: -800, billType: null, billCreditPeriodDays: null },
      ]);
    });

    it('reads billType and billCreditPeriodDays independently per bill allocation entry, not just the first — VERIFIED live 2026-11-19 against a real Credit Note settling against a prior invoice ("Agst Ref", 30-day credit period)', () => {
      const xml =
        '<ENVELOPE><BODY><IMPORTDATA><REQUESTDATA><TALLYMESSAGE><VOUCHER VCHTYPE="Credit Note">' +
        '<ALLLEDGERENTRIES.LIST><LEDGERNAME>Cargo Flash Infotech Pvt Ltd</LEDGERNAME><AMOUNT>5065.30</AMOUNT>' +
        '<BILLALLOCATIONS.LIST><NAME>AJP/24-25/2602</NAME><BILLTYPE>Agst Ref</BILLTYPE><BILLCREDITPERIOD>30 Days</BILLCREDITPERIOD><AMOUNT>5065.30</AMOUNT></BILLALLOCATIONS.LIST>' +
        '<BILLALLOCATIONS.LIST><NAME>AJP/25-26/10</NAME><BILLTYPE>New Ref</BILLTYPE><AMOUNT>100.00</AMOUNT></BILLALLOCATIONS.LIST>' +
        '</ALLLEDGERENTRIES.LIST>' +
        '</VOUCHER></TALLYMESSAGE></REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>';
      const [voucher] = parser.mapVouchers(xml);
      expect(voucher.ledgerEntries[0].billAllocations).toEqual([
        { name: 'AJP/24-25/2602', amount: 5065.3, billType: 'Agst Ref', billCreditPeriodDays: 30 },
        { name: 'AJP/25-26/10', amount: 100, billType: 'New Ref', billCreditPeriodDays: null },
      ]);
    });

    it('leaves billAllocations an empty array when a ledger entry has no BILLALLOCATIONS.LIST at all', () => {
      const xml =
        '<ENVELOPE><BODY><IMPORTDATA><REQUESTDATA><TALLYMESSAGE><VOUCHER VCHTYPE="Journal">' +
        '<ALLLEDGERENTRIES.LIST><LEDGERNAME>Only One</LEDGERNAME><AMOUNT>50.00</AMOUNT></ALLLEDGERENTRIES.LIST>' +
        '</VOUCHER></TALLYMESSAGE></REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>';
      const [voucher] = parser.mapVouchers(xml);
      expect(voucher.ledgerEntries[0].billAllocations).toEqual([]);
    });

    it('treats a genuinely empty ALLINVENTORYENTRIES.LIST tag as zero entries, not a phantom one — a real live bug (2026-09-05): a ledger-only Sales voucher with no stock items came back misclassified as item-based because fast-xml-parser turns an empty tag into \'\', and toArray(\'\') wrongly produced a one-element array', () => {
      const xml =
        '<ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>' +
        '<TALLYMESSAGE><VOUCHER VCHTYPE="Sales">' +
        '<VOUCHERNUMBER>INV-SVC-1</VOUCHERNUMBER>' +
        '<ALLLEDGERENTRIES.LIST><LEDGERNAME>Consulting Income</LEDGERNAME><AMOUNT>50000.00</AMOUNT></ALLLEDGERENTRIES.LIST>' +
        '<ALLLEDGERENTRIES.LIST><LEDGERNAME>Acme Consulting</LEDGERNAME><AMOUNT>-50000.00</AMOUNT></ALLLEDGERENTRIES.LIST>' +
        '<ALLINVENTORYENTRIES.LIST></ALLINVENTORYENTRIES.LIST>' +
        '</VOUCHER></TALLYMESSAGE>' +
        '</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>';
      const [voucher] = parser.mapVouchers(xml);
      expect(voucher.inventoryEntries).toEqual([]);
      expect(voucher.ledgerEntries).toHaveLength(2);
    });

    it('treats a genuinely empty ALLLEDGERENTRIES.LIST tag as zero entries, not a phantom one', () => {
      const xml =
        '<ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>' +
        '<TALLYMESSAGE><VOUCHER VCHTYPE="Journal">' +
        '<VOUCHERNUMBER>J-EMPTY</VOUCHERNUMBER>' +
        '<ALLLEDGERENTRIES.LIST></ALLLEDGERENTRIES.LIST>' +
        '</VOUCHER></TALLYMESSAGE>' +
        '</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>';
      const [voucher] = parser.mapVouchers(xml);
      expect(voucher.ledgerEntries).toEqual([]);
    });

    it('falls back to BODY.DATA.TALLYMESSAGE for Tally builds that answer that way', () => {
      const xml =
        '<ENVELOPE><BODY><DATA>' +
        '<TALLYMESSAGE><VOUCHER VCHTYPE="Journal"><VOUCHERNUMBER>J-1</VOUCHERNUMBER></VOUCHER></TALLYMESSAGE>' +
        '</DATA></BODY></ENVELOPE>';
      const [voucher] = parser.mapVouchers(xml);
      expect(voucher).toMatchObject({ voucherNumber: 'J-1', voucherType: 'Journal' });
    });

    // Reproduces the REAL live shape of Invoice AJP/26-27/6 (AlterID
    // 686793, AJP IMPEX PRIVATE LIMITED (From 25 )) — see TallyVoucher's
    // irn-through-dueDateOfPayment doc comments for the full live
    // verification (a wildcard all-fields probe against this exact
    // voucher), added 2026-11-16.
    it('parses IRN/e-Invoice, Price Level, Buyer/Consignee/Dispatch details, and Due Date of Payment', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<VOUCHER>' +
        '<VOUCHERNUMBER>AJP/26-27/6</VOUCHERNUMBER>' +
        '<IRN>dc8e23d63ee87f150299deebe83a8f56beabf034b347b216ae634f0e523aae62</IRN>' +
        '<IRNACKNO>132626416370892</IRNACKNO>' +
        '<IRNACKDATE>20260401</IRNACKDATE>' +
        '<IRNCANCELLED>No</IRNCANCELLED>' +
        '<IRNCANCELDATE/>' +
        '<IRNCANCELREASON/>' +
        '<IRNCANCELCODE/>' +
        '<PRICELEVEL/>' +
        '<INVOICEORDERLIST.LIST>' +
        '<BASICORDERDATE>20260324</BASICORDERDATE>' +
        '<BASICPURCHASEORDERNO>NIMS/ENNG/3052</BASICPURCHASEORDERNO>' +
        '</INVOICEORDERLIST.LIST>' +
        '<BASICBUYERNAME>NIMS University Rajasthan (Jaipur )</BASICBUYERNAME>' +
        '<BASICBUYERADDRESS.LIST TYPE="String">' +
        '<BASICBUYERADDRESS>NIMS University Campus, Dr. B.S. Tomar City</BASICBUYERADDRESS>' +
        '<BASICBUYERADDRESS>Jaipur, Rajasthan, INDIA-303121</BASICBUYERADDRESS>' +
        '</BASICBUYERADDRESS.LIST>' +
        '<CONSIGNEEMAILINGNAME>NIMS University Rajasthan</CONSIGNEEMAILINGNAME>' +
        '<CONSIGNEEGSTIN>08AAAJN0906E1ZJ</CONSIGNEEGSTIN>' +
        '<CONSIGNEESTATENAME>Rajasthan</CONSIGNEESTATENAME>' +
        '<CONSIGNEEPINCODE>303121</CONSIGNEEPINCODE>' +
        '<CONSIGNEECOUNTRYNAME>India</CONSIGNEECOUNTRYNAME>' +
        '<DISPATCHFROMNAME>AJP IMPEX PRIVATE LIMITED</DISPATCHFROMNAME>' +
        '<DISPATCHFROMADDRESS.LIST TYPE="String">' +
        '<DISPATCHFROMADDRESS>Plot No.-50, Sector-34, EHTP</DISPATCHFROMADDRESS>' +
        '<DISPATCHFROMADDRESS>Khandsa, Gurgaon, Haryana-122004</DISPATCHFROMADDRESS>' +
        '</DISPATCHFROMADDRESS.LIST>' +
        '<DISPATCHFROMSTATENAME>Haryana</DISPATCHFROMSTATENAME>' +
        '<DISPATCHFROMPINCODE>122004</DISPATCHFROMPINCODE>' +
        '<DISPATCHFROMPLACE>GURGAON</DISPATCHFROMPLACE>' +
        '<TRANSPORTERNAME/>' +
        '<BASICFINALDESTINATION/>' +
        '<BASICDUEDATEOFPYMT>30 Days</BASICDUEDATEOFPYMT>' +
        '<ALLINVENTORYENTRIES.LIST>' +
        '<STOCKITEMNAME>Garbage Bag Black Small</STOCKITEMNAME>' +
        '<RATE>65.00/kgs</RATE>' +
        '<ACTUALQTY> 250.00 kgs</ACTUALQTY>' +
        '<AMOUNT>16250.00</AMOUNT>' +
        '</ALLINVENTORYENTRIES.LIST>' +
        '</VOUCHER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const [voucher] = parser.mapVouchers(xml);

      expect(voucher).toMatchObject({
        irn: 'dc8e23d63ee87f150299deebe83a8f56beabf034b347b216ae634f0e523aae62',
        irnAckNumber: '132626416370892',
        irnAckDate: '20260401',
        isIrnCancelled: false,
        irnCancelDate: null,
        irnCancelReason: null,
        irnCancelCode: null,
        priceLevel: null,
        buyerOrderNumber: 'NIMS/ENNG/3052',
        buyerOrderDate: '20260324',
        buyerName: 'NIMS University Rajasthan (Jaipur )',
        buyerAddress: 'NIMS University Campus, Dr. B.S. Tomar City\nJaipur, Rajasthan, INDIA-303121',
        consigneeName: 'NIMS University Rajasthan',
        consigneeGstin: '08AAAJN0906E1ZJ',
        consigneeState: 'Rajasthan',
        consigneePincode: '303121',
        consigneeCountry: 'India',
        dispatchFromName: 'AJP IMPEX PRIVATE LIMITED',
        dispatchFromAddress: 'Plot No.-50, Sector-34, EHTP\nKhandsa, Gurgaon, Haryana-122004',
        dispatchFromState: 'Haryana',
        dispatchFromPincode: '122004',
        dispatchFromPlace: 'GURGAON',
        transporterName: null,
        finalDestination: null,
        dueDateOfPayment: '30 Days',
      });
      expect(voucher.inventoryEntries[0]).toMatchObject({
        stockItemName: 'Garbage Bag Black Small',
        rate: 65,
        rateUnit: 'kgs',
        quantity: 250,
      });
    });

    it('readRateUnit: null when RATE has no "/" at all, not just when RATE is absent', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION><VOUCHER>' +
        '<ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>Flat Fee Item</STOCKITEMNAME><RATE>500.00</RATE></ALLINVENTORYENTRIES.LIST>' +
        '</VOUCHER></COLLECTION></DATA></BODY></ENVELOPE>';
      const [voucher] = parser.mapVouchers(xml);
      expect(voucher.inventoryEntries[0].rateUnit).toBeNull();
      expect(voucher.inventoryEntries[0].rate).toBe(500);
    });

    // Real live shape (full day's wildcard dump, 2026-04-01, AJP IMPEX) —
    // GODOWNNAME lives nested inside BATCHALLOCATIONS.LIST, not as a flat
    // field on the inventory entry itself; a bare AllInventoryEntries.List
    // FETCH does not surface it, same quirk as InvoiceOrderList/
    // InvoiceDelNotes. See TallyInventoryEntry.godown's doc comment.
    it('parses the per-line Godown from the nested BatchAllocations.List, and the voucher-level Reference', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION><VOUCHER>' +
        '<VOUCHERNUMBER>AJP/26-27/4</VOUCHERNUMBER>' +
        '<REFERENCE>3719</REFERENCE>' +
        '<ALLINVENTORYENTRIES.LIST>' +
        '<STOCKITEMNAME>Widget A</STOCKITEMNAME>' +
        '<BATCHALLOCATIONS.LIST>' +
        '<GODOWNNAME>Main Location</GODOWNNAME>' +
        '<BATCHNAME>Primary Batch</BATCHNAME>' +
        '</BATCHALLOCATIONS.LIST>' +
        '</ALLINVENTORYENTRIES.LIST>' +
        '</VOUCHER></COLLECTION></DATA></BODY></ENVELOPE>';
      const [voucher] = parser.mapVouchers(xml);
      expect(voucher.reference).toBe('3719');
      expect(voucher.inventoryEntries[0].godown).toBe('Main Location');
      // See TallyInventoryEntry.batchName's doc comment — added 2026-11-21,
      // same BatchAllocations.List entry this test already fixtures.
      expect(voucher.inventoryEntries[0].batchName).toBe('Primary Batch');
    });

    it('leaves godown/batchName null when the inventory entry has no BatchAllocations.List at all', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION><VOUCHER>' +
        '<ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>Widget A</STOCKITEMNAME></ALLINVENTORYENTRIES.LIST>' +
        '</VOUCHER></COLLECTION></DATA></BODY></ENVELOPE>';
      const [voucher] = parser.mapVouchers(xml);
      expect(voucher.inventoryEntries[0].godown).toBeNull();
      expect(voucher.inventoryEntries[0].batchName).toBeNull();
    });

    // REAL BUG, found live 2026-11-21 against the real Credit Note (#1,
    // AJP IMPEX PRIVATE LIMITED (From 25 ), dated 1-Apr-2026) that this
    // file's other real-shape fixtures are already modeled on: 2 of its 5
    // real inventory lines use Tally's "Pcs." unit (which itself ends with
    // a period) and came back with quantity/rate silently null — see
    // parseTallyAmount's own doc comment/xml.utils.spec.ts for the root
    // cause. The other 3 lines (unit "can", no trailing period) already
    // parsed correctly, which is exactly why this went unnoticed for so
    // long — most sampled quantities/rates only hit one of the two
    // necessary conditions (a decimal point of its own AND a dot-terminated
    // unit), not both.
    it('parses quantity/rate correctly end-to-end through mapVoucher for a dot-terminated unit ("Pcs.") with its own decimal point', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION><VOUCHER VCHTYPE="Credit Note">' +
        '<VOUCHERNUMBER>1</VOUCHERNUMBER>' +
        '<ALLINVENTORYENTRIES.LIST>' +
        '<STOCKITEMNAME>Toilet Roll , Code - ELLA Brand</STOCKITEMNAME>' +
        '<RATE>18.00/Pcs.</RATE>' +
        '<ACTUALQTY> 100.00 Pcs.</ACTUALQTY>' +
        '<AMOUNT>-1800.00</AMOUNT>' +
        '</ALLINVENTORYENTRIES.LIST>' +
        '</VOUCHER></COLLECTION></DATA></BODY></ENVELOPE>';
      const [voucher] = parser.mapVouchers(xml);
      expect(voucher.inventoryEntries[0]).toMatchObject({
        quantity: 100,
        rate: 18,
        rateUnit: 'Pcs.',
        amount: -1800,
      });
    });

    // Real live shape (full day's wildcard dump, 2026-04-01, AJP IMPEX) —
    // a genuine per-sale override ("24*26") distinct from the stock item
    // master's own Description. See TallyInventoryEntry.lineDescription's
    // doc comment.
    it('parses the per-line item description override from BasicUserDescription.List, and the voucher-level Dispatch Doc No.', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION><VOUCHER>' +
        '<BASICSHIPDOCUMENTNO>LR-99231</BASICSHIPDOCUMENTNO>' +
        '<ALLINVENTORYENTRIES.LIST>' +
        '<STOCKITEMNAME>Garbage Bag Black Small</STOCKITEMNAME>' +
        '<BASICUSERDESCRIPTION.LIST TYPE="String">' +
        '<BASICUSERDESCRIPTION>24*26</BASICUSERDESCRIPTION>' +
        '</BASICUSERDESCRIPTION.LIST>' +
        '</ALLINVENTORYENTRIES.LIST>' +
        '</VOUCHER></COLLECTION></DATA></BODY></ENVELOPE>';
      const [voucher] = parser.mapVouchers(xml);
      expect(voucher.dispatchDocNumber).toBe('LR-99231');
      expect(voucher.inventoryEntries[0].lineDescription).toBe('24*26');
    });

    // Real live values, VERIFIED 2026-11-19 against two real vouchers
    // (AJP IMPEX PRIVATE LIMITED (From 25 )) — a Purchase voucher
    // (AJP/26-27/347) and a Credit Note (#1) — see EnvelopeBuilder.
    // buildVouchersRequest's doc comment for the full field-by-field
    // evidence behind this batch of additions.
    it('parses effectiveDate, referenceDate, party mailing details, and the e-way-bill/GST-export flags', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION><VOUCHER>' +
        '<EFFECTIVEDATE>20260501</EFFECTIVEDATE>' +
        '<REFERENCEDATE>20260501</REFERENCEDATE>' +
        '<PARTYMAILINGNAME>RAYJON ENTERPRISES</PARTYMAILINGNAME>' +
        '<PARTYPINCODE>122004</PARTYPINCODE>' +
        '<STATENAME>Haryana</STATENAME>' +
        '<ISEWAYBILLAPPLICABLE>No</ISEWAYBILLAPPLICABLE>' +
        '<ISEWAYBILLEXCLUDED>No</ISEWAYBILLEXCLUDED>' +
        '<GSTNOTEXPORTED>No</GSTNOTEXPORTED>' +
        '</VOUCHER></COLLECTION></DATA></BODY></ENVELOPE>';
      const [voucher] = parser.mapVouchers(xml);
      expect(voucher.effectiveDate).toBe('20260501');
      expect(voucher.referenceDate).toBe('20260501');
      expect(voucher.partyMailingName).toBe('RAYJON ENTERPRISES');
      expect(voucher.partyPincode).toBe('122004');
      expect(voucher.partyState).toBe('Haryana');
      expect(voucher.eWayBillApplicable).toBe(false);
      expect(voucher.eWayBillExcluded).toBe(false);
      expect(voucher.gstNotExported).toBe(false);
    });

    it('parses the Import Details / Carrier / Bill of Lading cluster when present, and leaves them null when absent — confirmed real tags, empty on both live samples', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION><VOUCHER>' +
        '<BILLOFENTRYNO>BOE-5521</BILLOFENTRYNO>' +
        '<BILLOFENTRYDATE>20260501</BILLOFENTRYDATE>' +
        '<PORTCODE>INNSA1</PORTCODE>' +
        '<BASICPLACEOFRECEIPT>Nhava Sheva</BASICPLACEOFRECEIPT>' +
        '<BASICPORTOFLOADING>Nhava Sheva</BASICPORTOFLOADING>' +
        '<BASICPORTOFDISCHARGE>Jebel Ali</BASICPORTOFDISCHARGE>' +
        '<BASICSHIPVESSELNO>MV EVER GIVEN</BASICSHIPVESSELNO>' +
        '<BASICDESTINATIONCOUNTRY>UAE</BASICDESTINATIONCOUNTRY>' +
        '<CARRIERNAME>Blue Dart</CARRIERNAME>' +
        '<LORRYRECPTNO>LR-1234</LORRYRECPTNO>' +
        '<BILLOFLADINGNO>BL-5678</BILLOFLADINGNO>' +
        '<BILLOFLADINGDATE>20260502</BILLOFLADINGDATE>' +
        '</VOUCHER></COLLECTION></DATA></BODY></ENVELOPE>';
      const [voucher] = parser.mapVouchers(xml);
      expect(voucher.billOfEntryNumber).toBe('BOE-5521');
      expect(voucher.billOfEntryDate).toBe('20260501');
      expect(voucher.portCode).toBe('INNSA1');
      expect(voucher.placeOfReceiptByShipper).toBe('Nhava Sheva');
      expect(voucher.portOfLoading).toBe('Nhava Sheva');
      expect(voucher.portOfDischarge).toBe('Jebel Ali');
      expect(voucher.vesselFlightNumber).toBe('MV EVER GIVEN');
      expect(voucher.countryOfDestination).toBe('UAE');
      expect(voucher.carrierNameAgent).toBe('Blue Dart');
      expect(voucher.lorryReceiptNumber).toBe('LR-1234');
      expect(voucher.billOfLadingNumber).toBe('BL-5678');
      expect(voucher.billOfLadingDate).toBe('20260502');

      const [emptyVoucher] = parser.mapVouchers(
        '<ENVELOPE><BODY><DATA><COLLECTION><VOUCHER></VOUCHER></COLLECTION></DATA></BODY></ENVELOPE>',
      );
      expect(emptyVoucher.billOfEntryNumber).toBeNull();
      expect(emptyVoucher.carrierNameAgent).toBeNull();
      expect(emptyVoucher.lorryReceiptNumber).toBeNull();
    });

    it('parses a per-ledger-entry Narration, distinct from the voucher\'s own top-level narration — "Additional Descriptions for Ledgers" (confirmed real via a wildcard probe after the initial BasicUserDescription attempt came back absent, an Inventory-Entry-only field)', () => {
      const xml =
        '<ENVELOPE><BODY><IMPORTDATA><REQUESTDATA><TALLYMESSAGE><VOUCHER VCHTYPE="Payment">' +
        '<NARRATION>Voucher-level narration</NARRATION>' +
        '<ALLLEDGERENTRIES.LIST><LEDGERNAME>Electricity Expenses</LEDGERNAME><AMOUNT>-3328.00</AMOUNT>' +
        '<NARRATION>Line-level narration for this ledger entry</NARRATION></ALLLEDGERENTRIES.LIST>' +
        '</VOUCHER></TALLYMESSAGE></REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>';
      const [voucher] = parser.mapVouchers(xml);
      expect(voucher.narration).toBe('Voucher-level narration');
      expect(voucher.ledgerEntries[0].narration).toBe('Line-level narration for this ledger entry');
    });

    it('parses otherReference (BASICORDERREF) as a real, free-text field genuinely distinct from reference — resolved after a server-side-filtered recon found a real voucher with reference blank but otherReference populated as a sentence, not an order number', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION><VOUCHER>' +
        '<REFERENCE></REFERENCE>' +
        '<BASICORDERREF>Invoice for the Month of March 26</BASICORDERREF>' +
        '<PARTYORDERNO>PO-998</PARTYORDERNO>' +
        '<PARTYORDERDATE>20260401</PARTYORDERDATE>' +
        '</VOUCHER></COLLECTION></DATA></BODY></ENVELOPE>';
      const [voucher] = parser.mapVouchers(xml);
      expect(voucher.reference).toBeNull();
      expect(voucher.otherReference).toBe('Invoice for the Month of March 26');
      expect(voucher.partyOrderNumber).toBe('PO-998');
      expect(voucher.partyOrderDate).toBe('20260401');
    });

    it('parses Cost Centre/Class, the party\'s own mailing address, and Consignee City — corrected an initial oversight that left these real tags unwired', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION><VOUCHER>' +
        '<COSTCENTRENAME>Electricity Expenses</COSTCENTRENAME>' +
        '<ADDRESS.LIST TYPE="String"><ADDRESS>Plot 50, Sec 34</ADDRESS><ADDRESS>Gurgaon Haryana</ADDRESS></ADDRESS.LIST>' +
        '<CONSIGNEECITY>Gurgaon</CONSIGNEECITY>' +
        '</VOUCHER></COLLECTION></DATA></BODY></ENVELOPE>';
      const [voucher] = parser.mapVouchers(xml);
      expect(voucher.costCentreName).toBe('Electricity Expenses');
      expect(voucher.partyAddress).toBe('Plot 50, Sec 34\nGurgaon Haryana');
      expect(voucher.consigneeCity).toBe('Gurgaon');
    });

    it('parses SHIPPINGBILLNO/SHIPPINGBILLDATE — added 2026-11-24 for a user-supplied Debit Note field checklist, VERIFIED real (present, not absent) on live Debit Notes though empty on every domestic (non-export) one sampled', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION><VOUCHER>' +
        '<SHIPPINGBILLNO>SB-12345</SHIPPINGBILLNO>' +
        '<SHIPPINGBILLDATE>20260511</SHIPPINGBILLDATE>' +
        '</VOUCHER></COLLECTION></DATA></BODY></ENVELOPE>';
      const [voucher] = parser.mapVouchers(xml);
      expect(voucher.shippingBillNumber).toBe('SB-12345');
      expect(voucher.shippingBillDate).toBe('20260511');
    });

    // EnvelopeBuilder.buildVouchersRequest's real shape — Collection-style
    // (TYPE=Voucher), same BODY.DATA.COLLECTION.VOUCHER wrapper every master
    // collection uses (see mapLedgers/mapGroups fixtures above), not the
    // IMPORTDATA/REQUESTDATA shape used by the fixtures above (which model
    // report-export responses — kept only as a fallback for ad-hoc RAW probes,
    // see mapVouchers' doc comment).
    it('reads a Collection-style Voucher response — the shape the real VOUCHERS request now sends', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<VOUCHER><DATE>20250116</DATE><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>' +
        '<VOUCHERNUMBER>Coredge/24-25/29</VOUCHERNUMBER><PARTYLEDGERNAME>Rakuten Mobile Inc</PARTYLEDGERNAME>' +
        '<ALLLEDGERENTRIES.LIST><LEDGERNAME>Rakuten Mobile Inc</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-236798.23</AMOUNT></ALLLEDGERENTRIES.LIST>' +
        '<ALLLEDGERENTRIES.LIST><LEDGERNAME>Sales Account</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>236798.23</AMOUNT></ALLLEDGERENTRIES.LIST>' +
        '</VOUCHER>' +
        '<VOUCHER><DATE>20250117</DATE><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME><VOUCHERNUMBER>Coredge/24-25/30</VOUCHERNUMBER></VOUCHER>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const vouchers = parser.mapVouchers(xml);
      expect(vouchers).toHaveLength(2);
      expect(vouchers[0]).toMatchObject({
        date: '20250116',
        voucherType: 'Sales',
        voucherNumber: 'Coredge/24-25/29',
        partyLedgerName: 'Rakuten Mobile Inc',
      });
      expect(vouchers[0].ledgerEntries).toHaveLength(2);
      expect(vouchers[1]).toMatchObject({ voucherNumber: 'Coredge/24-25/30' });
    });
  });
});
