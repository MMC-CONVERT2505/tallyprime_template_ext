import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ExtractionStatus, ExtractionType, Prisma } from '@prisma/client';
import Redis from 'ioredis';
import { ExtractionConfig, TallyConfig } from '../../config/configuration';
import { PrismaService } from '../../database/prisma.service';
import { acquireLock, releaseLock } from '../../redis/lock.util';
import { REDIS_CLIENT } from '../../redis/redis.module';
import { TallyVoucher } from '../interfaces/tally.interfaces';
import { FULL_SYNC_RUN_LOCK_TTL_MS, fullSyncLockKey } from './full-sync.constants';
import { MasterExtractionService } from './master-extraction.service';
import { TransactionExtractionService } from './transaction-extraction.service';

const REDIS_KEY_PREFIX = 'tally:full';

/**
 * Every function `doFullSync` attempts, IN EXTRACTION ORDER — the canonical
 * list `FullSyncProgress.functions` echoes back on every status poll, so a
 * client (the Full Sync Explorer UI) can render each one as done/in-progress/
 * remaining without hardcoding this project's own fetch order itself, and
 * without that order silently drifting out of sync with doFullSync's real
 * sequence (this constant IS what doFullSync iterates in spirit — kept
 * explicit here so a reviewer changing one is reminded to check the other).
 */
export const FULL_SYNC_FUNCTIONS = [
  'GROUPS',
  'LEDGERS',
  'STOCK_ITEMS',
  'STOCK_GROUPS',
  'STOCK_CATEGORIES',
  'UNITS',
  'CURRENCIES',
  'GODOWNS',
  'COST_CENTRES',
  'COST_CATEGORIES',
  'VOUCHER_TYPES',
  'VOUCHERS',
] as const;

/**
 * Live, mid-run progress — written to the same STATUS blob a RUNNING
 * snapshot carries (see `FullSyncStatusSnapshot`), so a client already
 * polling GET /tally/full-sync/status for the terminal result sees this for
 * free while it's still in flight. `current` briefly lags one write behind
 * `completed` by design (see `fetchAndStore`'s doc comment) — a cheap
 * tradeoff for halving the number of progress writes, not a bug.
 */
export interface FullSyncProgress {
  /** Mirrors FULL_SYNC_FUNCTIONS — included per-snapshot (not just assumed)
   *  so an older/newer client always renders against the list this exact
   *  run is actually using. */
  functions: string[];
  /** Function names that have finished — succeeded OR failed-and-skipped
   *  (see `FullSyncManifest.failedEntities` for which is which; a function
   *  being "completed" here says nothing about whether it succeeded). */
  completed: string[];
  /** The function currently being fetched. */
  current: string;
}

export interface FullSyncManifest {
  company: string;
  extractedAt: string;
  dateRange: { from: string; to: string };
  /** Record count per master type, plus a `VOUCHERS` total. A failed
   *  entity (see `failedEntities`) is counted as 0 here — check
   *  `failedEntities` before trusting a 0 as "genuinely empty." */
  entityCounts: Record<string, number>;
  /** How many real vouchers of each Tally voucher type were found — a
   *  company can have up to the 24 standard types configured (see
   *  TallyVoucherType) but typically only uses a handful of them. */
  voucherTypeBreakdown: Record<string, number>;
  ttlSeconds: number;
  /**
   * Entity types that failed to extract (even after their own service's
   * internal retries/chunking give up), keyed by entity type with the error
   * message as the value — empty object means every function succeeded.
   * One unresponsive Tally function (e.g. VOUCHERS timing out on a huge
   * date range) must not also take down the other 12 master types this same
   * run would otherwise have fetched and cached fine: `doFullSync` catches
   * each function's failure individually, skips it (no Redis key written
   * for it — absent, not a misleading empty array), and moves on to the
   * next one. A non-empty `failedEntities` means the run is genuinely
   * PARTIAL, not a clean SUCCESS — see `FullSyncRunStatus`.
   */
  failedEntities: Record<string, string>;
}

export type FullSyncRunStatus = 'NOT_STARTED' | 'RUNNING' | 'SUCCESS' | 'PARTIAL' | 'FAILED';

export interface FullSyncStatusSnapshot {
  status: FullSyncRunStatus;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  manifest?: FullSyncManifest;
  /** Only present while status is RUNNING — a terminal write
   *  (SUCCESS/PARTIAL/FAILED) always replaces the whole snapshot, so this
   *  naturally disappears once there's a real manifest to show instead. */
  progress?: FullSyncProgress;
}

/** Mutable state `doFullSync` threads through its own fetch helpers
 *  (fetchAndStore/fetchAndStoreOrSkip/fetchAndStoreOrReuse) so each function
 *  can mark itself in-progress before fetching and completed after, without
 *  every one of doFullSync's ~12 call sites needing its own progress-writing
 *  boilerplate. */
interface ProgressTracker {
  startedAt: string;
  completed: string[];
}

/**
 * Orchestrates a full-company extraction — every master type this project's
 * TDL Collection mechanism can reach, plus every voucher across every
 * voucher type for the requested date range — and caches each entity's raw,
 * parsed result in Redis under `tally:full:{company}:*`. Deliberately raw:
 * no Zoho mapping happens here (see FullSyncMappingService for that, a
 * separate concern reading these same keys) — this is the "get everything
 * Tally will give us and hold onto it" step later steps read from.
 *
 * Pure composition, not a TallyExtractionServiceBase subclass: every actual
 * Tally call is delegated to MasterExtractionService/TransactionExtractionService
 * (so it gets that class's existing batching/chunking/job-auditing for free,
 * unchanged), and this class owns nothing but the sequencing + the Redis
 * writes. Extending the base class here would need its own audited-job
 * mechanics duplicated anyway (this is itself one more thing worth auditing
 * as a single FULL_SYNC job), and NestJS constructor-injected tokens
 * (`@Inject(REDIS_CLIENT)`, the job repository) don't reliably carry across
 * an extends boundary once a subclass declares its own constructor — simpler
 * and more obviously correct to compose instead.
 *
 * Sequential, not parallel: Tally serves one request at a time (see every
 * other extraction service's identical reasoning) — firing 12 master
 * requests plus a voucher fetch concurrently would just queue up pressure on
 * Tally's single-threaded HTTP server, not finish any faster.
 *
 * `start()` is fire-and-forget (returns as soon as the run is queued) — a
 * real run against a large company takes minutes (confirmed live: ~8 for
 * 1,409 ledgers/13,312 vouchers), far too long for a blocking HTTP call.
 * Progress/outcome is tracked in a small `STATUS` Redis blob a caller polls
 * via `getStatus`, deliberately NOT gated on Postgres/the optional
 * ExtractionJob audit row (this whole feature is Redis-dependent already;
 * the app's "Database and Redis are optional for boot" degraded mode must
 * not silently break status polling too).
 */
@Injectable()
export class TallyFullSyncService implements OnApplicationBootstrap {
  private readonly logger = new Logger(TallyFullSyncService.name);

  constructor(
    private readonly masters: MasterExtractionService,
    private readonly transactions: TransactionExtractionService,
    private readonly config: ConfigService,
    @Optional() private readonly prisma?: PrismaService,
    @Optional() @Inject(REDIS_CLIENT) private readonly redis?: Redis,
  ) {}

  /**
   * Self-healing sweep run once at boot — mirrors BulkExportService's
   * identical reconciliation and for the identical reason: `start()`'s
   * background run is in-memory/fire-and-forget, so a STATUS blob still
   * `RUNNING` at the moment THIS process starts up can only mean the process
   * that was supposed to finish it is gone (crash, deploy, dev hot-reload).
   * Nothing else will ever revisit it — mark it FAILED with a clear,
   * actionable reason and clear its lock so a fresh `start()` isn't blocked
   * forever by a run that will never finish.
   */
  async onApplicationBootstrap(): Promise<void> {
    if (!this.redis) return;
    try {
      let cursor = '0';
      let recovered = 0;
      do {
        const [next, keys] = await this.redis.scan(
          cursor,
          'MATCH',
          `${REDIS_KEY_PREFIX}:*:STATUS`,
          'COUNT',
          200,
        );
        cursor = next;
        for (const key of keys) {
          const raw = await this.redis.get(key);
          if (!raw) continue;
          const status = JSON.parse(raw) as FullSyncStatusSnapshot;
          if (status.status !== 'RUNNING') continue;

          const company = key.slice(`${REDIS_KEY_PREFIX}:`.length, -':STATUS'.length);
          await this.writeStatus(company, {
            status: 'FAILED',
            startedAt: status.startedAt,
            finishedAt: new Date().toISOString(),
            error: 'Interrupted by a server restart — click Extract All Data to re-run.',
          });
          await this.redis.del(fullSyncLockKey(company)).catch(() => undefined);
          recovered++;
        }
      } while (cursor !== '0');
      if (recovered > 0) {
        this.logger.warn(`Recovered ${recovered} full sync(s) orphaned by a prior restart.`);
      }
    } catch (err) {
      this.logger.error(`Full sync orphan reconciliation failed: ${String(err)}`);
    }
  }

  /**
   * Queues a full sync and returns immediately — see this class's doc
   * comment for why. Rejects synchronously (before any Tally call) if Redis
   * isn't configured or a sync for this company is already running, the same
   * "fail fast" standard `BulkExportService.start` follows.
   *
   * `resume`: when true and a prior manifest exists for this company,
   * re-attempts ONLY the entities that are in its `failedEntities` (or are
   * missing from Redis despite not having failed — a TTL expiry edge case)
   * — every other entity's already-cached data is reused as-is rather than
   * re-fetched from Tally. The date range is always freshly resolved (same
   * as a non-resumed run) rather than reused from the prior manifest — see
   * `doFullSync`'s own doc comment for why an earlier version that reused
   * the prior range was a real bug, not a feature. A no-op (behaves like a
   * normal fresh run) when there's no prior manifest to resume from. See
   * `doFullSync`'s `fetchAndStoreOrReuse` for the reuse mechanism.
   */
  async start(
    company?: string,
    fromDate?: string,
    toDate?: string,
    resume = false,
  ): Promise<{ status: 'RUNNING' }> {
    const resolvedCompany = this.resolveCompany(company);
    if (!this.redis) {
      throw new BadRequestException(
        'Redis is not configured — Full Sync requires Redis to cache results and cannot run without it.',
      );
    }

    const lockToken = await acquireLock(
      this.redis,
      fullSyncLockKey(resolvedCompany),
      FULL_SYNC_RUN_LOCK_TTL_MS,
    );
    if (!lockToken) {
      throw new BadRequestException(
        `A full sync for "${resolvedCompany}" is already running — poll GET ` +
          '/tally/full-sync/status until it finishes before starting another.',
      );
    }

    const startedAt = new Date().toISOString();
    await this.writeStatus(resolvedCompany, { status: 'RUNNING', startedAt });

    void this.runTracked(resolvedCompany, fromDate, toDate, startedAt, lockToken, resume).catch(
      (err) => {
        this.logger.error(
          `FULL_SYNC ${resolvedCompany} crashed outside its own error handling: ${String(err)}`,
        );
      },
    );

    return { status: 'RUNNING' };
  }

  /** Direct blocking run — used by scripts/tests that want to await the
   *  whole thing; `start()` above is what the HTTP endpoint uses. */
  async runFullSync(
    company?: string,
    fromDate?: string,
    toDate?: string,
    resume = false,
  ): Promise<FullSyncManifest> {
    const resolvedCompany = this.resolveCompany(company);
    const startedAt = Date.now();
    const job = await this.createJob(resolvedCompany, {
      fromDate: fromDate ?? null,
      toDate: toDate ?? null,
    });

    try {
      const manifest = await this.doFullSync(
        resolvedCompany,
        fromDate,
        toDate,
        resume,
        new Date(startedAt).toISOString(),
      );
      const totalRecords = Object.values(manifest.entityCounts).reduce((a, b) => a + b, 0);
      const failureSummary = this.describeFailures(manifest);
      await this.finishJob(job, ExtractionStatus.SUCCESS, {
        recordCount: totalRecords,
        durationMs: Date.now() - startedAt,
        error: failureSummary,
      });
      if (failureSummary) {
        this.logger.warn(
          `FULL_SYNC for "${resolvedCompany}" completed PARTIALLY: ${totalRecords} total ` +
            `record(s) in ${Date.now() - startedAt}ms — ${failureSummary}`,
        );
      } else {
        this.logger.log(
          `FULL_SYNC for "${resolvedCompany}" succeeded: ${totalRecords} total record(s) ` +
            `across ${Object.keys(manifest.entityCounts).length} entit(y/ies) in ${Date.now() - startedAt}ms.`,
        );
      }
      return manifest;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.finishJob(job, ExtractionStatus.FAILED, {
        durationMs: Date.now() - startedAt,
        error: message,
      });
      this.logger.warn(`FULL_SYNC for "${resolvedCompany}" failed after ${Date.now() - startedAt}ms: ${message}`);
      throw err;
    }
  }

  /** Reads the STATUS blob `start()`/`runTracked` maintain. */
  async getStatus(company: string): Promise<FullSyncStatusSnapshot> {
    if (!this.redis) return { status: 'NOT_STARTED' };
    const raw = await this.redis.get(this.redisKey(company, 'STATUS'));
    if (!raw) return { status: 'NOT_STARTED' };
    return JSON.parse(raw) as FullSyncStatusSnapshot;
  }

  /** Reads the small manifest a completed run wrote — `null` if none yet
   *  (or it has since expired out of Redis on its own TTL). */
  async getManifest(company: string): Promise<FullSyncManifest | null> {
    return this.getEntitySnapshot<FullSyncManifest>(company, 'MANIFEST');
  }

  /** Raw read for any cached entity key — `null` if absent. Callers decide
   *  what "absent" means for them (see listKnownEntityTypes's doc comment:
   *  an absent voucher-type key can legitimately mean "zero of that type",
   *  while an absent master key means "full sync never ran"). */
  async getEntitySnapshot<T = unknown>(company: string, entityType: string): Promise<T | null> {
    if (!this.redis) return null;
    const raw = await this.redis.get(this.redisKey(company, entityType));
    return raw ? (JSON.parse(raw) as T) : null;
  }

  /**
   * The entity type strings that are actually part of the CURRENT
   * extraction for `company` — derived fresh from its manifest every call,
   * not from "does this Redis key happen to exist" (a key from a prior run
   * with a different voucher-type mix could otherwise still be sitting
   * there, unexpired, and get served as if current — see doFullSync's
   * pre-run cleanup for the write-side half of this fix). Returns `null` if
   * full sync has never completed for this company.
   */
  async listKnownEntityTypes(company: string): Promise<string[] | null> {
    const manifest = await this.getManifest(company);
    if (!manifest) return null;
    // `failedEntities` is absent on a manifest cached before this field
    // existed (this key's TTL can be up to fullSyncTtlSeconds, a week by
    // default) — `?? {}` treats that older shape as "nothing failed" rather
    // than throwing on the missing field.
    const failed = manifest.failedEntities ?? {};
    const masterKeys = Object.keys(manifest.entityCounts).filter(
      (key) => key !== 'VOUCHERS' && !failed[key],
    );
    // A failed VOUCHERS run never wrote VOUCHERS:ALL/VOUCHERS:<type> (see
    // doFullSync's VOUCHERS try/catch) — listing them here would otherwise
    // promise a key getEntitySnapshot can only answer with null.
    const voucherKeys = failed.VOUCHERS
      ? []
      : [
          'VOUCHERS:ALL',
          ...Object.keys(manifest.voucherTypeBreakdown).map((type) => `VOUCHERS:${type}`),
        ];
    return [...masterKeys, 'COMPANY', ...voucherKeys];
  }

  /** Public so FullSyncMappingService/FullSyncExportService can share the
   *  exact same lock `start()` holds for the whole run — mapping/exporting
   *  mid-write would otherwise silently read a half-finished extraction. */
  getLockKey(company: string): string {
    return fullSyncLockKey(company);
  }

  /** Public so the two sibling services above can write their own
   *  `MAPPED:*` snapshots under the same TTL/prefix convention without
   *  duplicating the key format or reaching around this service's Redis
   *  client directly. */
  async writeEntitySnapshot(company: string, entityType: string, value: unknown): Promise<void> {
    await this.writeSnapshot(company, entityType, value);
  }

  /** Public so the controller and sibling full-sync services resolve a
   *  company name (and its "no company, no default configured" error) the
   *  exact same way `start`/`runFullSync` do — one place owns this logic. */
  resolveCompany(company?: string): string {
    const tally = this.config.getOrThrow<TallyConfig>('tally');
    const resolved = (company ?? '').trim() || tally.defaultCompany.trim();
    if (!resolved) {
      throw new BadRequestException(
        'No company specified and TALLY_DEFAULT_COMPANY is not set. ' +
          'Pass ?company=<exact Tally company name> — call GET /tally/companies to discover valid names.',
      );
    }
    return resolved;
  }

  private async runTracked(
    company: string,
    fromDate: string | undefined,
    toDate: string | undefined,
    startedAt: string,
    lockToken: string,
    resume = false,
  ): Promise<void> {
    const startedAtMs = Date.now();
    const job = await this.createJob(company, { fromDate: fromDate ?? null, toDate: toDate ?? null });
    try {
      const manifest = await this.doFullSync(company, fromDate, toDate, resume, startedAt);
      const totalRecords = Object.values(manifest.entityCounts).reduce((a, b) => a + b, 0);
      const failureSummary = this.describeFailures(manifest);
      await this.finishJob(job, ExtractionStatus.SUCCESS, {
        recordCount: totalRecords,
        durationMs: Date.now() - startedAtMs,
        error: failureSummary,
      });
      await this.writeStatus(company, {
        status: failureSummary ? 'PARTIAL' : 'SUCCESS',
        startedAt,
        finishedAt: new Date().toISOString(),
        manifest,
        error: failureSummary,
      });
      if (failureSummary) {
        this.logger.warn(
          `FULL_SYNC for "${company}" completed PARTIALLY: ${totalRecords} total record(s) ` +
            `in ${Date.now() - startedAtMs}ms — ${failureSummary}`,
        );
      } else {
        this.logger.log(
          `FULL_SYNC for "${company}" succeeded: ${totalRecords} total record(s) across ` +
            `${Object.keys(manifest.entityCounts).length} entit(y/ies) in ${Date.now() - startedAtMs}ms.`,
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.finishJob(job, ExtractionStatus.FAILED, {
        durationMs: Date.now() - startedAtMs,
        error: message,
      });
      await this.writeStatus(company, {
        status: 'FAILED',
        startedAt,
        finishedAt: new Date().toISOString(),
        error: message,
      });
      this.logger.warn(`FULL_SYNC for "${company}" failed after ${Date.now() - startedAtMs}ms: ${message}`);
    } finally {
      await releaseLock(this.redis!, fullSyncLockKey(company), lockToken).catch(() => undefined);
    }
  }

  private async doFullSync(
    company: string,
    fromDate: string | undefined,
    toDate: string | undefined,
    resume = false,
    startedAt: string = new Date().toISOString(),
  ): Promise<FullSyncManifest> {
    const tracker: ProgressTracker = { startedAt, completed: [] };

    // A no-op (behaves like a normal fresh run) when there's nothing to
    // resume from — see `start`'s doc comment.
    const priorManifest = resume ? await this.getManifest(company) : null;

    // Read BEFORE the cleanup below deletes it — VOUCHERS:ALL is the one
    // piece of reusable data living under the VOUCHERS:* prefix that gets
    // wiped next, so capturing it first is the only way "resume reuses a
    // successful VOUCHERS result" can work at all (confirmed live: reading
    // this after the delete silently always misses, forcing a needless
    // re-fetch every time). See the VOUCHERS block further down for where
    // this actually gets used.
    const reusableVouchers = priorManifest?.failedEntities?.VOUCHERS
      ? null
      : priorManifest
        ? await this.getEntitySnapshot<TallyVoucher[]>(company, 'VOUCHERS:ALL')
        : null;

    // Clears the previous run's dynamically-named keys BEFORE writing
    // anything new — VOUCHERS:<type> keys only get (re)written for whichever
    // types this run actually finds (see groupAndStoreByVoucherType below),
    // so a type present last time but genuinely gone this time (a ledger/
    // voucher type deleted or renamed in Tally) would otherwise linger under
    // its own still-valid TTL and get served as if current. MAPPED:* is
    // this-run-derived data from a PRIOR mapping pass over the OLD raw
    // data — just as stale, for the same reason. Safe to do even when
    // reusing VOUCHERS this run: `reusableVouchers` above already captured
    // what's needed, and every VOUCHERS:* key this run cares about gets
    // rewritten below regardless of whether its data is that reused value
    // or a fresh fetch — see the VOUCHERS block.
    await this.deleteKeysByPattern(this.redisKey(company, 'VOUCHERS:*'));
    await this.deleteKeysByPattern(this.redisKey(company, 'MAPPED:*'));

    const entityCounts: Record<string, number> = {};
    const failedEntities: Record<string, string> = {};

    // Resolve the real date range from Tally's own company record when not
    // given explicitly — see MasterExtractionService.resolveDateRange's doc
    // comment (shared with TransactionExtractionService/bulk export, not
    // duplicated here anymore).
    //
    // Deliberately does NOT fall back to priorManifest.dateRange when
    // resuming with no explicit dates — an earlier version did, reasoning
    // "a retry should target the exact window the original attempt was
    // for." That reasoning doesn't survive contact with reality: confirmed
    // live 2026-10-31 that it perpetuates a STALE range forever once one
    // exists — a run started before the booksFrom-over-startingFrom fix
    // (see this method's own history) kept being resumed with that old,
    // wider, slower range indefinitely, since every subsequent resume just
    // carried the previous (already-stale) manifest's range forward again,
    // with no way to ever pick up the fix. Re-resolving fresh every time
    // costs nothing extra (resolveDateRange is a cheap, already-cached
    // getCompanies() lookup, not a new Tally round trip) and self-heals
    // the moment resolution logic improves — the ONLY case this changes
    // behavior for is "both runs omitted dates," where "the company's full
    // history" is the correct meaning either way, resume or not. An
    // explicit fromDate/toDate (this call or — unaffected either way —  the
    // original one) is unconditionally honored, exactly as before.
    const companies = await this.masters.getCompanies();
    const companyInfo = companies.find(
      (c) => c.name.trim().toLowerCase() === company.trim().toLowerCase(),
    );
    const { from: resolvedFrom, to: resolvedTo } = await this.masters.resolveDateRange(
      company,
      fromDate,
      toDate,
    );
    await this.writeSnapshot(company, 'COMPANY', companyInfo ?? { name: company });

    // ── Masters — unscoped (no fromDate/toDate) for Ledgers/Stock Items, on
    // purpose: see MasterExtractionService.getStockItems' doc comment for why
    // a period-scoped Stock Item request reliably wedges Tally's engine, and
    // fetchLedgersBatched's for the analogous reserved-ledger risk. Every
    // other master type here is a small, non-batched, non-period-scoped
    // lookup (confirmed live: 0-56 records each on this company). ──
    const groups = await this.fetchAndStoreOrReuse(
      company,
      'GROUPS', () => this.masters.getGroups(company),
      failedEntities,
      priorManifest,
      tracker,
    );
    entityCounts.GROUPS = groups.length;
    await this.pace();

    const ledgers = await this.fetchAndStoreOrReuse(
      company,
      'LEDGERS', () => this.masters.getLedgers(company),
      failedEntities,
      priorManifest,
      tracker,
    );
    entityCounts.LEDGERS = ledgers.length;
    await this.pace();

    const stockItems = await this.fetchAndStoreOrReuse(
      company,
      'STOCK_ITEMS',
      () => this.masters.getStockItems(company),
      failedEntities,
      priorManifest,
      tracker,
    );
    entityCounts.STOCK_ITEMS = stockItems.length;
    await this.pace();

    const stockGroups = await this.fetchAndStoreOrReuse(
      company,
      'STOCK_GROUPS',
      () => this.masters.getStockGroups(company),
      failedEntities,
      priorManifest,
      tracker,
    );
    entityCounts.STOCK_GROUPS = stockGroups.length;
    await this.pace();

    const stockCategories = await this.fetchAndStoreOrReuse(
      company,
      'STOCK_CATEGORIES',
      () => this.masters.getStockCategories(company),
      failedEntities,
      priorManifest,
      tracker,
    );
    entityCounts.STOCK_CATEGORIES = stockCategories.length;
    await this.pace();

    const units = await this.fetchAndStoreOrReuse(
      company,
      'UNITS', () => this.masters.getUnits(company),
      failedEntities,
      priorManifest,
      tracker,
    );
    entityCounts.UNITS = units.length;
    await this.pace();

    const currencies = await this.fetchAndStoreOrReuse(
      company,
      'CURRENCIES',
      () => this.masters.getCurrencies(company),
      failedEntities,
      priorManifest,
      tracker,
    );
    entityCounts.CURRENCIES = currencies.length;
    await this.pace();

    const godowns = await this.fetchAndStoreOrReuse(
      company,
      'GODOWNS', () => this.masters.getGodowns(company),
      failedEntities,
      priorManifest,
      tracker,
    );
    entityCounts.GODOWNS = godowns.length;
    await this.pace();

    const costCentres = await this.fetchAndStoreOrReuse(
      company,
      'COST_CENTRES',
      () => this.masters.getCostCentres(company),
      failedEntities,
      priorManifest,
      tracker,
    );
    entityCounts.COST_CENTRES = costCentres.length;
    await this.pace();

    const costCategories = await this.fetchAndStoreOrReuse(
      company,
      'COST_CATEGORIES',
      () => this.masters.getCostCategories(company),
      failedEntities,
      priorManifest,
      tracker,
    );
    entityCounts.COST_CATEGORIES = costCategories.length;
    await this.pace();

    const voucherTypes = await this.fetchAndStoreOrReuse(
      company,
      'VOUCHER_TYPES',
      () => this.masters.getVoucherTypes(company),
      failedEntities,
      priorManifest,
      tracker,
    );
    entityCounts.VOUCHER_TYPES = voucherTypes.length;
    await this.pace();

    // ── Transactions — every voucher, every type, for the resolved range.
    // getVouchers with no voucherType filter already returns all of them
    // (see TransactionExtractionService's own doc comment); the chunking/
    // whole-range-first optimization/pacing for a wide range is already
    // handled inside it. Guarded the same way as every master fetch above:
    // a VOUCHERS failure (the function most exposed to a wide-range Tally
    // hang — see TransactionExtractionService.fetchVouchersChunked) must
    // not discard the 12 master types already successfully cached above. ──
    let vouchers: TallyVoucher[] = [];
    let voucherTypeBreakdown: { counts: Record<string, number>; lists: Record<string, TallyVoucher[]> } = {
      counts: {},
      lists: {},
    };
    // Resume: VOUCHERS already succeeded last time and its snapshot hasn't
    // expired — reuse it instead of re-fetching (the one function most
    // likely to be what a resume is FOR, given it's also the one most
    // exposed to a wide-range Tally hang). Falls through to a normal fetch
    // if the cache had already expired despite not having failed (a TTL
    // edge case) — `reusableVouchers` was captured up front, before the
    // cleanup above deleted the key it reads.
    await this.writeProgress(company, tracker, 'VOUCHERS');
    if (reusableVouchers !== null) {
      vouchers = reusableVouchers;
      entityCounts.VOUCHERS = vouchers.length;
      voucherTypeBreakdown = this.groupAndStoreByVoucherType(company, vouchers);
      this.logger.log(
        `FULL_SYNC VOUCHERS for "${company}": reusing ${vouchers.length} record(s) already ` +
          'extracted in the run being resumed — skipping re-fetch.',
      );
    } else {
      try {
        vouchers = await this.transactions.getVouchers({ company, from: resolvedFrom, to: resolvedTo });
        entityCounts.VOUCHERS = vouchers.length;
        voucherTypeBreakdown = this.groupAndStoreByVoucherType(company, vouchers);
        await this.pace();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        failedEntities.VOUCHERS = message;
        entityCounts.VOUCHERS = 0;
        this.logger.warn(
          `FULL_SYNC VOUCHERS for "${company}" failed (${message}) — skipping it and keeping ` +
            `the ${Object.keys(entityCounts).length - 1} other function(s) already extracted this run.`,
        );
      }
    }
    tracker.completed.push('VOUCHERS');
    // Written either way (fresh fetch or reused) so VOUCHERS:ALL/VOUCHERS:<type>
    // survive the upfront delete above with a freshly-renewed TTL — skipped
    // entirely when VOUCHERS failed (no data to write, same as before).
    if (!failedEntities.VOUCHERS) {
      await this.writeSnapshot(company, 'VOUCHERS:ALL', vouchers);
      for (const [type, list] of Object.entries(voucherTypeBreakdown.lists)) {
        await this.writeSnapshot(company, `VOUCHERS:${type}`, list);
      }
    }

    const manifest: FullSyncManifest = {
      company,
      extractedAt: new Date().toISOString(),
      dateRange: { from: resolvedFrom, to: resolvedTo },
      entityCounts,
      voucherTypeBreakdown: voucherTypeBreakdown.counts,
      ttlSeconds: this.ttlSeconds,
      failedEntities,
    };
    await this.writeSnapshot(company, 'MANIFEST', manifest);
    return manifest;
  }

  /**
   * Marks `entityType` as the in-progress function BEFORE fetching it — see
   * `FullSyncProgress`'s doc comment for why there's no matching "mark
   * completed" write here too: `tracker.completed` only gets `entityType`
   * pushed onto it (by this method's two callers, AFTER this returns), so
   * the NEXT function's own progress write is what actually reflects this
   * one's completion. Halves the number of Redis writes this run makes for
   * progress tracking, at the cost of a reader seeing `current` lag
   * `completed` by one function for the brief window between "this fetch
   * finished" and "the next one's write lands" — immaterial for a UI poll
   * cadence measured in seconds, not worth doubling writes to close.
   */
  private async fetchAndStore<T>(
    company: string,
    entityType: string,
    fetch: () => Promise<T[]>,
    tracker: ProgressTracker,
  ): Promise<T[]> {
    await this.writeProgress(company, tracker, entityType);
    const startedAt = Date.now();
    const result = await fetch();
    this.logger.log(`FULL_SYNC ${entityType} for "${company}": ${result.length} record(s) in ${Date.now() - startedAt}ms.`);
    await this.writeSnapshot(company, entityType, result);
    return result;
  }

  /**
   * Wraps `fetchAndStore` so one unresponsive Tally function doesn't abort
   * the rest of the full sync — see `FullSyncManifest.failedEntities`'s doc
   * comment for why. On failure: no Redis key is written for `entityType`
   * (the fetch throws before `fetchAndStore` ever reaches its own
   * `writeSnapshot` call, so this falls out naturally — the key stays
   * absent rather than being overwritten with a misleading empty array),
   * the error is recorded into `failedEntities`, and an empty array is
   * returned so the caller's `entityCounts[type] = result.length` line
   * doesn't need its own special case. Either way (success or failure),
   * `entityType` is pushed onto `tracker.completed` here — "completed"
   * means "doFullSync has moved past it," not "it succeeded."
   */
  private async fetchAndStoreOrSkip<T>(
    company: string,
    entityType: string,
    fetch: () => Promise<T[]>,
    failedEntities: Record<string, string>,
    tracker: ProgressTracker,
  ): Promise<T[]> {
    try {
      const result = await this.fetchAndStore(company, entityType, fetch, tracker);
      tracker.completed.push(entityType);
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      failedEntities[entityType] = message;
      this.logger.warn(
        `FULL_SYNC ${entityType} for "${company}" failed (${message}) — skipping it and ` +
          `continuing with the rest of the full sync.`,
      );
      tracker.completed.push(entityType);
      return [];
    }
  }

  /**
   * Resume-aware counterpart to `fetchAndStoreOrSkip` — reuses `entityType`'s
   * already-cached data instead of re-fetching it from Tally when ALL of:
   * (a) `priorManifest` is given (i.e. this is a resume), (b) `entityType`
   * wasn't in its `failedEntities` (it genuinely succeeded last time, not
   * just "wasn't attempted"), and (c) its Redis snapshot hasn't expired out
   * from under it since. Falls through to a normal `fetchAndStoreOrSkip`
   * fetch for anything that fails any of those — including the `undefined`/
   * `null` `priorManifest` case, i.e. an ordinary (non-resume) run behaves
   * identically to before this existed.
   */
  private async fetchAndStoreOrReuse<T>(
    company: string,
    entityType: string,
    fetch: () => Promise<T[]>,
    failedEntities: Record<string, string>,
    priorManifest: FullSyncManifest | null,
    tracker: ProgressTracker,
  ): Promise<T[]> {
    if (priorManifest && !priorManifest.failedEntities?.[entityType]) {
      const cached = await this.getEntitySnapshot<T[]>(company, entityType);
      if (cached !== null) {
        await this.writeProgress(company, tracker, entityType);
        this.logger.log(
          `FULL_SYNC ${entityType} for "${company}": reusing ${cached.length} record(s) ` +
            'already extracted in the run being resumed — skipping re-fetch.',
        );
        // Re-written (not just left alone) so its TTL doesn't lapse mid-resume.
        await this.writeSnapshot(company, entityType, cached);
        tracker.completed.push(entityType);
        return cached;
      }
    }
    return this.fetchAndStoreOrSkip(company, entityType, fetch, failedEntities, tracker);
  }

  /** `undefined` when every function succeeded; otherwise a one-line
   *  summary naming which ones didn't, for logs and the audit-job `error`
   *  column (which has no separate "partial" state of its own). */
  private describeFailures(manifest: FullSyncManifest): string | undefined {
    const failed = Object.keys(manifest.failedEntities);
    if (failed.length === 0) return undefined;
    return `${failed.length} of ${Object.keys(manifest.entityCounts).length} function(s) failed and were skipped: ${failed.join(', ')}.`;
  }

  /** Groups the already-fetched, unfiltered voucher list by its own
   *  voucherType field — no extra Tally calls, just an in-memory split of
   *  data already in hand. */
  private groupAndStoreByVoucherType(
    company: string,
    vouchers: TallyVoucher[],
  ): { counts: Record<string, number>; lists: Record<string, TallyVoucher[]> } {
    const lists: Record<string, TallyVoucher[]> = {};
    for (const v of vouchers) {
      const type = v.voucherType?.trim() || '(unknown)';
      (lists[type] ??= []).push(v);
    }
    const counts = Object.fromEntries(Object.entries(lists).map(([type, list]) => [type, list.length]));
    return { counts, lists };
  }

  private get ttlSeconds(): number {
    return this.config.getOrThrow<ExtractionConfig>('extraction').fullSyncTtlSeconds;
  }

  private redisKey(company: string, entityType: string): string {
    return `${REDIS_KEY_PREFIX}:${company}:${entityType}`;
  }

  private async writeSnapshot(company: string, entityType: string, value: unknown): Promise<void> {
    if (!this.redis) return;
    try {
      await this.redis.set(this.redisKey(company, entityType), JSON.stringify(value), 'EX', this.ttlSeconds);
    } catch (err) {
      this.logger.warn(`Could not cache FULL_SYNC ${entityType} for "${company}": ${String(err)}`);
    }
  }

  private async writeStatus(company: string, status: FullSyncStatusSnapshot): Promise<void> {
    if (!this.redis) return;
    try {
      await this.redis.set(
        this.redisKey(company, 'STATUS'),
        JSON.stringify(status),
        'EX',
        this.ttlSeconds,
      );
    } catch (err) {
      this.logger.warn(`Could not write FULL_SYNC status for "${company}": ${String(err)}`);
    }
  }

  /** Best-effort "function N is in progress" write for a still-RUNNING sync
   *  — see `FullSyncProgress`'s doc comment. Overwrites the whole STATUS
   *  blob with a fresh RUNNING snapshot carrying the progress, same
   *  fire-and-forget, log-and-continue style as every other Redis write in
   *  this class; never the source of truth for anything a terminal
   *  SUCCESS/PARTIAL/FAILED write (which replaces this entirely) can't
   *  already answer on its own. */
  private async writeProgress(
    company: string,
    tracker: ProgressTracker,
    current: string,
  ): Promise<void> {
    await this.writeStatus(company, {
      status: 'RUNNING',
      startedAt: tracker.startedAt,
      progress: {
        functions: [...FULL_SYNC_FUNCTIONS],
        completed: [...tracker.completed],
        current,
      },
    });
  }

  /** Best-effort SCAN+DEL over a glob pattern — used only for this
   *  company's own dynamically-named keyspaces (VOUCHERS: and MAPPED:
   *  prefixes), which are cheap in count (a few dozen at most). Never
   *  throws: a failure here just risks a stale key surviving to its own
   *  TTL, not data loss. */
  private async deleteKeysByPattern(pattern: string): Promise<void> {
    if (!this.redis) return;
    try {
      let cursor = '0';
      do {
        const [next, keys] = await this.redis.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
        cursor = next;
        if (keys.length > 0) await this.redis.del(...keys);
      } while (cursor !== '0');
    } catch (err) {
      this.logger.warn(`Could not clear stale keys matching "${pattern}": ${String(err)}`);
    }
  }

  private async pace(): Promise<void> {
    const delayMs = this.config.getOrThrow<TallyConfig>('tally').chunkDelayMs;
    if (delayMs <= 0) return;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  private async createJob(
    company: string,
    params: Record<string, unknown>,
  ): Promise<{ id: string } | null> {
    if (!this.prisma) return null;
    try {
      return await this.prisma.extractionJob.create({
        data: {
          type: ExtractionType.FULL_SYNC,
          company,
          params: params as Prisma.InputJsonValue,
          status: ExtractionStatus.PENDING,
        },
      });
    } catch (err) {
      this.logger.warn(`Could not persist FULL_SYNC job (continuing): ${String(err)}`);
      return null;
    }
  }

  private async finishJob(
    job: { id: string } | null,
    status: ExtractionStatus,
    patch: { recordCount?: number; durationMs?: number; error?: string },
  ): Promise<void> {
    if (!job || !this.prisma) return;
    try {
      await this.prisma.extractionJob.update({ where: { id: job.id }, data: { status, ...patch } });
    } catch (err) {
      this.logger.warn(`Could not update FULL_SYNC job ${job.id}: ${String(err)}`);
    }
  }
}
