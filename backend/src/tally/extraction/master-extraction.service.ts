import { BadRequestException, Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ExtractionJob } from '@prisma/client';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '../../redis/redis.module';
import {
  TallyCompany,
  TallyCostCategory,
  TallyCostCentre,
  TallyCurrency,
  TallyGodown,
  TallyGroup,
  TallyLedger,
  TallyStockCategory,
  TallyStockGroup,
  TallyStockItem,
  TallyUnit,
  TallyVoucherType,
} from '../interfaces/tally.interfaces';
import { TALLY_CONNECTOR, TallyConnector } from '../tally-connector.interface';
import { EnvelopeBuilder } from '../xml/envelope.builder';
import { TallyResponseParser } from '../xml/response.parser';
import { XmlParseWorkerService } from '../xml/xml-parse-worker.service';
import {
  ExtractionJobRepository,
  ExtractionType,
  TallyExtractionServiceBase,
} from './tally-extraction.base';

const COMPANIES_CACHE_KEY = 'tally:companies';
const COMPANIES_CACHE_TTL_SECONDS = 15;

/**
 * One independently-callable, independently-testable method per Tally master
 * type. Today: Companies, Ledgers, Groups, Stock Items, Cost Centres — the
 * masters this project's Tally↔Zoho mapping (docs/tally-zoho-function-mapping.md)
 * actually needs right now. Adding another master (Godowns, Currencies, ...)
 * means one more method here plus one more EnvelopeBuilder/
 * TallyResponseParser pair — nothing else in this class needs to change.
 */
@Injectable()
export class MasterExtractionService extends TallyExtractionServiceBase {
  constructor(
    @Inject(XmlParseWorkerService) private readonly parserWorker: XmlParseWorkerService,
    @Inject(EnvelopeBuilder) builder: EnvelopeBuilder,
    @Inject(TALLY_CONNECTOR) connector: TallyConnector,
    @Inject(TallyResponseParser) parser: TallyResponseParser,
    @Inject(ConfigService) config: ConfigService,
    @Optional() @Inject('EXTRACTION_JOB_REPOSITORY') jobs: ExtractionJobRepository | undefined,
    @Optional() @Inject(REDIS_CLIENT) redis: Redis | undefined,
  ) {
    super(builder, connector, parser, config, jobs, redis);
  }

  async getCompanies(useCache = true): Promise<TallyCompany[]> {
    if (useCache) {
      const cached = await this.readCache<TallyCompany[]>(COMPANIES_CACHE_KEY);
      if (cached) return cached;
    }

    const result = await this.runExtraction(ExtractionType.COMPANIES, null, {}, async () => {
      const xml = this.builder.buildCompaniesRequest();
      const raw = await this.connector.post(xml);
      return this.parser.mapCompanies(raw);
    });

    await this.writeCache(COMPANIES_CACHE_KEY, result, COMPANIES_CACHE_TTL_SECONDS);
    return result;
  }

  /**
   * Resolves the real date range to fetch for `company`: an explicit
   * fromDate/toDate always wins (returned unchanged, without even looking up
   * the company), otherwise falls back to Tally's own company record
   * through today. Pulled out here so every caller (full sync, voucher
   * extraction, bulk export) shares one answer to "what does 'full history'
   * mean for this company" instead of each guessing independently. Each side
   * resolves independently: an explicit fromDate with no toDate still
   * defaults the end to today, not the other way around.
   *
   * Prefers BooksFrom over StartingFrom for the default `from` — confirmed
   * live 2026-10-30 against a real split company (AJP IMPEX PRIVATE LIMITED
   * (From 25)) that these two can diverge by MONTHS: StartingFrom read
   * 20240401 (just that company record's financial-year label) while
   * BooksFrom read 20241201 (when its books actually start) — defaulting to
   * StartingFrom meant every VOUCHERS fetch wastefully walked 8 months of
   * guaranteed-empty date range before reaching any real data, each empty
   * chunk still paying Tally's full per-request collection-scan overhead
   * (~7s, confirmed live) for nothing. StartingFrom is kept as a fallback
   * for a company where BooksFrom is absent, not removed outright — some
   * Tally installations don't populate it.
   *
   * Existing to fix a real gap, not a hypothetical one: TransactionExtractionService.
   * getVouchers previously required from/to and would otherwise fetch a
   * narrow/wrong manually-guessed range (or, via the agent-tunnel dispatch
   * path, crash deep in the date-range chunker when they were omitted
   * entirely) — see that class's doc comment.
   */
  async resolveDateRange(
    company: string,
    fromDate?: string,
    toDate?: string,
  ): Promise<{ from: string; to: string }> {
    if (fromDate && toDate) return { from: fromDate, to: toDate };

    const companies = await this.getCompanies();
    const companyInfo = companies.find(
      (c) => c.name.trim().toLowerCase() === company.trim().toLowerCase(),
    );
    return {
      from: fromDate ?? companyInfo?.booksFrom ?? companyInfo?.startingFrom ?? '20000101',
      to: toDate ?? this.today(),
    };
  }

  private today(): string {
    return new Date().toISOString().slice(0, 10).replace(/-/g, '');
  }

  async getLedgers(
    company?: string,
    fromDate?: string,
    toDate?: string,
    signal?: AbortSignal,
    externalJobId?: string,
  ): Promise<TallyLedger[]> {
    const resolved = this.resolveCompany(company);
    if (fromDate && toDate) this.assertDateRange(fromDate, toDate);
    return this.runExtraction(
      ExtractionType.LEDGERS,
      resolved,
      { company: resolved, fromDate: fromDate ?? null, toDate: toDate ?? null },
      (job) => this.fetchLedgersBatched(resolved, fromDate, toDate, signal, job),
      externalJobId,
    );
  }

  async getGroups(company?: string): Promise<TallyGroup[]> {
    const resolved = this.resolveCompany(company);
    return this.runExtraction(ExtractionType.GROUPS, resolved, { company: resolved }, async () => {
      const xml = this.builder.buildGroupsRequest(resolved);
      const raw = await this.connector.post(xml);
      return this.parser.mapGroups(raw);
    });
  }

  async getCostCentres(company?: string): Promise<TallyCostCentre[]> {
    const resolved = this.resolveCompany(company);
    return this.runExtraction(
      ExtractionType.COST_CENTRES,
      resolved,
      { company: resolved },
      async () => {
        const xml = this.builder.buildCostCentresRequest(resolved);
        const raw = await this.connector.post(xml);
        return this.parser.mapCostCentres(raw);
      },
    );
  }

  /**
   * Remaining standard master types (added 2026-09-19 for comprehensive
   * extraction — see TallyFullSyncService, the orchestrator that calls all
   * of these plus getLedgers/getStockItems/getGroups/getCostCentres/
   * getVouchers together and caches the lot in Redis). None of these need
   * fetchLedgersBatched/fetchStockItemsBatched's AlterID-range batching —
   * VERIFIED live that every one of them is small on a real company (0-56
   * records), unlike Ledgers/Stock Items which can run into the thousands.
   */
  async getStockGroups(company?: string): Promise<TallyStockGroup[]> {
    const resolved = this.resolveCompany(company);
    return this.runExtraction(
      ExtractionType.STOCK_GROUPS,
      resolved,
      { company: resolved },
      async () => {
        const xml = this.builder.buildStockGroupsRequest(resolved);
        const raw = await this.connector.post(xml);
        return this.parser.mapStockGroups(raw);
      },
    );
  }

  async getStockCategories(company?: string): Promise<TallyStockCategory[]> {
    const resolved = this.resolveCompany(company);
    return this.runExtraction(
      ExtractionType.STOCK_CATEGORIES,
      resolved,
      { company: resolved },
      async () => {
        const xml = this.builder.buildStockCategoriesRequest(resolved);
        const raw = await this.connector.post(xml);
        return this.parser.mapStockCategories(raw);
      },
    );
  }

  async getUnits(company?: string): Promise<TallyUnit[]> {
    const resolved = this.resolveCompany(company);
    return this.runExtraction(ExtractionType.UNITS, resolved, { company: resolved }, async () => {
      const xml = this.builder.buildUnitsRequest(resolved);
      const raw = await this.connector.post(xml);
      return this.parser.mapUnits(raw);
    });
  }

  async getCurrencies(company?: string): Promise<TallyCurrency[]> {
    const resolved = this.resolveCompany(company);
    return this.runExtraction(
      ExtractionType.CURRENCIES,
      resolved,
      { company: resolved },
      async () => {
        const xml = this.builder.buildCurrenciesRequest(resolved);
        const raw = await this.connector.post(xml);
        return this.parser.mapCurrencies(raw);
      },
    );
  }

  async getGodowns(company?: string): Promise<TallyGodown[]> {
    const resolved = this.resolveCompany(company);
    return this.runExtraction(
      ExtractionType.GODOWNS,
      resolved,
      { company: resolved },
      async () => {
        const xml = this.builder.buildGodownsRequest(resolved);
        const raw = await this.connector.post(xml);
        return this.parser.mapGodowns(raw);
      },
    );
  }

  async getCostCategories(company?: string): Promise<TallyCostCategory[]> {
    const resolved = this.resolveCompany(company);
    return this.runExtraction(
      ExtractionType.COST_CATEGORIES,
      resolved,
      { company: resolved },
      async () => {
        const xml = this.builder.buildCostCategoriesRequest(resolved);
        const raw = await this.connector.post(xml);
        return this.parser.mapCostCategories(raw);
      },
    );
  }

  async getVoucherTypes(company?: string): Promise<TallyVoucherType[]> {
    const resolved = this.resolveCompany(company);
    return this.runExtraction(
      ExtractionType.VOUCHER_TYPES,
      resolved,
      { company: resolved },
      async () => {
        const xml = this.builder.buildVoucherTypesRequest(resolved);
        const raw = await this.connector.post(xml);
        return this.parser.mapVoucherTypes(raw);
      },
    );
  }

  /**
   * Period-scoped (fromDate/toDate) requests are REJECTED by default — see
   * TallyConfig.stockItemsPeriodScopingEnabled's doc comment. Confirmed live
   * 2026-08-22 against a real Tally instance: unlike LEDGERS (safe once
   * batched to periodBatchSize=4 and reserved ledgers excluded), a
   * period-scoped Stock Item value request wedged Tally's engine solid even
   * at a batch size of ONE item — batch size was never the actual variable;
   * something about computing a period-scoped OpeningValue/ClosingValue for
   * this company's stock items (several of which are service/subscription
   * line items, not physical inventory — "Not Applicable" units) is fatal
   * regardless. Rather than continuing to offer a "smaller batch" mitigation
   * that's now proven not to work, this fails fast with a clear reason
   * instead of wedging Tally again on every attempt.
   */
  async getStockItems(
    company?: string,
    fromDate?: string,
    toDate?: string,
    signal?: AbortSignal,
    externalJobId?: string,
  ): Promise<TallyStockItem[]> {
    const resolved = this.resolveCompany(company);
    if (fromDate && toDate) {
      this.assertDateRange(fromDate, toDate);
      if (!this.tally.stockItemsPeriodScopingEnabled) {
        throw new BadRequestException(
          'Period-scoped Stock Item fetches (fromDate/toDate) are disabled — confirmed live to ' +
            "wedge Tally's engine regardless of batch size, unlike Ledgers. Omit fromDate/toDate " +
            'for the safe, current-state fetch (which is also what a Zoho Item import wants — an ' +
            'opening balance, not a balance scoped to an arbitrary date range). If you have ' +
            'verified your own Tally instance handles this correctly, opt back in with ' +
            'TALLY_STOCK_ITEMS_PERIOD_SCOPING_ENABLED=true.',
        );
      }
    }
    return this.runExtraction(
      ExtractionType.STOCK_ITEMS,
      resolved,
      { company: resolved, fromDate: fromDate ?? null, toDate: toDate ?? null },
      (job) => this.fetchStockItemsBatched(resolved, fromDate, toDate, signal, job),
      externalJobId,
    );
  }

  /**
   * A large company's ledger collection can make Tally hang or time out if
   * asked for in one unbounded request. Below `masterBatchSize` this is
   * exactly the single request it always was — no behavior change for the
   * common case. Above it, a cheap Name+AlterID pass establishes the total
   * count, which is then split into batches, each fetched as a normal
   * full-field request scoped via an AlterID range filter (see
   * EnvelopeBuilder.buildLedgersRequest's `alterIdRange` param) — a plain
   * integer, not a name. Two name-based approaches were tried first and both
   * broke on real data: an alphabetical range mismatched Tally's own string
   * collation against JavaScript's sort order (one batch returned zero
   * records, another more than its slice), and exact-name matching silently
   * missed ~4% of records whose names contained a literal `&#13;&#10;`
   * marker (Tally's own encoding of an embedded CR/LF pasted into a name
   * field, which doesn't round-trip through a TDL string literal the same
   * way Tally compares it internally). AlterID has none of that ambiguity —
   * it's a plain number Tally bumps on every change, already one of the
   * fields fetched here.
   *
   * Each batch uses `retries: 0` — same reasoning as
   * TransactionExtractionService's date chunking: batching already trades one
   * big risky call for several small reliable ones, so a batch that times out
   * anyway is more likely a genuinely stuck Tally than a transient blip.
   *
   * The final count cross-check exists because a subtly wrong filter would
   * otherwise silently drop or duplicate records rather than error —
   * unacceptable for financial data. The expected total is the FULL cheap-pass
   * count (before filtering out any record with a null AlterID, which
   * shouldn't happen for a real persisted record but is not assumed away) —
   * any mismatch, including one caused by an unexpectedly null AlterID,
   * throws instead of returning partial data. This is exactly what caught
   * both name-based bugs during testing, before either could ship
   * incomplete data.
   */
  private async fetchLedgersBatched(
    company: string,
    fromDate?: string,
    toDate?: string,
    signal?: AbortSignal,
    job?: ExtractionJob | null,
  ): Promise<TallyLedger[]> {
    const isPeriodScoped = Boolean(fromDate && toDate);
    const namesXml = await this.connector.post(this.builder.buildLedgerNamesRequest(company), {
      signal,
    });
    const allEntries = await this.parserWorker.mapLedgers(namesXml);
    const totalCount = allEntries.length;

    // Tally's own system-computed ledgers (RESERVEDNAME set — e.g. "Profit &
    // Loss A/c") reliably wedge Tally when a *period-scoped* balance is
    // requested, even alone — see TallyLedger.reservedName's doc comment.
    // Confirmed live on this company: harmless for the all-time (unscoped)
    // path, so only pulled out of the batchable set when period-scoped.
    // They still appear in the result, just without a period balance —
    // silently dropping them would under-count against totalCount below.
    const reserved = isPeriodScoped ? allEntries.filter((l) => l.reservedName) : [];
    if (reserved.length > 0) {
      this.logger.warn(
        `LEDGERS for "${company}": ${reserved.length} reserved ledger(s) ` +
          `(${reserved.map((l) => l.name).join(', ')}) excluded from the period-scoped ` +
          'balance fetch — Tally cannot reliably compute a period balance for its own ' +
          'system-computed ledgers via this API. Returned with a null opening/closing balance.',
      );
    }
    const reservedNames = new Set(reserved.map((l) => l.name));
    const batchable = allEntries
      .filter((l): l is TallyLedger & { alterId: number } => l.alterId !== null)
      .filter((l) => !reservedNames.has(l.name))
      .sort((a, b) => a.alterId - b.alterId);
    const skippedCount = totalCount - reserved.length - batchable.length;
    if (skippedCount !== 0) {
      this.logger.warn(
        `LEDGERS for "${company}": ${skippedCount} record(s) have no AlterID ` +
          'and cannot be batched — the count cross-check below will catch this.',
      );
    }

    // Period-scoped (fromDate/toDate) requests get a much smaller batch
    // ceiling — see TallyConfig.periodBatchSize's doc comment: bisected
    // live against this Tally instance (ordinary ledgers only, reserved
    // ones already excluded above): 4 consistently fine, 10 consistently
    // wedged. This is independent of the reserved-ledger issue above — even
    // a batch of ordinary ledgers has a real ceiling.
    const batchSize = isPeriodScoped ? this.tally.periodBatchSize : this.tally.masterBatchSize;

    // Compares against totalCount, not batchable.length: a record missing
    // its AlterID still comes back correctly from this unfiltered
    // single-request path (it only needs AlterID for the batched/filtered
    // path below), so it must still count toward "small enough for one
    // request" — otherwise a company with one AlterID-less straggler would
    // wrongly skip straight to batching. The plain, unfiltered single-
    // request path only applies when there's no `reserved` set to carve
    // out — otherwise that plain request would ask Tally for the reserved
    // ledger's period balance too, right back into the hang this whole
    // method exists to avoid. With any reserved ledgers present we always
    // go through the AlterID-range batching path below, which excludes
    // them by construction (`batchable` already excludes them).
    if (reserved.length === 0 && totalCount <= batchSize) {
      const xml = this.builder.buildLedgersRequest(company, fromDate, toDate);
      const raw = await this.connector.post(xml, { signal });
      return this.parserWorker.mapLedgers(raw);
    }

    const batchCount = Math.max(1, Math.ceil(batchable.length / batchSize));
    this.logger.log(
      `LEDGERS for "${company}": ${totalCount} record(s) — batching into ` +
        `${batchCount} request(s) of at most ${batchSize}${reserved.length ? ` (+${reserved.length} reserved, balance-less)` : ''}.`,
    );

    // Reserved ledgers already have name/alterId/reservedName from the cheap
    // names pass above and null balances (that pass never asked for them) —
    // exactly the shape we want, no separate request needed.
    const results: TallyLedger[] = [...reserved];
    for (let i = 0; i < batchable.length; i += batchSize) {
      if (signal?.aborted) throw new Error('Extraction cancelled.');
      const batch = batchable.slice(i, i + batchSize);
      const startedAt = Date.now();
      const alterIdRange = { from: batch[0].alterId, to: batch[batch.length - 1].alterId };
      const xml = this.builder.buildLedgersRequest(company, fromDate, toDate, alterIdRange);
      const raw = await this.connector.post(xml, { retries: 0, signal });
      const parsed = await this.parserWorker.mapLedgers(raw);
      results.push(...parsed);
      const progressMsg =
        `batch ${i / batchSize + 1}/${batchCount} ` +
        `(AlterID ${alterIdRange.from}-${alterIdRange.to}, ${batch.length} expected): ` +
        `${parsed.length} record(s) in ${Date.now() - startedAt}ms, ${results.length}/${totalCount} total so far`;
      this.logger.log(`  ${progressMsg}`);
      await this.reportProgress(job ?? null, progressMsg, results.length);

      const isLastBatch = i + batchSize >= batchable.length;
      if (!isLastBatch && this.tally.chunkDelayMs > 0) {
        await this.sleep(this.tally.chunkDelayMs, signal);
      }
    }

    if (results.length !== totalCount) {
      throw new Error(
        `Batched LEDGERS fetch for "${company}" returned ${results.length} record(s), ` +
          `expected ${totalCount} — a batch likely dropped or duplicated ` +
          'records. Not returning partial data.',
      );
    }
    return results;
  }

  /** Stock-item counterpart of fetchLedgersBatched — see its doc comment for the full rationale. */
  private async fetchStockItemsBatched(
    company: string,
    fromDate?: string,
    toDate?: string,
    signal?: AbortSignal,
    job?: ExtractionJob | null,
  ): Promise<TallyStockItem[]> {
    const namesXml = await this.connector.post(this.builder.buildStockItemNamesRequest(company), {
      signal,
    });
    const allEntries = await this.parserWorker.mapStockItems(namesXml);
    const totalCount = allEntries.length;
    const batchable = allEntries
      .filter((s): s is TallyStockItem & { alterId: number } => s.alterId !== null)
      .sort((a, b) => a.alterId - b.alterId);
    if (batchable.length !== totalCount) {
      this.logger.warn(
        `STOCK_ITEMS for "${company}": ${totalCount - batchable.length} record(s) have no AlterID ` +
          'and cannot be batched — the count cross-check below will catch this.',
      );
    }

    // A SEPARATE, more conservative ceiling from fetchLedgersBatched's —
    // period-scoped stock valuation (FIFO/weighted-average costing across
    // potentially many purchase/sale lots per item) is NOT equivalent in
    // cost to summing a ledger's transactions; see
    // TallyConfig.periodBatchSizeStockItems's doc comment for the live
    // incident that disproved sharing the LEDGERS-bisected value here.
    const batchSize =
      fromDate && toDate ? this.tally.periodBatchSizeStockItems : this.tally.masterBatchSize;

    if (totalCount <= batchSize) {
      const xml = this.builder.buildStockItemsRequest(company, fromDate, toDate);
      const raw = await this.connector.post(xml, { signal });
      return this.parserWorker.mapStockItems(raw);
    }

    const batchCount = Math.ceil(batchable.length / batchSize);
    this.logger.log(
      `STOCK_ITEMS for "${company}": ${totalCount} record(s) — batching into ` +
        `${batchCount} request(s) of at most ${batchSize}.`,
    );

    const results: TallyStockItem[] = [];
    for (let i = 0; i < batchable.length; i += batchSize) {
      if (signal?.aborted) throw new Error('Extraction cancelled.');
      const batch = batchable.slice(i, i + batchSize);
      const startedAt = Date.now();
      const alterIdRange = { from: batch[0].alterId, to: batch[batch.length - 1].alterId };
      const xml = this.builder.buildStockItemsRequest(company, fromDate, toDate, alterIdRange);
      const raw = await this.connector.post(xml, { retries: 0, signal });
      const parsed = await this.parserWorker.mapStockItems(raw);
      results.push(...parsed);
      const progressMsg =
        `batch ${i / batchSize + 1}/${batchCount} ` +
        `(AlterID ${alterIdRange.from}-${alterIdRange.to}, ${batch.length} expected): ` +
        `${parsed.length} record(s) in ${Date.now() - startedAt}ms, ${results.length}/${totalCount} total so far`;
      this.logger.log(`  ${progressMsg}`);
      await this.reportProgress(job ?? null, progressMsg, results.length);

      const isLastBatch = i + batchSize >= batchable.length;
      if (!isLastBatch && this.tally.chunkDelayMs > 0) {
        await this.sleep(this.tally.chunkDelayMs, signal);
      }
    }

    if (results.length !== totalCount) {
      throw new Error(
        `Batched STOCK_ITEMS fetch for "${company}" returned ${results.length} record(s), ` +
          `expected ${totalCount} — a batch likely dropped or duplicated ` +
          'records. Not returning partial data.',
      );
    }
    return results;
  }
}
