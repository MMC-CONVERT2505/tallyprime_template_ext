import { Injectable, Logger } from '@nestjs/common';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import { TallyLedger, TallyStockItem, TallyVoucher } from '../interfaces/tally.interfaces';
import { TallyResponseParser } from './response.parser';

type ParseOperation = 'mapLedgers' | 'mapStockItems' | 'mapVouchers';

/**
 * Offloads parsing a LARGE Tally XML response to a worker_thread instead of
 * running fast-xml-parser (synchronous, no async/streaming variant) on the
 * main event loop — confirmed live 2026-10-31 against a real ~50MB VOUCHERS
 * chunk response (3,037 vouchers' worth of ledger/inventory/bill-allocation
 * detail from one unusually active 30-day window): the parse alone took
 * over 7 minutes, during which the main process could not service ANY other
 * request — not a different company's extraction, not an unrelated HTTP
 * route, not even a plain Redis-only status poll. From the outside this is
 * indistinguishable from "Tally hung," even though Tally itself had already
 * answered in ~21 seconds; the actual bottleneck was our own CPU-bound
 * parse blocking the one thread Node has for all JS execution.
 *
 * Covers VOUCHERS, LEDGERS, and STOCK_ITEMS — the three functions that can
 * actually produce a multi-megabyte response for a large company (this
 * project's own test company: 8,195 ledgers / 5,367 stock items). The other
 * master types are confirmed live to always be small (0-56 records — see
 * MasterExtractionService's own doc comment) and go through the parser
 * directly, unchanged.
 *
 * Below `WORKER_THRESHOLD_CHARS`, parses in-process exactly as before — the
 * overwhelming majority of responses are small (confirmed: 23 of 24
 * VOUCHERS chunks in that same live run were ~1.5KB), and a worker's spawn/
 * postMessage round-trip would be pure overhead for those with zero benefit.
 */
@Injectable()
export class XmlParseWorkerService {
  private readonly logger = new Logger(XmlParseWorkerService.name);

  /** ~2MB of XML text — comfortably above every response seen for a
   *  genuinely small/sparse fetch, comfortably below the point where a
   *  blocking parse becomes noticeable (sub-second at this size). */
  private static readonly WORKER_THRESHOLD_CHARS = 2_000_000;

  /** How often to log "still parsing" while a worker-thread parse is in
   *  flight — see `dispatch`'s heartbeat timer. fast-xml-parser has no
   *  incremental/streaming hook to report a real percentage from, so this
   *  reports elapsed time instead: the honest signal this class exists to
   *  provide is "still alive and running," not a (fabricated) percentage. */
  private static readonly PROGRESS_LOG_INTERVAL_MS = 10_000;

  constructor(private readonly parser: TallyResponseParser) {}

  mapLedgers(xml: string): Promise<TallyLedger[]> {
    return this.dispatch('mapLedgers', xml);
  }
  mapStockItems(xml: string): Promise<TallyStockItem[]> {
    return this.dispatch('mapStockItems', xml);
  }
  mapVouchers(xml: string): Promise<TallyVoucher[]> {
    return this.dispatch('mapVouchers', xml);
  }

  private async dispatch<T>(operation: ParseOperation, xml: string): Promise<T> {
    const inProcess = (): T => (this.parser[operation] as (rawXml: string) => T).call(this.parser, xml);

    if (xml.length < XmlParseWorkerService.WORKER_THRESHOLD_CHARS) {
      return inProcess();
    }
    const sizeMB = (xml.length / 1_000_000).toFixed(1);
    this.logger.log(
      `Parsing a ${sizeMB}MB ${operation} response in a worker thread instead of blocking ` +
        'the main process.',
    );
    const startedAt = Date.now();
    // The worker thread parses off the main event loop, so this timer still
    // fires on schedule — a genuine "still running" heartbeat, not something
    // that would itself get blocked by the parse it's reporting on. Cleared
    // in both the success and failure paths below; never left dangling.
    const heartbeat = setInterval(() => {
      this.logger.log(
        `Still parsing that ${sizeMB}MB ${operation} response — ` +
          `${((Date.now() - startedAt) / 1000).toFixed(0)}s elapsed so far.`,
      );
    }, XmlParseWorkerService.PROGRESS_LOG_INTERVAL_MS);
    try {
      const result = await this.runInWorker<T>(operation, xml);
      this.logger.log(`Worker-thread parse finished in ${Date.now() - startedAt}ms.`);
      return result;
    } catch (err) {
      // Falls back to the exact pre-existing (blocking, but always-worked)
      // in-process path rather than failing the whole extraction — a worker
      // that can't even START (missing/unloadable script) is a packaging/
      // environment problem, most plausibly this running inside the agent's
      // `pkg`-bundled .exe (see this class's doc comment), not a reason to
      // lose an otherwise-successful Tally response. A failure INSIDE the
      // worker's own parse (malformed XML etc.) would hit this same catch —
      // re-parsing synchronously re-surfaces the identical, real error
      // either way, so this never silently swallows a genuine data problem.
      this.logger.warn(
        `Worker-thread parse failed (${err instanceof Error ? err.message : String(err)}) — ` +
          'falling back to parsing in-process.',
      );
      return inProcess();
    } finally {
      clearInterval(heartbeat);
    }
  }

  private runInWorker<T>(operation: ParseOperation, xml: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      // Compiled sibling of this file — nest-cli's plain tsc compilation
      // (no webpack bundling, see nest-cli.json) emits each source file to
      // its own dist/ output 1:1, so this resolves correctly both under
      // `nest start --watch` and `node dist/main.js`. Not guaranteed to
      // resolve inside the agent's `pkg`-packaged .exe (worker_threads with
      // a dynamically-loaded script is a known rough edge for `pkg`) — that
      // case is handled by dispatch's try/catch above, not here.
      const workerPath = path.join(__dirname, 'response-parser.worker.js');

      let worker: Worker;
      try {
        worker = new Worker(workerPath, { workerData: { operation, xml } });
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      const cleanup = () => {
        worker.removeAllListeners();
        void worker.terminate();
      };

      worker.once('message', (msg: { ok: true; result: T } | { ok: false; error: string }) => {
        cleanup();
        if (msg.ok) resolve(msg.result);
        else reject(new Error(`Parser worker failed: ${msg.error}`));
      });
      worker.once('error', (err) => {
        cleanup();
        reject(err);
      });
      worker.once('exit', (code) => {
        // A clean exit always follows a 'message' above (which already
        // resolved/rejected and removed this listener) — reaching here with
        // a non-zero code means the worker died without ever posting back.
        if (code !== 0) reject(new Error(`Parser worker exited unexpectedly with code ${code}`));
      });
    });
  }
}
