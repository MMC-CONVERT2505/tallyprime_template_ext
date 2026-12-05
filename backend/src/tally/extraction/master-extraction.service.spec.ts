import { BadRequestException } from '@nestjs/common';
import { EnvelopeBuilder } from '../xml/envelope.builder';
import { TallyResponseParser } from '../xml/response.parser';
import { XmlParseWorkerService } from '../xml/xml-parse-worker.service';
import { MasterExtractionService } from './master-extraction.service';

describe('MasterExtractionService', () => {
  // Large enough that no existing test's collection size accidentally
  // triggers batching — batching behavior itself is covered by its own
  // describe blocks below with an explicit small override.
  const NO_BATCHING = 1000;

  function makeService(
    overrides: {
      connectorPost?: jest.Mock;
      defaultCompany?: string;
      masterBatchSize?: number;
      periodBatchSize?: number;
      periodBatchSizeStockItems?: number;
      stockItemsPeriodScopingEnabled?: boolean;
      chunkDelayMs?: number;
      jobs?: { create: jest.Mock; save: jest.Mock; update: jest.Mock };
    } = {},
  ) {
    const builder = new EnvelopeBuilder();
    const buildLedgersRequest = jest.spyOn(builder, 'buildLedgersRequest');
    const buildStockItemsRequest = jest.spyOn(builder, 'buildStockItemsRequest');
    const buildLedgerNamesRequest = jest.spyOn(builder, 'buildLedgerNamesRequest');
    const buildStockItemNamesRequest = jest.spyOn(builder, 'buildStockItemNamesRequest');

    const connector = {
      post: overrides.connectorPost ?? jest.fn().mockResolvedValue('<ENVELOPE></ENVELOPE>'),
    };
    const parser = new TallyResponseParser();
    // Real instance wrapping the same parser — every test payload here is
    // tiny (well under the worker-dispatch threshold), so this always takes
    // the synchronous in-process path and behaves identically to calling
    // parser.mapLedgers/mapStockItems directly, with no mocking needed.
    const parserWorker = new XmlParseWorkerService(parser);
    const config = {
      getOrThrow: () => ({
        defaultCompany: overrides.defaultCompany ?? '',
        masterBatchSize: overrides.masterBatchSize ?? NO_BATCHING,
        periodBatchSize: overrides.periodBatchSize ?? NO_BATCHING,
        periodBatchSizeStockItems: overrides.periodBatchSizeStockItems ?? NO_BATCHING,
        // Mirrors the real production default (false) — see
        // TallyConfig.stockItemsPeriodScopingEnabled. Tests that exercise
        // period-scoped STOCK_ITEMS batching must opt in explicitly.
        stockItemsPeriodScopingEnabled: overrides.stockItemsPeriodScopingEnabled ?? false,
        // 0 by default — tests should never actually wait on this; the
        // dedicated batching tests below override it and stub out the timer.
        chunkDelayMs: overrides.chunkDelayMs ?? 0,
      }),
    };

    const service = new MasterExtractionService(
      parserWorker,
      builder,
      connector as any,
      parser,
      config as any,
      overrides.jobs as any,
      undefined,
    );
    return {
      service,
      buildLedgersRequest,
      buildStockItemsRequest,
      buildLedgerNamesRequest,
      buildStockItemNamesRequest,
      connector,
    };
  }

  /** Bare-minimum ExtractionJobRepository double — `create` just echoes the
   *  data through, `save` stamps an id so runExtraction's `job` is non-null
   *  and reportProgress/finishJob actually call `update`. */
  function makeJobsRepo() {
    return {
      create: jest.fn((data: unknown) => data),
      save: jest.fn(async (data: unknown) => ({ id: 'job-1', ...(data as object) })),
      update: jest.fn().mockResolvedValue({}),
    };
  }

  /**
   * Names-only or full-field collection response, matching whichever tag the
   * parser expects for that type. Always includes AlterID — batching keys
   * off it, not the name (see MasterExtractionService's doc comment on why).
   */
  function collectionXml(
    tag: 'LEDGER' | 'STOCKITEM',
    entries: Array<{ name: string; alterId: number; reservedName?: string }>,
  ): string {
    const items = entries
      .map(
        (e) =>
          `<${tag} RESERVEDNAME="${e.reservedName ?? ''}">` +
          `<NAME>${e.name}</NAME><ALTERID>${e.alterId}</ALTERID></${tag}>`,
      )
      .join('');
    return `<ENVELOPE><BODY><DATA><COLLECTION>${items}</COLLECTION></DATA></BODY></ENVELOPE>`;
  }

  const entry = (name: string, alterId: number, reservedName?: string) => ({
    name,
    alterId,
    reservedName,
  });

  describe('getLedgers', () => {
    it('passes fromDate/toDate through to buildLedgersRequest when both are supplied', async () => {
      const { service, buildLedgersRequest } = makeService();

      await service.getLedgers('ABC Ltd', '20260401', '20260430');

      expect(buildLedgersRequest).toHaveBeenCalledWith('ABC Ltd', '20260401', '20260430');
    });

    it('builds ledgers with no period when fromDate/toDate are omitted (unchanged current-period behavior)', async () => {
      const { service, buildLedgersRequest } = makeService();

      await service.getLedgers('ABC Ltd');

      expect(buildLedgersRequest).toHaveBeenCalledWith('ABC Ltd', undefined, undefined);
    });

    it('rejects a fromDate after toDate, before ever calling the connector', async () => {
      const { service, connector } = makeService();

      await expect(service.getLedgers('ABC Ltd', '20260430', '20260401')).rejects.toThrow(
        BadRequestException,
      );
      expect(connector.post).not.toHaveBeenCalled();
    });

    it('falls back to the configured default company when none is supplied', async () => {
      const { service, buildLedgersRequest } = makeService({ defaultCompany: 'Default Co' });

      await service.getLedgers();

      expect(buildLedgersRequest).toHaveBeenCalledWith('Default Co', undefined, undefined);
    });

    it('rejects when no company is supplied and no default is configured', async () => {
      const { service } = makeService({ defaultCompany: '' });

      await expect(service.getLedgers()).rejects.toThrow(BadRequestException);
    });
  });

  describe('getStockItems', () => {
    it('rejects a period-scoped request by default — confirmed live to wedge Tally regardless of batch size', async () => {
      const { service, connector } = makeService();

      await expect(service.getStockItems('ABC Ltd', '20260401', '20260430')).rejects.toThrow(
        /Period-scoped Stock Item fetches.*are disabled/,
      );
      expect(connector.post).not.toHaveBeenCalled();
    });

    it('allows a period-scoped request through, passing fromDate/toDate to buildStockItemsRequest, once explicitly enabled', async () => {
      const { service, buildStockItemsRequest } = makeService({
        stockItemsPeriodScopingEnabled: true,
      });

      await service.getStockItems('ABC Ltd', '20260401', '20260430');

      expect(buildStockItemsRequest).toHaveBeenCalledWith('ABC Ltd', '20260401', '20260430');
    });

    it('never rejects an UNSCOPED request, regardless of stockItemsPeriodScopingEnabled', async () => {
      const { service, buildStockItemsRequest } = makeService();

      await service.getStockItems('ABC Ltd');

      expect(buildStockItemsRequest).toHaveBeenCalledWith('ABC Ltd', undefined, undefined);
    });

    it('rejects a fromDate after toDate before checking whether period scoping is enabled at all, before ever calling the connector', async () => {
      const { service, connector } = makeService({ stockItemsPeriodScopingEnabled: true });

      await expect(service.getStockItems('ABC Ltd', '20260430', '20260401')).rejects.toThrow(
        BadRequestException,
      );
      expect(connector.post).not.toHaveBeenCalled();
    });

    // Same "GST Rate Setup" report/mechanism as getStockGroups (see that
    // describe block and TallyStockItem.effectiveGstTaxability's doc
    // comment) — a Stock Item inherits from its Stock Group the same way a
    // Stock Group inherits from Company.
    it('backfills effectiveGst* from the "GST Rate Setup" report only for items that have no own explicit GST classification', async () => {
      const stockItemsXml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<STOCKITEM><NAME>Widget A</NAME><PARENT>Finished Goods</PARENT><ALTERID>1</ALTERID></STOCKITEM>' +
        '<STOCKITEM><NAME>Garbage Bags in Kgs.</NAME><PARENT>Consumables</PARENT><ALTERID>2</ALTERID>' +
        '<GSTDETAILS.LIST><TAXABILITY>Taxable</TAXABILITY>' +
        '<STATEWISEDETAILS.LIST><STATENAME>Any</STATENAME>' +
        '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>IGST</GSTRATEDUTYHEAD><GSTRATE>18</GSTRATE></RATEDETAILS.LIST>' +
        '</STATEWISEDETAILS.LIST></GSTDETAILS.LIST>' +
        '<HSNDETAILS.LIST><HSNCODE>3923</HSNCODE></HSNDETAILS.LIST>' +
        '</STOCKITEM>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const gstRateSetupXml =
        '<ENVELOPE>' +
        '<GSTMASTERDISPNAME>Widget A</GSTMASTERDISPNAME>' +
        '<GSTRATETAXTYPE>(Taxable)</GSTRATETAXTYPE>' +
        '<GSTRATEIGSTRATE>(18 %)</GSTRATEIGSTRATE>' +
        '<HSNSACCODE></HSNSACCODE>' +
        '</ENVELOPE>';
      // fetchStockItemsBatched always makes a names+AlterID pass before the
      // real fetch (see its doc comment) — reusing stockItemsXml for it is
      // fine, since mapStockItems only needs NAME/ALTERID out of that pass.
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(stockItemsXml)
        .mockResolvedValueOnce(stockItemsXml)
        .mockResolvedValueOnce(gstRateSetupXml);
      const { service } = makeService({ connectorPost });

      const result = await service.getStockItems('ABC Ltd');

      const widgetA = result.find((s) => s.name === 'Widget A');
      expect(widgetA?.gstTaxability).toBeNull();
      expect(widgetA).toMatchObject({
        effectiveGstTaxability: 'Taxable',
        effectiveGstRate: 18,
        effectiveHsnCode: null,
      });

      const garbageBags = result.find((s) => s.name === 'Garbage Bags in Kgs.');
      expect(garbageBags).toMatchObject({
        gstTaxability: 'Taxable',
        effectiveGstTaxability: 'Taxable',
        effectiveGstRate: 18,
        effectiveHsnCode: '3923',
      });
    });

    // Real live bug — Stock Item "Steel Dustbin" (MasterID 6413): own HSN
    // blank, not one of the report's own ~1330/5492 covered masters, yet
    // Tally's UI resolves HSN "3923"/Source "Plastic" from its parent Stock
    // Group. Before this fix, effectiveHsnCode/effectiveGstRate/
    // effectiveGstTaxability NEVER walked the item's own parent Stock Group
    // chain at all — only the item's own field and the report keyed by the
    // ITEM's own name — so this came back null. See
    // TallyStockItem.effectiveHsnSourceName's doc comment.
    it('walks UP the item\'s own parent Stock Group chain for effectiveGst*/effectiveHsnCode when neither the item\'s own value nor the report (by the item\'s own name) resolves anything', async () => {
      const stockItemsXml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<STOCKITEM><NAME>Steel Dustbin</NAME><PARENT>Plastic</PARENT><ALTERID>1</ALTERID></STOCKITEM>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      // Report has no entry for "Steel Dustbin" at all (empty envelope —
      // mapGstRateSetupReport should produce an empty map).
      const gstRateSetupXml = '<ENVELOPE></ENVELOPE>';
      const stockGroupsXml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<STOCKGROUP><NAME>Plastic</NAME><PARENT></PARENT><ALTERID>5</ALTERID>' +
        '<HSNDETAILS.LIST><HSNCODE>3923</HSNCODE></HSNDETAILS.LIST>' +
        '<GSTDETAILS.LIST><TAXABILITY>Taxable</TAXABILITY>' +
        '<STATEWISEDETAILS.LIST><STATENAME>Any</STATENAME>' +
        '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>IGST</GSTRATEDUTYHEAD><GSTRATE>18</GSTRATE></RATEDETAILS.LIST>' +
        '</STATEWISEDETAILS.LIST></GSTDETAILS.LIST>' +
        '</STOCKGROUP>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(stockItemsXml) // names+AlterID pass
        .mockResolvedValueOnce(stockItemsXml) // real fetch
        .mockResolvedValueOnce(gstRateSetupXml) // GST Rate Setup report
        .mockResolvedValueOnce(stockGroupsXml); // lightweight Stock Groups fetch
      const { service } = makeService({ connectorPost });

      const result = await service.getStockItems('ABC Ltd');

      const steelDustbin = result.find((s) => s.name === 'Steel Dustbin');
      expect(steelDustbin?.hsnCode).toBeNull();
      expect(steelDustbin).toMatchObject({
        effectiveHsnCode: '3923',
        effectiveGstTaxability: 'Taxable',
        effectiveGstRate: 18,
        effectiveHsnSourceName: 'Plastic',
        effectiveGstSourceName: 'Plastic',
      });
    });

    it('degrades to no resolved backfill (not a thrown error) when the "GST Rate Setup" report fetch fails', async () => {
      const stockItemsXml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<STOCKITEM><NAME>Widget A</NAME><PARENT>Finished Goods</PARENT><ALTERID>1</ALTERID></STOCKITEM>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(stockItemsXml) // names+AlterID pass
        .mockResolvedValueOnce(stockItemsXml) // real fetch
        .mockRejectedValueOnce(new Error('Tally unreachable')); // GST Rate Setup report
      const { service } = makeService({ connectorPost });

      const result = await service.getStockItems('ABC Ltd');

      expect(result).toEqual([
        expect.objectContaining({
          name: 'Widget A',
          effectiveGstTaxability: null,
          effectiveGstRate: null,
          effectiveHsnCode: null,
        }),
      ]);
    });
  });

  describe('getGroups', () => {
    it('resolves the company and returns the mapped groups', async () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION><GROUP><NAME>Sundry Debtors</NAME><PARENT>Current Assets</PARENT></GROUP></COLLECTION></DATA></BODY></ENVELOPE>';
      const { service } = makeService({ connectorPost: jest.fn().mockResolvedValue(xml) });

      const result = await service.getGroups('ABC Ltd');

      expect(result).toEqual([
        {
          name: 'Sundry Debtors',
          parent: 'Current Assets',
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
          // "Current Assets" isn't itself a GROUP element in this fetch, so
          // there's nothing to resolve it to — null, not fabricated.
          under: null,
          // The mocked GST Rate Setup report response (reused from the same
          // GROUP-shaped xml above) has no GSTMASTERDISPNAME entries, so
          // there's nothing to compute a dominant classification from.
          companyDominantGstTaxability: null,
          companyDominantGstRate: null,
          companyDominantCgstRate: null,
          companyDominantSgstRate: null,
          companyDominantIgstRate: null,
          currencyCode: 'INR',
        },
      ]);
    });

    // VERIFIED live 2026-11-11 against the real Group "Advance for
    // Land-CP3" (MasterID 15622): Tally's own "Under" display shows
    // "Loans & Advances (Asset)" then, directly beneath it in parens,
    // "(Current Assets)" — this resolves that second line from the SAME
    // fetch's other Groups (a single Group's own TDL response has no way to
    // look up another Group's parent). Field named `under` (not
    // "grandparent") per explicit request.
    it('resolves `under` (this Group\'s own parent\'s parent) from the full Groups fetch, matching Tally\'s "Under" display', async () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<GROUP><NAME>Advance for Land-CP3</NAME><PARENT>Loans &amp; Advances (Asset)</PARENT><MASTERID>15622</MASTERID></GROUP>' +
        '<GROUP><NAME>Loans &amp; Advances (Asset)</NAME><PARENT>Current Assets</PARENT></GROUP>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const { service } = makeService({ connectorPost: jest.fn().mockResolvedValue(xml) });

      const result = await service.getGroups('ABC Ltd');

      const advance = result.find((g) => g.name === 'Advance for Land-CP3');
      expect(advance?.parent).toBe('Loans & Advances (Asset)');
      expect(advance?.under).toBe('Current Assets');
    });

    // Added 2026-11-14 after a live investigation (real Group "Advance for
    // Land-CP3", MasterID 15622) proved Tally's own screen shows "Taxable/
    // 18%" for a Group with no own classification, labeled "System
    // Inferred" — not a stored field anywhere (confirmed via a full
    // wildcard dump of the Group's every native field: TAXABILITY empty,
    // GSTRATE 0 on every duty head). computeDominantGstClassification
    // approximates it from the company's real GST Rate Setup report data
    // (the same report already backing TallyStockGroup/TallyStockItem's
    // effectiveGstRate) — this test proves it picks the most COMMON
    // (Taxability, Rate) pair, not just the first/last one.
    it('computes companyDominantGstTaxability/companyDominantGstRate as the MOST COMMON classification across the GST Rate Setup report, applied uniformly to every Group', async () => {
      const groupsXml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<GROUP><NAME>Advance for Land-CP3</NAME><PARENT>Loans &amp; Advances (Asset)</PARENT></GROUP>' +
        '<GROUP><NAME>Sundry Debtors</NAME><PARENT>Current Assets</PARENT></GROUP>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      // 2 real items at Taxable/18%, 1 at Exempt/0% — the dominant pick
      // must be Taxable/18%, not whichever entry happens to be first/last.
      const gstRateSetupXml =
        '<ENVELOPE>' +
        '<GSTMASTERDISPNAME>Widget A</GSTMASTERDISPNAME>' +
        '<GSTRATETAXTYPE>(Taxable)</GSTRATETAXTYPE>' +
        '<GSTRATEIGSTRATE>(18 %)</GSTRATEIGSTRATE>' +
        '<HSNSACCODE></HSNSACCODE>' +
        '<GSTMASTERDISPNAME>Widget B</GSTMASTERDISPNAME>' +
        '<GSTRATETAXTYPE>(Taxable)</GSTRATETAXTYPE>' +
        '<GSTRATEIGSTRATE>(18 %)</GSTRATEIGSTRATE>' +
        '<HSNSACCODE></HSNSACCODE>' +
        '<GSTMASTERDISPNAME>Widget C</GSTMASTERDISPNAME>' +
        '<GSTRATETAXTYPE>(Exempt)</GSTRATETAXTYPE>' +
        '<GSTRATEIGSTRATE></GSTRATEIGSTRATE>' +
        '<HSNSACCODE></HSNSACCODE>' +
        '</ENVELOPE>';
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(groupsXml)
        .mockResolvedValueOnce(gstRateSetupXml);
      const { service } = makeService({ connectorPost });

      const result = await service.getGroups('ABC Ltd');

      // Applied uniformly — same company-wide value on every Group row,
      // not resolved per-Group (unlike TallyStockGroup's effectiveGstRate).
      for (const group of result) {
        expect(group.companyDominantGstTaxability).toBe('Taxable');
        expect(group.companyDominantGstRate).toBe(18);
        expect(group.companyDominantCgstRate).toBe(9);
        expect(group.companyDominantSgstRate).toBe(9);
        expect(group.companyDominantIgstRate).toBe(18);
      }
      // Still correctly null on the real, per-Group field — this is a
      // separate, clearly-labeled approximation, not a replacement.
      expect(result.find((g) => g.name === 'Advance for Land-CP3')?.gstRate).toBeNull();
    });
  });

  describe('getCostCentres', () => {
    it('resolves the company and returns the mapped cost centres', async () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION><COSTCENTRE><NAME>Mumbai Branch</NAME><PARENT>Primary Cost Centre</PARENT><ALTERID>7</ALTERID></COSTCENTRE></COLLECTION></DATA></BODY></ENVELOPE>';
      const { service } = makeService({ connectorPost: jest.fn().mockResolvedValue(xml) });

      const result = await service.getCostCentres('ABC Ltd');

      expect(result).toEqual([
        { name: 'Mumbai Branch', parent: 'Primary Cost Centre', alterId: 7, masterId: null, category: null },
      ]);
    });

    it('falls back to the configured default company when none is supplied', async () => {
      const connectorPost = jest.fn().mockResolvedValue('<ENVELOPE></ENVELOPE>');
      const { service } = makeService({ connectorPost, defaultCompany: 'Default Co' });

      await service.getCostCentres();

      expect(connectorPost).toHaveBeenCalledWith(expect.stringContaining('Default Co'));
    });
  });

  describe('remaining master types (2026-09-19 comprehensive-extraction pass)', () => {
    it('getStockGroups resolves the company and returns the mapped stock groups', async () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION><STOCKGROUP><NAME>Finished Goods</NAME><PARENT>Primary</PARENT><ALTERID>10</ALTERID></STOCKGROUP></COLLECTION></DATA></BODY></ENVELOPE>';
      const { service } = makeService({ connectorPost: jest.fn().mockResolvedValue(xml) });

      const result = await service.getStockGroups('ABC Ltd');

      expect(result).toEqual([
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
          effectiveHsnSourceName: null,
          effectiveGstSourceName: null,
          effectiveGstRateDetails: [],
          effectiveCgstRate: null,
          effectiveSgstRate: null,
          effectiveIgstRate: null,
          effectiveCessRate: null,
          effectiveCessValuationType: null,
          // "Primary" isn't itself a STOCKGROUP element in this fetch, so
          // there's nothing to resolve it to — null, not fabricated.
          grandparent: null,
          currencyCode: 'INR',
        },
      ]);
    });

    // VERIFIED live 2026-11-12 against the real Stock Group "Buffing
    // Pad(SG)" (MasterID 13341): Tally's own "Under" display shows "Saint
    // Gobin" then, directly beneath it in parens, "(3M)" — same mechanism as
    // getGroups' grandparent (see that describe block), resolved from the
    // full Stock Groups fetch's own name->parent map.
    it("resolves grandparent (this Stock Group's own parent's parent) from the full Stock Groups fetch, matching Tally's \"Under\" display", async () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<STOCKGROUP><NAME>Buffing Pad(SG)</NAME><PARENT>Saint Gobin</PARENT><MASTERID>13341</MASTERID></STOCKGROUP>' +
        '<STOCKGROUP><NAME>Saint Gobin</NAME><PARENT>3M</PARENT></STOCKGROUP>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const { service } = makeService({ connectorPost: jest.fn().mockResolvedValue(xml) });

      const result = await service.getStockGroups('ABC Ltd');

      const buffingPad = result.find((g) => g.name === 'Buffing Pad(SG)');
      expect(buffingPad?.parent).toBe('Saint Gobin');
      expect(buffingPad?.grandparent).toBe('3M');
    });

    // The "GST Rate Setup" report resolves Tally's own cascaded/inherited GST
    // classification — see TallyStockGroup's doc comment and
    // TallyResponseParser.mapGstRateSetupReport. A Stock Group with no own
    // explicit classification (own gstTaxability/gstRate/hsnCode all null)
    // must pick up the report's resolved value instead; a Stock Group that
    // DOES have its own explicit classification keeps it and ignores the
    // report. Synthetic XML below (the report only covers Stock Items/Stock
    // Groups, not chart-of-accounts Groups like the real "Advance for
    // Land-CP3" from the screenshot — this test borrows that name only to
    // illustrate the same inherit-vs-override shape already VERIFIED live
    // for real Stock Groups "3M"/"Garbage Bags in Kgs.").
    it('getStockGroups backfills effectiveGst* from the "GST Rate Setup" report only for groups that have no own explicit GST classification', async () => {
      const stockGroupsXml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<STOCKGROUP><NAME>Advance for Land-CP3</NAME><PARENT>Loans &amp; Advances (Asset)</PARENT><ALTERID>5</ALTERID></STOCKGROUP>' +
        '<STOCKGROUP><NAME>Garbage Bags in Kgs.</NAME><PARENT>Consumables</PARENT><ALTERID>6</ALTERID>' +
        '<GSTDETAILS.LIST><TAXABILITY>Taxable</TAXABILITY>' +
        '<STATEWISEDETAILS.LIST><STATENAME>Any</STATENAME>' +
        '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>IGST</GSTRATEDUTYHEAD><GSTRATE>18</GSTRATE></RATEDETAILS.LIST>' +
        '</STATEWISEDETAILS.LIST></GSTDETAILS.LIST>' +
        '<HSNDETAILS.LIST><HSNCODE>3923</HSNCODE></HSNDETAILS.LIST>' +
        '</STOCKGROUP>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const gstRateSetupXml =
        '<ENVELOPE>' +
        '<GSTMASTERDISPNAME>Advance for Land-CP3</GSTMASTERDISPNAME>' +
        '<GSTRATETAXTYPE>(Taxable)</GSTRATETAXTYPE>' +
        '<GSTRATEIGSTRATE>(18 %)</GSTRATEIGSTRATE>' +
        '<HSNSACCODE></HSNSACCODE>' +
        '</ENVELOPE>';
      const connectorPost = jest.fn().mockResolvedValueOnce(stockGroupsXml).mockResolvedValueOnce(gstRateSetupXml);
      const { service } = makeService({ connectorPost });

      const result = await service.getStockGroups('ABC Ltd');

      const advance = result.find((g) => g.name === 'Advance for Land-CP3');
      expect(advance?.gstTaxability).toBeNull();
      expect(advance).toMatchObject({
        effectiveGstTaxability: 'Taxable',
        effectiveGstRate: 18,
        effectiveHsnCode: null,
      });

      const garbageBags = result.find((g) => g.name === 'Garbage Bags in Kgs.');
      expect(garbageBags).toMatchObject({
        gstTaxability: 'Taxable',
        effectiveGstTaxability: 'Taxable',
        effectiveGstRate: 18,
        effectiveHsnCode: '3923',
      });
    });

    // VERIFIED live 2026-11-12: the real company's "GST Rate Setup" report
    // only covers 1330 of ~5492 real Stock Item/Group masters — "3M" (a
    // direct child of "Primary") IS in the report (Taxable/18%, despite
    // fully inheriting itself), but its child "Saint Gobin" and
    // grandchild "Buffing Pad(SG)" are NOT. The single-level backfill this
    // replaced only ever checked a Stock Group's own name, so both stayed
    // unresolved even though Tally's own "Under" display cascades "3M"'s
    // resolved value down to every descendant. Reproduced verbatim here
    // (3 levels deep) — only the TOP ancestor has a report entry.
    it("getStockGroups walks UP the parent chain to resolve effectiveGst* when no ancestor up to the report hit has its own explicit classification", async () => {
      const stockGroupsXml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<STOCKGROUP><NAME>Buffing Pad(SG)</NAME><PARENT>Saint Gobin</PARENT><MASTERID>13341</MASTERID></STOCKGROUP>' +
        '<STOCKGROUP><NAME>Saint Gobin</NAME><PARENT>3M</PARENT><MASTERID>13340</MASTERID></STOCKGROUP>' +
        '<STOCKGROUP><NAME>3M</NAME><PARENT>Primary</PARENT><MASTERID>6348</MASTERID></STOCKGROUP>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const gstRateSetupXml =
        '<ENVELOPE>' +
        '<GSTMASTERDISPNAME>3M</GSTMASTERDISPNAME>' +
        '<GSTRATETAXTYPE>(Taxable)</GSTRATETAXTYPE>' +
        '<GSTRATEIGSTRATE>(18 %)</GSTRATEIGSTRATE>' +
        '<HSNSACCODE></HSNSACCODE>' +
        '</ENVELOPE>';
      const connectorPost = jest.fn().mockResolvedValueOnce(stockGroupsXml).mockResolvedValueOnce(gstRateSetupXml);
      const { service } = makeService({ connectorPost });

      const result = await service.getStockGroups('ABC Ltd');

      const buffingPad = result.find((g) => g.name === 'Buffing Pad(SG)');
      expect(buffingPad?.gstTaxability).toBeNull();
      expect(buffingPad).toMatchObject({
        effectiveGstTaxability: 'Taxable',
        effectiveGstRate: 18,
        // Resolved via ancestor "3M" — Tally's own "Source of details" row.
        effectiveGstSourceName: '3M',
      });

      const saintGobin = result.find((g) => g.name === 'Saint Gobin');
      expect(saintGobin?.gstTaxability).toBeNull();
      expect(saintGobin).toMatchObject({
        effectiveGstTaxability: 'Taxable',
        effectiveGstRate: 18,
        effectiveGstSourceName: '3M',
      });

      const threeM = result.find((g) => g.name === '3M');
      expect(threeM?.gstTaxability).toBeNull();
      expect(threeM).toMatchObject({
        effectiveGstTaxability: 'Taxable',
        effectiveGstRate: 18,
        // Resolved via ITS OWN report entry, not an ancestor — null, not '3M'.
        effectiveGstSourceName: null,
      });

      // effectiveGstRateDetails: the "GST Rate Setup" report only ever
      // exposes a single combined rate (GSTRATEIGSTRATE), never a real
      // per-duty-head breakdown — see TallyStockGroup.effectiveGstRateDetails'
      // doc comment. CGST/SGST are DERIVED from that rate via GST law's
      // CGST+SGST=IGST equivalence (18 / 2 = 9 each); Cess is deliberately
      // left out rather than fabricated as 0.
      const expectedBreakdown = [
        { dutyHead: 'CGST', rate: 9 },
        { dutyHead: 'SGST/UTGST', rate: 9 },
        { dutyHead: 'IGST', rate: 18 },
      ];
      expect(buffingPad?.effectiveGstRateDetails).toEqual(expectedBreakdown);
      expect(saintGobin?.effectiveGstRateDetails).toEqual(expectedBreakdown);
      expect(threeM?.effectiveGstRateDetails).toEqual(expectedBreakdown);

      // Same breakdown, as the flat columns a raw Excel download actually
      // needs (see TallyStockGroup.effectiveCgstRate's doc comment — a real
      // download showed this exact JSON-blob-in-one-cell problem live).
      for (const group of [buffingPad, saintGobin, threeM]) {
        expect(group).toMatchObject({ effectiveCgstRate: 9, effectiveSgstRate: 9, effectiveIgstRate: 18 });
      }
    });

    // Defensive: a parent-chain walk over untrusted/malformed master data
    // must terminate even if two Stock Groups somehow point at each other
    // (A's parent is B, B's parent is A) — the `seen` guard in
    // resolveUpStockGroupChain stops the walk instead of looping forever.
    it('getStockGroups does not hang on a cyclic parent chain and resolves to null instead', async () => {
      const stockGroupsXml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<STOCKGROUP><NAME>A</NAME><PARENT>B</PARENT></STOCKGROUP>' +
        '<STOCKGROUP><NAME>B</NAME><PARENT>A</PARENT></STOCKGROUP>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(stockGroupsXml)
        .mockRejectedValueOnce(new Error('Tally unreachable'));
      const { service } = makeService({ connectorPost });

      const result = await service.getStockGroups('ABC Ltd');

      expect(result.find((g) => g.name === 'A')).toMatchObject({
        effectiveGstTaxability: null,
        effectiveGstRate: null,
        effectiveHsnCode: null,
      });
    });

    it('getStockGroups degrades to no resolved backfill (not a thrown error) when the "GST Rate Setup" report fetch fails', async () => {
      const stockGroupsXml =
        '<ENVELOPE><BODY><DATA><COLLECTION>' +
        '<STOCKGROUP><NAME>Advance for Land-CP3</NAME><PARENT>Loans &amp; Advances (Asset)</PARENT><ALTERID>5</ALTERID></STOCKGROUP>' +
        '</COLLECTION></DATA></BODY></ENVELOPE>';
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(stockGroupsXml)
        .mockRejectedValueOnce(new Error('Tally unreachable'));
      const { service } = makeService({ connectorPost });

      const result = await service.getStockGroups('ABC Ltd');

      expect(result).toEqual([
        expect.objectContaining({
          name: 'Advance for Land-CP3',
          effectiveGstTaxability: null,
          effectiveGstRate: null,
          effectiveHsnCode: null,
        }),
      ]);
    });

    it('getStockCategories resolves the company and returns the mapped stock categories', async () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION><STOCKCATEGORY><NAME>Electronics</NAME><PARENT>Primary</PARENT><ALTERID>20</ALTERID></STOCKCATEGORY></COLLECTION></DATA></BODY></ENVELOPE>';
      const { service } = makeService({ connectorPost: jest.fn().mockResolvedValue(xml) });

      const result = await service.getStockCategories('ABC Ltd');

      expect(result).toEqual([{ name: 'Electronics', parent: 'Primary', alterId: 20, masterId: null }]);
    });

    it('getUnits resolves the company and returns the mapped units', async () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION><UNIT><NAME>TB</NAME><ORIGINALNAME>TBRaw</ORIGINALNAME><ISSIMPLEUNIT>Yes</ISSIMPLEUNIT><DECIMALPLACES>0</DECIMALPLACES><ALTERID>6291</ALTERID></UNIT></COLLECTION></DATA></BODY></ENVELOPE>';
      const { service } = makeService({ connectorPost: jest.fn().mockResolvedValue(xml) });

      const result = await service.getUnits('ABC Ltd');

      expect(result).toEqual([
        { name: 'TB', originalName: 'TBRaw', isSimpleUnit: true, decimalPlaces: 0, alterId: 6291, masterId: null },
      ]);
    });

    it('getCurrencies resolves the company and returns the mapped currencies', async () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION><CURRENCY><NAME>$</NAME><ORIGINALNAME>$</ORIGINALNAME><EXPANDEDSYMBOL>USD</EXPANDEDSYMBOL><DECIMALPLACES>2</DECIMALPLACES><ALTERID>6495</ALTERID></CURRENCY></COLLECTION></DATA></BODY></ENVELOPE>';
      const { service } = makeService({ connectorPost: jest.fn().mockResolvedValue(xml) });

      const result = await service.getCurrencies('ABC Ltd');

      expect(result).toEqual([
        { name: '$', originalName: '$', expandedSymbol: 'USD', decimalPlaces: 2, alterId: 6495, masterId: null },
      ]);
    });

    it('getGodowns resolves the company and returns the mapped godowns', async () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION><GODOWN><NAME>Main Location</NAME><PARENT>Primary</PARENT><ALTERID>5202</ALTERID></GODOWN></COLLECTION></DATA></BODY></ENVELOPE>';
      const { service } = makeService({ connectorPost: jest.fn().mockResolvedValue(xml) });

      const result = await service.getGodowns('ABC Ltd');

      expect(result).toEqual([{ name: 'Main Location', parent: 'Primary', alterId: 5202, masterId: null, address: null }]);
    });

    it('getCostCategories resolves the company and returns the mapped cost categories', async () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION><COSTCATEGORY><NAME>Primary Cost Category</NAME><ALTERID>5201</ALTERID></COSTCATEGORY></COLLECTION></DATA></BODY></ENVELOPE>';
      const { service } = makeService({ connectorPost: jest.fn().mockResolvedValue(xml) });

      const result = await service.getCostCategories('ABC Ltd');

      expect(result).toEqual([{ name: 'Primary Cost Category', alterId: 5201, masterId: null }]);
    });

    it('getVoucherTypes resolves the company and returns the mapped voucher types', async () => {
      const xml =
        '<ENVELOPE><BODY><DATA><COLLECTION><VOUCHERTYPE><NAME>Sales</NAME><PARENT>Sales</PARENT><ALTERID>100</ALTERID></VOUCHERTYPE></COLLECTION></DATA></BODY></ENVELOPE>';
      const { service } = makeService({ connectorPost: jest.fn().mockResolvedValue(xml) });

      const result = await service.getVoucherTypes('ABC Ltd');

      expect(result).toEqual([
        { name: 'Sales', parent: 'Sales', alterId: 100, masterId: null, numberingMethod: null, isDeemedPositive: null, reservedName: null },
      ]);
    });

    it('falls back to the configured default company when none is supplied (spot-check on one of the seven)', async () => {
      const connectorPost = jest.fn().mockResolvedValue('<ENVELOPE></ENVELOPE>');
      const { service } = makeService({ connectorPost, defaultCompany: 'Default Co' });

      await service.getUnits();

      expect(connectorPost).toHaveBeenCalledWith(expect.stringContaining('Default Co'));
    });
  });

  describe('getCompanies', () => {
    it('caches the result and does not call the connector again on a cache hit', async () => {
      const cached = [{ name: 'Cached Co' }];
      const connector = { post: jest.fn() };
      const builder = new EnvelopeBuilder();
      const parser = new TallyResponseParser();
      const parserWorker = new XmlParseWorkerService(parser);
      const config = { getOrThrow: () => ({ defaultCompany: '' }) };
      const redis = { get: jest.fn().mockResolvedValue(JSON.stringify(cached)), set: jest.fn() };

      const service = new MasterExtractionService(
        parserWorker,
        builder,
        connector as any,
        parser,
        config as any,
        undefined,
        redis as any,
      );

      const result = await service.getCompanies(true);

      expect(result).toEqual(cached);
      expect(connector.post).not.toHaveBeenCalled();
    });

    it('bypasses the cache when useCache=false', async () => {
      const connector = { post: jest.fn().mockResolvedValue('<ENVELOPE></ENVELOPE>') };
      const builder = new EnvelopeBuilder();
      const parser = new TallyResponseParser();
      const parserWorker = new XmlParseWorkerService(parser);
      const config = { getOrThrow: () => ({ defaultCompany: '' }) };
      const redis = {
        get: jest.fn().mockResolvedValue(JSON.stringify([{ name: 'Stale Co' }])),
        set: jest.fn(),
      };

      const service = new MasterExtractionService(
        parserWorker,
        builder,
        connector as any,
        parser,
        config as any,
        undefined,
        redis as any,
      );

      const result = await service.getCompanies(false);

      expect(result).toEqual([]);
      expect(connector.post).toHaveBeenCalledTimes(1);
    });
  });

  describe('resolveDateRange', () => {
    function makeServiceWithCachedCompanies(
      cached: Array<{ name: string; startingFrom?: string | null; booksFrom?: string | null }>,
    ) {
      const connector = { post: jest.fn() };
      const builder = new EnvelopeBuilder();
      const parser = new TallyResponseParser();
      const parserWorker = new XmlParseWorkerService(parser);
      const config = { getOrThrow: () => ({ defaultCompany: '' }) };
      const redis = { get: jest.fn().mockResolvedValue(JSON.stringify(cached)), set: jest.fn() };
      return new MasterExtractionService(
        parserWorker,
        builder,
        connector as any,
        parser,
        config as any,
        undefined,
        redis as any,
      );
    }

    it('returns an explicit range unchanged, without even looking up the company', async () => {
      const connector = { post: jest.fn() };
      const builder = new EnvelopeBuilder();
      const parser = new TallyResponseParser();
      const parserWorker = new XmlParseWorkerService(parser);
      const config = { getOrThrow: () => ({ defaultCompany: '' }) };
      const service = new MasterExtractionService(
        parserWorker,
        builder,
        connector as any,
        parser,
        config as any,
        undefined,
        undefined,
      );

      const result = await service.resolveDateRange('ABC Ltd', '20250101', '20250630');

      expect(result).toEqual({ from: '20250101', to: '20250630' });
      expect(connector.post).not.toHaveBeenCalled();
    });

    it("prefers the company's BooksFrom over StartingFrom through today when both dates are omitted — confirmed live these can diverge by months for a split company", async () => {
      const service = makeServiceWithCachedCompanies([
        { name: 'ABC Ltd', startingFrom: '20240401', booksFrom: '20241201' },
      ]);

      const result = await service.resolveDateRange('ABC Ltd');

      expect(result.from).toBe('20241201');
      expect(result.to).toBe(new Date().toISOString().slice(0, 10).replace(/-/g, ''));
    });

    it("falls back to the company's own StartingFrom when BooksFrom is absent", async () => {
      const service = makeServiceWithCachedCompanies([
        { name: 'ABC Ltd', startingFrom: '20240401', booksFrom: null },
      ]);

      const result = await service.resolveDateRange('ABC Ltd');

      expect(result.from).toBe('20240401');
    });

    it('falls back to 20000101 when the matched company has neither BooksFrom nor StartingFrom on record', async () => {
      const service = makeServiceWithCachedCompanies([{ name: 'ABC Ltd', startingFrom: null, booksFrom: null }]);

      const result = await service.resolveDateRange('ABC Ltd');

      expect(result.from).toBe('20000101');
    });

    it('falls back to 20000101 when no company matches at all', async () => {
      const service = makeServiceWithCachedCompanies([{ name: 'A Totally Different Co' }]);

      const result = await service.resolveDateRange('ABC Ltd');

      expect(result.from).toBe('20000101');
    });

    it('resolves from/to independently — an explicit fromDate with no toDate still defaults the end to today', async () => {
      const service = makeServiceWithCachedCompanies([{ name: 'ABC Ltd', startingFrom: '20240401' }]);

      const result = await service.resolveDateRange('ABC Ltd', '20250101');

      expect(result.from).toBe('20250101');
      expect(result.to).toBe(new Date().toISOString().slice(0, 10).replace(/-/g, ''));
    });

    it('matches the company name case/whitespace-insensitively', async () => {
      const service = makeServiceWithCachedCompanies([{ name: '  ABC LTD  ', startingFrom: '20240401' }]);

      const result = await service.resolveDateRange('abc ltd');

      expect(result.from).toBe('20240401');
    });
  });

  describe('batching a large ledger collection', () => {
    it('stays a single request when the collection fits within masterBatchSize (no behavior change)', async () => {
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(collectionXml('LEDGER', [entry('A', 1), entry('B', 2)])) // cheap names+AlterID pass
        .mockResolvedValueOnce(collectionXml('LEDGER', [entry('A', 1), entry('B', 2)])); // full fetch
      const { service, buildLedgersRequest, buildLedgerNamesRequest } = makeService({
        connectorPost,
        masterBatchSize: 5,
      });

      const result = await service.getLedgers('ABC Ltd');

      expect(buildLedgerNamesRequest).toHaveBeenCalledWith('ABC Ltd');
      expect(buildLedgersRequest).toHaveBeenCalledTimes(1);
      expect(buildLedgersRequest).toHaveBeenCalledWith('ABC Ltd', undefined, undefined);
      expect(result.map((l) => l.name)).toEqual(['A', 'B']);
    });

    it('splits a collection larger than masterBatchSize into AlterID-range batches (sorted numerically) and concatenates the results', async () => {
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(
          collectionXml('LEDGER', [
            entry('E', 50),
            entry('C', 30),
            entry('A', 10),
            entry('D', 40),
            entry('B', 20),
          ]),
        ) // unsorted names+AlterID pass
        .mockResolvedValueOnce(collectionXml('LEDGER', [entry('A', 10), entry('B', 20)]))
        .mockResolvedValueOnce(collectionXml('LEDGER', [entry('C', 30), entry('D', 40)]))
        .mockResolvedValueOnce(collectionXml('LEDGER', [entry('E', 50)]));
      const { service, buildLedgersRequest, connector } = makeService({
        connectorPost,
        masterBatchSize: 2,
      });

      const result = await service.getLedgers('ABC Ltd');

      expect(buildLedgersRequest).toHaveBeenCalledTimes(3);
      expect(buildLedgersRequest).toHaveBeenNthCalledWith(1, 'ABC Ltd', undefined, undefined, {
        from: 10,
        to: 20,
      });
      expect(buildLedgersRequest).toHaveBeenNthCalledWith(2, 'ABC Ltd', undefined, undefined, {
        from: 30,
        to: 40,
      });
      expect(buildLedgersRequest).toHaveBeenNthCalledWith(3, 'ABC Ltd', undefined, undefined, {
        from: 50,
        to: 50,
      });
      // Sorted by AlterID numerically, not by name — the whole point of the redesign.
      expect(result.map((l) => l.name)).toEqual(['A', 'B', 'C', 'D', 'E']);

      // Batched calls disable per-call retries — same reasoning as voucher chunking.
      expect(connector.post).toHaveBeenCalledWith(expect.any(String), { retries: 0 });
    });

    it('throws instead of returning partial data when a batch drops records', async () => {
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(
          collectionXml('LEDGER', [
            entry('A', 1),
            entry('B', 2),
            entry('C', 3),
            entry('D', 4),
            entry('E', 5),
          ]),
        )
        .mockResolvedValueOnce(collectionXml('LEDGER', [entry('A', 1)])) // should have been A,B — one dropped
        .mockResolvedValueOnce(collectionXml('LEDGER', [entry('C', 3), entry('D', 4)]))
        .mockResolvedValueOnce(collectionXml('LEDGER', [entry('E', 5)]));
      const { service } = makeService({ connectorPost, masterBatchSize: 2 });

      await expect(service.getLedgers('ABC Ltd')).rejects.toThrow(/expected 5/);
    });

    it('propagates a single batch failure rather than returning partial data', async () => {
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(
          collectionXml('LEDGER', [entry('A', 1), entry('B', 2), entry('C', 3)]),
        )
        .mockResolvedValueOnce(collectionXml('LEDGER', [entry('A', 1)]))
        .mockRejectedValueOnce(new Error('Tally unreachable'));
      const { service } = makeService({ connectorPost, masterBatchSize: 1 });

      await expect(service.getLedgers('ABC Ltd')).rejects.toThrow('Tally unreachable');
    });

    it('pauses chunkDelayMs between batches, but not after the final one', async () => {
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(
          collectionXml('LEDGER', [entry('A', 1), entry('B', 2), entry('C', 3)]),
        )
        .mockResolvedValue(collectionXml('LEDGER', [entry('A', 1)]));
      const { service } = makeService({ connectorPost, masterBatchSize: 1, chunkDelayMs: 2000 });
      const sleepSpy = jest.spyOn(service as any, 'sleep').mockResolvedValue(undefined);

      await service.getLedgers('ABC Ltd');

      expect(sleepSpy).toHaveBeenCalledTimes(2); // between batch 1->2 and 2->3 only
      expect(sleepSpy).toHaveBeenCalledWith(2000, undefined); // no signal passed by this call
    });

    it('does not sleep at all on the single-request (unbatched) path', async () => {
      const connectorPost = jest.fn().mockResolvedValue(collectionXml('LEDGER', [entry('A', 1)]));
      const { service } = makeService({ connectorPost, masterBatchSize: 5, chunkDelayMs: 2000 });
      const sleepSpy = jest.spyOn(service as any, 'sleep').mockResolvedValue(undefined);

      await service.getLedgers('ABC Ltd');

      expect(sleepSpy).not.toHaveBeenCalled();
    });

    it('stops the batch loop early when the signal is aborted between batches, instead of completing every batch', async () => {
      const controller = new AbortController();
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(
          collectionXml('LEDGER', [entry('A', 1), entry('B', 2), entry('C', 3)]),
        ) // names+AlterID pass
        .mockImplementationOnce(async () => {
          controller.abort(); // abort right after batch 1 lands, before batch 2 starts
          return collectionXml('LEDGER', [entry('A', 1)]);
        });
      const { service, connector } = makeService({ connectorPost, masterBatchSize: 1 });

      await expect(
        service.getLedgers('ABC Ltd', undefined, undefined, controller.signal),
      ).rejects.toThrow('cancelled');

      // Names pass + batch 1 only — batches 2 and 3 never started.
      expect(connector.post).toHaveBeenCalledTimes(2);
    });

    it('passes the signal through to each batch request', async () => {
      const controller = new AbortController();
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(collectionXml('LEDGER', [entry('A', 1), entry('B', 2)]))
        .mockResolvedValue(collectionXml('LEDGER', [entry('A', 1)]));
      const { service, connector } = makeService({ connectorPost, masterBatchSize: 1 });

      await service.getLedgers('ABC Ltd', undefined, undefined, controller.signal);

      expect(connector.post).toHaveBeenCalledWith(expect.any(String), {
        retries: 0,
        signal: controller.signal,
      });
    });

    it('reports progress once per batch via the job repository, then clears it on completion', async () => {
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(
          collectionXml('LEDGER', [entry('A', 1), entry('B', 2), entry('C', 3)]),
        )
        .mockResolvedValue(collectionXml('LEDGER', [entry('A', 1)]));
      const jobs = makeJobsRepo();
      const { service } = makeService({ connectorPost, masterBatchSize: 1, jobs });

      await service.getLedgers('ABC Ltd');

      // 3 in-progress updates (one per batch) + 1 final update from finishJob
      // (which also clears progress back to null on completion).
      expect(jobs.update).toHaveBeenCalledTimes(4);
      expect(jobs.update.mock.calls[0]).toEqual([
        'job-1',
        { progress: expect.stringContaining('batch 1/3'), recordsSoFar: expect.any(Number) },
      ]);
      expect(jobs.update.mock.calls[3]).toEqual([
        'job-1',
        expect.objectContaining({ progress: null, recordsSoFar: null, status: 'SUCCESS' }),
      ]);
    });

    it('writes batch progress to the caller-supplied externalJobId instead of creating its own row, and never finalizes it (the caller owns that)', async () => {
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(
          collectionXml('LEDGER', [entry('A', 1), entry('B', 2), entry('C', 3)]),
        )
        .mockResolvedValue(collectionXml('LEDGER', [entry('A', 1)]));
      const jobs = makeJobsRepo();
      const { service } = makeService({ connectorPost, masterBatchSize: 1, jobs });

      await service.getLedgers('ABC Ltd', undefined, undefined, undefined, 'queued-job-42');

      // No second, uncoordinated audit row created for this run.
      expect(jobs.create).not.toHaveBeenCalled();
      expect(jobs.save).not.toHaveBeenCalled();
      // Every progress write targets the id the queued caller already owns
      // and is polling — not a fresh id this method minted itself.
      for (const call of jobs.update.mock.calls) {
        expect(call[0]).toBe('queued-job-42');
      }
      // No terminal status/recordCount write here — the queued caller
      // (ExtractionsProcessor) owns finalizing that row itself, once dispatch
      // resolves; a second writer here would race it.
      expect(jobs.update).not.toHaveBeenCalledWith(
        'queued-job-42',
        expect.objectContaining({ status: 'SUCCESS' }),
      );
    });

    it('logs a warning and lets the count cross-check catch it when a record has no AlterID to batch by', async () => {
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(
          collectionXml('LEDGER', [entry('A', 1), entry('B', 2)]).replace(
            '<ALTERID>2</ALTERID>',
            '',
          ), // B has no AlterID at all
        )
        .mockResolvedValueOnce(collectionXml('LEDGER', [entry('A', 1)]));
      const { service } = makeService({ connectorPost, masterBatchSize: 1 });

      // Only 1 of 2 records is batchable by AlterID; the cross-check expects
      // the full original count (2) and must fail loudly rather than
      // silently return just the 1 record that could be batched.
      await expect(service.getLedgers('ABC Ltd')).rejects.toThrow(/expected 2/);
    });

    it('uses periodBatchSize instead of masterBatchSize once fromDate/toDate are supplied, even when the collection fits within masterBatchSize', async () => {
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(
          collectionXml('LEDGER', [entry('A', 1), entry('B', 2), entry('C', 3)]),
        ) // names+AlterID pass — 3 records
        .mockResolvedValueOnce(collectionXml('LEDGER', [entry('A', 1), entry('B', 2)]))
        .mockResolvedValueOnce(collectionXml('LEDGER', [entry('C', 3)]));
      const { service, buildLedgersRequest } = makeService({
        connectorPost,
        masterBatchSize: 1000, // would NOT batch a 3-record collection on its own
        periodBatchSize: 2, // but period-scoped requests must still batch at this size
      });

      const result = await service.getLedgers('ABC Ltd', '20260401', '20260430');

      expect(buildLedgersRequest).toHaveBeenCalledTimes(2);
      expect(buildLedgersRequest).toHaveBeenNthCalledWith(1, 'ABC Ltd', '20260401', '20260430', {
        from: 1,
        to: 2,
      });
      expect(buildLedgersRequest).toHaveBeenNthCalledWith(2, 'ABC Ltd', '20260401', '20260430', {
        from: 3,
        to: 3,
      });
      expect(result.map((l) => l.name)).toEqual(['A', 'B', 'C']);
    });

    it('excludes reserved ledgers (e.g. Profit & Loss A/c) from period-scoped batches, returning them with a null balance instead', async () => {
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(
          collectionXml('LEDGER', [
            entry('Profit & Loss A/c', 1, 'Profit & Loss A/c'), // reserved — must not be batched
            entry('A', 2),
            entry('B', 3),
          ]),
        ) // names+AlterID pass
        .mockResolvedValueOnce(collectionXml('LEDGER', [entry('A', 2), entry('B', 3)]));
      const { service, buildLedgersRequest } = makeService({
        connectorPost,
        periodBatchSize: 10, // large enough that A+B alone would take the unbatched path
      });

      const result = await service.getLedgers('ABC Ltd', '20260401', '20260430');

      // Only ONE request for the actual balance data — for A and B via an
      // AlterID range that itself excludes the reserved ledger (1-1 is
      // never requested). No request is ever made asking Tally for the
      // reserved ledger's period balance.
      expect(buildLedgersRequest).toHaveBeenCalledTimes(1);
      expect(buildLedgersRequest).toHaveBeenCalledWith('ABC Ltd', '20260401', '20260430', {
        from: 2,
        to: 3,
      });
      expect(result).toEqual([
        expect.objectContaining({
          name: 'Profit & Loss A/c',
          reservedName: 'Profit & Loss A/c',
          openingBalance: null,
          closingBalance: null,
        }),
        expect.objectContaining({ name: 'A', reservedName: null }),
        expect.objectContaining({ name: 'B', reservedName: null }),
      ]);
    });

    it('does not exclude reserved ledgers from the all-time (non-period-scoped) path — only period-scoped requests are affected', async () => {
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(
          collectionXml('LEDGER', [
            entry('Profit & Loss A/c', 1, 'Profit & Loss A/c'),
            entry('A', 2),
          ]),
        ) // names+AlterID pass
        .mockResolvedValueOnce(
          collectionXml('LEDGER', [
            entry('Profit & Loss A/c', 1, 'Profit & Loss A/c'),
            entry('A', 2),
          ]),
        ); // plain unfiltered fetch — reserved ledger included, same as any other
      const { service, buildLedgersRequest } = makeService({ connectorPost });

      const result = await service.getLedgers('ABC Ltd'); // no fromDate/toDate

      expect(buildLedgersRequest).toHaveBeenCalledTimes(1);
      expect(buildLedgersRequest).toHaveBeenCalledWith('ABC Ltd', undefined, undefined);
      expect(result.map((l) => l.name)).toEqual(['Profit & Loss A/c', 'A']);
    });
  });

  describe('batching a large stock item collection', () => {
    it('stays a single request when the collection fits within masterBatchSize (no behavior change)', async () => {
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(collectionXml('STOCKITEM', [entry('A', 1), entry('B', 2)]))
        .mockResolvedValueOnce(collectionXml('STOCKITEM', [entry('A', 1), entry('B', 2)]));
      const { service, buildStockItemsRequest, buildStockItemNamesRequest } = makeService({
        connectorPost,
        masterBatchSize: 5,
      });

      const result = await service.getStockItems('ABC Ltd');

      expect(buildStockItemNamesRequest).toHaveBeenCalledWith('ABC Ltd');
      expect(buildStockItemsRequest).toHaveBeenCalledTimes(1);
      expect(result.map((s) => s.name)).toEqual(['A', 'B']);
    });

    it('splits a collection larger than masterBatchSize into AlterID-range batches and concatenates the results', async () => {
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(
          collectionXml('STOCKITEM', [entry('C', 30), entry('A', 10), entry('B', 20)]),
        )
        .mockResolvedValueOnce(collectionXml('STOCKITEM', [entry('A', 10), entry('B', 20)]))
        .mockResolvedValueOnce(collectionXml('STOCKITEM', [entry('C', 30)]));
      const { service, buildStockItemsRequest } = makeService({
        connectorPost,
        masterBatchSize: 2,
      });

      const result = await service.getStockItems('ABC Ltd');

      expect(buildStockItemsRequest).toHaveBeenCalledTimes(2);
      expect(buildStockItemsRequest).toHaveBeenNthCalledWith(1, 'ABC Ltd', undefined, undefined, {
        from: 10,
        to: 20,
      });
      expect(buildStockItemsRequest).toHaveBeenNthCalledWith(2, 'ABC Ltd', undefined, undefined, {
        from: 30,
        to: 30,
      });
      expect(result.map((s) => s.name)).toEqual(['A', 'B', 'C']);
    });

    it('throws instead of returning partial data when a batch drops records', async () => {
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(
          collectionXml('STOCKITEM', [entry('A', 1), entry('B', 2), entry('C', 3)]),
        )
        .mockResolvedValueOnce(collectionXml('STOCKITEM', [])) // should have been A,B — both dropped
        .mockResolvedValueOnce(collectionXml('STOCKITEM', [entry('C', 3)]));
      const { service } = makeService({ connectorPost, masterBatchSize: 2 });

      await expect(service.getStockItems('ABC Ltd')).rejects.toThrow(/expected 3/);
    });

    it('uses periodBatchSizeStockItems instead of masterBatchSize once fromDate/toDate are supplied, even when the collection fits within masterBatchSize', async () => {
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(
          collectionXml('STOCKITEM', [entry('A', 1), entry('B', 2), entry('C', 3)]),
        ) // names+AlterID pass — 3 records
        .mockResolvedValueOnce(collectionXml('STOCKITEM', [entry('A', 1), entry('B', 2)]))
        .mockResolvedValueOnce(collectionXml('STOCKITEM', [entry('C', 3)]));
      const { service, buildStockItemsRequest } = makeService({
        connectorPost,
        masterBatchSize: 1000, // would NOT batch a 3-record collection on its own
        periodBatchSize: 1000, // must NOT be what governs this — periodBatchSizeStockItems is separate
        periodBatchSizeStockItems: 2, // but period-scoped requests must still batch at this size
        stockItemsPeriodScopingEnabled: true, // off by default in production — see that test above
      });

      const result = await service.getStockItems('ABC Ltd', '20260401', '20260430');

      expect(buildStockItemsRequest).toHaveBeenCalledTimes(2);
      expect(buildStockItemsRequest).toHaveBeenNthCalledWith(1, 'ABC Ltd', '20260401', '20260430', {
        from: 1,
        to: 2,
      });
      expect(buildStockItemsRequest).toHaveBeenNthCalledWith(2, 'ABC Ltd', '20260401', '20260430', {
        from: 3,
        to: 3,
      });
      expect(result.map((s) => s.name)).toEqual(['A', 'B', 'C']);
    });
  });
});
