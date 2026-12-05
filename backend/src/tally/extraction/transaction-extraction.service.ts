import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ExtractionJob } from '@prisma/client';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '../../redis/redis.module';
import { chunkDateRange, daysBetween, DateChunk } from '../date-range-chunker';
import { ExtractVouchersDto } from '../dto/extract.dto';
import { TallyVoucher } from '../interfaces/tally.interfaces';
import { TALLY_CONNECTOR, TallyConnector } from '../tally-connector.interface';
import { EnvelopeBuilder } from '../xml/envelope.builder';
import { TallyResponseParser } from '../xml/response.parser';
import { XmlParseWorkerService } from '../xml/xml-parse-worker.service';
import { MasterExtractionService } from './master-extraction.service';
import { ExtractionJobRepository, ExtractionType, TallyExtractionServiceBase } from './tally-extraction.base';

/** `ExtractVouchersDto` with from/to already resolved to concrete dates —
 *  what every private fetch helper below actually works with, so they never
 *  have to re-handle the "maybe still missing" case `getVouchers` already resolved. */
type ResolvedVouchersDto = Omit<ExtractVouchersDto, 'from' | 'to'> & { from: string; to: string };

/**
 * Persisted in Redis while a multi-chunk VOUCHERS fetch (runChunkedLoop) is
 * in flight — see TallyConfig.voucherChunkCheckpointTtlSeconds' doc comment
 * for why this exists. `chunks` is the EXACT plan this checkpoint was
 * computed for; a resume only reuses `completedThrough`/`results` when a
 * freshly-recomputed plan matches it byte-for-byte (see
 * TransactionExtractionService.runChunkedLoop) — any mismatch (a different
 * "to" date, a different measured-count-driven chunk size) means the
 * checkpoint is silently discarded and the fetch starts over, never
 * misapplied to a plan it wasn't computed for.
 */
interface VoucherChunkCheckpoint {
  chunks: DateChunk[];
  completedThrough: number;
  results: TallyVoucher[];
}

/**
 * Transactional (voucher) extraction, kept separate from
 * MasterExtractionService per docs/tally-zoho-function-mapping.md's own
 * Masters/Transactions split — masters must be resolved first (a voucher
 * can't be mapped correctly without knowing its ledger's group), so they're a
 * different concern with a different request shape (always date-ranged,
 * never cached, optionally filtered by voucher type).
 *
 * Today this covers all voucher types (or one filtered type via
 * `voucherType`) for a date range — the actual requirement per
 * docs/tally-zoho-function-mapping.md's Transactions table (#14-24, #30-33).
 * A dedicated per-voucher-type method (fetchSales/fetchPurchases/...) isn't
 * needed on top of this: "fetch only Sales vouchers" is a parameter, not a
 * different code path.
 *
 * Fetched via a `TYPE=Voucher` Collection request (EnvelopeBuilder.
 * buildVouchersRequest), NOT the "Day Book" report export this used to be —
 * confirmed live 2026-08-25: the Day Book report ignores its SVFROMDATE/
 * SVTODATE date scoping outright on a real TallyPrime build, returning the
 * same single stale voucher regardless of the requested range or company.
 * See buildVouchersRequest's own doc comment for the full evidence and why a
 * Collection's explicit `$Date` <FILTER> was verified correct instead.
 *
 * Voucher-type filtering happens entirely client-side (filterByVoucherType
 * below) — confirmed live 2026-08-22 that a request-side VOUCHERTYPENAME
 * filter does NOT narrow the result set at all (four requests for four
 * different types each returned the same unfiltered set), so
 * buildVouchersRequest doesn't send one; nothing here relies on Tally doing
 * this filtering for us.
 */
@Injectable()
export class TransactionExtractionService extends TallyExtractionServiceBase {
  /**
   * Coalesces identical in-flight VOUCHERS requests (same company+range+
   * type) onto one shared fetch instead of letting each caller independently
   * queue its own — confirmed live 2026-10-30 that two overlapping requests
   * for the same window (a retry racing its own original, two tabs, a test
   * script re-hitting the same range) each pay TallyHttpClient's full queue
   * wait AND Tally's per-request overhead separately, compounding exactly
   * the pile-up this project has been chasing. Keyed on the RESOLVED
   * from/to (not the possibly-omitted dto fields), so two callers who both
   * omit dates and land on the same effective range still coalesce.
   *
   * Known tradeoff, accepted rather than engineered around: the shared
   * fetch runs under the FIRST caller's AbortSignal — if that caller
   * disconnects, every coalesced waiter sees the same cancellation, even if
   * their own connection is still open. Scoped this way deliberately: a
   * ref-counted "only abort once every waiter has given up" scheme would
   * add real complexity for a secondary edge case nothing observed live
   * today actually hit — the pile-up that WAS observed is fully solved by
   * plain key-based coalescing.
   */
  private readonly inFlightVouchers = new Map<string, Promise<TallyVoucher[]>>();

  constructor(
    @Inject(MasterExtractionService) private readonly masters: MasterExtractionService,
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

  /**
   * `dto.from`/`dto.to` are optional — when either is omitted, this resolves
   * it against the company's real date range (see
   * MasterExtractionService.resolveDateRange) instead of requiring a manual
   * guess. This closes two real gaps, not a hypothetical one: (1) a
   * narrower-than-reality manually-typed range used to silently return fewer
   * (or zero) vouchers instead of erroring or falling back, the exact class
   * of bug Full Sync's own date handling was fixed for; (2) the agent-tunnel
   * dispatch path (dispatchExtraction) never actually runs this DTO through
   * class-validator, so an omitted from/to previously reached here as
   * `undefined` and crashed deep inside the date-range chunker instead of
   * resolving to something sane.
   */
  async getVouchers(
    dto: ExtractVouchersDto,
    signal?: AbortSignal,
    externalJobId?: string,
  ): Promise<TallyVoucher[]> {
    const resolved = this.resolveCompany(dto.company);
    const { from, to } = await this.masters.resolveDateRange(resolved, dto.from, dto.to);
    this.assertDateRange(from, to);
    const resolvedDto: ResolvedVouchersDto = { ...dto, from, to };

    const key = `${resolved}|${from}|${to}|${dto.voucherType ?? ''}`;
    const existing = this.inFlightVouchers.get(key);
    if (existing) {
      this.logger.log(
        `VOUCHERS ${from}-${to} for "${resolved}": an identical request is already in flight — ` +
          'reusing it instead of issuing a duplicate.',
      );
      return existing;
    }

    const promise = this.runExtraction(
      ExtractionType.VOUCHERS,
      resolved,
      { company: resolved, from, to, voucherType: dto.voucherType ?? null },
      (job) => this.fetchVouchersChunked(resolved, resolvedDto, signal, job),
      externalJobId,
    );
    this.inFlightVouchers.set(key, promise);
    // .catch(() => undefined) here only prevents THIS side-chain's clone of
    // a rejection from counting as unhandled — the original `promise`
    // returned below still rejects normally for its real caller(s).
    promise
      .finally(() => {
        if (this.inFlightVouchers.get(key) === promise) this.inFlightVouchers.delete(key);
      })
      .catch(() => undefined);
    return promise;
  }

  /**
   * A Day Book export's size scales with the number of days requested (unlike
   * a ledger balance-as-of-date — see date-range-chunker.ts), but a fixed
   * day-window says nothing about how much data actually falls inside it —
   * a "narrow" window over a dense period can hold far more than a "wide"
   * one over a sparse period. Superseded on 2026-10-31 exactly that
   * day-window-only design (a blind "try the whole range, catch failure,
   * fall back to fixed-size chunks" gamble) after it was confirmed live to
   * have a 100% failure rate against a real 2.7-year, 15,000+-voucher range
   * (AJP IMPEX) — see TallyConfig.voucherTargetRecordsPerChunk's doc
   * comment for the full incident.
   *
   * The strategy now: MEASURE first, decide second.
   *  1. If the range is already narrow enough that even the old fixed
   *     window would treat it as one request, skip measuring and just fetch
   *     it — no point paying for a probe when there's nothing to decide.
   *  2. Otherwise, probe the ACTUAL record count for the full range (a
   *     cheap, minimal-field request — EnvelopeBuilder.
   *     buildVoucherCountProbeRequest). That count, not a day-window guess,
   *     decides how many chunks are needed (`ceil(count / target)`) and how
   *     wide each one's date window should be — see
   *     fetchVouchersByMeasuredCount.
   *  3. If the probe itself fails (Tally is unreachable/degraded right
   *     now), fall back to safe, fixed-`voucherChunkDays` chunking rather
   *     than ever retrying the old whole-range gamble — an unavailable
   *     measurement must never block extraction, but it also shouldn't be
   *     "recovered from" by taking the one risky shortcut this redesign
   *     exists to remove.
   */
  private async fetchVouchersChunked(
    company: string,
    dto: ResolvedVouchersDto,
    signal?: AbortSignal,
    job?: ExtractionJob | null,
  ): Promise<TallyVoucher[]> {
    const totalDays = daysBetween(dto.from, dto.to);
    if (totalDays <= this.tally.voucherChunkDays) {
      const parsed = await this.fetchVouchersSafely(
        (widen) =>
          widen
            ? this.builder.buildVouchersRequest(company, dto.from, dto.to, dto.voucherType, true)
            : this.builder.buildVouchersRequest(company, dto.from, dto.to, dto.voucherType),
        dto.from,
        dto.to,
        signal,
      );
      return this.filterByVoucherType(parsed, dto.voucherType);
    }

    const totalCount = await this.probeVoucherCount(company, dto, signal);
    if (totalCount !== null) {
      return this.fetchVouchersByMeasuredCount(company, dto, totalDays, totalCount, signal, job);
    }

    this.logger.log(
      `VOUCHERS ${dto.from}-${dto.to}: count probe unavailable — falling back to fixed ` +
        `${this.tally.voucherChunkDays}-day chunks.`,
    );
    const chunks = chunkDateRange(dto.from, dto.to, this.tally.voucherChunkDays);
    return this.runChunkedLoop(company, dto, chunks, signal, job);
  }

  /**
   * Cheap, minimal-field probe for how many Voucher records actually exist
   * in `dto`'s full date range — see EnvelopeBuilder.
   * buildVoucherCountProbeRequest's doc comment for the request shape.
   * Reuses the normal parse pipeline (mapVouchers tolerates the probe's
   * sparse field set, filling everything but Date/VoucherTypeName with
   * null/empty defaults — no new parsing code needed) and the same
   * client-side voucherType filter as every other voucher fetch, so the
   * COUNT this returns matches exactly what the real fetch would find.
   *
   * Returns `null` (never 0) on failure, so a genuinely empty range is
   * never confused with "couldn't measure it."  No retries (`retries: 0`):
   * this is a best-effort optimization, not a required step — if it's
   * slow or unreliable right now, fetchVouchersChunked's caller falls back
   * to fixed-size chunking immediately rather than spending a retry budget
   * on a measurement.
   */
  private async probeVoucherCount(
    company: string,
    dto: ResolvedVouchersDto,
    signal: AbortSignal | undefined,
  ): Promise<number | null> {
    const startedAt = Date.now();
    try {
      const parsed = await this.fetchVouchersSafely(
        (widen) =>
          widen
            ? this.builder.buildVoucherCountProbeRequest(company, dto.from, dto.to, true)
            : this.builder.buildVoucherCountProbeRequest(company, dto.from, dto.to),
        dto.from,
        dto.to,
        signal,
        { retries: 0 },
      );
      const count = this.filterByVoucherType(parsed, dto.voucherType).length;
      this.logger.log(
        `VOUCHERS ${dto.from}-${dto.to}: count probe answered in ${Date.now() - startedAt}ms ` +
          `(${count} record(s) in range).`,
      );
      return count;
    } catch (err) {
      if (signal?.aborted) throw err;
      const message = err instanceof Error ? err.message : String(err);
      this.logger.log(
        `VOUCHERS ${dto.from}-${dto.to}: count probe failed after ${Date.now() - startedAt}ms ` +
          `(${message}).`,
      );
      return null;
    }
  }

  /**
   * Sizes the fetch off a MEASURED record count instead of a day-window
   * guess — see fetchVouchersChunked's doc comment for the full strategy.
   * `neededChunks <= 1` (the range holds at most `voucherTargetRecordsPerChunk`
   * records) fetches it in one request: this is an INFORMED version of the
   * old whole-range gamble, not a reintroduction of it — we already know
   * from the probe that there's little to fetch, so there's nothing to
   * "gamble" on.
   *
   * Otherwise, the date window per chunk is `totalDays / neededChunks`,
   * capped at `voucherChunkDays` (a backstop against uneven distribution —
   * e.g. all the measured records clustered in one month of a multi-year
   * range would otherwise compute an oversized window for that dense
   * slice) and floored at 1 day.
   */
  private async fetchVouchersByMeasuredCount(
    company: string,
    dto: ResolvedVouchersDto,
    totalDays: number,
    totalCount: number,
    signal: AbortSignal | undefined,
    job: ExtractionJob | null | undefined,
  ): Promise<TallyVoucher[]> {
    const target = this.tally.voucherTargetRecordsPerChunk;
    const neededChunks = Math.max(1, Math.ceil(totalCount / target));

    if (neededChunks <= 1) {
      const startedAt = Date.now();
      const parsed = await this.fetchVouchersSafely(
        (widen) =>
          widen
            ? this.builder.buildVouchersRequest(company, dto.from, dto.to, dto.voucherType, true)
            : this.builder.buildVouchersRequest(company, dto.from, dto.to, dto.voucherType),
        dto.from,
        dto.to,
        signal,
      );
      const result = this.filterByVoucherType(this.dedupeVouchers(parsed), dto.voucherType);
      const progressMsg =
        `VOUCHERS ${dto.from}-${dto.to}: measured ${totalCount} record(s) — fetched in one ` +
        `request in ${Date.now() - startedAt}ms, chunking skipped entirely.`;
      this.logger.log(`  ${progressMsg}`);
      await this.reportProgress(job ?? null, progressMsg, result.length);
      return result;
    }

    const chunkDays = Math.max(1, Math.min(this.tally.voucherChunkDays, Math.floor(totalDays / neededChunks)));
    const chunks = chunkDateRange(dto.from, dto.to, chunkDays);
    this.logger.log(
      `VOUCHERS ${dto.from}-${dto.to}: measured ${totalCount} record(s) — splitting into ` +
        `${chunks.length} request(s) of ~${chunkDays} day(s) each (targeting ~${target} record(s)/chunk).`,
    );
    return this.runChunkedLoop(company, dto, chunks, signal, job);
  }

  /**
   * Every chunk gets `TallyConfig.voucherChunkRetries` extra attempts
   * (default 1, so 2 total) — deliberately UNIFORM across every chunk,
   * including chunk 0. An earlier version singled out chunk 0 for up to 7
   * extra attempts specifically to recover from a whole-range request it
   * had just abandoned, still being processed server-side (Tally serves
   * one request at a time; our own 60s CLIENT-side give-up tears down our
   * socket but can't make Tally stop) — confirmed live that chunk 0 could
   * eat a spurious full-timeout failure that had nothing to do with its own
   * (tiny, ≤voucherChunkDays-wide) query. That whole problem is now
   * prevented at the source (fetchVouchersChunked no longer attempts a
   * whole-range request at all before chunking), so chunk 0 is just an
   * ordinary chunk again. A modest retry on EVERY chunk (not just chunk 0)
   * also covers the case of an isolated transient blip on a later chunk,
   * something a zero-retry chunks design never protected against.
   *
   * Checkpointed in Redis after every chunk (see VoucherChunkCheckpoint) —
   * this is the dominant-cost, longest-running path in the whole extraction
   * engine (~8 minutes/24 chunks on this project's own 13,312-voucher test
   * company), and until now a crash/restart partway through it (a deploy, an
   * OOM kill, a manual restart) meant the next attempt re-fetched every
   * chunk from scratch, including ones that had already succeeded. On
   * entry, a prior checkpoint is reused ONLY if its `chunks` plan matches
   * this call's freshly-computed `chunks` exactly (see this method's own
   * JSON.stringify comparison below) — a looser match (e.g. "close enough"
   * date boundaries) risks silently skipping a chunk that was never actually
   * fetched under THIS plan. The checkpoint is deleted on successful
   * completion (so it can never be misread as current by a later, unrelated
   * fetch of the same range) and deliberately left in place on failure/
   * cancellation, so the next attempt — whether a manual retry or Full
   * Sync's own `resume` — picks up from the last completed chunk.
   */
  private async runChunkedLoop(
    company: string,
    dto: ResolvedVouchersDto,
    chunks: DateChunk[],
    signal: AbortSignal | undefined,
    job: ExtractionJob | null | undefined,
  ): Promise<TallyVoucher[]> {
    const checkpointKey = this.voucherCheckpointKey(company, dto);
    const checkpoint = await this.readCache<VoucherChunkCheckpoint>(checkpointKey);
    const resumable =
      checkpoint && JSON.stringify(checkpoint.chunks) === JSON.stringify(chunks) ? checkpoint : null;
    const results: TallyVoucher[] = resumable ? [...resumable.results] : [];
    const startIndex = resumable ? resumable.completedThrough : 0;
    if (checkpoint && !resumable) {
      this.logger.debug(
        `VOUCHERS ${dto.from}-${dto.to}: a checkpoint exists but its chunk plan no longer ` +
          'matches this fetch — discarding it and starting fresh.',
      );
    }
    if (startIndex > 0) {
      this.logger.log(
        `VOUCHERS ${dto.from}-${dto.to}: resuming from a checkpoint — ${startIndex}/${chunks.length} ` +
          `chunk(s) already fetched (${results.length} record(s) so far), skipping them.`,
      );
    }

    for (const [index, chunk] of chunks.entries()) {
      if (index < startIndex) continue;
      if (signal?.aborted) throw new Error('Extraction cancelled.');
      const startedAt = Date.now();
      const parsed = await this.fetchVouchersSafely(
        (widen) =>
          widen
            ? this.builder.buildVouchersRequest(company, chunk.from, chunk.to, dto.voucherType, true)
            : this.builder.buildVouchersRequest(company, chunk.from, chunk.to, dto.voucherType),
        chunk.from,
        chunk.to,
        signal,
        { retries: this.tally.voucherChunkRetries },
      );
      results.push(...parsed);
      const progressMsg =
        `chunk ${index + 1}/${chunks.length} (${chunk.from}-${chunk.to}): ` +
        `${parsed.length} record(s) in ${Date.now() - startedAt}ms, ` +
        `${results.length} total so far`;
      this.logger.log(`  ${progressMsg}`);
      // Cumulative across every chunk fetched so far, not just this one —
      // pre-dedup/pre-filter (those only run once, on the full set, after
      // the loop ends), so it can only ever overstate the final count
      // slightly (a leaked duplicate — see dedupeVouchers — counted more
      // than once mid-flight), never understate it.
      await this.reportProgress(job ?? null, progressMsg, results.length);
      await this.writeCache(
        checkpointKey,
        { chunks, completedThrough: index + 1, results } satisfies VoucherChunkCheckpoint,
        this.tally.voucherChunkCheckpointTtlSeconds,
      );

      // Pace requests rather than firing the next chunk the instant this one
      // lands — Tally serves one request at a time on hardware that's often
      // resource-constrained; back-to-back chunks just queue up pressure
      // instead of finishing any faster. No pause after the last chunk.
      const isLastChunk = index === chunks.length - 1;
      if (!isLastChunk && this.tally.chunkDelayMs > 0) {
        await this.sleep(this.tally.chunkDelayMs, signal);
      }
    }
    await this.deleteCache(checkpointKey);
    return this.filterByVoucherType(
      this.clipToDateRange(this.dedupeVouchers(results), dto.from, dto.to),
      dto.voucherType,
    );
  }

  /** Redis key identifying one (company, from, to, voucherType) VOUCHERS
   *  fetch's checkpoint — see VoucherChunkCheckpoint's doc comment. Shares
   *  no prefix with TallyFullSyncService's own `tally:full:*` keys (a
   *  DIFFERENT concern: that's the final, successful snapshot; this is
   *  transient, in-progress-fetch state that's always deleted on success). */
  private voucherCheckpointKey(company: string, dto: ResolvedVouchersDto): string {
    return `tally:ckpt:vouchers:${company}:${dto.from}:${dto.to}:${dto.voucherType ?? 'ALL'}`;
  }

  /**
   * The real voucher-type filter — see this class's doc comment for why the
   * request-side VOUCHERTYPENAME static variable can't be trusted alone.
   * Case/whitespace-insensitive: Tally's own voucher-type names in the
   * parsed XML have shown no casing variance in practice, but this is a
   * cheap safety margin against a company-customized type name differing
   * only by case. A no-op when no type filter was requested.
   */
  private filterByVoucherType(vouchers: TallyVoucher[], voucherType?: string): TallyVoucher[] {
    if (!voucherType) return vouchers;
    const target = voucherType.trim().toLowerCase();
    return vouchers.filter((v) => v.voucherType?.trim().toLowerCase() === target);
  }

  /**
   * The real date-range filter — see EnvelopeBuilder.dateRangeFormula's doc
   * comment for why the request-side `$Date >=/<=` FILTER can no longer be
   * fully trusted on its own: a `from` that isn't the 1st of its month can
   * come back OVER-inclusive (extra vouchers from the preceding month
   * leak in), independent of the empty-result failure fetchVouchersSafely
   * guards against below. Plain string comparison is safe and exact here:
   * `TallyVoucher.date` and `from`/`to` are both zero-padded YYYYMMDD, which
   * sorts identically to a real date in lexical order. A voucher with no
   * date at all (`null`) is dropped rather than guessed into range — same
   * "don't fabricate a match" standard as `filterByVoucherType` above.
   */
  private clipToDateRange(vouchers: TallyVoucher[], from: string, to: string): TallyVoucher[] {
    return vouchers.filter((v) => v.date !== null && v.date >= from && v.date <= to);
  }

  /**
   * Every voucher fetch in this class goes through here instead of calling
   * `this.connector.post`/`buildVouchersRequest` directly — see
   * EnvelopeBuilder.dateRangeFormula's doc comment for the live-verified bug
   * this exists to route around: a real TallyPrime build (AJP IMPEX PRIVATE
   * LIMITED (From 25 )) silently returns ZERO vouchers for a `$Date <=`
   * upper bound that isn't the last calendar day of its month, even when
   * real matching data exists (reproduced across a dozen+ real combinations,
   * fully deterministic, not flaky).
   *
   * Strategy: try the caller's EXACT requested [from, to] first (cheap,
   * unchanged request shape — correct and fast for the dominant case: a
   * range that's already month-aligned, or simply isn't affected by this
   * bug). Only if that comes back with literally ZERO vouchers does this
   * retry ONCE more with the request widened out to the full enclosing
   * calendar month(s) (`buildRequest(true)` — see EnvelopeBuilder.
   * snapToMonthBounds), which can only return a SUPERSET of the truth, then
   * clips the result back down to the exact requested window before
   * returning.
   *
   * This is deliberately NOT unconditional — an earlier version of this fix
   * always widened every request, and was reverted the same day after live
   * testing showed a single-day ad-hoc Direct Tally query ballooning into
   * fetching an entire month of EVERY voucher type (86.5MB, 48s on the
   * wire, 5+ minutes to parse) to answer what should be a sub-second
   * lookup. Retrying only on a genuinely empty first result keeps that cost
   * reserved for the rare case that actually needs it — paid at most once
   * per call, and never at all for a request that already found data.
   *
   * `buildRequest` takes the XML-builder call to make (so this one retry
   * loop works for buildVouchersRequest and the leaner
   * buildVoucherCountProbeRequest alike) — called with `widen: undefined` on
   * the first attempt (so the caller can omit `EnvelopeBuilder.build*
   * Request`'s trailing `widenDateRangeToFullMonths` argument entirely,
   * producing the EXACT same call as before this fix existed) and `widen:
   * true` only on the retry.
   */
  private async fetchVouchersSafely(
    buildRequest: (widen?: true) => string,
    from: string,
    to: string,
    signal: AbortSignal | undefined,
    options: { retries?: number } = {},
  ): Promise<TallyVoucher[]> {
    const postOptions = { signal, ...(options.retries !== undefined ? { retries: options.retries } : {}) };

    const raw = await this.connector.post(buildRequest(), postOptions);
    const first = this.clipToDateRange(await this.parserWorker.mapVouchers(raw), from, to);
    if (first.length > 0) return first;

    this.logger.log(
      `VOUCHERS ${from}-${to}: empty result — retrying widened to the full enclosing calendar ` +
        "month(s) in case this hit Tally's own partial-month $Date FILTER bug " +
        '(see EnvelopeBuilder.dateRangeFormula\'s doc comment).',
    );
    const widenedRaw = await this.connector.post(buildRequest(true), postOptions);
    return this.clipToDateRange(await this.parserWorker.mapVouchers(widenedRaw), from, to);
  }

  /**
   * Observed against a live TallyPrime instance: chunked Day Book requests
   * can leak the same voucher into every chunk's response, even chunks whose
   * SVFROMDATE/SVTODATE window doesn't contain that voucher's date — Tally's
   * report engine doesn't appear to fully reset internal state between
   * back-to-back "Export Data" requests for the same report/company a few
   * seconds apart. Deduping by AlterID (Tally's own per-record change
   * counter — unique per record, unlike voucher number which can repeat
   * across voucher types) removes exactly those leaked repeats. Falls back
   * to a composite key only for the rare record with no AlterID at all.
   */
  private dedupeVouchers(vouchers: TallyVoucher[]): TallyVoucher[] {
    const seen = new Set<string>();
    const deduped: TallyVoucher[] = [];
    for (const v of vouchers) {
      const key =
        v.alterId !== null
          ? `id:${v.alterId}`
          : `composite:${v.date}|${v.voucherType}|${v.voucherNumber}|${v.partyLedgerName}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(v);
    }
    return deduped;
  }
}
