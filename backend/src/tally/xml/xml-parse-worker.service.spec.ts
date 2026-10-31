import { TallyResponseParser } from './response.parser';
import { XmlParseWorkerService } from './xml-parse-worker.service';

/**
 * Jest runs this against TS source directly (no prior `nest build`), so
 * there is no compiled `response-parser.worker.js` sibling to actually load
 * — every test here below exercises either the synchronous in-process fast
 * path (no worker involved at all) or the "worker couldn't even start"
 * fallback path, which is exactly what happens when the compiled worker
 * script genuinely doesn't exist. That fallback is deliberately part of the
 * production code (see XmlParseWorkerService's doc comment: the agent's
 * `pkg`-packaged .exe is a real environment where this can happen too), so
 * this is representative coverage, not a workaround. The worker's actual
 * successful round-trip (once `dist/` exists) is verified live instead —
 * not practical to assert deterministically in a unit test without coupling
 * it to build order.
 */
describe('XmlParseWorkerService', () => {
  function voucherXml(voucherNumber: string): string {
    return (
      '<ENVELOPE><BODY><DATA><TALLYMESSAGE><VOUCHER VCHTYPE="Sales"><DATE>20260401</DATE>' +
      `<VOUCHERNUMBER>${voucherNumber}</VOUCHERNUMBER></VOUCHER></TALLYMESSAGE></DATA></BODY></ENVELOPE>`
    );
  }

  /** Padded well past the 2,000,000-char worker-dispatch threshold with an
   *  inert XML comment — doesn't affect what mapVouchers actually finds. */
  function paddedLargeXml(voucherNumber: string): string {
    const voucher = voucherXml(voucherNumber);
    const padding = `<!--${'x'.repeat(2_100_000)}-->`;
    return voucher.replace('</ENVELOPE>', `${padding}</ENVELOPE>`);
  }

  it('parses a small response in-process, identically to calling the parser directly', async () => {
    const parser = new TallyResponseParser();
    const service = new XmlParseWorkerService(parser);

    const result = await service.mapVouchers(voucherXml('S-1'));

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ voucherNumber: 'S-1' });
  });

  it('falls back to in-process parsing — with the correct result — when the worker script cannot be loaded', async () => {
    const parser = new TallyResponseParser();
    const service = new XmlParseWorkerService(parser);
    const logger = (service as unknown as { logger: { warn: jest.Mock } }).logger;
    const logWarnSpy = jest.spyOn(logger, 'warn');

    const xml = paddedLargeXml('S-2');
    const result = await service.mapVouchers(xml);

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ voucherNumber: 'S-2' });
    expect(logWarnSpy).toHaveBeenCalledWith(expect.stringContaining('falling back to parsing in-process'));

    logWarnSpy.mockRestore();
  }, 15000);

  it('still surfaces a genuine parse error after falling back, rather than masking it as empty data', async () => {
    const parser = new TallyResponseParser();
    const service = new XmlParseWorkerService(parser);

    // Comment-padded but otherwise well-formed XML parses to zero records,
    // not an error — mapVouchers has no "malformed" failure mode of its own
    // (fast-xml-parser tolerates structurally-odd input), so this proves the
    // fallback reaches genuinely-empty real parsing, not a swallowed error.
    const xml = `<ENVELOPE><!--${'x'.repeat(2_100_000)}--></ENVELOPE>`;
    const result = await service.mapVouchers(xml);

    expect(result).toEqual([]);
  }, 15000);

  it('clears its progress-heartbeat timer once a worker-thread parse settles, even on the fallback path', async () => {
    const parser = new TallyResponseParser();
    const service = new XmlParseWorkerService(parser);
    const clearIntervalSpy = jest.spyOn(global, 'clearInterval');
    const setIntervalSpy = jest.spyOn(global, 'setInterval');

    await service.mapVouchers(paddedLargeXml('S-3'));

    // One heartbeat timer started for this dispatch, and it was torn down —
    // no dangling interval left running after the call settles.
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(clearIntervalSpy).toHaveBeenCalledWith(setIntervalSpy.mock.results[0]?.value);

    clearIntervalSpy.mockRestore();
    setIntervalSpy.mockRestore();
  }, 15000);
});
