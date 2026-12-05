export const API_BASE_URL: string =
  (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? 'http://localhost:3000/api';

export class ApiError extends Error {
  status: number;
  body: unknown;

  constructor(status: number, body: unknown, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

let accessToken: string | null = null;

/** Called once at app startup and whenever auth state changes (see auth.ts). */
export function setAccessToken(token: string | null): void {
  accessToken = token;
}

async function request<T>(
  method: string,
  path: string,
  options: { body?: unknown; auth?: boolean; raw?: boolean } = {},
): Promise<T> {
  const { body, auth = true, raw = false } = options;
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (auth && accessToken) headers.Authorization = `Bearer ${accessToken}`;

  const response = await fetch(`${API_BASE_URL}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  if (raw) {
    if (!response.ok) {
      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch {
        parsed = null;
      }
      throw new ApiError(response.status, parsed, describeError(response.status, parsed));
    }
    return (await response.blob()) as unknown as T;
  }

  const text = await response.text();
  const parsed = text ? JSON.parse(text) : null;

  if (!response.ok) {
    throw new ApiError(response.status, parsed, describeError(response.status, parsed));
  }
  return parsed as T;
}

/**
 * The backend's error envelope (AllExceptionsFilter) attaches an actionable
 * `hint` to every Tally-originated failure — e.g. "check the TallyPrime
 * window for a blocking dialog" — separate from `message`. Dropping it here
 * meant every one of those hints was computed server-side and then silently
 * discarded before ever reaching the user; the error banner showed only the
 * bare "Tally at ... did not respond" with no indication of what to actually
 * do about it.
 */
function describeError(status: number, body: unknown): string {
  const parsed = body as { message?: string | string[]; hint?: string } | null;
  const messagePart = Array.isArray(parsed?.message)
    ? parsed.message.join('; ')
    : (parsed?.message ?? `HTTP ${status}`);
  return parsed?.hint ? `${messagePart} — ${parsed.hint}` : messagePart;
}

// ── Types (mirroring the backend DTOs/response shapes) ──────────────────────

export interface AuthResult {
  accessToken: string;
  user: { id: string; email: string; name: string | null; orgId: string; orgName: string };
}

export interface ConnectionSummary {
  id: string;
  label: string;
  defaultCompany: string | null;
  isActive: boolean;
  lastSeenAt: string | null;
  createdAt: string;
  connected: boolean;
}

export interface NewConnectionResult {
  id: string;
  label: string;
  token: string;
  /** True when this reused (rotated the token on) an existing connection for the same company, rather than creating a new one. */
  reused: boolean;
}

export interface DeviceStartResult {
  deviceCode: string;
  userCode: string;
  expiresIn: number;
  interval: number;
}

export type DevicePollResult =
  | { status: 'pending' }
  | { status: 'approved'; id: string; label: string; token: string; reused: boolean };

export interface DeviceApproveResult {
  approved: true;
  /** True when this call found the code already approved earlier (e.g. a retried request) rather than approving it fresh. */
  alreadyApproved: boolean;
}

/** Read-only pairing state, safe to poll after approving — see deviceAuthApi.status. */
export type DeviceStatusResult =
  | { status: 'pending'; userCode: string; expiresInSeconds: number }
  | { status: 'expired'; userCode: string }
  | { status: 'approved'; userCode: string; label?: string | null; defaultCompany?: string | null }
  | {
      status: 'consumed';
      userCode: string;
      connectionId?: string;
      label?: string | null;
      defaultCompany?: string | null;
      connected?: boolean;
    };

export type ExtractableType =
  | 'COMPANIES'
  | 'LEDGERS'
  | 'STOCK_ITEMS'
  | 'GROUPS'
  | 'COST_CENTRES'
  | 'VOUCHERS'
  | 'RAW'
  // Added 2026-11-04 — the remaining standard master types, now dispatchable
  // as individual queued jobs via TallyDirectPanel.
  | 'STOCK_GROUPS'
  | 'STOCK_CATEGORIES'
  | 'UNITS'
  | 'CURRENCIES'
  | 'GODOWNS'
  | 'COST_CATEGORIES'
  | 'VOUCHER_TYPES'
  // Added 2026-11-13, reworked twice the same day — DERIVED from
  // Ledgers+Groups (fetched directly, then filtered or enriched), not a
  // single raw Tally Collection the way every other type here is. Still
  // the RAW TallyLedger fields, not reshaped into any Zoho column scheme:
  // COA = every ledger enriched with its resolved `under`; CUSTOMER/
  // VENDOR = filtered to Sundry Debtors/Sundry Creditors. Independent of
  // any Full Sync having run — available from Tally Direct in roughly one
  // Ledgers-fetch's worth of time instead of the ~8 minute full sync.
  | 'COA'
  | 'CUSTOMER'
  | 'VENDOR'
  // Added 2026-11-17 — same DERIVED shape as COA/CUSTOMER/VENDOR above, but
  // sourced from Vouchers+VoucherTypes+StockItems instead of Ledgers+Groups,
  // and genuinely Zoho-shaped (ZohoInvoiceRow, not raw TallyVoucher fields):
  // every real Sales-type voucher (resolved via RESERVEDNAME, so a renamed
  // "Invoice" type is included), reshaped by the SAME InvoiceMapper Full
  // Sync uses. Lets Tally Direct produce the real Invoice.xlsx without
  // requiring a Full Sync run first.
  | 'INVOICE';
export type MasterType = 'COMPANIES' | 'LEDGERS' | 'STOCK_ITEMS' | 'GROUPS' | 'COST_CENTRES';

/**
 * Mirrors backend/src/tally/interfaces/tally.interfaces.ts's TallyLedgerEntry/
 * TallyInventoryEntry/TallyVoucher — added 2026-11-19 so the VOUCHERS job
 * result is typed instead of `unknown[]` (see VoucherResultView.tsx, the
 * component that actually needed this to flatten ledgerEntries/
 * inventoryEntries/billAllocations into readable tables instead of the
 * generic ResultView's collapsed-JSON-blob rendering). Field-name/type only —
 * see the backend interface for the full live-verification doc comments
 * behind each one; not duplicated here to avoid two copies drifting apart.
 * Every field optional/nullable, matching the backend's own "a field a real
 * voucher simply doesn't have is absent/null, never fabricated" convention.
 */
/**
 * Minimal shape needed to join HSN/SAC/GST Rate/Type of Supply onto a
 * voucher's inventory lines (see VoucherResultView.tsx) — the backend's own
 * TallyStockItem interface has many more fields; only the ones this join
 * actually reads are duplicated here.
 */
export interface TallyStockItem {
  name: string;
  hsnCode?: string | null;
  gstRate?: number | null;
  gstTaxability?: string | null;
  typeOfSupply?: string | null;
}

export interface TallyBillAllocation {
  name: string | null;
  amount: number | null;
  billType: string | null;
  billCreditPeriodDays: number | null;
}

export interface TallyLedgerEntry {
  ledgerName: string;
  amount: number | null;
  isDeemedPositive: boolean | null;
  isDebit: boolean | null;
  billCreditPeriodDays: number | null;
  billAllocations?: TallyBillAllocation[];
  gstOverrideClassification?: string | null;
  gstIneligibleItc?: boolean | null;
  narration?: string | null;
}

export interface TallyInventoryEntry {
  stockItemName: string;
  quantity: number | null;
  rate: number | null;
  amount: number | null;
  discountPercent: number | null;
  accountLedgerName: string | null;
  gstOverrideClassification?: string | null;
  gstIneligibleItc?: boolean | null;
  rateUnit?: string | null;
  godown?: string | null;
  batchName?: string | null;
  lineDescription?: string | null;
}

export interface TallyVoucher {
  date: string | null;
  voucherType: string | null;
  voucherNumber: string | null;
  partyLedgerName: string | null;
  narration: string | null;
  reference: string | null;
  alterId: number | null;
  ledgerEntries: TallyLedgerEntry[];
  inventoryEntries: TallyInventoryEntry[];
  partyGstin: string | null;
  placeOfSupply: string | null;
  partyGstRegistrationType?: string | null;
  gstRegistration?: string | null;
  currencyCode?: string | null;
  exchangeRate?: number | null;
  isReverseChargeApplicable?: boolean | null;
  irn?: string | null;
  irnAckNumber?: string | null;
  irnAckDate?: string | null;
  isIrnCancelled?: boolean | null;
  irnCancelDate?: string | null;
  irnCancelReason?: string | null;
  irnCancelCode?: string | null;
  priceLevel?: string | null;
  buyerOrderNumber?: string | null;
  buyerOrderDate?: string | null;
  buyerName?: string | null;
  buyerAddress?: string | null;
  consigneeName?: string | null;
  consigneeGstin?: string | null;
  consigneeState?: string | null;
  consigneePincode?: string | null;
  consigneeCountry?: string | null;
  dispatchFromName?: string | null;
  dispatchFromAddress?: string | null;
  dispatchFromState?: string | null;
  dispatchFromPincode?: string | null;
  dispatchFromPlace?: string | null;
  transporterName?: string | null;
  finalDestination?: string | null;
  dueDateOfPayment?: string | null;
  deliveryNoteNumber?: string | null;
  deliveryNoteDate?: string | null;
  dispatchDocNumber?: string | null;
  effectiveDate?: string | null;
  referenceDate?: string | null;
  partyMailingName?: string | null;
  partyPincode?: string | null;
  partyState?: string | null;
  billOfEntryNumber?: string | null;
  billOfEntryDate?: string | null;
  portCode?: string | null;
  placeOfReceiptByShipper?: string | null;
  portOfLoading?: string | null;
  portOfDischarge?: string | null;
  vesselFlightNumber?: string | null;
  countryOfDestination?: string | null;
  carrierNameAgent?: string | null;
  lorryReceiptNumber?: string | null;
  billOfLadingNumber?: string | null;
  billOfLadingDate?: string | null;
  eWayBillApplicable?: boolean | null;
  eWayBillExcluded?: boolean | null;
  gstSupplyType?: string | null;
  tcsAdjustmentType?: string | null;
  gstNotExported?: boolean | null;
  costCentreName?: string | null;
  partyAddress?: string | null;
  consigneeCity?: string | null;
  otherReference?: string | null;
  partyOrderNumber?: string | null;
  partyOrderDate?: string | null;
  shippingBillNumber?: string | null;
  shippingBillDate?: string | null;
}

/**
 * Mirrors backend/src/tally/interfaces/tally.interfaces.ts's TallyVoucherType —
 * added 2026-12-04 for VoucherFunctionCard's client-side reserved-behavior
 * resolution (see voucherTypeResolver.ts). Only the fields that resolution
 * needs (name/parent/reservedName), same "minimal shape duplicated, not the
 * backend's full interface" convention as TallyStockItem above — alterId/
 * masterId/numberingMethod/isDeemedPositive aren't read here.
 */
export interface TallyVoucherType {
  name: string;
  parent: string | null;
  reservedName?: string | null;
}

/** Job types the backend can turn into a Zoho-import-ready Excel download —
 *  mirrors ExtractionsService.getExcelResult's supported types. VOUCHERS is
 *  included even though only 4 of its many voucherType values actually have
 *  a matching Zoho template (Sales/Purchase/Credit Note/Stock Journal) — an
 *  unsupported type surfaces the backend's own clear error on download
 *  rather than being pre-filtered here from incomplete client-side info. */
export const EXCEL_EXPORTABLE_TYPES: ExtractableType[] = [
  'LEDGERS',
  'STOCK_ITEMS',
  'COST_CENTRES',
  'VOUCHERS',
];

export interface ExtractionJob {
  id: string;
  type: ExtractableType;
  status: 'PENDING' | 'SUCCESS' | 'FAILED';
  company: string | null;
  params: unknown;
  recordCount: number | null;
  durationMs: number | null;
  error: string | null;
  /** Cumulative record count across every batch/chunk fetched so far, while
   *  still PENDING — null once terminal (recordCount is the final total
   *  from then on). See ExtractionJob.recordsSoFar's doc comment in the
   *  backend Prisma schema for the full "extracted so far" story. */
  recordsSoFar: number | null;
  /** Human-readable detail behind recordsSoFar, e.g. "batch 3/12 (...): 40
   *  record(s) in 210ms, 120/430 total so far". Null once terminal. */
  progress: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TallyProbeResult {
  reachable: true;
  companies: string[];
  durationMs: number;
}

export type BulkExportStepKey =
  | 'GROUPS'
  | 'LEDGERS'
  | 'STOCK_ITEMS'
  | 'COST_CENTRES'
  | 'VOUCHERS_SALES'
  | 'VOUCHERS_PURCHASE'
  | 'VOUCHERS_CREDIT_NOTE'
  | 'VOUCHERS_STOCK_JOURNAL'
  | 'GENERATE_EXCEL'
  | 'ZIP';

export interface BulkExportStep {
  key: BulkExportStepKey;
  label: string;
  status: 'PENDING' | 'RUNNING' | 'SUCCESS' | 'FAILED';
  jobId?: string;
  recordCount?: number;
  /** Cumulative record count fetched so far, while this step is RUNNING —
   *  undefined once it reaches a terminal status (recordCount is the final
   *  total from then on). Lets the UI show "N records extracted so far"
   *  instead of a bare RUNNING pill with no detail. */
  recordsSoFar?: number;
  /** Human-readable detail behind recordsSoFar, e.g. "batch 3/12 (...): 40
   *  record(s) in 210ms, 120/430 total so far". */
  progress?: string;
  error?: string;
  startedAt?: string;
  finishedAt?: string;
}

/** Mirrors BulkExportService's PublicBulkExportRecord — the full
 *  "every Zoho template for this company, zipped" export's tracked status. */
export interface BulkExportRecord {
  id: string;
  company: string;
  fromDate: string;
  toDate: string;
  status: 'PENDING' | 'RUNNING' | 'SUCCESS' | 'FAILED';
  steps: BulkExportStep[];
  error?: string;
  filename?: string;
  sizeBytes?: number;
  createdAt: string;
  completedAt?: string;
}

// ── Auth ──────────────────────────────────────────────────────────────────

export const authApi = {
  register: (body: { email: string; password: string; name: string; orgName: string }) =>
    request<AuthResult>('POST', '/auth/register', { body, auth: false }),
  login: (body: { email: string; password: string }) =>
    request<AuthResult>('POST', '/auth/login', { body, auth: false }),
  me: () => request<{ sub: string; email: string; orgId: string }>('GET', '/auth/me'),
  /** Always resolves with the same generic message whether or not `email`
   *  matched a real account — the backend never reveals which (see
   *  AuthService.requestPasswordReset's doc comment). Emails a 4-digit code
   *  (in local dev, always "0000" — see AuthService.DEV_FIXED_OTP) rather
   *  than a clickable link, verified inline below. */
  requestPasswordReset: (email: string) =>
    request<{ message: string }>('POST', '/auth/request-password-reset', { body: { email }, auth: false }),
  resetPassword: (body: { email: string; otp: string; newPassword: string }) =>
    request<{ message: string }>('POST', '/auth/reset-password', { body, auth: false }),
};

// ── Connections (manual) ─────────────────────────────────────────────────

export const connectionsApi = {
  list: (search?: string) =>
    request<ConnectionSummary[]>('GET', `/connections${search ? `?search=${encodeURIComponent(search)}` : ''}`),
  create: (body: { label: string; defaultCompany?: string }) =>
    request<NewConnectionResult>('POST', '/connections', { body }),
  revoke: (id: string) => request<{ revoked: true }>('POST', `/connections/${id}/revoke`),
  rotateToken: (id: string) => request<NewConnectionResult>('POST', `/connections/${id}/rotate-token`),
  delete: (id: string) => request<{ deleted: true }>('DELETE', `/connections/${id}`),
};

// ── Device pairing ────────────────────────────────────────────────────────

export const deviceAuthApi = {
  start: () => request<DeviceStartResult>('POST', '/connections/device/start', { body: {}, auth: false }),
  approve: (body: { userCode: string; label?: string; defaultCompany?: string }) =>
    request<DeviceApproveResult>('POST', '/connections/device/approve', { body }),
  poll: (deviceCode: string) =>
    request<DevicePollResult>('POST', '/connections/device/token', { body: { deviceCode }, auth: false }),
  /** Safe to poll repeatedly after approve() — never touches the bridge's own bearer token (that's poll()'s job). */
  status: (userCode: string) =>
    request<DeviceStatusResult>('GET', `/connections/device/status?userCode=${encodeURIComponent(userCode)}`),
};

// ── Tally direct (dev sanity checks — no bridge needed) ─────────────────────

export const tallyApi = {
  probe: () => request<TallyProbeResult>('GET', '/tally/probe'),
  companies: (fresh?: boolean) =>
    request<unknown[]>('GET', `/tally/companies${fresh ? '?fresh=true' : ''}`),
  ledgers: (params: { company: string; fromDate?: string; toDate?: string }) =>
    request<unknown[]>('GET', `/tally/ledgers?${qs(params)}`),
  stockItems: (params: { company: string; fromDate?: string; toDate?: string }) =>
    request<unknown[]>('GET', `/tally/stock-items?${qs(params)}`),
  groups: (params: { company: string }) => request<unknown[]>('GET', `/tally/groups?${qs(params)}`),
  vouchers: (params: { company: string; from: string; to: string; voucherType?: string }) =>
    request<unknown[]>('GET', `/tally/vouchers?${qs(params)}`),
  raw: (body: { reportName: string; company?: string; fromDate?: string; toDate?: string; voucherType?: string }) =>
    request<{ reportName: string; company: string | null; rawXml: string; bytes: number }>('POST', '/tally/raw', {
      body,
    }),
};

function qs(params: Record<string, string | undefined>): string {
  const usp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value) usp.set(key, value);
  }
  return usp.toString();
}

/**
 * Async counterpart of tallyApi's GET/POST routes above: queue → poll →
 * fetch, instead of the request blocking until Tally answers. Same shape as
 * extractionsApi, but no connectionId — dispatches straight to the backend's
 * own configured Tally. Probe isn't here: it's already a fast, no-retry
 * health check (see backend TALLY_PROBE_TIMEOUT_MS), not a long-running pull.
 */
export const tallyJobsApi = {
  create: (body: { type: ExtractableType; payload?: Record<string, unknown> }) =>
    request<{ id: string; status: string }>('POST', '/tally/jobs', { body }),
  status: (id: string) => request<ExtractionJob>('GET', `/tally/jobs/${id}`),
  result: (id: string) => request<unknown>('GET', `/tally/jobs/${id}/result`),
  /** The same job's result as a one-sheet .xlsx (dynamic columns, not a
   *  Zoho template) — only meaningful for a tabular (array) result; the
   *  backend rejects Probe/RAW-report jobs with a clear error instead of
   *  fabricating a one-row sheet. */
  excel: (id: string) => request<Blob>('GET', `/tally/jobs/${id}/excel`, { raw: true }),
};

// ── Extractions (job API) ────────────────────────────────────────────────

export const extractionsApi = {
  /** Recent jobs for the org, newest first — the persisted job history behind
   *  the UI's job list (server-backed, unlike the old session-only tracking). */
  list: (limit?: number) => request<ExtractionJob[]>('GET', `/extractions${limit ? `?limit=${limit}` : ''}`),
  create: (body: { connectionId: string; type: ExtractableType; payload?: Record<string, unknown> }) =>
    request<{ id: string; status: string }>('POST', '/extractions', { body }),
  fetchMaster: (body: { companyName: string; masterType: MasterType; fromDate?: string; toDate?: string }) =>
    request<{ id: string; status: string }>('POST', '/extractions/fetch-master', { body }),
  status: (id: string) => request<ExtractionJob>('GET', `/extractions/${id}`),
  result: (id: string) => request<unknown>('GET', `/extractions/${id}/result`),
  /**
   * Excel needs the Authorization header, so a plain <a href> won't work —
   * fetch as a blob and hand back an object URL to download/open. LEDGERS'
   * companion GROUPS job and VOUCHERS' companion STOCK_ITEMS job are
   * auto-resolved server-side (most recent successful match for the same
   * company) — `opts` only needs to be set to pin a specific older companion
   * run or pick a non-default `ledgerEntity`.
   */
  excel: (id: string, opts?: { groupsJobId?: string; itemsJobId?: string; ledgerEntity?: string }) => {
    const query = qs(opts ?? {});
    return request<Blob>('GET', `/extractions/${id}/excel${query ? `?${query}` : ''}`, { raw: true });
  },
  /** Removes a single job from history. The backend refuses this while the
   *  job is still PENDING. */
  remove: (id: string) => request<{ deleted: true }>('DELETE', `/extractions/${id}`),
};

/**
 * The full "every Zoho-mapped entity for this company, in one zip" export —
 * see backend BulkExportService's doc comment for the exact 8-fetch +
 * generate + zip step sequence. Same async job pattern as extractionsApi
 * (POST returns 202 + id immediately, poll status(), then download() once
 * status is SUCCESS).
 */
export const bulkExportApi = {
  start: (body: { companyName: string; fromDate: string; toDate: string }) =>
    request<{ id: string; status: string }>('POST', '/extractions/bulk-export', { body }),
  list: (limit?: number) =>
    request<BulkExportRecord[]>('GET', `/extractions/bulk-export${limit ? `?limit=${limit}` : ''}`),
  status: (id: string) => request<BulkExportRecord>('GET', `/extractions/bulk-export/${id}`),
  download: (id: string) =>
    request<Blob>('GET', `/extractions/bulk-export/${id}/download`, { raw: true }),
  /**
   * "Retry Failed Functions" — re-runs only the still-broken part of a
   * FAILED export (failed steps, plus anything left stuck PENDING from an
   * older run) without redoing already-successful steps. `steps` is
   * optional; the backend always computes the real retryable set itself and
   * intersects it with whatever's passed here, so the common case (the
   * button, no args) just means "retry everything that's actually still
   * broken."
   */
  retry: (id: string, steps?: BulkExportStepKey[]) =>
    request<{ id: string; status: string }>('POST', `/extractions/bulk-export/${id}/retry`, {
      body: steps ? { steps } : {},
    }),
  /** Removes an export from history (record + its .zip on disk). The
   *  backend refuses this while the export is still PENDING/RUNNING. */
  remove: (id: string) => request<{ deleted: true }>('DELETE', `/extractions/bulk-export/${id}`),
};

// ── Full Sync Explorer (raw extraction + Zoho mapping preview + debug export) ─

export type FullSyncRunStatus = 'NOT_STARTED' | 'RUNNING' | 'SUCCESS' | 'PARTIAL' | 'FAILED';

export interface FullSyncManifest {
  company: string;
  extractedAt: string;
  dateRange: { from: string; to: string };
  /** Record count per master type, plus a `VOUCHERS` total. A failed entity
   *  (see `failedEntities`) is counted as 0 here. */
  entityCounts: Record<string, number>;
  voucherTypeBreakdown: Record<string, number>;
  ttlSeconds: number;
  /** Entity types that failed to extract and were skipped, keyed by entity
   *  type with the error message — empty when everything succeeded. */
  failedEntities: Record<string, string>;
}

/** Live, mid-run progress — only present while status is RUNNING (a
 *  terminal status always carries a full `manifest` instead). Mirrors
 *  backend TallyFullSyncService's FullSyncProgress. */
export interface FullSyncProgress {
  /** Every function this run attempts, in extraction order. */
  functions: string[];
  /** Function names that have finished — succeeded OR failed-and-skipped;
   *  check the terminal manifest's `failedEntities` for which is which. */
  completed: string[];
  /** The function currently being fetched. */
  current: string;
}

export interface FullSyncStatus {
  status: FullSyncRunStatus;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  manifest?: FullSyncManifest;
  progress?: FullSyncProgress;
}

/** Mirrors backend zoho-entity.map.ts's ZohoEntityKey — the 9 Zoho templates
 *  this project can build. */
export type ZohoEntityKey =
  | 'COA'
  | 'CUSTOMER'
  | 'VENDOR'
  | 'ITEM'
  | 'COST_CENTRE'
  | 'INVOICE'
  | 'BILL'
  | 'CREDIT_NOTE'
  | 'STOCK_JOURNAL';

export interface MappedZohoEntity {
  /** The real Zoho template's full header list — includes columns nothing
   *  populates, not just the keys a mapped row happens to set. */
  headers: string[];
  rows: Array<Record<string, unknown>>;
}

/**
 * The `/tally/full-sync/*` family: extract every Tally master/voucher type
 * straight into Redis (raw, no Zoho shape yet), browse it, map it into the 9
 * Zoho templates for a field-coverage preview, and export one combined debug
 * workbook — see backend TallyFullSyncService's doc comment. Same
 * unauthenticated, direct-to-Tally posture as tallyApi/tallyJobsApi above (no
 * connectionId, no bridge).
 */
export const fullSyncApi = {
  /** Fire-and-forget — poll status() until it leaves RUNNING. A real run
   *  against a large company can take several minutes (verified live: ~8min
   *  for 13k+ vouchers). `resume: true` re-attempts only the entities that
   *  failed/weren't reached in the run being resumed, reusing everything
   *  else's already-cached data instead of starting over from scratch — see
   *  backend TallyFullSyncService.start's doc comment. */
  start: (params: { company?: string; fromDate?: string; toDate?: string; resume?: boolean }) =>
    request<{ status: 'RUNNING' }>(
      'POST',
      `/tally/full-sync?${qs({ ...params, resume: params.resume ? 'true' : undefined })}`,
    ),
  status: (company: string) =>
    request<FullSyncStatus>('GET', `/tally/full-sync/status?${qs({ company })}`),
  /** `entityType` must be one of status().manifest's entityCounts keys, or
   *  `VOUCHERS:<type>` from its voucherTypeBreakdown, or `COMPANY`. */
  data: (params: { company: string; entityType: string }) =>
    request<unknown>('GET', `/tally/full-sync/data?${qs(params)}`),
  /** All raw cached entities as ONE combined .xlsx (one sheet per
   *  function), zipped — zero Zoho involvement, unlike excel() below. */
  rawDataExcelZip: (company: string) =>
    request<Blob>('GET', `/tally/full-sync/data/excel-zip?${qs({ company })}`, { raw: true }),
  /** Computes and caches all 9 Zoho entities in one call — synchronous
   *  (pure in-memory transform over already-cached data, not a Tally call). */
  map: (company: string) =>
    request<Record<ZohoEntityKey, MappedZohoEntity>>(
      'POST',
      `/tally/full-sync/map?${qs({ company })}`,
    ),
  mappedData: (params: { company: string; entity: ZohoEntityKey }) =>
    request<MappedZohoEntity>('GET', `/tally/full-sync/mapped-data?${qs(params)}`),
  /** One Zoho entity's mapped rows written into its real template file —
   *  the per-function counterpart to excel() below. */
  mappedDataExcel: (params: { company: string; entity: ZohoEntityKey }) =>
    request<Blob>('GET', `/tally/full-sync/mapped-data/excel?${qs(params)}`, { raw: true }),
  /** All 9 Zoho entities at once, each its own real template file, bundled
   *  into one .zip — download every function in one go instead of one at a time. */
  mappedDataExcelAll: (company: string) =>
    request<Blob>('GET', `/tally/full-sync/mapped-data/excel-all?${qs({ company })}`, { raw: true }),
  /** One combined .xlsx: a sheet per raw function plus a sheet per Zoho
   *  template (computed on the fly if map() hasn't been run yet). */
  excel: (company: string) =>
    request<Blob>('POST', `/tally/full-sync/excel?${qs({ company })}`, { raw: true }),
};

export const healthApi = {
  infra: () => request<{ status: string }>('GET', '/health', { auth: false }),
  tally: () => request<{ status: string }>('GET', '/health/tally', { auth: false }),
};
