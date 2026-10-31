import { BadRequestException } from '@nestjs/common';
import { ExtractionStatus, ExtractionType } from '@prisma/client';
import { TallyFullSyncService } from './full-sync.service';
import { MasterExtractionService } from './master-extraction.service';
import { TransactionExtractionService } from './transaction-extraction.service';

describe('TallyFullSyncService', () => {
  function makeMasters(overrides: Partial<Record<string, jest.Mock>> = {}) {
    const getCompanies =
      overrides.getCompanies ??
      jest.fn().mockResolvedValue([{ name: 'ABC Ltd', startingFrom: '20240401' }]);
    // Mirrors the real MasterExtractionService.resolveDateRange — doFullSync
    // now delegates to it instead of resolving dates inline, so this must
    // behave the same way (explicit range wins outright; otherwise falls
    // back to the cached company's startingFrom / today, resolved against
    // whichever getCompanies mock is in effect, including overrides).
    const resolveDateRange =
      overrides.resolveDateRange ??
      jest.fn(async (company: string, fromDate?: string, toDate?: string) => {
        if (fromDate && toDate) return { from: fromDate, to: toDate };
        const companies = (await getCompanies()) as Array<{
          name: string;
          startingFrom?: string | null;
        }>;
        const companyInfo = companies.find(
          (c) => c.name.trim().toLowerCase() === company.trim().toLowerCase(),
        );
        return {
          from: fromDate ?? companyInfo?.startingFrom ?? '20000101',
          to: toDate ?? new Date().toISOString().slice(0, 10).replace(/-/g, ''),
        };
      });

    return {
      getCompanies,
      resolveDateRange,
      getGroups: jest.fn().mockResolvedValue([{ name: 'G1' }]),
      getLedgers: jest.fn().mockResolvedValue([{ name: 'L1' }]),
      getStockItems: jest.fn().mockResolvedValue([{ name: 'SI1' }]),
      getStockGroups: jest.fn().mockResolvedValue([{ name: 'SG1' }]),
      getStockCategories: jest.fn().mockResolvedValue([{ name: 'SC1' }]),
      getUnits: jest.fn().mockResolvedValue([{ name: 'U1' }]),
      getCurrencies: jest.fn().mockResolvedValue([{ name: 'C1' }]),
      getGodowns: jest.fn().mockResolvedValue([{ name: 'GD1' }]),
      getCostCentres: jest.fn().mockResolvedValue([{ name: 'CC1' }]),
      getCostCategories: jest.fn().mockResolvedValue([{ name: 'CCat1' }]),
      getVoucherTypes: jest.fn().mockResolvedValue([{ name: 'Sales' }]),
      ...overrides,
    } as unknown as MasterExtractionService;
  }

  function makeTransactions(vouchers: unknown[] = []) {
    return {
      getVouchers: jest.fn().mockResolvedValue(vouchers),
    } as unknown as TransactionExtractionService;
  }

  function makeConfig(
    overrides: { defaultCompany?: string; chunkDelayMs?: number; fullSyncTtlSeconds?: number } = {},
  ) {
    return {
      getOrThrow: jest.fn((key: string) => {
        if (key === 'tally') {
          return {
            defaultCompany: overrides.defaultCompany ?? '',
            chunkDelayMs: overrides.chunkDelayMs ?? 0,
          };
        }
        if (key === 'extraction') {
          return { fullSyncTtlSeconds: overrides.fullSyncTtlSeconds ?? 604_800 };
        }
        throw new Error(`unexpected config key "${key}"`);
      }),
    } as any;
  }

  function makeRedis() {
    return {
      set: jest.fn().mockResolvedValue('OK'),
      get: jest.fn().mockResolvedValue(null),
      scan: jest.fn().mockResolvedValue(['0', []]),
      del: jest.fn().mockResolvedValue(0),
      eval: jest.fn().mockResolvedValue(1),
    } as any;
  }

  /** A real-enough in-memory Redis fake — needed for the lock/status tests
   *  below, which exercise actual SET-NX/EVAL-compare-delete semantics
   *  (acquireLock/releaseLock in lock.util.ts), not just "was .set called". */
  function makeFakeRedis() {
    const store = new Map<string, string>();
    const globToRegExp = (pattern: string): RegExp =>
      new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);

    return {
      store,
      set: jest.fn(async (key: string, value: string, ...args: unknown[]) => {
        if (args.includes('NX') && store.has(key)) return null;
        store.set(key, value);
        return 'OK';
      }),
      get: jest.fn(async (key: string) => store.get(key) ?? null),
      del: jest.fn(async (...keys: string[]) => {
        let count = 0;
        for (const key of keys) if (store.delete(key)) count++;
        return count;
      }),
      eval: jest.fn(async (_script: string, _numKeys: number, key: string, token: string) => {
        if (store.get(key) === token) {
          store.delete(key);
          return 1;
        }
        return 0;
      }),
      scan: jest.fn(async (_cursor: string, _match: string, pattern: string) => {
        const regex = globToRegExp(pattern);
        return ['0', [...store.keys()].filter((k) => regex.test(k))];
      }),
    } as any;
  }

  /** Lets a fire-and-forget background chain (start()'s `void this.runTracked(...)`)
   *  actually finish before assertions run — everything in that chain is
   *  mocked to resolve immediately (no real timers, chunkDelayMs=0), so a
   *  couple of macrotask flushes are enough. */
  async function flushAsync(times = 5): Promise<void> {
    for (let i = 0; i < times; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  function makePrisma() {
    return {
      extractionJob: {
        create: jest.fn(async (args: any) => ({ id: 'job-1', ...args.data })),
        update: jest.fn().mockResolvedValue({}),
      },
    } as any;
  }

  it('throws BadRequestException when no company is given and no default is configured', async () => {
    const service = new TallyFullSyncService(makeMasters(), makeTransactions(), makeConfig());

    await expect(service.runFullSync()).rejects.toThrow(BadRequestException);
  });

  it('falls back to the configured default company when none is passed', async () => {
    const masters = makeMasters();
    const service = new TallyFullSyncService(
      masters,
      makeTransactions(),
      makeConfig({ defaultCompany: 'Default Co' }),
    );

    const manifest = await service.runFullSync();

    expect(manifest.company).toBe('Default Co');
    expect(masters.getGroups).toHaveBeenCalledWith('Default Co');
  });

  it('fetches every master type plus every voucher, and caches each raw result in Redis under tally:full:{company}:*', async () => {
    const masters = makeMasters();
    const vouchers = [
      { voucherType: 'Sales', voucherNumber: 'S-1' },
      { voucherType: 'Sales', voucherNumber: 'S-2' },
      { voucherType: 'Purchase', voucherNumber: 'P-1' },
    ];
    const transactions = makeTransactions(vouchers);
    const redis = makeRedis();
    const service = new TallyFullSyncService(
      masters,
      transactions,
      makeConfig({ fullSyncTtlSeconds: 999 }),
      undefined,
      redis,
    );

    const manifest = await service.runFullSync('ABC Ltd');

    expect(manifest.entityCounts).toEqual({
      GROUPS: 1,
      LEDGERS: 1,
      STOCK_ITEMS: 1,
      STOCK_GROUPS: 1,
      STOCK_CATEGORIES: 1,
      UNITS: 1,
      CURRENCIES: 1,
      GODOWNS: 1,
      COST_CENTRES: 1,
      COST_CATEGORIES: 1,
      VOUCHER_TYPES: 1,
      VOUCHERS: 3,
    });
    expect(manifest.voucherTypeBreakdown).toEqual({ Sales: 2, Purchase: 1 });
    expect(manifest.dateRange).toEqual({ from: '20240401', to: expect.any(String) });

    expect(redis.set).toHaveBeenCalledWith(
      'tally:full:ABC Ltd:GROUPS',
      JSON.stringify([{ name: 'G1' }]),
      'EX',
      999,
    );
    expect(redis.set).toHaveBeenCalledWith(
      'tally:full:ABC Ltd:VOUCHERS:ALL',
      JSON.stringify(vouchers),
      'EX',
      999,
    );
    expect(redis.set).toHaveBeenCalledWith(
      'tally:full:ABC Ltd:VOUCHERS:Sales',
      JSON.stringify([vouchers[0], vouchers[1]]),
      'EX',
      999,
    );
    expect(redis.set).toHaveBeenCalledWith(
      'tally:full:ABC Ltd:VOUCHERS:Purchase',
      JSON.stringify([vouchers[2]]),
      'EX',
      999,
    );
    expect(redis.set).toHaveBeenCalledWith(
      'tally:full:ABC Ltd:MANIFEST',
      JSON.stringify(manifest),
      'EX',
      999,
    );
  });

  it('respects an explicit fromDate/toDate over the company record default', async () => {
    const service = new TallyFullSyncService(makeMasters(), makeTransactions(), makeConfig());

    const manifest = await service.runFullSync('ABC Ltd', '20250101', '20250630');

    expect(manifest.dateRange).toEqual({ from: '20250101', to: '20250630' });
  });

  it('does not throw when Redis is unavailable — caching is best-effort', async () => {
    const service = new TallyFullSyncService(makeMasters(), makeTransactions(), makeConfig());

    await expect(service.runFullSync('ABC Ltd')).resolves.toBeDefined();
  });

  it('creates and finalizes an audited FULL_SYNC job as SUCCESS when Prisma is wired up', async () => {
    const prisma = makePrisma();
    const service = new TallyFullSyncService(makeMasters(), makeTransactions(), makeConfig(), prisma);

    await service.runFullSync('ABC Ltd');

    expect(prisma.extractionJob.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ type: ExtractionType.FULL_SYNC, company: 'ABC Ltd' }),
      }),
    );
    expect(prisma.extractionJob.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'job-1' },
        data: expect.objectContaining({ status: ExtractionStatus.SUCCESS }),
      }),
    );
  });

  it('skips a master fetch that fails and continues with every other function, instead of aborting the whole run', async () => {
    const prisma = makePrisma();
    const masters = makeMasters({
      getLedgers: jest.fn().mockRejectedValue(new Error('Tally timed out')),
    });
    const service = new TallyFullSyncService(masters, makeTransactions(), makeConfig(), prisma);

    const manifest = await service.runFullSync('ABC Ltd');

    // The failed function is recorded, not thrown — every other master type
    // still ran and was fetched normally.
    expect(manifest.failedEntities).toEqual({ LEDGERS: 'Tally timed out' });
    expect(manifest.entityCounts.LEDGERS).toBe(0);
    expect(manifest.entityCounts.GROUPS).toBe(1);
    expect(manifest.entityCounts.STOCK_ITEMS).toBe(1);
    expect(manifest.entityCounts.VOUCHER_TYPES).toBe(1);

    // The audit job still completes as SUCCESS (no PARTIAL value exists in
    // the Prisma enum) but carries a clear error summary of what was skipped.
    expect(prisma.extractionJob.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: ExtractionStatus.SUCCESS,
          error: expect.stringContaining('LEDGERS'),
        }),
      }),
    );
  });

  it('skips a VOUCHERS failure the same way, without discarding already-cached master results', async () => {
    const redis = makeRedis();
    const transactions = {
      getVouchers: jest.fn().mockRejectedValue(new Error('Tally did not respond within 60000ms.')),
    } as unknown as TransactionExtractionService;
    const service = new TallyFullSyncService(makeMasters(), transactions, makeConfig(), undefined, redis);

    const manifest = await service.runFullSync('ABC Ltd');

    expect(manifest.failedEntities).toEqual({ VOUCHERS: 'Tally did not respond within 60000ms.' });
    expect(manifest.entityCounts.VOUCHERS).toBe(0);
    expect(manifest.entityCounts.LEDGERS).toBe(1);
    // No misleading empty-array key written for the function that failed.
    expect(redis.set).not.toHaveBeenCalledWith(
      'tally:full:ABC Ltd:VOUCHERS:ALL',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  describe('resume (2026-10-31 Resume Extraction)', () => {
    it('retries only the entity that failed, reusing every already-succeeded one without calling Tally again', async () => {
      const redis = makeFakeRedis();
      const getGroups = jest
        .fn()
        .mockRejectedValueOnce(new Error('Tally timed out'))
        .mockResolvedValueOnce([{ name: 'G1' }]);
      const masters = makeMasters({ getGroups });
      const service = new TallyFullSyncService(masters, makeTransactions(), makeConfig(), undefined, redis);

      const first = await service.runFullSync('ABC Ltd');
      expect(first.failedEntities).toEqual({ GROUPS: 'Tally timed out' });
      expect(masters.getLedgers).toHaveBeenCalledTimes(1);

      const resumed = await service.runFullSync('ABC Ltd', undefined, undefined, true);

      // GROUPS retried (now succeeds) — everything else reused, not re-called.
      expect(getGroups).toHaveBeenCalledTimes(2);
      expect(masters.getLedgers).toHaveBeenCalledTimes(1);
      expect(masters.getStockItems).toHaveBeenCalledTimes(1);
      expect(masters.getVoucherTypes).toHaveBeenCalledTimes(1);
      expect(resumed.failedEntities).toEqual({});
      expect(resumed.entityCounts.GROUPS).toBe(1); // 0 on the first run, retried successfully here
      expect(resumed.entityCounts.LEDGERS).toBe(first.entityCounts.LEDGERS); // reused, unchanged
    });

    it('reuses a successful VOUCHERS result without calling getVouchers again, while retrying a failed master', async () => {
      const redis = makeFakeRedis();
      const getUnits = jest
        .fn()
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce([{ name: 'U1' }]);
      const masters = makeMasters({ getUnits });
      const vouchers = [{ voucherType: 'Sales', voucherNumber: 'S-1' }];
      const transactions = makeTransactions(vouchers);
      const service = new TallyFullSyncService(masters, transactions, makeConfig(), undefined, redis);

      const first = await service.runFullSync('ABC Ltd');
      expect(first.failedEntities).toEqual({ UNITS: 'boom' });
      expect(first.entityCounts.VOUCHERS).toBe(1);

      const resumed = await service.runFullSync('ABC Ltd', undefined, undefined, true);

      expect(transactions.getVouchers).toHaveBeenCalledTimes(1); // not called again
      expect(getUnits).toHaveBeenCalledTimes(2);
      expect(resumed.failedEntities).toEqual({});
      expect(resumed.entityCounts.VOUCHERS).toBe(1);
      expect(resumed.voucherTypeBreakdown).toEqual({ Sales: 1 });
    });

    it('honors an explicit fromDate/toDate on the resume call itself, same as a normal run', async () => {
      const redis = makeFakeRedis();
      const getGroups = jest
        .fn()
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce([{ name: 'G1' }]);
      const masters = makeMasters({ getGroups });
      const service = new TallyFullSyncService(masters, makeTransactions(), makeConfig(), undefined, redis);

      await service.runFullSync('ABC Ltd', '20250101', '20250630');
      const resumed = await service.runFullSync('ABC Ltd', '20260101', '20260630', true);

      expect(resumed.dateRange).toEqual({ from: '20260101', to: '20260630' });
    });

    it('re-resolves the date range fresh on resume rather than reusing a stale prior manifest range', async () => {
      // Regression coverage for a live incident (2026-10-31): resuming used
      // to fall back to priorManifest.dateRange whenever both runs omitted
      // explicit dates — meaning a run started with an outdated/slow range
      // (e.g. before a date-resolution fix landed) stayed stuck on that
      // same stale range through every future resume, with no way to ever
      // pick up a better one. Resolving fresh every time (what this test
      // proves) self-heals instead.
      const redis = makeFakeRedis();
      const getGroups = jest
        .fn()
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce([{ name: 'G1' }]);
      const masters = makeMasters({
        getGroups,
        resolveDateRange: jest
          .fn()
          .mockResolvedValueOnce({ from: '20240401', to: '20261028' }) // the "stale" original resolution
          .mockResolvedValueOnce({ from: '20241201', to: '20261029' }), // what a fixed/later resolution gives
      });
      const service = new TallyFullSyncService(masters, makeTransactions(), makeConfig(), undefined, redis);

      const first = await service.runFullSync('ABC Ltd');
      expect(first.dateRange).toEqual({ from: '20240401', to: '20261028' });

      const resumed = await service.runFullSync('ABC Ltd', undefined, undefined, true);

      expect(resumed.dateRange).toEqual({ from: '20241201', to: '20261029' });
    });

    it('behaves like a normal fresh run when resume=true but no prior manifest exists', async () => {
      const redis = makeFakeRedis();
      const masters = makeMasters();
      const service = new TallyFullSyncService(masters, makeTransactions(), makeConfig(), undefined, redis);

      const manifest = await service.runFullSync('Never Synced Ltd', undefined, undefined, true);

      expect(manifest.failedEntities).toEqual({});
      expect(masters.getGroups).toHaveBeenCalledTimes(1);
    });
  });

  describe('start / status / lock (2026-09-19 Full Sync Explorer)', () => {
    it('throws when Redis is not configured — this feature cannot run without it', async () => {
      const service = new TallyFullSyncService(makeMasters(), makeTransactions(), makeConfig());
      await expect(service.start('ABC Ltd')).rejects.toThrow(BadRequestException);
    });

    it('returns RUNNING immediately, then the background run reaches SUCCESS with a manifest', async () => {
      const redis = makeFakeRedis();
      const service = new TallyFullSyncService(
        makeMasters(),
        makeTransactions([{ voucherType: 'Sales', voucherNumber: 'S-1' }]),
        makeConfig(),
        undefined,
        redis,
      );

      const result = await service.start('ABC Ltd');
      expect(result).toEqual({ status: 'RUNNING' });
      expect((await service.getStatus('ABC Ltd')).status).toBe('RUNNING');

      await flushAsync();

      const status = await service.getStatus('ABC Ltd');
      expect(status.status).toBe('SUCCESS');
      expect(status.manifest?.entityCounts.LEDGERS).toBe(1);
      expect(status.manifest?.voucherTypeBreakdown).toEqual({ Sales: 1 });
    });

    it('rejects a second start() for the same company while one is already RUNNING', async () => {
      const redis = makeFakeRedis();
      // Never resolves — simulates a run still genuinely in progress.
      const masters = makeMasters({ getGroups: jest.fn(() => new Promise(() => {})) });
      const service = new TallyFullSyncService(
        masters,
        makeTransactions(),
        makeConfig(),
        undefined,
        redis,
      );

      await service.start('ABC Ltd');
      await expect(service.start('ABC Ltd')).rejects.toThrow(/already running/);
    });

    it('releases the lock on failure too, so a fresh start() succeeds after a FAILED run', async () => {
      const redis = makeFakeRedis();
      // A master fetch (e.g. getGroups) failing is now tolerated — skipped,
      // not fatal (see the top-level 'skips a master fetch that fails...'
      // test) — so this exercises a genuinely unrecoverable failure instead:
      // getCompanies/resolveDateRange run unconditionally BEFORE any
      // per-function try/catch, since nothing downstream can proceed without
      // a resolved date range.
      const masters = makeMasters({
        getCompanies: jest.fn().mockRejectedValue(new Error('boom')),
      });
      const service = new TallyFullSyncService(
        masters,
        makeTransactions(),
        makeConfig(),
        undefined,
        redis,
      );

      await service.start('ABC Ltd');
      await flushAsync();
      expect((await service.getStatus('ABC Ltd')).status).toBe('FAILED');

      // Lock was released — a second start() is accepted, not rejected.
      await expect(service.start('ABC Ltd')).resolves.toEqual({ status: 'RUNNING' });
    });

    it('getStatus reports NOT_STARTED when nothing has ever run for this company', async () => {
      const service = new TallyFullSyncService(
        makeMasters(),
        makeTransactions(),
        makeConfig(),
        undefined,
        makeFakeRedis(),
      );
      expect(await service.getStatus('Never Ran Ltd')).toEqual({ status: 'NOT_STARTED' });
    });
  });

  describe('live per-function progress (2026-10-31 Full Sync Explorer)', () => {
    it('reports which function is in progress and which have completed while still RUNNING, then clears it on SUCCESS', async () => {
      const redis = makeFakeRedis();
      let resolveStockItems!: (value: unknown[]) => void;
      const stockItemsPromise = new Promise<unknown[]>((resolve) => {
        resolveStockItems = resolve;
      });
      const masters = makeMasters({
        getStockItems: jest.fn().mockReturnValue(stockItemsPromise),
      });
      const service = new TallyFullSyncService(
        masters,
        makeTransactions(),
        makeConfig(),
        undefined,
        redis,
      );

      await service.start('ABC Ltd');
      // GROUPS and LEDGERS (both instant mocks) finish; STOCK_ITEMS is stuck.
      await flushAsync(10);

      const midRun = await service.getStatus('ABC Ltd');
      expect(midRun.status).toBe('RUNNING');
      expect(midRun.progress?.current).toBe('STOCK_ITEMS');
      expect(midRun.progress?.completed).toEqual(['GROUPS', 'LEDGERS']);
      expect(midRun.progress?.functions).toEqual([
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
      ]);

      resolveStockItems([{ name: 'SI1' }]);
      await flushAsync(15);

      const final = await service.getStatus('ABC Ltd');
      expect(final.status).toBe('SUCCESS');
      // A terminal write replaces the whole snapshot — no stale progress left behind.
      expect(final.progress).toBeUndefined();
    });

    it('marks a function completed even when it failed — "completed" means moved past, not succeeded', async () => {
      const redis = makeFakeRedis();
      let resolveStockGroups!: (value: unknown[]) => void;
      const stockGroupsPromise = new Promise<unknown[]>((resolve) => {
        resolveStockGroups = resolve;
      });
      const masters = makeMasters({
        getStockItems: jest.fn().mockRejectedValue(new Error('Tally unreachable')),
        getStockGroups: jest.fn().mockReturnValue(stockGroupsPromise),
      });
      const service = new TallyFullSyncService(
        masters,
        makeTransactions(),
        makeConfig(),
        undefined,
        redis,
      );

      await service.start('ABC Ltd');
      await flushAsync(10);

      const midRun = await service.getStatus('ABC Ltd');
      expect(midRun.progress?.current).toBe('STOCK_GROUPS');
      // STOCK_ITEMS failed, but doFullSync still moved past it.
      expect(midRun.progress?.completed).toEqual(['GROUPS', 'LEDGERS', 'STOCK_ITEMS']);

      resolveStockGroups([{ name: 'SG1' }]);
      await flushAsync(15);
      expect((await service.getStatus('ABC Ltd')).status).toBe('PARTIAL');
    });
  });

  describe('listKnownEntityTypes / getEntitySnapshot (2026-09-19 Full Sync Explorer)', () => {
    it('returns null before any full sync has completed', async () => {
      const service = new TallyFullSyncService(
        makeMasters(),
        makeTransactions(),
        makeConfig(),
        undefined,
        makeFakeRedis(),
      );
      expect(await service.listKnownEntityTypes('ABC Ltd')).toBeNull();
    });

    it('lists every master, COMPANY, VOUCHERS:ALL, and each real voucher type after a successful run', async () => {
      const redis = makeFakeRedis();
      const service = new TallyFullSyncService(
        makeMasters(),
        makeTransactions([
          { voucherType: 'Sales', voucherNumber: 'S-1' },
          { voucherType: 'Purchase', voucherNumber: 'P-1' },
        ]),
        makeConfig(),
        undefined,
        redis,
      );
      await service.runFullSync('ABC Ltd');

      const known = await service.listKnownEntityTypes('ABC Ltd');
      expect(known).toEqual(
        expect.arrayContaining([
          'GROUPS',
          'LEDGERS',
          'STOCK_ITEMS',
          'COMPANY',
          'VOUCHERS:ALL',
          'VOUCHERS:Sales',
          'VOUCHERS:Purchase',
        ]),
      );
      expect(known).not.toContain('VOUCHERS');

      expect(await service.getEntitySnapshot('ABC Ltd', 'LEDGERS')).toEqual([{ name: 'L1' }]);
      expect(await service.getEntitySnapshot('ABC Ltd', 'NOPE')).toBeNull();
    });

    it('clears a stale VOUCHERS:<type> key left over from a previous run whose type mix has since changed', async () => {
      const redis = makeFakeRedis();
      const transactions = {
        getVouchers: jest
          .fn()
          .mockResolvedValueOnce([{ voucherType: 'Sales', voucherNumber: 'S-1' }])
          .mockResolvedValueOnce([{ voucherType: 'Purchase', voucherNumber: 'P-1' }]),
      } as unknown as TransactionExtractionService;
      const service = new TallyFullSyncService(
        makeMasters(),
        transactions,
        makeConfig(),
        undefined,
        redis,
      );

      // Run 1: has a "Sales" voucher.
      await service.runFullSync('ABC Ltd');
      expect(await redis.get('tally:full:ABC Ltd:VOUCHERS:Sales')).not.toBeNull();

      // Run 2: only a "Purchase" voucher now — the old Sales key must not survive.
      await service.runFullSync('ABC Ltd');
      expect(await redis.get('tally:full:ABC Ltd:VOUCHERS:Sales')).toBeNull();
      expect(await redis.get('tally:full:ABC Ltd:VOUCHERS:Purchase')).not.toBeNull();
    });
  });

  describe('onApplicationBootstrap orphan sweep (2026-09-19 Full Sync Explorer)', () => {
    it('marks a STATUS stuck RUNNING as FAILED and clears its lock', async () => {
      const redis = makeFakeRedis();
      redis.store.set(
        'tally:full:ABC Ltd:STATUS',
        JSON.stringify({ status: 'RUNNING', startedAt: '2026-01-01T00:00:00.000Z' }),
      );
      redis.store.set('tally:full:lock:ABC Ltd', 'some-token');

      const service = new TallyFullSyncService(
        makeMasters(),
        makeTransactions(),
        makeConfig(),
        undefined,
        redis,
      );
      await service.onApplicationBootstrap();

      const status = await service.getStatus('ABC Ltd');
      expect(status.status).toBe('FAILED');
      expect(status.error).toMatch(/restart/i);
      expect(redis.store.has('tally:full:lock:ABC Ltd')).toBe(false);
    });

    it('leaves a SUCCESS/FAILED status untouched', async () => {
      const redis = makeFakeRedis();
      redis.store.set(
        'tally:full:ABC Ltd:STATUS',
        JSON.stringify({ status: 'SUCCESS', startedAt: 'x', finishedAt: 'y' }),
      );
      const service = new TallyFullSyncService(
        makeMasters(),
        makeTransactions(),
        makeConfig(),
        undefined,
        redis,
      );
      await service.onApplicationBootstrap();
      expect((await service.getStatus('ABC Ltd')).status).toBe('SUCCESS');
    });
  });
});
