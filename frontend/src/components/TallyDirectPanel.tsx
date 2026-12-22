import { useEffect, useRef, useState } from 'react';
import { ApiError, tallyApi, tallyJobsApi, type ExtractableType } from '../api';
import { useSelectedCompany } from '../SelectedCompanyContext';
import { ErrorBanner } from './JsonView';
import { ResultView } from './ResultView';
import { IconAlert, IconCheck, IconDatabase, IconDownload, IconExtract } from './Icons';
import { saveBlob, Spinner } from './ui';

const POLL_INTERVAL_MS = 2000;

function useRunner<T>(fn: () => Promise<T>) {
  const [result, setResult] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Re-entrancy guard on a ref, not just the `busy` state: `disabled={busy}`
  // only blocks a second click once React has actually re-rendered the
  // button, and a fast double-click can fire twice before that repaint
  // lands. A ref mutation is synchronous and visible to the very next call,
  // closing that window outright.
  const inFlight = useRef(false);
  const run = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      setResult(await fn());
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  return { result, error, busy, run };
}

/**
 * Async counterpart of useRunner: queue via POST /tally/jobs instead of
 * blocking on the Tally call, poll until it settles, then fetch the result —
 * so a slow LEDGERS/VOUCHERS pull can't tie up this tab's fetch() the way it
 * used to (the exact 180s+ hangs this project hit against a slow/stuck
 * Tally). Same {result, error, busy, run} shape as useRunner, so the JSX
 * below barely changes.
 *
 * `run`'s returned promise resolves with the actual result once the job
 * reaches SUCCESS (or rejects on FAILED/a create-call error) — added
 * 2026-11-10 so the new "run every function" bulk orchestrator below can
 * `await` one function fully before starting the next (Tally serves one
 * request at a time, same reasoning as every batching/pacing decision
 * elsewhere in this project). Every existing per-card "Run" button already
 * discards this return value (`onClick={() => void x.run(...)}`), so making
 * it resolve later instead of immediately-on-queue is invisible to them.
 */
function useTallyJob<T>(type: ExtractableType) {
  const [result, setResult] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  // Kept alongside `result` so a "Download Excel" button can re-request this
  // exact job's result as a spreadsheet (GET /tally/jobs/:id/excel) without
  // re-running the extraction — added 2026-11-11.
  const [jobId, setJobId] = useState<string | null>(null);
  const pollTimer = useRef<number | null>(null);
  // See useRunner's matching comment: `disabled={busy}` alone doesn't close
  // the double-click race, and here the stakes are real — two concurrent
  // LEDGERS/STOCK_ITEMS jobs both hitting Tally at once is exactly the kind
  // of load that can wedge Tally's single-threaded HTTP server, not just
  // waste a request.
  const inFlight = useRef(false);

  useEffect(() => {
    return () => {
      if (pollTimer.current) window.clearInterval(pollTimer.current);
    };
  }, []);

  const run = (payload?: Record<string, unknown>): Promise<T> => {
    if (inFlight.current) return Promise.reject(new Error(`${type} is already running.`));
    inFlight.current = true;
    const finish = () => {
      inFlight.current = false;
      setBusy(false);
    };
    if (pollTimer.current) window.clearInterval(pollTimer.current);
    setBusy(true);
    setError(null);
    setResult(null);
    setStatus(null);
    setJobId(null);

    return new Promise<T>((resolve, reject) => {
      const fail = (message: string, err?: unknown) => {
        if (pollTimer.current) window.clearInterval(pollTimer.current);
        setError(message);
        finish();
        reject(err instanceof Error ? err : new Error(message));
      };

      tallyJobsApi
        .create({ type, payload })
        .then(({ id }) => {
          setJobId(id);
          setStatus('PENDING');

          const poll = async () => {
            try {
              const job = await tallyJobsApi.status(id);
              setStatus(job.status);
              if (job.status === 'SUCCESS') {
                if (pollTimer.current) window.clearInterval(pollTimer.current);
                const value = (await tallyJobsApi.result(id)) as T;
                setResult(value);
                finish();
                resolve(value);
              } else if (job.status === 'FAILED') {
                fail(job.error ?? 'Extraction failed.');
              }
            } catch (err) {
              fail(err instanceof ApiError ? err.message : String(err), err);
            }
          };

          void poll();
          pollTimer.current = window.setInterval(() => void poll(), POLL_INTERVAL_MS);
        })
        .catch((err) => fail(err instanceof ApiError ? err.message : String(err), err));
    });
  };

  return { result, error, busy, status, jobId, run };
}

function RunButton({ busy, status, onClick }: { busy: boolean; status?: string | null; onClick: () => void }) {
  return (
    <button onClick={onClick} disabled={busy} type="button">
      {busy && <Spinner />}
      {busy ? (status && status !== 'PENDING' ? `${status}…` : 'Queued…') : 'Run'}
    </button>
  );
}

/**
 * "Download what I just ran" as a one-sheet .xlsx — added 2026-11-11.
 * Renders nothing until that function has actually succeeded (`result` non-
 * null) — a Run that's still queued or that failed has no job result to
 * convert, and re-requesting the SAME completed job's result as Excel
 * (GET /tally/jobs/:id/excel) needs the id that job's `run()` already
 * resolved, not a fresh fetch from Tally. Not rendered at all for Probe
 * (stays synchronous, no jobId) or the Raw report escape hatch (its result
 * is a single `{reportName, rawXml, ...}` object, not a record list — the
 * backend rejects that with a clear error rather than a fabricated sheet).
 */
function DownloadExcelButton({
  jobId,
  hasResult,
  label,
}: {
  jobId: string | null;
  hasResult: boolean;
  label: string;
}) {
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!jobId || !hasResult) return null;

  const download = async () => {
    setDownloading(true);
    setError(null);
    try {
      saveBlob(await tallyJobsApi.excel(jobId), `${label}.xlsx`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setDownloading(false);
    }
  };

  return (
    <>
      <button type="button" className="ghost" onClick={() => void download()} disabled={downloading}>
        {downloading ? <Spinner /> : <IconDownload />}
        {downloading ? 'Downloading…' : 'Download Excel'}
      </button>
      <ErrorBanner message={error} />
    </>
  );
}

export function TallyDirectPanel() {
  const { selectedCompany } = useSelectedCompany();
  const [company, setCompany] = useState(selectedCompany ?? '');
  const [fromDate, setFromDate] = useState('20260401');
  const [toDate, setToDate] = useState('20260430');
  // Defaults OFF on purpose — see the "period-scope" checkbox below. A
  // period-scoped Ledgers/Stock Items fetch forces a MUCH smaller,
  // heavily-paced batch size (4 records/batch vs 300 unscoped — see
  // MasterExtractionService.fetchLedgersBatched's doc comment) to avoid
  // wedging Tally; on a large company (confirmed live: 8,195 ledgers on this
  // one) that's ~2,049 batches, over an HOUR, not a "quick sanity check."
  // Confirmed live 2026-11-04: leaving this always-on by default (the old
  // behavior — fromDate/toDate were always sent) made the Ledgers card look
  // broken/stuck, when it was actually just extremely slow.
  const [periodScopeBalances, setPeriodScopeBalances] = useState(false);
  const [voucherType, setVoucherType] = useState('');
  const [reportName, setReportName] = useState('Trial Balance');

  // Probe stays synchronous — it's already a fast, no-retry health check
  // (TALLY_PROBE_TIMEOUT_MS), not a long-running pull worth queuing.
  const probe = useRunner(() => tallyApi.probe());

  const companies = useTallyJob<unknown[]>('COMPANIES');
  const ledgers = useTallyJob<unknown[]>('LEDGERS');
  const stockItems = useTallyJob<unknown[]>('STOCK_ITEMS');
  const groups = useTallyJob<unknown[]>('GROUPS');
  const costCentres = useTallyJob<unknown[]>('COST_CENTRES');
  const vouchers = useTallyJob<unknown[]>('VOUCHERS');
  const raw = useTallyJob<{ reportName: string; company: string | null; rawXml: string; bytes: number }>('RAW');

  // Added 2026-11-04 — the remaining standard master types, each runnable
  // individually (no need to run the full Full Sync Explorer sweep just to
  // sanity-check one function). See extraction-action.map.ts/
  // tunnel-protocol.ts for the matching backend dispatch wiring.
  const stockGroups = useTallyJob<unknown[]>('STOCK_GROUPS');
  const stockCategories = useTallyJob<unknown[]>('STOCK_CATEGORIES');
  const units = useTallyJob<unknown[]>('UNITS');
  const currencies = useTallyJob<unknown[]>('CURRENCIES');
  const godowns = useTallyJob<unknown[]>('GODOWNS');
  const costCategories = useTallyJob<unknown[]>('COST_CATEGORIES');
  const voucherTypes = useTallyJob<{ name: string }[]>('VOUCHER_TYPES');

  // Added 2026-11-13, reworked twice the same day — DERIVED from
  // Ledgers+Groups (fetched directly, then filtered or enriched), not a
  // single raw Tally Collection the way every other function here is — but
  // still the RAW TallyLedger fields, not reshaped into any Zoho column
  // scheme (see extraction-action.map.ts's isDerivedLedgerType doc comment
  // for the backend dispatch wiring). Independent of Full Sync Explorer
  // having ever run — available in roughly one Ledgers-fetch's worth of
  // time, not the ~8 minute full sync.
  const coa = useTallyJob<Record<string, unknown>[]>('COA');
  const customers = useTallyJob<Record<string, unknown>[]>('CUSTOMER');
  const vendors = useTallyJob<Record<string, unknown>[]>('VENDOR');

  // Real voucher type NAMES for this exact company, once Voucher Types has
  // been run at least once — fed into the Vouchers card's <datalist> below
  // so picking one specific type (e.g. "TAX INVOICE", "Credit Note-1") is a
  // dropdown-style pick from what this company ACTUALLY has configured,
  // never a hardcoded guess (every company's voucher type names differ).
  const voucherTypeNames = (voucherTypes.result ?? []).map((v) => v.name);

  // ── Quick Extract: pick one function (or "all") and run it without
  // scrolling to its card — added 2026-11-10. Deliberately reuses these SAME
  // hook instances (not a parallel code path), so running one function here
  // is identical to clicking that function's own card below, and a bulk run
  // leaves every card below populated too (scroll down to inspect any one
  // of them in full afterward). Order mirrors TallyFullSyncService's own
  // FULL_SYNC_FUNCTIONS sequence (Groups → ... → Voucher Types → Vouchers),
  // with Companies prepended as a cheap first sanity check — one shared
  // convention instead of two different orderings for the same 13 functions.
  const quickExtractEntries: {
    type: ExtractableType;
    label: string;
    // Structural, not ReturnType<typeof useTallyJob<unknown[]>> — satisfied
    // by every useTallyJob<T> instance above regardless of T (e.g.
    // voucherTypes is useTallyJob<{name: string}[]>), without a cast.
    hook: { busy: boolean; error: string | null; run: (payload?: Record<string, unknown>) => Promise<unknown> };
    payload: () => Record<string, unknown>;
  }[] = [
    { type: 'COMPANIES', label: 'Company', hook: companies, payload: () => ({ fresh: true }) },
    { type: 'GROUPS', label: 'Groups', hook: groups, payload: () => ({ company }) },
    {
      type: 'LEDGERS',
      label: 'Ledgers',
      hook: ledgers,
      payload: () => ({
        company,
        fromDate: periodScopeBalances ? fromDate : undefined,
        toDate: periodScopeBalances ? toDate : undefined,
      }),
    },
    {
      type: 'STOCK_ITEMS',
      label: 'Stock Items',
      hook: stockItems,
      payload: () => ({
        company,
        fromDate: periodScopeBalances ? fromDate : undefined,
        toDate: periodScopeBalances ? toDate : undefined,
      }),
    },
    { type: 'STOCK_GROUPS', label: 'Stock Groups', hook: stockGroups, payload: () => ({ company }) },
    { type: 'STOCK_CATEGORIES', label: 'Stock Categories', hook: stockCategories, payload: () => ({ company }) },
    { type: 'UNITS', label: 'Units', hook: units, payload: () => ({ company }) },
    { type: 'CURRENCIES', label: 'Currencies', hook: currencies, payload: () => ({ company }) },
    { type: 'GODOWNS', label: 'Godowns', hook: godowns, payload: () => ({ company }) },
    { type: 'COST_CENTRES', label: 'Cost Centres', hook: costCentres, payload: () => ({ company }) },
    { type: 'COST_CATEGORIES', label: 'Cost Categories', hook: costCategories, payload: () => ({ company }) },
    { type: 'VOUCHER_TYPES', label: 'Voucher Types', hook: voucherTypes, payload: () => ({ company }) },
    {
      type: 'VOUCHERS',
      label: 'Vouchers',
      hook: vouchers,
      payload: () => ({ company, from: fromDate, to: toDate, voucherType: voucherType || undefined }),
    },
  ];

  const [selectedFunction, setSelectedFunction] = useState<'ALL' | ExtractableType>('ALL');
  const [bulkRunning, setBulkRunning] = useState(false);
  const [bulkStatus, setBulkStatus] = useState<Record<string, 'pending' | 'running' | 'done' | 'failed'>>({});
  const [bulkCounts, setBulkCounts] = useState<Record<string, number | undefined>>({});

  const runQuickExtract = async () => {
    if (selectedFunction === 'ALL') {
      setBulkRunning(true);
      const initial: Record<string, 'pending' | 'running' | 'done' | 'failed'> = {};
      for (const entry of quickExtractEntries) initial[entry.type] = 'pending';
      setBulkStatus(initial);
      setBulkCounts({});
      for (const entry of quickExtractEntries) {
        setBulkStatus((s) => ({ ...s, [entry.type]: 'running' }));
        try {
          // Sequential on purpose, same reasoning as TallyFullSyncService's
          // own doc comment: Tally serves one request at a time, so running
          // these concurrently wouldn't finish faster, just queue pressure
          // on Tally's single-threaded HTTP server.
          const value = await entry.hook.run(entry.payload());
          setBulkStatus((s) => ({ ...s, [entry.type]: 'done' }));
          setBulkCounts((c) => ({ ...c, [entry.type]: Array.isArray(value) ? value.length : undefined }));
        } catch {
          // entry.hook.error already carries the message (shown on its own
          // card below) — one function failing must not stop the rest, same
          // "skip and continue" standard the backend's full sync follows.
          setBulkStatus((s) => ({ ...s, [entry.type]: 'failed' }));
        }
      }
      setBulkRunning(false);
    } else {
      const entry = quickExtractEntries.find((e) => e.type === selectedFunction);
      if (entry) void entry.hook.run(entry.payload());
    }
  };

  const selectedEntry = quickExtractEntries.find((e) => e.type === selectedFunction);
  const quickExtractBusy = bulkRunning || (selectedFunction !== 'ALL' && (selectedEntry?.hook.busy ?? false));

  return (
    <div className="panel">
      <div className="card">
        <div className="card-title">
          <IconDatabase />
          <h2>Tally Direct — dev sanity checks, no bridge needed</h2>
        </div>
        <p className="muted">
          The BACKEND talks to Tally itself (its own TALLY_HOST/TALLY_PORT) — no connection/agent involved. Company
          is pre-filled from the one you're working with elsewhere, but editable here since this bypasses that
          entirely; run Probe first to confirm the exact company name string if unsure. Every report below runs as
          a queued, pollable job instead of blocking this request, so a slow Tally can't hang the page.
        </p>
        <div className="form form-row">
          <label>
            Company
            <input value={company} onChange={(e) => setCompany(e.target.value)} placeholder="exact Tally company name" />
          </label>
          <label>
            From (YYYYMMDD)
            <input value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
          </label>
          <label>
            To (YYYYMMDD)
            <input value={toDate} onChange={(e) => setToDate(e.target.value)} />
          </label>
        </div>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={periodScopeBalances}
            onChange={(e) => setPeriodScopeBalances(e.target.checked)}
          />
          Period-scope Ledgers/Stock Items balances to From/To above
        </label>
        {periodScopeBalances ? (
          <p className="muted small">
            Forces a much smaller, heavily-paced batch size to avoid wedging Tally — on a large company this can take
            well over an hour. Only turn this on if you actually need a balance as of a specific period, not just to
            see the records.
          </p>
        ) : (
          <p className="muted small">
            Off by default: Ledgers/Stock Items fetch current balances with the fast, unscoped batch size. From/To
            above still apply to Vouchers (always date-ranged) regardless of this checkbox.
          </p>
        )}
      </div>

      <div className="card">
        <div className="card-title">
          <IconExtract />
          <h2>Quick Extract — one function, or all of them back to back</h2>
        </div>
        <p className="muted">
          Pick a single function to run just that one (identical to clicking its own card below — scroll down to see
          it), or "All master functions + Vouchers" to run all 13 in sequence without scrolling through each card
          individually. Uses the Company/From/To/period-scope settings above. Separate from Full Sync Explorer — this
          doesn't cache to Redis or build an Excel export, it's for quickly checking what one function returns.
        </p>
        <div className="form form-row">
          <label>
            Function
            <select
              value={selectedFunction}
              onChange={(e) => setSelectedFunction(e.target.value as 'ALL' | ExtractableType)}
              disabled={quickExtractBusy}
            >
              <option value="ALL">All master functions + Vouchers (bulk)</option>
              {quickExtractEntries.map((entry) => (
                <option key={entry.type} value={entry.type}>
                  {entry.label}
                </option>
              ))}
            </select>
          </label>
          <button type="button" onClick={() => void runQuickExtract()} disabled={quickExtractBusy}>
            {quickExtractBusy && <Spinner />}
            {quickExtractBusy ? 'Running…' : 'Run'}
          </button>
        </div>
        {Object.keys(bulkStatus).length > 0 && (
          <div className="step-list">
            {quickExtractEntries.map((entry) => {
              const state = bulkStatus[entry.type] ?? 'pending';
              const count = bulkCounts[entry.type];
              const stepClass =
                state === 'done' ? 'step-done' : state === 'running' ? 'step-current' : state === 'failed' ? 'step-failed' : 'step-pending';
              return (
                <span
                  key={entry.type}
                  className={`step ${stepClass}`}
                  title={
                    state === 'done'
                      ? `${entry.label}: ${count ?? '?'} record(s)`
                      : state === 'running'
                        ? `${entry.label}: extracting now`
                        : state === 'failed'
                          ? `${entry.label}: ${entry.hook.error ?? 'failed'}`
                          : `${entry.label}: not started yet`
                  }
                >
                  {state === 'done' && <IconCheck />}
                  {state === 'running' && <Spinner />}
                  {state === 'failed' && <IconAlert />}
                  {entry.label}
                  {state === 'done' && count !== undefined ? ` (${count.toLocaleString()})` : ''}
                </span>
              );
            })}
          </div>
        )}
      </div>

      <div className="card">
        <div className="card-header">
          <h3>Probe</h3>
          <RunButton busy={probe.busy} onClick={() => void probe.run()} />
        </div>
        <ErrorBanner message={probe.error} />
        <ResultView value={probe.result} />
      </div>

      <div className="card">
        <div className="card-header">
          <h3>Companies</h3>
          <RunButton busy={companies.busy} status={companies.status} onClick={() => void companies.run({ fresh: true })} />
          <DownloadExcelButton
            jobId={companies.jobId}
            hasResult={companies.result !== null}
            label={`${company || 'tally'}-companies`}
          />
        </div>
        <ErrorBanner message={companies.error} />
        <ResultView value={companies.result} />
      </div>

      <div className="card">
        <div className="card-header">
          <h3>Ledgers {periodScopeBalances && '(period-scoped)'}</h3>
          <RunButton
            busy={ledgers.busy}
            status={ledgers.status}
            onClick={() =>
              void ledgers.run({
                company,
                fromDate: periodScopeBalances ? fromDate : undefined,
                toDate: periodScopeBalances ? toDate : undefined,
              })
            }
          />
          <DownloadExcelButton
            jobId={ledgers.jobId}
            hasResult={ledgers.result !== null}
            label={`${company || 'tally'}-ledgers`}
          />
        </div>
        <ErrorBanner message={ledgers.error} />
        <ResultView value={ledgers.result} />
      </div>

      {/*
        COA/Customer/Vendor added 2026-11-13, reworked twice the same day —
        DERIVED from Ledgers+Groups (fetched directly, then filtered or
        enriched), not a single raw Tally Collection the way every other
        card here is. Deliberately NOT reshaped into Zoho column names —
        same raw TallyLedger fields (and the same dynamic-header "download
        what I just ran" Excel path) as every other function on this page.
      */}
      <div className="card">
        <div className="card-header">
          <h3>Chart of Accounts (COA)</h3>
          <RunButton busy={coa.busy} status={coa.status} onClick={() => void coa.run({ company })} />
          <DownloadExcelButton jobId={coa.jobId} hasResult={coa.result !== null} label={`${company || 'tally'}-COA`} />
        </div>
        <p className="muted small">
          Every raw Ledger, each enriched with its resolved "Under" (the parent's own parent group) — not
          filtered, not Zoho-shaped.
        </p>
        <ErrorBanner message={coa.error} />
        <ResultView value={coa.result} />
      </div>

      <div className="card">
        <div className="card-header">
          <h3>Customer (Sundry Debtors)</h3>
          <RunButton busy={customers.busy} status={customers.status} onClick={() => void customers.run({ company })} />
          <DownloadExcelButton
            jobId={customers.jobId}
            hasResult={customers.result !== null}
            label={`${company || 'tally'}-customer`}
          />
        </div>
        <p className="muted small">Raw Ledgers whose parent resolves to Sundry Debtors — every native Tally field.</p>
        <ErrorBanner message={customers.error} />
        <ResultView value={customers.result} />
      </div>

      <div className="card">
        <div className="card-header">
          <h3>Vendor (Sundry Creditors)</h3>
          <RunButton busy={vendors.busy} status={vendors.status} onClick={() => void vendors.run({ company })} />
          <DownloadExcelButton
            jobId={vendors.jobId}
            hasResult={vendors.result !== null}
            label={`${company || 'tally'}-vendor`}
          />
        </div>
        <p className="muted small">Raw Ledgers whose parent resolves to Sundry Creditors — every native Tally field.</p>
        <ErrorBanner message={vendors.error} />
        <ResultView value={vendors.result} />
      </div>

      <div className="card">
        <div className="card-header">
          <h3>Stock Items {periodScopeBalances && '(period-scoped)'}</h3>
          <RunButton
            busy={stockItems.busy}
            status={stockItems.status}
            onClick={() =>
              void stockItems.run({
                company,
                fromDate: periodScopeBalances ? fromDate : undefined,
                toDate: periodScopeBalances ? toDate : undefined,
              })
            }
          />
          <DownloadExcelButton
            jobId={stockItems.jobId}
            hasResult={stockItems.result !== null}
            label={`${company || 'tally'}-stock-items`}
          />
        </div>
        <ErrorBanner message={stockItems.error} />
        <ResultView value={stockItems.result} />
      </div>

      <div className="card">
        <div className="card-header">
          <h3>Groups</h3>
          <RunButton busy={groups.busy} status={groups.status} onClick={() => void groups.run({ company })} />
          <DownloadExcelButton
            jobId={groups.jobId}
            hasResult={groups.result !== null}
            label={`${company || 'tally'}-groups`}
          />
        </div>
        <ErrorBanner message={groups.error} />
        <ResultView value={groups.result} />
      </div>

      <div className="card">
        <div className="card-header">
          <h3>Stock Groups</h3>
          <RunButton
            busy={stockGroups.busy}
            status={stockGroups.status}
            onClick={() => void stockGroups.run({ company })}
          />
          <DownloadExcelButton
            jobId={stockGroups.jobId}
            hasResult={stockGroups.result !== null}
            label={`${company || 'tally'}-stock-groups`}
          />
        </div>
        <ErrorBanner message={stockGroups.error} />
        <ResultView value={stockGroups.result} />
      </div>

      <div className="card">
        <div className="card-header">
          <h3>Stock Categories</h3>
          <RunButton
            busy={stockCategories.busy}
            status={stockCategories.status}
            onClick={() => void stockCategories.run({ company })}
          />
          <DownloadExcelButton
            jobId={stockCategories.jobId}
            hasResult={stockCategories.result !== null}
            label={`${company || 'tally'}-stock-categories`}
          />
        </div>
        <ErrorBanner message={stockCategories.error} />
        <ResultView value={stockCategories.result} />
      </div>

      <div className="card">
        <div className="card-header">
          <h3>Units</h3>
          <RunButton busy={units.busy} status={units.status} onClick={() => void units.run({ company })} />
          <DownloadExcelButton
            jobId={units.jobId}
            hasResult={units.result !== null}
            label={`${company || 'tally'}-units`}
          />
        </div>
        <ErrorBanner message={units.error} />
        <ResultView value={units.result} />
      </div>

      <div className="card">
        <div className="card-header">
          <h3>Currencies</h3>
          <RunButton
            busy={currencies.busy}
            status={currencies.status}
            onClick={() => void currencies.run({ company })}
          />
          <DownloadExcelButton
            jobId={currencies.jobId}
            hasResult={currencies.result !== null}
            label={`${company || 'tally'}-currencies`}
          />
        </div>
        <ErrorBanner message={currencies.error} />
        <ResultView value={currencies.result} />
      </div>

      <div className="card">
        <div className="card-header">
          <h3>Godowns</h3>
          <RunButton busy={godowns.busy} status={godowns.status} onClick={() => void godowns.run({ company })} />
          <DownloadExcelButton
            jobId={godowns.jobId}
            hasResult={godowns.result !== null}
            label={`${company || 'tally'}-godowns`}
          />
        </div>
        <ErrorBanner message={godowns.error} />
        <ResultView value={godowns.result} />
      </div>

      <div className="card">
        <div className="card-header">
          <h3>Cost Centres</h3>
          <RunButton
            busy={costCentres.busy}
            status={costCentres.status}
            onClick={() => void costCentres.run({ company })}
          />
          <DownloadExcelButton
            jobId={costCentres.jobId}
            hasResult={costCentres.result !== null}
            label={`${company || 'tally'}-cost-centres`}
          />
        </div>
        <ErrorBanner message={costCentres.error} />
        <ResultView value={costCentres.result} />
      </div>

      <div className="card">
        <div className="card-header">
          <h3>Cost Categories</h3>
          <RunButton
            busy={costCategories.busy}
            status={costCategories.status}
            onClick={() => void costCategories.run({ company })}
          />
          <DownloadExcelButton
            jobId={costCategories.jobId}
            hasResult={costCategories.result !== null}
            label={`${company || 'tally'}-cost-categories`}
          />
        </div>
        <ErrorBanner message={costCategories.error} />
        <ResultView value={costCategories.result} />
      </div>

      <div className="card">
        <div className="card-header">
          <h3>Voucher Types</h3>
          <RunButton
            busy={voucherTypes.busy}
            status={voucherTypes.status}
            onClick={() => void voucherTypes.run({ company })}
          />
          <DownloadExcelButton
            jobId={voucherTypes.jobId}
            hasResult={voucherTypes.result !== null}
            label={`${company || 'tally'}-voucher-types`}
          />
        </div>
        <p className="muted small">
          This company's own configured voucher type names (e.g. "TAX INVOICE", "Credit Note-1") — run this once to
          feed the Voucher type picker below.
        </p>
        <ErrorBanner message={voucherTypes.error} />
        <ResultView value={voucherTypes.result} />
      </div>

      <div className="card">
        <div className="card-header">
          <h3>Vouchers</h3>
          <RunButton
            busy={vouchers.busy}
            status={vouchers.status}
            onClick={() => void vouchers.run({ company, from: fromDate, to: toDate, voucherType: voucherType || undefined })}
          />
          <DownloadExcelButton
            jobId={vouchers.jobId}
            hasResult={vouchers.result !== null}
            label={`${company || 'tally'}-vouchers`}
          />
        </div>
        <label>
          Voucher type (optional — blank runs every type)
          <input
            value={voucherType}
            onChange={(e) => setVoucherType(e.target.value)}
            placeholder="e.g. TAX INVOICE, Sales Order, Credit Note-1"
            list="voucher-type-options"
          />
          <datalist id="voucher-type-options">
            {voucherTypeNames.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
        </label>
        {voucherTypeNames.length === 0 && (
          <p className="muted small">Run Voucher Types above first to pick from this company's real type names.</p>
        )}
        <ErrorBanner message={vouchers.error} />
        <ResultView value={vouchers.result} />
      </div>

      <div className="card">
        <div className="card-header">
          <h3>Raw report (escape hatch)</h3>
          <RunButton
            busy={raw.busy}
            status={raw.status}
            onClick={() => void raw.run({ reportName, company: company || undefined })}
          />
        </div>
        <label>
          Report name
          <input value={reportName} onChange={(e) => setReportName(e.target.value)} />
        </label>
        <ErrorBanner message={raw.error} />
        {raw.result && <pre className="json-view">{raw.result.rawXml}</pre>}
      </div>
    </div>
  );
}
