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
        website: null,
        creditLimit: null,
        contactPersonName: null,
        mailingName: null,
        creditPeriod: null,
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
  });

  describe('mapGroups', () => {
    it('parses name/parent/alterId, tolerating an omitted parent (top-level group)', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<GROUP><NAME>Employee</NAME><PARENT>Current Liabilities</PARENT><ALTERID>12</ALTERID></GROUP>' +
        '<GROUP><NAME>Current Liabilities</NAME></GROUP>' + // top-level: no parent
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const groups = parser.mapGroups(xml);
      expect(groups).toEqual([
        { name: 'Employee', parent: 'Current Liabilities', alterId: 12 },
        { name: 'Current Liabilities', parent: null, alterId: null },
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
        { name: 'Finished Goods', parent: 'Primary', alterId: 10 },
      ]);

      const empty = '<ENVELOPE><BODY><DATA><COLLECTION>   </COLLECTION></DATA></BODY></ENVELOPE>';
      expect(parser.mapStockGroups(empty)).toEqual([]);
    });

    it('mapStockCategories parses name/parent/alterId', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<STOCKCATEGORY><NAME>Electronics</NAME><PARENT>Primary</PARENT><ALTERID>20</ALTERID></STOCKCATEGORY>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      expect(parser.mapStockCategories(xml)).toEqual([
        { name: 'Electronics', parent: 'Primary', alterId: 20 },
      ]);
    });

    it('mapUnits parses name/originalName/isSimpleUnit/decimalPlaces/alterId — VERIFIED live: NAME can differ from ORIGINALNAME (e.g. "TB"/"TBRaw")', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<UNIT><NAME>TB</NAME><ORIGINALNAME>TBRaw</ORIGINALNAME><ISSIMPLEUNIT>Yes</ISSIMPLEUNIT>' +
        '<DECIMALPLACES>0</DECIMALPLACES><ALTERID>6291</ALTERID></UNIT>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      expect(parser.mapUnits(xml)).toEqual([
        { name: 'TB', originalName: 'TBRaw', isSimpleUnit: true, decimalPlaces: 0, alterId: 6291 },
      ]);
    });

    it('mapCurrencies parses name/originalName/expandedSymbol/decimalPlaces/alterId — VERIFIED live: this company has 3 real currencies (INR/USD/UAE Dirham)', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<CURRENCY><NAME>$</NAME><ORIGINALNAME>$</ORIGINALNAME><EXPANDEDSYMBOL>USD</EXPANDEDSYMBOL>' +
        '<DECIMALPLACES>2</DECIMALPLACES><ALTERID>6495</ALTERID></CURRENCY>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      expect(parser.mapCurrencies(xml)).toEqual([
        { name: '$', originalName: '$', expandedSymbol: 'USD', decimalPlaces: 2, alterId: 6495 },
      ]);
    });

    it('mapGodowns parses name/parent/alterId — VERIFIED live: this company has exactly 1, the Tally-created default "Main Location"', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<GODOWN><NAME>Main Location</NAME><PARENT>Primary</PARENT><ALTERID>5202</ALTERID></GODOWN>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      expect(parser.mapGodowns(xml)).toEqual([
        { name: 'Main Location', parent: 'Primary', alterId: 5202 },
      ]);
    });

    it('mapCostCategories parses name/alterId (no Parent field — Cost Categories are flat)', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<COSTCATEGORY><NAME>Primary Cost Category</NAME><ALTERID>5201</ALTERID></COSTCATEGORY>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      expect(parser.mapCostCategories(xml)).toEqual([
        { name: 'Primary Cost Category', alterId: 5201 },
      ]);
    });

    it('mapVoucherTypes parses name/parent/alterId — VERIFIED live: 24 real types configured, every standard Tally one', () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<VOUCHERTYPE><NAME>Sales</NAME><PARENT>Sales</PARENT><ALTERID>100</ALTERID></VOUCHERTYPE>' +
        '<VOUCHERTYPE><NAME>Credit Note</NAME><PARENT>Credit Note</PARENT><ALTERID>101</ALTERID></VOUCHERTYPE>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      expect(parser.mapVoucherTypes(xml)).toEqual([
        { name: 'Sales', parent: 'Sales', alterId: 100 },
        { name: 'Credit Note', parent: 'Credit Note', alterId: 101 },
      ]);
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
        gstRate: null,
        gstTaxability: null,
        itcIneligible: null,
        itemType: null,
        inventoryValuationMethod: null,
        salesAccount: null,
        purchaseAccount: null,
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
        gstRate: null,
        gstTaxability: null,
        itcIneligible: null,
        itemType: null,
        inventoryValuationMethod: null,
        salesAccount: null,
        purchaseAccount: null,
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
        },
      ]);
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
        { name: 'Inv-101', amount: -1000 },
        { name: 'Inv-102', amount: -800 },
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
