import { parentPort, workerData } from 'node:worker_threads';
import { TallyResponseParser } from './response.parser';

/**
 * worker_thread entry point for parsing a large Tally XML response off the
 * main event loop — see XmlParseWorkerService's doc comment for why this
 * exists: confirmed live 2026-10-31 that a single ~50MB VOUCHERS chunk
 * response took fast-xml-parser (synchronous, no async variant) over 7
 * minutes to parse, during which the ENTIRE main process — every other HTTP
 * request, every other company's extraction, even a plain Redis-only status
 * poll — was unresponsive, because Node has exactly one thread for all JS
 * execution. Spawned fresh per large parse (not pooled): extraction chunks
 * and batches are already fetched sequentially through TallyHttpClient's
 * own queue, so there is never more than one of these in flight at a time,
 * and the spawn cost (single-digit ms) is irrelevant next to the minutes
 * this saves.
 *
 * Covers VOUCHERS, LEDGERS, and STOCK_ITEMS — the three functions that can
 * actually produce a multi-megabyte response for a large company (confirmed
 * this project's own test company: 8,195 ledgers / 5,367 stock items / a
 * single VOUCHERS chunk that hit ~50MB). The other master types (GROUPS,
 * COST_CENTRES, UNITS, CURRENCIES, GODOWNS, COST_CATEGORIES, VOUCHER_TYPES,
 * COMPANIES) are confirmed live to always be small — VERIFIED 0-56 records
 * on a real company, see MasterExtractionService's own doc comment — so
 * they're not worth routing through here; add one if real evidence ever
 * shows one of them growing large too.
 *
 * `TallyResponseParser` has no constructor dependencies (confirmed — no
 * `@Inject`s), so it's safe to instantiate directly here without NestJS's DI
 * container, which doesn't exist inside a worker_thread anyway.
 */
type ParseOperation = 'mapLedgers' | 'mapStockItems' | 'mapVouchers';

type WorkerRequest = { operation: ParseOperation; xml: string };
type WorkerResponse = { ok: true; result: unknown } | { ok: false; error: string };

if (!parentPort) {
  throw new Error('response-parser.worker.ts must be run as a worker_thread, not required directly.');
}

function run({ operation, xml }: WorkerRequest): unknown {
  const parser = new TallyResponseParser();
  // Every operation takes the same (rawXml: string) -> T[] shape, so a
  // single indexed call covers all of them — the exhaustiveness is enforced
  // by ParseOperation's union + XmlParseWorkerService's own typed wrapper
  // methods on the caller side, not by a switch here.
  const method = parser[operation] as ((rawXml: string) => unknown) | undefined;
  if (typeof method !== 'function') {
    throw new Error(`Unknown parse operation: ${String(operation)}`);
  }
  return method.call(parser, xml);
}

try {
  const result = run(workerData as WorkerRequest);
  const response: WorkerResponse = { ok: true, result };
  parentPort.postMessage(response);
} catch (err) {
  const response: WorkerResponse = {
    ok: false,
    error: err instanceof Error ? err.message : String(err),
  };
  parentPort.postMessage(response);
}
