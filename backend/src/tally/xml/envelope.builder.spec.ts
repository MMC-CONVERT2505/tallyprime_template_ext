import { EnvelopeBuilder } from './envelope.builder';

describe('EnvelopeBuilder', () => {
  const builder = new EnvelopeBuilder();

  it('builds a well-formed report request with static variables', () => {
    const xml = builder.buildReportRequest({
      reportName: 'Day Book',
      company: 'ABC Ltd',
      fromDate: '20250401',
      toDate: '20250430',
      voucherType: 'Sales',
    });
    expect(xml).toContain('<REPORTNAME>Day Book</REPORTNAME>');
    expect(xml).toContain('<SVCURRENTCOMPANY>ABC Ltd</SVCURRENTCOMPANY>');
    expect(xml).toContain('<SVFROMDATE>20250401</SVFROMDATE>');
    expect(xml).toContain('<SVTODATE>20250430</SVTODATE>');
    expect(xml).toContain('<VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>');
    expect(xml).toContain('<SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>');
  });

  it('escapes ampersands in company names to keep the envelope well-formed', () => {
    const xml = builder.buildReportRequest({ reportName: 'Day Book', company: 'AT&T Ltd' });
    expect(xml).toContain('<SVCURRENTCOMPANY>AT&amp;T Ltd</SVCURRENTCOMPANY>');
    expect(xml).not.toContain('AT&T Ltd'); // raw ampersand must not survive
  });

  it('omits date/voucher static variables when not supplied', () => {
    const xml = builder.buildReportRequest({ reportName: 'List of Ledgers' });
    expect(xml).not.toContain('<SVFROMDATE>');
    expect(xml).not.toContain('<VOUCHERTYPENAME>');
  });

  it('builds a collection request for companies without a company scope', () => {
    const xml = builder.buildCompaniesRequest();
    expect(xml).toContain('<TYPE>Collection</TYPE>');
    expect(xml).toContain('<TYPE>Company</TYPE>');
    expect(xml).not.toContain('<SVCURRENTCOMPANY>');
  });

  it('builds a lean stock item collection request scoped to a company', () => {
    const xml = builder.buildStockItemsRequest('ABC Ltd');
    expect(xml).toContain('<TYPE>StockItem</TYPE>');
    expect(xml).toContain('<SVCURRENTCOMPANY>ABC Ltd</SVCURRENTCOMPANY>');
    expect(xml).toContain('<NATIVEMETHOD>BaseUnits</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>OpeningValue</NATIVEMETHOD>');
  });

  it('builds a lean ledger collection request that now includes Description', () => {
    const xml = builder.buildLedgersRequest('ABC Ltd');
    expect(xml).toContain('<TYPE>Ledger</TYPE>');
    expect(xml).toContain('<NATIVEMETHOD>Description</NATIVEMETHOD>');
  });

  it('requests the GSTIN/PAN/contact/address/bank fields Customer.xlsx/Vendor.xlsx need', () => {
    const xml = builder.buildLedgersRequest('ABC Ltd');
    // Field names verified live 2026-08-22 against a real Tally instance —
    // see this method's doc comment for the corrections made from an
    // earlier, unverified pass (GSTIN is NOT a flat field; BankDetails is
    // NOT a `.LIST`).
    expect(xml).toContain('<NATIVEMETHOD>LEDGSTREGDETAILS.LIST</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>INCOMETAXNUMBER</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>ADDRESS.LIST</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>BANKDETAILS</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>PAYMENTDETAILS.LIST</NATIVEMETHOD>');
  });

  it('requests MasterID/alias/bank-configuration/HSN/GST fields added 2026-11-04', () => {
    const xml = builder.buildLedgersRequest('ABC Ltd');
    expect(xml).toContain('<NATIVEMETHOD>MasterID</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>LANGUAGENAME.LIST</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>IFSCODE</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>BRANCHNAME</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>SWIFTCODE</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>BANKACCHOLDERNAME</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>BANKBSRCODE</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>CLIENTCODE</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>GSTTYPEOFSUPPLY</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>HSNDETAILS.LIST</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>GSTDETAILS.LIST</NATIVEMETHOD>');
  });

  it('requests LEDMULTIADDRESSLIST\'s own state/contact/phone/mobile/fax/email/PAN/TIN/CST/GSTIN/city sub-fields (added 2026-11-18)', () => {
    const xml = builder.buildLedgersRequest('ABC Ltd');
    expect(xml).toContain('<NATIVEMETHOD>LEDMULTIADDRESSLIST.LIST</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>LEDMULTIADDRESSLIST.EMAIL</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>LEDMULTIADDRESSLIST.PHONENUMBER</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>LEDMULTIADDRESSLIST.MOBILENUMBER</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>LEDMULTIADDRESSLIST.FAXNUMBER</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>LEDMULTIADDRESSLIST.COUNTRYISDCODE</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>LEDMULTIADDRESSLIST.CONTACTPERSON</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>LEDMULTIADDRESSLIST.INCOMETAXNUMBER</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>LEDMULTIADDRESSLIST.INTERSTATESTNUMBER</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>LEDMULTIADDRESSLIST.VATTINNUMBER</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>LEDMULTIADDRESSLIST.PARTYGSTIN</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>LEDMULTIADDRESSLIST.CITY</NATIVEMETHOD>');
  });

  it('never adds a third inline XML comment inside the Lean Ledgers collection body (live-confirmed fragility — see buildLedgersRequest\'s doc comment)', () => {
    const xml = builder.buildLedgersRequest('ABC Ltd');
    const collectionBody = xml.slice(xml.indexOf('<COLLECTION NAME="Lean Ledgers"'), xml.indexOf('</COLLECTION>'));
    const commentCount = (collectionBody.match(/<!--/g) ?? []).length;
    expect(commentCount).toBeLessThanOrEqual(2);
  });

  it('scopes ledger balances to a period via SVFROMDATE/SVTODATE when supplied', () => {
    const xml = builder.buildLedgersRequest('ABC Ltd', '20260401', '20260430');
    expect(xml).toContain('<SVFROMDATE>20260401</SVFROMDATE>');
    expect(xml).toContain('<SVTODATE>20260430</SVTODATE>');
  });

  it('omits SVFROMDATE/SVTODATE for ledgers when no period is supplied', () => {
    const xml = builder.buildLedgersRequest('ABC Ltd');
    expect(xml).not.toContain('<SVFROMDATE>');
    expect(xml).not.toContain('<SVTODATE>');
  });

  it('requests the Alias/HSN/GST-rate fields Item.xlsx needs (the real, nested-list field names, not the flat ones that were confirmed live to return nothing)', () => {
    const xml = builder.buildStockItemsRequest('ABC Ltd');
    expect(xml).toContain('<NATIVEMETHOD>ALIAS</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>HSNDETAILS.LIST</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>GSTDETAILS.LIST</NATIVEMETHOD>');
    expect(xml).not.toContain('<NATIVEMETHOD>HSNCODE</NATIVEMETHOD>');
    expect(xml).not.toContain('<NATIVEMETHOD>GSTRATE</NATIVEMETHOD>');
  });

  it('scopes stock item balances to a period via SVFROMDATE/SVTODATE when supplied', () => {
    const xml = builder.buildStockItemsRequest('ABC Ltd', '20260401', '20260430');
    expect(xml).toContain('<SVFROMDATE>20260401</SVFROMDATE>');
    expect(xml).toContain('<SVTODATE>20260430</SVTODATE>');
  });

  it('builds a lean cost centre collection request scoped to a company, including MasterID/Category', () => {
    const xml = builder.buildCostCentresRequest('ABC Ltd');
    expect(xml).toContain('<TYPE>CostCentre</TYPE>');
    expect(xml).toContain('<SVCURRENTCOMPANY>ABC Ltd</SVCURRENTCOMPANY>');
    expect(xml).toContain('<NATIVEMETHOD>Name</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>Parent</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>AlterID</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>MasterID</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>Category</NATIVEMETHOD>');
  });

  describe('remaining master types (2026-09-19 comprehensive-extraction pass)', () => {
    it('builds a lean stock group collection request, including MasterID/HSN/GST fields', () => {
      const xml = builder.buildStockGroupsRequest('ABC Ltd');
      expect(xml).toContain('<TYPE>StockGroup</TYPE>');
      expect(xml).toContain('<SVCURRENTCOMPANY>ABC Ltd</SVCURRENTCOMPANY>');
      expect(xml).toContain('<NATIVEMETHOD>Name</NATIVEMETHOD>');
      expect(xml).toContain('<NATIVEMETHOD>Parent</NATIVEMETHOD>');
      expect(xml).toContain('<NATIVEMETHOD>AlterID</NATIVEMETHOD>');
      expect(xml).toContain('<NATIVEMETHOD>MasterID</NATIVEMETHOD>');
      expect(xml).toContain('<NATIVEMETHOD>HSNDETAILS.LIST</NATIVEMETHOD>');
      expect(xml).toContain('<NATIVEMETHOD>GSTDETAILS.LIST</NATIVEMETHOD>');
    });

    it('builds a lean stock category collection request, including MasterID', () => {
      const xml = builder.buildStockCategoriesRequest('ABC Ltd');
      expect(xml).toContain('<TYPE>StockCategory</TYPE>');
      expect(xml).toContain('<NATIVEMETHOD>Name</NATIVEMETHOD>');
      expect(xml).toContain('<NATIVEMETHOD>Parent</NATIVEMETHOD>');
      expect(xml).toContain('<NATIVEMETHOD>MasterID</NATIVEMETHOD>');
    });

    it('builds a lean unit collection request, including MasterID', () => {
      const xml = builder.buildUnitsRequest('ABC Ltd');
      expect(xml).toContain('<TYPE>Unit</TYPE>');
      expect(xml).toContain('<NATIVEMETHOD>Name</NATIVEMETHOD>');
      expect(xml).toContain('<NATIVEMETHOD>OriginalName</NATIVEMETHOD>');
      expect(xml).toContain('<NATIVEMETHOD>IsSimpleUnit</NATIVEMETHOD>');
      expect(xml).toContain('<NATIVEMETHOD>DecimalPlaces</NATIVEMETHOD>');
      expect(xml).toContain('<NATIVEMETHOD>MasterID</NATIVEMETHOD>');
    });

    it('builds a lean currency collection request, including MasterID', () => {
      const xml = builder.buildCurrenciesRequest('ABC Ltd');
      expect(xml).toContain('<TYPE>Currency</TYPE>');
      expect(xml).toContain('<NATIVEMETHOD>Name</NATIVEMETHOD>');
      expect(xml).toContain('<NATIVEMETHOD>OriginalName</NATIVEMETHOD>');
      expect(xml).toContain('<NATIVEMETHOD>ExpandedSymbol</NATIVEMETHOD>');
      expect(xml).toContain('<NATIVEMETHOD>MasterID</NATIVEMETHOD>');
    });

    it('builds a lean godown collection request, including MasterID/ADDRESS.LIST', () => {
      const xml = builder.buildGodownsRequest('ABC Ltd');
      expect(xml).toContain('<TYPE>Godown</TYPE>');
      expect(xml).toContain('<NATIVEMETHOD>Name</NATIVEMETHOD>');
      expect(xml).toContain('<NATIVEMETHOD>Parent</NATIVEMETHOD>');
      expect(xml).toContain('<NATIVEMETHOD>MasterID</NATIVEMETHOD>');
      expect(xml).toContain('<NATIVEMETHOD>ADDRESS.LIST</NATIVEMETHOD>');
    });

    it('builds a lean cost category collection request, including MasterID', () => {
      const xml = builder.buildCostCategoriesRequest('ABC Ltd');
      expect(xml).toContain('<TYPE>CostCategory</TYPE>');
      expect(xml).toContain('<NATIVEMETHOD>Name</NATIVEMETHOD>');
      expect(xml).toContain('<NATIVEMETHOD>AlterID</NATIVEMETHOD>');
      expect(xml).toContain('<NATIVEMETHOD>MasterID</NATIVEMETHOD>');
    });

    it('builds a lean voucher type collection request, including MasterID/NumberingMethod/ISDEEMEDPOSITIVE', () => {
      const xml = builder.buildVoucherTypesRequest('ABC Ltd');
      expect(xml).toContain('<TYPE>VoucherType</TYPE>');
      expect(xml).toContain('<NATIVEMETHOD>Name</NATIVEMETHOD>');
      expect(xml).toContain('<NATIVEMETHOD>Parent</NATIVEMETHOD>');
      expect(xml).toContain('<NATIVEMETHOD>MasterID</NATIVEMETHOD>');
      expect(xml).toContain('<NATIVEMETHOD>NumberingMethod</NATIVEMETHOD>');
      expect(xml).toContain('<NATIVEMETHOD>ISDEEMEDPOSITIVE</NATIVEMETHOD>');
    });

    it('every new request stays a single Collection per TDLMESSAGE — this Tally build has shown fragility with multiple <COLLECTION> blocks in one message', () => {
      for (const xml of [
        builder.buildStockGroupsRequest('ABC Ltd'),
        builder.buildStockCategoriesRequest('ABC Ltd'),
        builder.buildUnitsRequest('ABC Ltd'),
        builder.buildCurrenciesRequest('ABC Ltd'),
        builder.buildGodownsRequest('ABC Ltd'),
        builder.buildCostCategoriesRequest('ABC Ltd'),
        builder.buildVoucherTypesRequest('ABC Ltd'),
      ]) {
        expect(xml.match(/<COLLECTION /g)).toHaveLength(1);
      }
    });
  });

  it('builds a lean group collection request scoped to a company', () => {
    const xml = builder.buildGroupsRequest('ABC Ltd');
    expect(xml).toContain('<TYPE>Group</TYPE>');
    expect(xml).toContain('<SVCURRENTCOMPANY>ABC Ltd</SVCURRENTCOMPANY>');
    expect(xml).toContain('<NATIVEMETHOD>Name</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>Parent</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>AlterID</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>MasterID</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>HSNDETAILS.LIST</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>GSTDETAILS.LIST</NATIVEMETHOD>');
  });

  it('builds a cheap Name+AlterID ledger request with no balance fields', () => {
    const xml = builder.buildLedgerNamesRequest('ABC Ltd');
    expect(xml).toContain('<TYPE>Ledger</TYPE>');
    expect(xml).toContain('<NATIVEMETHOD>Name</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>AlterID</NATIVEMETHOD>');
    expect(xml).not.toContain('<NATIVEMETHOD>OpeningBalance</NATIVEMETHOD>');
    expect(xml).not.toContain('<NATIVEMETHOD>ClosingBalance</NATIVEMETHOD>');
  });

  it('builds a cheap Name+AlterID stock item request with no balance/value fields', () => {
    const xml = builder.buildStockItemNamesRequest('ABC Ltd');
    expect(xml).toContain('<TYPE>StockItem</TYPE>');
    expect(xml).toContain('<NATIVEMETHOD>Name</NATIVEMETHOD>');
    expect(xml).toContain('<NATIVEMETHOD>AlterID</NATIVEMETHOD>');
    expect(xml).not.toContain('<NATIVEMETHOD>OpeningBalance</NATIVEMETHOD>');
    expect(xml).not.toContain('<NATIVEMETHOD>OpeningValue</NATIVEMETHOD>');
  });

  it('adds an AlterID-range FILTER and matching formula when batching ledgers, operators XML-escaped', () => {
    const xml = builder.buildLedgersRequest('ABC Ltd', undefined, undefined, {
      from: 100,
      to: 400,
    });
    expect(xml).toContain('<FILTER>AlterIdRangeFilter</FILTER>');
    // `<=`/`>=` contain literal angle brackets — invalid raw inside XML text
    // content, so the whole formula (operators included) must come out
    // entity-escaped, same lesson learned from the name-range approach this replaced.
    expect(xml).toContain(
      '<SYSTEM TYPE="Formulae" NAME="AlterIdRangeFilter">$AlterID &gt;= 100 AND $AlterID &lt;= 400</SYSTEM>',
    );
  });

  it('uses a plain numeric AlterID comparison, not a name — no quoting, no string-collation exposure', () => {
    const xml = builder.buildLedgersRequest('ABC Ltd', undefined, undefined, { from: 1, to: 9999 });
    expect(xml).not.toContain('$Name');
    expect(xml).not.toContain('&quot;'); // no quoted string literal at all — pure integer comparison
  });

  it('omits the FILTER/formula entirely for ledgers when no alterIdRange is given (unbatched, unchanged)', () => {
    const xml = builder.buildLedgersRequest('ABC Ltd');
    expect(xml).not.toContain('<FILTER>');
    expect(xml).not.toContain('SYSTEM TYPE="Formulae"');
  });

  it('adds an AlterID-range FILTER and matching formula when batching stock items', () => {
    const xml = builder.buildStockItemsRequest('ABC Ltd', undefined, undefined, {
      from: 5,
      to: 12,
    });
    expect(xml).toContain('<FILTER>AlterIdRangeFilter</FILTER>');
    expect(xml).toContain(
      '<SYSTEM TYPE="Formulae" NAME="AlterIdRangeFilter">$AlterID &gt;= 5 AND $AlterID &lt;= 12</SYSTEM>',
    );
  });

  it('omits the FILTER/formula entirely for stock items when no alterIdRange is given (unbatched, unchanged)', () => {
    const xml = builder.buildStockItemsRequest('ABC Ltd');
    expect(xml).not.toContain('<FILTER>');
    expect(xml).not.toContain('SYSTEM TYPE="Formulae"');
  });

  describe('buildVouchersRequest', () => {
    // Collection-style (TYPE=Collection, TYPE=Voucher), NOT a report export —
    // live-verified 2026-08-25 that REPORTNAME="Day Book" never resolves
    // against a real TallyPrime instance and silently returns an unrelated
    // fallback (same 1 voucher regardless of date range or company). See
    // this method's doc comment for the full incident writeup.
    it('builds a Voucher collection request, not a Day Book report export', () => {
      const xml = builder.buildVouchersRequest('ABC Ltd', '20250101', '20250131');
      expect(xml).toContain('<TYPE>Collection</TYPE>');
      expect(xml).toContain('<TYPE>Voucher</TYPE>');
      expect(xml).not.toContain('<REPORTNAME>Day Book</REPORTNAME>');
      expect(xml).not.toContain('Export Data');
    });

    it('scopes to the company and requests the fields TallyResponseParser.mapVoucher reads', () => {
      const xml = builder.buildVouchersRequest('ABC Ltd', '20250101', '20250131');
      expect(xml).toContain('<SVCURRENTCOMPANY>ABC Ltd</SVCURRENTCOMPANY>');
      expect(xml).toContain('<FETCH>Date</FETCH>');
      expect(xml).toContain('<FETCH>VoucherTypeName</FETCH>');
      expect(xml).toContain('<FETCH>VoucherNumber</FETCH>');
      expect(xml).toContain('<FETCH>PartyLedgerName</FETCH>');
      expect(xml).toContain('<FETCH>AllLedgerEntries.List</FETCH>');
      expect(xml).toContain('<FETCH>AllInventoryEntries.List</FETCH>');
      expect(xml).toContain('<FETCH>AllInventoryEntries.BatchAllocations.List</FETCH>');
      expect(xml).toContain('<FETCH>AllInventoryEntries.BatchAllocations.GodownName</FETCH>');
      expect(xml).toContain('<FETCH>AllInventoryEntries.BasicUserDescription.List</FETCH>');
      expect(xml).toContain('<FETCH>BASICSHIPDOCUMENTNO</FETCH>');
      expect(xml).toContain('<FETCH>SHIPPINGBILLNO</FETCH>');
      expect(xml).toContain('<FETCH>SHIPPINGBILLDATE</FETCH>');
    });

    it('filters by date range via a self-contained $$Date literal FILTER/formula, not ##SVFROMDATE/##SVTODATE', () => {
      const xml = builder.buildVouchersRequest('ABC Ltd', '20250101', '20250131');
      expect(xml).toContain('<FILTER>VoucherDateRangeFilter</FILTER>');
      expect(xml).toContain(
        '<SYSTEM TYPE="Formulae" NAME="VoucherDateRangeFilter">$Date &gt;= $$Date:&quot;1-Jan-2025&quot; ' +
          'AND $Date &lt;= $$Date:&quot;31-Jan-2025&quot;</SYSTEM>',
      );
      // Live-verified 2026-08-25: referencing ##SVFROMDATE/##SVTODATE inside
      // this formula silently ignored the caller's dates and returned
      // Tally's own current-financial-year vouchers instead — see this
      // method's doc comment. Regression guard against reintroducing that.
      expect(xml).not.toContain('##SVFROMDATE');
      expect(xml).not.toContain('##SVTODATE');
    });

    it('formats a single-digit day/month without zero-padding, matching $$Date literal convention', () => {
      const xml = builder.buildVouchersRequest('ABC Ltd', '20260405', '20260409');
      expect(xml).toContain('$$Date:&quot;5-Apr-2026&quot;');
      expect(xml).toContain('$$Date:&quot;9-Apr-2026&quot;');
    });

    // A 6th optional param, `widenDateRangeToFullMonths` — see
    // EnvelopeBuilder.dateRangeFormula's 2026-11-24 doc comment: a real
    // TallyPrime build was VERIFIED live to silently return ZERO vouchers
    // whenever the FILTER's upper ($Date <=) bound isn't the last calendar
    // day of its month, reproducible across a dozen+ combinations against a
    // real company, independent of range width — even though the exact same
    // $$Date:"D-Mon-YYYY" syntax this project already uses is correct.
    // Defaults to false (the exact literal dates, unchanged) rather than
    // widening unconditionally — only TransactionExtractionService.
    // fetchVouchersSafely's retry-on-empty path ever passes `true`, after an
    // earlier always-widen version of this fix was found live to make even
    // a single-day ad-hoc query fetch (and spend 5+ minutes parsing) an
    // entire month of every voucher type.
    describe('widenDateRangeToFullMonths (the 2026-11-24 partial-month $Date FILTER workaround)', () => {
      it('defaults to the exact requested dates, not widened, when omitted', () => {
        const xml = builder.buildVouchersRequest('ABC Ltd', '20260405', '20260409');
        expect(xml).toContain(
          '<SYSTEM TYPE="Formulae" NAME="VoucherDateRangeFilter">$Date &gt;= $$Date:&quot;5-Apr-2026&quot; ' +
            'AND $Date &lt;= $$Date:&quot;9-Apr-2026&quot;</SYSTEM>',
        );
      });

      it('widens a partial-month range out to the full enclosing calendar month, inclusive both ends, when true', () => {
        const xml = builder.buildVouchersRequest('ABC Ltd', '20260405', '20260409', undefined, true);
        expect(xml).toContain(
          '<SYSTEM TYPE="Formulae" NAME="VoucherDateRangeFilter">$Date &gt;= $$Date:&quot;1-Apr-2026&quot; ' +
            'AND $Date &lt;= $$Date:&quot;30-Apr-2026&quot;</SYSTEM>',
        );
      });

      it('widens a multi-month range out to the full enclosing months on each end independently', () => {
        const xml = builder.buildVouchersRequest('ABC Ltd', '20260215', '20260410', undefined, true);
        expect(xml).toContain(
          '<SYSTEM TYPE="Formulae" NAME="VoucherDateRangeFilter">$Date &gt;= $$Date:&quot;1-Feb-2026&quot; ' +
            'AND $Date &lt;= $$Date:&quot;30-Apr-2026&quot;</SYSTEM>',
        );
      });

      it('leaves an already month-aligned range unchanged even when widening is requested', () => {
        const xml = builder.buildVouchersRequest('ABC Ltd', '20250101', '20250131', undefined, true);
        expect(xml).toContain(
          '<SYSTEM TYPE="Formulae" NAME="VoucherDateRangeFilter">$Date &gt;= $$Date:&quot;1-Jan-2025&quot; ' +
            'AND $Date &lt;= $$Date:&quot;31-Jan-2025&quot;</SYSTEM>',
        );
      });

      it('resolves the correct last day of February in a leap year', () => {
        const xml = builder.buildVouchersRequest('ABC Ltd', '20280210', '20280215', undefined, true); // 2028 is a leap year
        expect(xml).toContain('$$Date:&quot;29-Feb-2028&quot;');
      });

      it('resolves the correct last day of February in a non-leap year', () => {
        const xml = builder.buildVouchersRequest('ABC Ltd', '20260210', '20260215', undefined, true); // 2026 is not a leap year
        expect(xml).toContain('$$Date:&quot;28-Feb-2026&quot;');
      });
    });
  });

  describe('buildVoucherCountProbeRequest', () => {
    // Same Collection/$$Date-FILTER shape as buildVouchersRequest, but with
    // a minimal FETCH list — see TransactionExtractionService.
    // probeVoucherCount for why: a cheap measurement of how much data a
    // range holds, not the data itself.
    it('builds a Voucher collection request with the same date-range filter as buildVouchersRequest', () => {
      const xml = builder.buildVoucherCountProbeRequest('ABC Ltd', '20250101', '20250131');
      expect(xml).toContain('<TYPE>Collection</TYPE>');
      expect(xml).toContain('<TYPE>Voucher</TYPE>');
      expect(xml).toContain('<FILTER>VoucherDateRangeFilter</FILTER>');
      expect(xml).toContain(
        '<SYSTEM TYPE="Formulae" NAME="VoucherDateRangeFilter">$Date &gt;= $$Date:&quot;1-Jan-2025&quot; ' +
          'AND $Date &lt;= $$Date:&quot;31-Jan-2025&quot;</SYSTEM>',
      );
    });

    it('fetches only Date and VoucherTypeName — enough to count and voucherType-filter, nothing more', () => {
      const xml = builder.buildVoucherCountProbeRequest('ABC Ltd', '20250101', '20250131');
      expect(xml).toContain('<FETCH>Date</FETCH>');
      expect(xml).toContain('<FETCH>VoucherTypeName</FETCH>');
      expect(xml).not.toContain('<FETCH>AllLedgerEntries.List</FETCH>');
      expect(xml).not.toContain('<FETCH>AllInventoryEntries.List</FETCH>');
      expect(xml).not.toContain('<FETCH>PartyLedgerName</FETCH>');
    });

    it('scopes to the company', () => {
      const xml = builder.buildVoucherCountProbeRequest('ABC Ltd', '20250101', '20250131');
      expect(xml).toContain('<SVCURRENTCOMPANY>ABC Ltd</SVCURRENTCOMPANY>');
    });

    it('accepts the same widenDateRangeToFullMonths flag as buildVouchersRequest', () => {
      const xml = builder.buildVoucherCountProbeRequest('ABC Ltd', '20260405', '20260409', true);
      expect(xml).toContain(
        '<SYSTEM TYPE="Formulae" NAME="VoucherDateRangeFilter">$Date &gt;= $$Date:&quot;1-Apr-2026&quot; ' +
          'AND $Date &lt;= $$Date:&quot;30-Apr-2026&quot;</SYSTEM>',
      );
    });
  });
});
