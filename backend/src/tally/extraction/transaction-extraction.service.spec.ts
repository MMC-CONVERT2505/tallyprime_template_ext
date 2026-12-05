import { BadRequestException } from '@nestjs/common';
import { chunkDateRange } from '../date-range-chunker';
import { EnvelopeBuilder } from '../xml/envelope.builder';
import { TallyResponseParser } from '../xml/response.parser';
import { XmlParseWorkerService } from '../xml/xml-parse-worker.service';
import { TransactionExtractionService } from './transaction-extraction.service';

/** Minimal in-memory double for the subset of ioredis `writeCache`/
 *  `readCache`/`deleteCache` (TallyExtractionServiceBase) actually calls —
 *  real checkpoint persistence, without a real Redis server. */
function makeFakeRedis() {
  const store = new Map<string, string>();
  return {
    store,
    get: jest.fn(async (key: string) => store.get(key) ?? null),
    set: jest.fn(async (key: string, value: string) => {
      store.set(key, value);
      return 'OK';
    }),
    del: jest.fn(async (key: string) => {
      const existed = store.delete(key);
      return existed ? 1 : 0;
    }),
  };
}

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Extracts the lower ($Date >=) bound from an outgoing VOUCHERS request's
 * VoucherDateRangeFilter formula, as YYYYMMDD — EnvelopeBuilder.
 * dateRangeFormula always embeds it as `$$Date:"D-Mon-YYYY"`.
 */
function requestedFromDate(xml: string): string {
  const m = xml.match(/\$Date &gt;= \$\$Date:&quot;(\d{1,2})-([A-Za-z]{3})-(\d{4})&quot;/);
  if (!m) throw new Error('requestedFromDate: no VoucherDateRangeFilter found in this request XML');
  const [, day, monAbbr, year] = m;
  const month = String(MONTH_ABBR.indexOf(monAbbr) + 1).padStart(2, '0');
  return `${year}${month}${day.padStart(2, '0')}`;
}

/**
 * A `connector.post` mock implementation that always answers with exactly
 * one voucher dated to the OUTGOING request's own lower date bound (see
 * requestedFromDate) — added 2026-11-24 alongside
 * TransactionExtractionService.fetchVouchersSafely's empty-result retry
 * (see EnvelopeBuilder.dateRangeFormula's doc comment for why that retry
 * exists). Tests that are purely about chunk-size math, checkpoint
 * resume/skip logic, retry/signal plumbing, or AlterID dedup — not about
 * that retry itself, which has its own dedicated tests — use this so every
 * chunk's mocked response always falls inside THAT chunk's own requested
 * window, and the retry never fires and perturbs their call counts. Extra
 * `fields` let a test still control voucher number/type/AlterID/etc.
 * precisely; only DATE is ever auto-filled from the request.
 */
function respondMatchingRequestDate(fields: {
  voucherNumber: string;
  voucherType?: string;
  alterId?: string;
}) {
  const { voucherNumber, voucherType = 'Sales', alterId } = fields;
  return (xml: string) =>
    Promise.resolve(
      `<ENVELOPE><BODY><DATA><TALLYMESSAGE><VOUCHER VCHTYPE="${voucherType}"><DATE>${requestedFromDate(xml)}</DATE>` +
        `<VOUCHERNUMBER>${voucherNumber}</VOUCHERNUMBER>${alterId ? `<ALTERID>${alterId}</ALTERID>` : ''}` +
        '</VOUCHER></TALLYMESSAGE></DATA></BODY></ENVELOPE>',
    );
}

describe('TransactionExtractionService', () => {
  // Large enough that no existing test's date range accidentally triggers
  // chunking — chunking behavior itself is covered by its own describe block
  // below with an explicit small override.
  const NO_CHUNKING = 90;

  function makeService(
    overrides: {
      connectorPost?: jest.Mock;
      voucherChunkDays?: number;
      chunkDelayMs?: number;
      voucherChunkRetries?: number;
      voucherTargetRecordsPerChunk?: number;
      voucherChunkCheckpointTtlSeconds?: number;
      jobs?: { create: jest.Mock; save: jest.Mock; update: jest.Mock };
      resolveDateRange?: jest.Mock;
      redis?: ReturnType<typeof makeFakeRedis>;
    } = {},
  ) {
    const builder = new EnvelopeBuilder();
    const buildVouchersRequest = jest.spyOn(builder, 'buildVouchersRequest');
    const buildVoucherCountProbeRequest = jest.spyOn(builder, 'buildVoucherCountProbeRequest');
    const connector = {
      post: overrides.connectorPost ?? jest.fn().mockResolvedValue('<ENVELOPE></ENVELOPE>'),
    };
    const parser = new TallyResponseParser();
    // Real instance wrapping the same parser — every test payload here is
    // tiny (well under the worker-dispatch threshold), so this always takes
    // the synchronous in-process path and behaves identically to calling
    // parser.mapVouchers directly, with no mocking needed.
    const parserWorker = new XmlParseWorkerService(parser);
    const config = {
      getOrThrow: () => ({
        defaultCompany: '',
        voucherChunkDays: overrides.voucherChunkDays ?? NO_CHUNKING,
        // 0 by default — tests should never actually wait on this; the
        // dedicated tests below override it and stub out the real timer.
        chunkDelayMs: overrides.chunkDelayMs ?? 0,
        // 1 extra attempt per chunk mirrors the real production default —
        // small enough that tests needing a retry-exhaustion scenario can
        // still do so in one extra mocked call.
        voucherChunkRetries: overrides.voucherChunkRetries ?? 1,
        // Large/non-interfering by default — same reasoning as NO_CHUNKING
        // above: the pre-existing chunking-mechanics tests always mock a
        // FAILED count probe (see countProbeUnavailable), so they never
        // reach the measured-count sizing this value governs regardless of
        // what it's set to. The dedicated tests for that feature override
        // this to a small value to exercise the boundary.
        voucherTargetRecordsPerChunk: overrides.voucherTargetRecordsPerChunk ?? 100,
        voucherChunkCheckpointTtlSeconds: overrides.voucherChunkCheckpointTtlSeconds ?? 7200,
      }),
    };
    // Stands in for MasterExtractionService.resolveDateRange — every
    // existing test below already passes explicit from/to, so this default
    // just mirrors the real short-circuit (both given -> returned unchanged)
    // without needing its own describe block to override it.
    const masters = {
      resolveDateRange:
        overrides.resolveDateRange ??
        jest.fn(async (_company: string, from?: string, to?: string) => ({
          from: from ?? '20000101',
          to: to ?? '20261231',
        })),
    };

    const service = new TransactionExtractionService(
      masters as any,
      parserWorker,
      builder,
      connector as any,
      parser,
      config as any,
      overrides.jobs as any,
      overrides.redis as any,
    );
    return { service, buildVouchersRequest, buildVoucherCountProbeRequest, connector, masters };
  }

  /** Bare-minimum ExtractionJobRepository double — see the analogous helper
   *  in master-extraction.service.spec.ts for why each method is shaped this way. */
  function makeJobsRepo() {
    return {
      create: jest.fn((data: unknown) => data),
      save: jest.fn(async (data: unknown) => ({ id: 'job-1', ...(data as object) })),
      update: jest.fn().mockResolvedValue({}),
    };
  }

  it('resolves the company, validates the date range, and builds a vouchers request', async () => {
    const { service, buildVouchersRequest } = makeService();

    await service.getVouchers({
      company: 'ABC Ltd',
      from: '20260401',
      to: '20260430',
      voucherType: 'Sales',
    });

    expect(buildVouchersRequest).toHaveBeenCalledWith('ABC Ltd', '20260401', '20260430', 'Sales');
  });

  it('rejects a from date after the to date, before ever calling the connector', async () => {
    const { service, connector } = makeService();

    await expect(
      service.getVouchers({ company: 'ABC Ltd', from: '20260430', to: '20260401' }),
    ).rejects.toThrow(BadRequestException);
    expect(connector.post).not.toHaveBeenCalled();
  });

  describe('auto-resolving an omitted date range', () => {
    it('resolves the company before asking MasterExtractionService for the range', async () => {
      const resolveDateRange = jest.fn().mockResolvedValue({ from: '20200401', to: '20261016' });
      const { service, masters } = makeService({ resolveDateRange });

      await service.getVouchers({ company: 'ABC Ltd' });

      expect(resolveDateRange).toHaveBeenCalledWith('ABC Ltd', undefined, undefined);
      expect(masters.resolveDateRange).toHaveBeenCalledTimes(1);
    });

    it('builds the Tally request with the RESOLVED range, not the (missing) dto dates', async () => {
      const resolveDateRange = jest.fn().mockResolvedValue({ from: '20200401', to: '20261016' });
      const { service, buildVouchersRequest } = makeService({ resolveDateRange });

      await service.getVouchers({ company: 'ABC Ltd', voucherType: 'Sales' });

      expect(buildVouchersRequest).toHaveBeenCalledWith('ABC Ltd', '20200401', '20261016', 'Sales');
    });

    it('still calls through to resolveDateRange when only one of from/to is given, letting it fill in the other', async () => {
      const resolveDateRange = jest.fn().mockResolvedValue({ from: '20260401', to: '20261016' });
      const { service, buildVouchersRequest } = makeService({ resolveDateRange });

      await service.getVouchers({ company: 'ABC Ltd', from: '20260401' });

      expect(resolveDateRange).toHaveBeenCalledWith('ABC Ltd', '20260401', undefined);
      expect(buildVouchersRequest).toHaveBeenCalledWith('ABC Ltd', '20260401', '20261016', undefined);
    });

    it('never reaches the connector when the resolved range is still invalid (from after to)', async () => {
      const resolveDateRange = jest.fn().mockResolvedValue({ from: '20261016', to: '20260401' });
      const { service, connector } = makeService({ resolveDateRange });

      await expect(service.getVouchers({ company: 'ABC Ltd' })).rejects.toThrow(BadRequestException);
      expect(connector.post).not.toHaveBeenCalled();
    });

    it('does NOT call resolveDateRange a second time per chunk — resolved once, reused for every chunk', async () => {
      const resolveDateRange = jest.fn().mockResolvedValue({ from: '20260401', to: '20260415' });
      const connectorPost = jest
        .fn()
        .mockRejectedValueOnce(new Error('count probe unavailable'))
        .mockResolvedValue('<ENVELOPE></ENVELOPE>');
      const { service } = makeService({ resolveDateRange, connectorPost, voucherChunkDays: 7 });

      await service.getVouchers({ company: 'ABC Ltd' }); // 15-day range -> 3 chunks

      expect(resolveDateRange).toHaveBeenCalledTimes(1);
    });
  });

  describe('coalescing identical in-flight requests', () => {
    function voucherXml(voucherNumber: string): string {
      return (
        '<ENVELOPE><BODY><DATA><TALLYMESSAGE><VOUCHER VCHTYPE="Sales"><DATE>20260401</DATE>' +
        `<VOUCHERNUMBER>${voucherNumber}</VOUCHERNUMBER></VOUCHER></TALLYMESSAGE></DATA></BODY></ENVELOPE>`
      );
    }

    it('reuses the same in-flight promise for two identical concurrent calls instead of issuing a duplicate request', async () => {
      let resolvePost!: (value: string) => void;
      const connectorPost = jest.fn(
        () =>
          new Promise<string>((resolve) => {
            resolvePost = resolve;
          }),
      );
      const { service } = makeService({ connectorPost, voucherChunkDays: 7 });

      const first = service.getVouchers({ company: 'ABC Ltd', from: '20260401', to: '20260407' });
      const second = service.getVouchers({ company: 'ABC Ltd', from: '20260401', to: '20260407' });

      // Let both calls' own async setup (resolveDateRange, job creation)
      // run to the point where they'd reach the connector, before asserting
      // only one of them actually did.
      await new Promise((resolve) => setImmediate(resolve));

      // Only the FIRST call reaches the connector — the second coalesces
      // onto it rather than firing its own request.
      expect(connectorPost).toHaveBeenCalledTimes(1);

      resolvePost(voucherXml('1'));
      const [firstResult, secondResult] = await Promise.all([first, second]);
      expect(firstResult).toEqual(secondResult);
      expect(firstResult.map((v) => v.voucherNumber)).toEqual(['1']);
    });

    it('does not coalesce requests for different date ranges', async () => {
      // Both ranges include the fixture's own 20260401 voucher date — a
      // range that genuinely excluded it would trigger
      // TransactionExtractionService.fetchVouchersSafely's own empty-result
      // retry (a different, deliberate behavior covered elsewhere), which
      // isn't what this test is about.
      const connectorPost = jest.fn().mockResolvedValue(voucherXml('1'));
      const { service } = makeService({ connectorPost, voucherChunkDays: 7 });

      await Promise.all([
        service.getVouchers({ company: 'ABC Ltd', from: '20260401', to: '20260407' }),
        service.getVouchers({ company: 'ABC Ltd', from: '20260401', to: '20260405' }),
      ]);

      expect(connectorPost).toHaveBeenCalledTimes(2);
    });

    it('does not coalesce requests for the same range but a different voucher type', async () => {
      const connectorPost = jest.fn().mockResolvedValue(voucherXml('1'));
      const { service } = makeService({ connectorPost, voucherChunkDays: 7 });

      await Promise.all([
        service.getVouchers({
          company: 'ABC Ltd',
          from: '20260401',
          to: '20260407',
          voucherType: 'Sales',
        }),
        service.getVouchers({
          company: 'ABC Ltd',
          from: '20260401',
          to: '20260407',
          voucherType: 'Purchase',
        }),
      ]);

      expect(connectorPost).toHaveBeenCalledTimes(2);
    });

    it('issues a fresh request once the prior identical one has already settled, not forever reusing a stale result', async () => {
      const connectorPost = jest.fn().mockResolvedValue(voucherXml('1'));
      const { service } = makeService({ connectorPost, voucherChunkDays: 7 });

      await service.getVouchers({ company: 'ABC Ltd', from: '20260401', to: '20260407' });
      await service.getVouchers({ company: 'ABC Ltd', from: '20260401', to: '20260407' });

      expect(connectorPost).toHaveBeenCalledTimes(2);
    });

    it('still coalesces onto the shared fetch even after the original request promise rejects, clearing the slot for the next call', async () => {
      const connectorPost = jest
        .fn()
        .mockRejectedValueOnce(new Error('Tally unreachable'))
        .mockResolvedValue(voucherXml('1'));
      const { service } = makeService({ connectorPost, voucherChunkDays: 7 });

      await expect(
        service.getVouchers({ company: 'ABC Ltd', from: '20260401', to: '20260407' }),
      ).rejects.toThrow('Tally unreachable');

      // The failed slot was cleared — this is a fresh request, not stuck
      // reusing the rejected one.
      const result = await service.getVouchers({
        company: 'ABC Ltd',
        from: '20260401',
        to: '20260407',
      });
      expect(result.map((v) => v.voucherNumber)).toEqual(['1']);
    });
  });

  it('returns the mapped vouchers from a real Day Book response shape', async () => {
    const xml =
      '<ENVELOPE><BODY><DATA><TALLYMESSAGE><VOUCHER VCHTYPE="Sales"><DATE>20260401</DATE>' +
      '<VOUCHERNUMBER>1</VOUCHERNUMBER></VOUCHER></TALLYMESSAGE></DATA></BODY></ENVELOPE>';
    const { service } = makeService({ connectorPost: jest.fn().mockResolvedValue(xml) });

    const result = await service.getVouchers({
      company: 'ABC Ltd',
      from: '20260401',
      to: '20260430',
    });

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ voucherNumber: '1' });
  });

  describe('filtering by voucher type', () => {
    // Regression test for a live incident (2026-08-22): a bulk export
    // requested Sales/Purchase/Credit Note/Stock Journal vouchers as 4
    // separate calls, and all 4 came back with the exact same single
    // Journal-type voucher — Tally's Day Book export ignores the
    // VOUCHERTYPENAME static variable entirely. filterByVoucherType is the
    // fix: it discards anything Tally returns that doesn't actually match
    // the requested type, regardless of whether the request-side hint worked.
    function mixedTypesXml(): string {
      return (
        '<ENVELOPE><BODY><DATA>' +
        '<TALLYMESSAGE><VOUCHER VCHTYPE="Journal"><DATE>20260401</DATE>' +
        '<VOUCHERNUMBER>J-1</VOUCHERNUMBER></VOUCHER></TALLYMESSAGE>' +
        '<TALLYMESSAGE><VOUCHER VCHTYPE="Sales"><DATE>20260401</DATE>' +
        '<VOUCHERNUMBER>S-1</VOUCHERNUMBER></VOUCHER></TALLYMESSAGE>' +
        '</DATA></BODY></ENVELOPE>'
      );
    }

    it('discards a voucher type Tally returns anyway, even though the request asked to filter it out', async () => {
      const { service } = makeService({
        connectorPost: jest.fn().mockResolvedValue(mixedTypesXml()),
      });

      const result = await service.getVouchers({
        company: 'ABC Ltd',
        from: '20260401',
        to: '20260430',
        voucherType: 'Sales',
      });

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({ voucherNumber: 'S-1', voucherType: 'Sales' });
    });

    it('is case/whitespace-insensitive when matching the requested type', async () => {
      const { service } = makeService({
        connectorPost: jest.fn().mockResolvedValue(mixedTypesXml()),
      });

      const result = await service.getVouchers({
        company: 'ABC Ltd',
        from: '20260401',
        to: '20260430',
        voucherType: '  sales  ',
      });

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({ voucherNumber: 'S-1' });
    });

    it('passes everything through unfiltered when no voucherType was requested', async () => {
      const { service } = makeService({
        connectorPost: jest.fn().mockResolvedValue(mixedTypesXml()),
      });

      const result = await service.getVouchers({
        company: 'ABC Ltd',
        from: '20260401',
        to: '20260430',
      });

      expect(result).toHaveLength(2);
    });

    it('also filters the chunked path, after dedup', async () => {
      const connectorPost = jest
        .fn()
        // First call is the count probe — forced to fail so this genuinely
        // exercises the fixed-size chunked fallback path, not the shortcut.
        .mockRejectedValueOnce(new Error('count probe unavailable'))
        .mockResolvedValue(mixedTypesXml());
      const { service } = makeService({ connectorPost, voucherChunkDays: 7 });

      const result = await service.getVouchers({
        company: 'ABC Ltd',
        from: '20260401',
        to: '20260415', // 3 chunks
        voucherType: 'Sales',
      });

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({ voucherNumber: 'S-1' });
    });
  });

  describe('measuring before fetching (2026-10-31 strategy rework)', () => {
    // Regression coverage for a live incident: against a real 2.7-year,
    // 15,000+-voucher range (AJP IMPEX), the old blind "try the whole range,
    // catch failure, fall back" gamble had a 100% failure rate — a fixed
    // day-window says nothing about how much data actually falls inside it.
    // This replaces that gamble with a measure-first strategy: a cheap count
    // probe over the full range decides whether one request is safe, and if
    // not, how many chunks are needed and how wide each one should be — see
    // TransactionExtractionService.fetchVouchersChunked's doc comment.
    function voucherXml(voucherNumber: string, voucherType = 'Sales', date = '20260401'): string {
      return (
        `<ENVELOPE><BODY><DATA><TALLYMESSAGE><VOUCHER VCHTYPE="${voucherType}"><DATE>${date}</DATE>` +
        `<VOUCHERNUMBER>${voucherNumber}</VOUCHERNUMBER></VOUCHER></TALLYMESSAGE></DATA></BODY></ENVELOPE>`
      );
    }

    /**
     * A probe response reporting `count` vouchers of `voucherType`, for
     * mocking `buildVoucherCountProbeRequest`'s result. `date` defaults to
     * the other fixtures' usual '20260401' but MUST be passed explicitly
     * whenever a test's own requested [from, to] doesn't include that date —
     * TransactionExtractionService.clipToDateRange (added 2026-11-24, see
     * EnvelopeBuilder.dateRangeFormula's doc comment for why) now clips a
     * probe's own result to the exact requested window before counting, so
     * a fixture dated outside that window would otherwise measure as 0
     * regardless of `count`.
     */
    function probeXml(count: number, voucherType = 'Sales', date = '20260401'): string {
      const messages = Array.from(
        { length: count },
        (_, i) =>
          `<TALLYMESSAGE><VOUCHER VCHTYPE="${voucherType}"><DATE>${date}</DATE>` +
          `<VOUCHERNUMBER>P-${i}</VOUCHERNUMBER></VOUCHER></TALLYMESSAGE>`,
      ).join('');
      return `<ENVELOPE><BODY><DATA>${messages}</DATA></BODY></ENVELOPE>`;
    }

    it('fetches in one request when the measured count fits within voucherTargetRecordsPerChunk, skipping chunking entirely', async () => {
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(probeXml(2)) // the count probe
        .mockResolvedValueOnce(voucherXml('1')); // the single full-field fetch
      const { service, buildVouchersRequest, buildVoucherCountProbeRequest, connector } = makeService({
        connectorPost,
        voucherChunkDays: 7,
        voucherTargetRecordsPerChunk: 10,
      });

      const result = await service.getVouchers({
        company: 'ABC Ltd',
        from: '20260101',
        to: '20260401', // wide range -> would be many fixed-size chunks, but the measured count is tiny
        voucherType: 'Sales',
      });

      expect(connector.post).toHaveBeenCalledTimes(2);
      expect(buildVoucherCountProbeRequest).toHaveBeenCalledWith('ABC Ltd', '20260101', '20260401');
      expect(buildVouchersRequest).toHaveBeenCalledTimes(1);
      // The ORIGINAL full range, not a chunk-scoped sub-range.
      expect(buildVouchersRequest).toHaveBeenCalledWith('ABC Ltd', '20260101', '20260401', 'Sales');
      expect(result).toHaveLength(1);
    });

    it('correctly reports zero records from a measured single-request fetch, not confused with a failure', async () => {
      // A genuinely empty result (both the probe's own count AND the real
      // fetch) also triggers fetchVouchersSafely's own widened retry EACH
      // TIME (it can't tell "genuinely empty" apart from "hit Tally's
      // partial-month $Date bug" without trying the wider window — see
      // EnvelopeBuilder.dateRangeFormula's doc comment) — still empty on
      // every attempt here, confirming the end-to-end answer correctly
      // stays zero regardless.
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(probeXml(0)) // count probe, original
        .mockResolvedValueOnce('<ENVELOPE></ENVELOPE>') // count probe, widened retry
        .mockResolvedValueOnce('<ENVELOPE></ENVELOPE>') // real fetch, original
        .mockResolvedValueOnce('<ENVELOPE></ENVELOPE>'); // real fetch, widened retry
      const { service, connector } = makeService({
        connectorPost,
        voucherChunkDays: 7,
        voucherTargetRecordsPerChunk: 10,
      });

      const result = await service.getVouchers({
        company: 'ABC Ltd',
        from: '20260101',
        to: '20260401',
        voucherType: 'Sales',
      });

      expect(result).toEqual([]);
      // Confirms it did NOT fall back to chunking after a genuine zero-record answer.
      expect(connector.post).toHaveBeenCalledTimes(4); // (probe + its retry) + (fetch + its retry)
    });

    it('applies dedup and the voucher-type filter to the measured single-request result too', async () => {
      const mixedXml =
        '<ENVELOPE><BODY><DATA>' +
        '<TALLYMESSAGE><VOUCHER VCHTYPE="Journal"><DATE>20260401</DATE>' +
        '<VOUCHERNUMBER>J-1</VOUCHERNUMBER></VOUCHER></TALLYMESSAGE>' +
        '<TALLYMESSAGE><VOUCHER VCHTYPE="Sales"><DATE>20260401</DATE>' +
        '<VOUCHERNUMBER>S-1</VOUCHERNUMBER></VOUCHER></TALLYMESSAGE>' +
        '</DATA></BODY></ENVELOPE>';
      const { service } = makeService({
        connectorPost: jest.fn().mockResolvedValue(mixedXml),
        voucherChunkDays: 7,
        voucherTargetRecordsPerChunk: 10,
      });

      const result = await service.getVouchers({
        company: 'ABC Ltd',
        from: '20260101',
        to: '20260401',
        voucherType: 'Sales',
      });

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({ voucherNumber: 'S-1' });
    });

    it('splits into adaptively-sized chunks based on the measured count when it exceeds voucherTargetRecordsPerChunk', async () => {
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(probeXml(6, 'Sales', '20260105')) // -> ceil(6/2) = 3 chunks needed
        .mockImplementation(respondMatchingRequestDate({ voucherNumber: '1' }));
      const { service, connector, buildVouchersRequest } = makeService({
        connectorPost,
        voucherChunkDays: 7, // cap — not binding here (computed window is 4 days)
        voucherTargetRecordsPerChunk: 2,
      });

      await service.getVouchers({ company: 'ABC Ltd', from: '20260101', to: '20260112' }); // 12 days

      // 1 probe + 3 chunks. 12 days / 3 chunks = 4-day windows.
      expect(connector.post).toHaveBeenCalledTimes(4);
      expect(buildVouchersRequest).toHaveBeenNthCalledWith(1, 'ABC Ltd', '20260101', '20260104', undefined);
      expect(buildVouchersRequest).toHaveBeenNthCalledWith(2, 'ABC Ltd', '20260105', '20260108', undefined);
      expect(buildVouchersRequest).toHaveBeenNthCalledWith(3, 'ABC Ltd', '20260109', '20260112', undefined);
    });

    it('caps the adaptive chunk window at voucherChunkDays for an unevenly dense range', async () => {
      const connectorPost = jest
        .fn()
        .mockResolvedValueOnce(probeXml(120, 'Sales', '20260115')) // -> ceil(120/50) = 3 "needed" chunks
        .mockImplementation(respondMatchingRequestDate({ voucherNumber: '1' }));
      const { service, connector, buildVouchersRequest } = makeService({
        connectorPost,
        voucherChunkDays: 5, // cap — binding here (naive division would give 10-day windows)
        voucherTargetRecordsPerChunk: 50,
      });

      await service.getVouchers({ company: 'ABC Ltd', from: '20260101', to: '20260131' }); // 31 days

      // Window capped at 5 days, not the naive 31/3 ≈ 10 — so MORE than 3
      // chunks actually result (ceil(31/5) = 7), each at most 5 days wide.
      expect(buildVouchersRequest).toHaveBeenNthCalledWith(1, 'ABC Ltd', '20260101', '20260105', undefined);
      expect(connector.post).toHaveBeenCalledTimes(1 + 7); // 1 probe + 7 capped chunks
    });

    it('falls back to fixed-size chunking when the count probe itself fails', async () => {
      const connectorPost = jest
        .fn()
        .mockRejectedValueOnce(new Error('Tally did not respond within 60000ms.'))
        // Each dated to fall inside its own chunk's window (401-407/408-414/
        // 415-415) so fetchVouchersSafely's empty-result retry never fires —
        // this test is about fixed-size chunking, not that retry behavior.
        .mockResolvedValueOnce(voucherXml('1', 'Sales', '20260401'))
        .mockResolvedValueOnce(voucherXml('2', 'Sales', '20260408'))
        .mockResolvedValueOnce(voucherXml('3', 'Sales', '20260415'));
      const { service, buildVouchersRequest, connector } = makeService({
        connectorPost,
        voucherChunkDays: 7,
      });

      const result = await service.getVouchers({
        company: 'ABC Ltd',
        from: '20260401',
        to: '20260415', // 15 days -> 3 chunks at the fixed 7-day fallback size
        voucherType: 'Sales',
      });

      expect(connector.post).toHaveBeenCalledTimes(4); // 1 failed probe + 3 chunks
      expect(buildVouchersRequest).toHaveBeenNthCalledWith(1, 'ABC Ltd', '20260401', '20260407', 'Sales');
      expect(result.map((v) => v.voucherNumber)).toEqual(['1', '2', '3']);
    });

    it('logs why it fell back to fixed-size chunking, for diagnosability', async () => {
      const connectorPost = jest
        .fn()
        .mockRejectedValueOnce(new Error('Tally did not respond within 60000ms.'))
        .mockResolvedValue(voucherXml('1'));
      const { service } = makeService({ connectorPost, voucherChunkDays: 7 });
      const logger = (service as unknown as { logger: { log: jest.Mock } }).logger;
      const logLogSpy = jest.spyOn(logger, 'log');

      await service.getVouchers({ company: 'ABC Ltd', from: '20260401', to: '20260415' });

      expect(logLogSpy).toHaveBeenCalledWith(expect.stringContaining('count probe unavailable'));
      logLogSpy.mockRestore();
    });

    it('does not attempt a count probe at all when the range already fits in one chunk', async () => {
      const connectorPost = jest.fn().mockImplementation(respondMatchingRequestDate({ voucherNumber: '1' }));
      const { service, buildVoucherCountProbeRequest, connector } = makeService({
        connectorPost,
        voucherChunkDays: 7,
      });

      await service.getVouchers({ company: 'ABC Ltd', from: '20260401', to: '20260407' });

      expect(connector.post).toHaveBeenCalledTimes(1);
      expect(buildVoucherCountProbeRequest).not.toHaveBeenCalled();
    });

    it('propagates a genuine cancellation from the count probe instead of falling back to fixed chunking', async () => {
      const controller = new AbortController();
      controller.abort();
      const connectorPost = jest.fn().mockRejectedValue(new Error('aborted'));
      const { service, connector } = makeService({ connectorPost, voucherChunkDays: 7 });

      await expect(
        service.getVouchers(
          { company: 'ABC Ltd', from: '20260401', to: '20260415' },
          controller.signal,
        ),
      ).rejects.toThrow();

      // Never silently retried as if it were an ordinary failure.
      expect(connector.post).toHaveBeenCalledTimes(1);
    });
  });

  describe('chunking a wide date range', () => {
    function voucherXml(voucherNumber: string): string {
      return (
        '<ENVELOPE><BODY><DATA><TALLYMESSAGE><VOUCHER VCHTYPE="Sales"><DATE>20260401</DATE>' +
        `<VOUCHERNUMBER>${voucherNumber}</VOUCHERNUMBER></VOUCHER></TALLYMESSAGE></DATA></BODY></ENVELOPE>`
      );
    }

    /** Every test below exercises the fixed-size chunked fallback path
     *  specifically — prepend a failed count probe (see 'measuring before
     *  fetching' above) so fetchVouchersChunked's measured-count path
     *  doesn't short-circuit before the chunking behavior under test ever
     *  runs. */
    function countProbeUnavailable() {
      return jest.fn().mockRejectedValueOnce(new Error('count probe unavailable'));
    }

    it('stays a single request when the range fits within voucherChunkDays (no behavior change)', async () => {
      const connectorPost = jest.fn().mockImplementation(respondMatchingRequestDate({ voucherNumber: '1' }));
      const { service, buildVouchersRequest, connector } = makeService({ connectorPost, voucherChunkDays: 7 });

      await service.getVouchers({ company: 'ABC Ltd', from: '20260401', to: '20260407' });

      expect(buildVouchersRequest).toHaveBeenCalledTimes(1);
      expect(buildVouchersRequest).toHaveBeenCalledWith(
        'ABC Ltd',
        '20260401',
        '20260407',
        undefined,
      );
      // No retries/signal override on the single-request path — same as before chunking existed
      // (signal is passed through, but undefined when the caller doesn't supply one).
      expect(connector.post).toHaveBeenCalledWith(expect.any(String), { signal: undefined });
    });

    it('dedupes a voucher that Tally leaks into every chunk response, by AlterID', async () => {
      const leakedVoucherXml =
        '<ENVELOPE><BODY><DATA><TALLYMESSAGE><VOUCHER VCHTYPE="Journal"><DATE>20260401</DATE>' +
        '<VOUCHERNUMBER>TI2627-158</VOUCHERNUMBER><ALTERID>26137</ALTERID></VOUCHER></TALLYMESSAGE></DATA></BODY></ENVELOPE>';
      // Same voucher (same AlterID, dated 20260401 — genuinely inside chunk
      // 1's own 401-407 window only) comes back from all 3 chunks — this is
      // the real leak observed against a live TallyPrime instance.
      // TransactionExtractionService.clipToDateRange (added 2026-11-24, see
      // EnvelopeBuilder.dateRangeFormula's doc comment) now ALSO catches
      // this: chunks 2/3's own copies get clipped out before they ever
      // reach dedupeVouchers (their window doesn't contain 20260401), so
      // only chunk 1's copy survives — the correct end result, now via two
      // independent, overlapping safety nets rather than dedup alone. Each
      // clipped-to-empty chunk also retries once widened (fetchVouchersSafely),
      // still finding nothing in ITS OWN narrow window either — hence 6
      // calls, not 3.
      const connectorPost = countProbeUnavailable().mockResolvedValue(leakedVoucherXml);
      const { service } = makeService({ connectorPost, voucherChunkDays: 7 });

      const result = await service.getVouchers({
        company: 'ABC Ltd',
        from: '20260401',
        to: '20260415', // 15 days -> 3 chunks
      });

      expect(connectorPost).toHaveBeenCalledTimes(6); // 1 failed probe + chunk 1 (1 call) + chunks 2/3 (2 calls each: attempt + widened retry)
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({ voucherNumber: 'TI2627-158', alterId: 26137 });
    });

    it('propagates a single chunk failure rather than returning partial data', async () => {
      const connectorPost = countProbeUnavailable()
        .mockResolvedValueOnce(voucherXml('1'))
        .mockRejectedValueOnce(new Error('Tally unreachable'));
      const { service } = makeService({ connectorPost, voucherChunkDays: 7 });

      await expect(
        service.getVouchers({ company: 'ABC Ltd', from: '20260401', to: '20260415' }),
      ).rejects.toThrow('Tally unreachable');
    });

    it('pauses chunkDelayMs between chunks, but not after the final one', async () => {
      const connectorPost = countProbeUnavailable().mockResolvedValue(voucherXml('1'));
      const { service } = makeService({ connectorPost, voucherChunkDays: 7, chunkDelayMs: 2000 });
      const sleepSpy = jest.spyOn(service as any, 'sleep').mockResolvedValue(undefined);

      // 20260401-20260415 -> 3 chunks of <=7 days each.
      await service.getVouchers({ company: 'ABC Ltd', from: '20260401', to: '20260415' });

      expect(sleepSpy).toHaveBeenCalledTimes(2); // between chunk 1->2 and 2->3 only
      expect(sleepSpy).toHaveBeenCalledWith(2000, undefined); // no signal passed by this call
    });

    it('does not sleep at all when chunkDelayMs is 0', async () => {
      const connectorPost = countProbeUnavailable().mockResolvedValue(voucherXml('1'));
      const { service } = makeService({ connectorPost, voucherChunkDays: 7, chunkDelayMs: 0 });
      const sleepSpy = jest.spyOn(service as any, 'sleep').mockResolvedValue(undefined);

      await service.getVouchers({ company: 'ABC Ltd', from: '20260401', to: '20260415' });

      expect(sleepSpy).not.toHaveBeenCalled();
    });

    it('does not sleep at all on the single-request (unchunked) path', async () => {
      const connectorPost = jest.fn().mockResolvedValue(voucherXml('1'));
      const { service } = makeService({ connectorPost, voucherChunkDays: 7, chunkDelayMs: 2000 });
      const sleepSpy = jest.spyOn(service as any, 'sleep').mockResolvedValue(undefined);

      await service.getVouchers({ company: 'ABC Ltd', from: '20260401', to: '20260407' }); // fits in 1 chunk

      expect(sleepSpy).not.toHaveBeenCalled();
    });

    it('stops the chunk loop early when the signal is aborted between chunks', async () => {
      const controller = new AbortController();
      const connectorPost = countProbeUnavailable().mockImplementationOnce(async () => {
        controller.abort(); // abort right after chunk 1 lands, before chunk 2 starts
        return voucherXml('1');
      });
      const { service, connector } = makeService({ connectorPost, voucherChunkDays: 7 });

      await expect(
        service.getVouchers(
          { company: 'ABC Ltd', from: '20260401', to: '20260415' }, // 3 chunks
          controller.signal,
        ),
      ).rejects.toThrow('cancelled');

      expect(connector.post).toHaveBeenCalledTimes(2); // 1 count probe (failed) + chunk 1; chunk 2/3 never started
    });

    it('passes the signal through to every chunk request, with the configured voucherChunkRetries', async () => {
      const controller = new AbortController();
      const connectorPost = countProbeUnavailable().mockImplementation(
        respondMatchingRequestDate({ voucherNumber: '1' }),
      );
      const { service, connector } = makeService({
        connectorPost,
        voucherChunkDays: 7,
        voucherChunkRetries: 3,
      });

      await service.getVouchers(
        { company: 'ABC Ltd', from: '20260401', to: '20260415' },
        controller.signal,
      );

      // Call 0 is the count probe (its own fixed retries: 0, not
      // what this test is about) — calls 1-3 are the 3 chunks. Checking
      // each individually (not toHaveBeenCalledWith, which only needs ONE
      // matching call in the whole history) is deliberate: an earlier
      // version of this test accidentally passed by matching the
      // probe call alone, without ever actually checking a chunk.
      expect(connector.post).toHaveBeenCalledTimes(4);
      for (const call of connector.post.mock.calls.slice(1)) {
        expect(call[1]).toEqual({ retries: 3, signal: controller.signal });
      }
    });

    it('reports progress once per chunk via the job repository, then clears it on completion', async () => {
      const connectorPost = countProbeUnavailable().mockResolvedValue(voucherXml('1'));
      const jobs = makeJobsRepo();
      const { service } = makeService({ connectorPost, voucherChunkDays: 7, jobs });

      await service.getVouchers({ company: 'ABC Ltd', from: '20260401', to: '20260415' }); // 3 chunks

      // 3 in-progress updates (one per chunk) + 1 final update from finishJob.
      // The failed count probe reports nothing (it only logs, since
      // the caller can't tell yet whether chunking will even happen).
      expect(jobs.update).toHaveBeenCalledTimes(4);
      expect(jobs.update.mock.calls[0]).toEqual([
        'job-1',
        { progress: expect.stringContaining('chunk 1/3'), recordsSoFar: expect.any(Number) },
      ]);
      expect(jobs.update.mock.calls[3]).toEqual([
        'job-1',
        expect.objectContaining({ progress: null, recordsSoFar: null, status: 'SUCCESS' }),
      ]);
    });
  });

  describe('resuming a crashed multi-chunk fetch via a Redis checkpoint', () => {
    function voucherXml(voucherNumber: string, date = '20260401'): string {
      return (
        `<ENVELOPE><BODY><DATA><TALLYMESSAGE><VOUCHER VCHTYPE="Sales"><DATE>${date}</DATE>` +
        `<VOUCHERNUMBER>${voucherNumber}</VOUCHERNUMBER><ALTERID>${voucherNumber}</ALTERID></VOUCHER></TALLYMESSAGE></DATA></BODY></ENVELOPE>`
      );
    }

    function countProbeUnavailable() {
      return jest.fn().mockRejectedValueOnce(new Error('count probe unavailable'));
    }

    /** The checkpoint key format runChunkedLoop/voucherCheckpointKey build —
     *  duplicated here deliberately (not imported) so these tests fail
     *  loudly if the real key format ever changes without this test suite
     *  being updated to match. */
    function checkpointKey(company: string, from: string, to: string, voucherType?: string): string {
      return `tally:ckpt:vouchers:${company}:${from}:${to}:${voucherType ?? 'ALL'}`;
    }

    it('writes a checkpoint after each chunk and deletes it once the whole fetch succeeds', async () => {
      const redis = makeFakeRedis();
      const connectorPost = countProbeUnavailable().mockResolvedValue(voucherXml('1'));
      const { service } = makeService({ connectorPost, voucherChunkDays: 7, redis });

      await service.getVouchers({ company: 'ABC Ltd', from: '20260401', to: '20260415' }); // 3 chunks

      // One write per chunk (3), none left over once the fetch finished successfully.
      expect(redis.set).toHaveBeenCalledTimes(3);
      expect(redis.store.has(checkpointKey('ABC Ltd', '20260401', '20260415'))).toBe(false);
    });

    it('resumes from a checkpoint, skipping chunks already marked complete', async () => {
      const redis = makeFakeRedis();
      const chunks = chunkDateRange('20260401', '20260415', 7); // same plan fetchVouchersChunked will compute
      const seededParser = new TallyResponseParser();
      const alreadyFetched = seededParser.mapVouchers(voucherXml('1')).concat(seededParser.mapVouchers(voucherXml('2')));
      await redis.set(
        checkpointKey('ABC Ltd', '20260401', '20260415'),
        JSON.stringify({ chunks, completedThrough: 2, results: alreadyFetched }),
      );

      // Dated to fall inside chunk 3's own window (415-415) so
      // fetchVouchersSafely's empty-result retry doesn't fire.
      const connectorPost = countProbeUnavailable().mockResolvedValue(voucherXml('3', '20260415'));
      const { service, connector } = makeService({ connectorPost, voucherChunkDays: 7, redis });

      const result = await service.getVouchers({ company: 'ABC Ltd', from: '20260401', to: '20260415' });

      // 1 failed count probe + only the ONE remaining chunk (3rd) — chunks 1-2 skipped entirely.
      expect(connector.post).toHaveBeenCalledTimes(2);
      expect(result.map((v) => v.voucherNumber).sort()).toEqual(['1', '2', '3']);
      // Checkpoint cleared now that the whole fetch completed.
      expect(redis.store.has(checkpointKey('ABC Ltd', '20260401', '20260415'))).toBe(false);
    });

    it('leaves the checkpoint in place when a later chunk fails, so a retry can resume past the completed ones', async () => {
      const redis = makeFakeRedis();
      const connectorPost = countProbeUnavailable()
        .mockResolvedValueOnce(voucherXml('1')) // chunk 1 succeeds
        .mockRejectedValue(new Error('Tally unreachable')); // chunk 2 fails, exhausting its retries
      const { service } = makeService({ connectorPost, voucherChunkDays: 7, voucherChunkRetries: 0, redis });

      await expect(
        service.getVouchers({ company: 'ABC Ltd', from: '20260401', to: '20260415' }),
      ).rejects.toThrow('Tally unreachable');

      const saved = JSON.parse(redis.store.get(checkpointKey('ABC Ltd', '20260401', '20260415'))!);
      expect(saved.completedThrough).toBe(1);
      expect(saved.results).toHaveLength(1);
    });

    it('discards a stale checkpoint whose chunk plan no longer matches, fetching the full range fresh instead', async () => {
      const redis = makeFakeRedis();
      // A plan that does NOT match what chunkDateRange('20260401','20260415',7) would compute.
      const staleChunks = [{ from: '20260401', to: '20260415' }];
      await redis.set(
        checkpointKey('ABC Ltd', '20260401', '20260415'),
        JSON.stringify({ chunks: staleChunks, completedThrough: 1, results: [] }),
      );

      const connectorPost = countProbeUnavailable().mockImplementation(
        respondMatchingRequestDate({ voucherNumber: '1' }),
      );
      const { service, connector } = makeService({ connectorPost, voucherChunkDays: 7, redis });

      await service.getVouchers({ company: 'ABC Ltd', from: '20260401', to: '20260415' });

      // 1 failed probe + all 3 real chunks — nothing was skipped.
      expect(connector.post).toHaveBeenCalledTimes(4);
    });

    it('keys the checkpoint separately per voucher type, so a different type\'s in-progress checkpoint is never reused', async () => {
      const redis = makeFakeRedis();
      const chunks = chunkDateRange('20260401', '20260415', 7);
      // A DIFFERENT voucher type's checkpoint for the exact same date range,
      // claiming 2 of 3 chunks already done.
      await redis.set(
        checkpointKey('ABC Ltd', '20260401', '20260415', 'Purchase'),
        JSON.stringify({ chunks, completedThrough: 2, results: [] }),
      );

      const connectorPost = countProbeUnavailable().mockImplementation(
        respondMatchingRequestDate({ voucherNumber: '1' }),
      );
      const { service, connector } = makeService({ connectorPost, voucherChunkDays: 7, redis });

      await service.getVouchers({ company: 'ABC Ltd', from: '20260401', to: '20260415', voucherType: 'Sales' });

      // 1 failed probe + all 3 chunks — the Sales fetch never consulted (or
      // skipped chunks because of) Purchase's own in-progress checkpoint.
      expect(connector.post).toHaveBeenCalledTimes(4);
      // Purchase's own checkpoint is untouched — Sales completing only
      // deletes its OWN key.
      expect(redis.store.has(checkpointKey('ABC Ltd', '20260401', '20260415', 'Purchase'))).toBe(true);
      expect(redis.store.has(checkpointKey('ABC Ltd', '20260401', '20260415', 'Sales'))).toBe(false);
    });
  });
});
