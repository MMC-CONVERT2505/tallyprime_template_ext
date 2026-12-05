import { ExtractionType } from '@prisma/client';
import { TunnelAction } from '../tunnel/tunnel-protocol';

/** Which ExtractionType values are queueable as an async job — every value
 *  ExtractionType has, since this project is extraction-only (no writes). */
export const EXTRACTABLE_TYPES = [
  ExtractionType.COMPANIES,
  ExtractionType.LEDGERS,
  ExtractionType.STOCK_ITEMS,
  ExtractionType.GROUPS,
  ExtractionType.COST_CENTRES,
  ExtractionType.VOUCHERS,
  ExtractionType.RAW,
  // Added 2026-11-04 so every master type TallyDirectPanel offers can be
  // tested individually as a queued job (no full Full Sync run needed) — see
  // TUNNEL_ACTIONS' matching addition.
  ExtractionType.STOCK_GROUPS,
  ExtractionType.STOCK_CATEGORIES,
  ExtractionType.UNITS,
  ExtractionType.CURRENCIES,
  ExtractionType.GODOWNS,
  ExtractionType.COST_CATEGORIES,
  ExtractionType.VOUCHER_TYPES,
  // Added 2026-11-13, reworked twice the same day — see DERIVED_LEDGER_TYPES'
  // doc comment below. COA was briefly dropped (Zoho-mapped version had no
  // raw-Tally meaning once the user wanted native field data, not Zoho
  // sheets) then brought back as a genuinely raw function: every Ledger
  // enriched with its resolved `under` (see TallyLedger.under's doc
  // comment) — the same "Under: X (Y)" hierarchy Tally's own ledger
  // screen shows, just native fields instead of Zoho's "Account Name"/
  // "Parent Account" columns.
  ExtractionType.COA,
  ExtractionType.CUSTOMER,
  ExtractionType.VENDOR,
  // Added 2026-11-17 — see DERIVED_VOUCHER_TYPES' doc comment below.
  ExtractionType.INVOICE,
] as const;

export type ExtractableType = (typeof EXTRACTABLE_TYPES)[number];

/**
 * The subset of EXTRACTABLE_TYPES that are DERIVED from Ledgers+Groups
 * rather than a single Tally Collection the way every other ExtractableType
 * is — all three fetch Ledgers+Groups directly and cross-reference them via
 * GroupHierarchyResolver, returning RAW TallyLedger objects (every native
 * field this project already extracts — GSTIN, Master ID, TDS/MSME/contact
 * fields, ...), NOT reshaped into any Zoho column scheme:
 *   - COA: every ledger, each enriched with its resolved `under`.
 *   - CUSTOMER/VENDOR: filtered to ledgers whose parent resolves to Sundry
 *     Debtors/Sundry Creditors (no enrichment beyond what getLedgers
 *     already returns).
 * These have no TunnelAction (see TYPE_TO_ACTION below — deliberately NOT
 * exhaustive over all of ExtractableType) because the Ledgers+Groups
 * cross-reference happens here on this backend, not on a remote connector
 * agent — ExtractionsProcessor.dispatch special-cases these BEFORE ever
 * calling toTunnelAction, and rejects them outright for agent-mode jobs
 * (local Tally Direct only, for now — see that method's doc comment).
 */
export const DERIVED_LEDGER_TYPES = [
  ExtractionType.COA,
  ExtractionType.CUSTOMER,
  ExtractionType.VENDOR,
] as const;

export type DerivedLedgerType = (typeof DERIVED_LEDGER_TYPES)[number];

/** Takes the full ExtractionType (not just ExtractableType) so callers can
 *  pass an ExtractionJob's own `type` column straight through — that column
 *  also carries FULL_SYNC, which is never queueable as an individual job but
 *  is still a real ExtractionType value this function must safely reject. */
export function isDerivedLedgerType(type: ExtractionType): type is DerivedLedgerType {
  return (DERIVED_LEDGER_TYPES as readonly ExtractionType[]).includes(type);
}

/**
 * INVOICE — Tally Direct's own Zoho-mapped Invoice export, added 2026-11-17
 * at the user's explicit request to NOT require a Full Sync run first. Same
 * "derived, computed on this backend from other Tally Collections, no
 * TunnelAction of its own" shape as DERIVED_LEDGER_TYPES above, but sourced
 * from Vouchers+VoucherTypes+StockItems instead of Ledgers+Groups: fetches
 * every real voucher in the requested range, keeps only the ones whose
 * VoucherTypeHierarchyResolver.resolveReservedBehavior resolves to 'Sales'
 * (the same RESERVEDNAME-walk this project's Full Sync pipeline already uses
 * — see full-sync-mapping.service.ts's VOUCHER_TYPE_BY_ENTITY), then reshapes
 * them with the exact same InvoiceMapper Full Sync uses, so the two paths
 * can never silently drift apart. See
 * ExtractionsProcessor.dispatchDerivedVouchers.
 */
export const DERIVED_VOUCHER_TYPES = [ExtractionType.INVOICE] as const;

export type DerivedVoucherType = (typeof DERIVED_VOUCHER_TYPES)[number];

export function isDerivedVoucherType(type: ExtractionType): type is DerivedVoucherType {
  return (DERIVED_VOUCHER_TYPES as readonly ExtractionType[]).includes(type);
}

/** The subset of EXTRACTABLE_TYPES that are Tally masters (not transactional
 *  vouchers, not the RAW escape hatch) — what POST /extractions/fetch-master
 *  accepts as `masterType`. */
export const MASTER_EXTRACTABLE_TYPES = [
  ExtractionType.COMPANIES,
  ExtractionType.LEDGERS,
  ExtractionType.STOCK_ITEMS,
  ExtractionType.GROUPS,
  ExtractionType.COST_CENTRES,
] as const;

export type MasterExtractableType = (typeof MASTER_EXTRACTABLE_TYPES)[number];

const TYPE_TO_ACTION: Record<
  Exclude<ExtractableType, DerivedLedgerType | DerivedVoucherType>,
  TunnelAction
> = {
  [ExtractionType.COMPANIES]: 'companies',
  [ExtractionType.LEDGERS]: 'ledgers',
  [ExtractionType.STOCK_ITEMS]: 'stockItems',
  [ExtractionType.GROUPS]: 'groups',
  [ExtractionType.COST_CENTRES]: 'costCentres',
  [ExtractionType.VOUCHERS]: 'vouchers',
  [ExtractionType.RAW]: 'raw',
  [ExtractionType.STOCK_GROUPS]: 'stockGroups',
  [ExtractionType.STOCK_CATEGORIES]: 'stockCategories',
  [ExtractionType.UNITS]: 'units',
  [ExtractionType.CURRENCIES]: 'currencies',
  [ExtractionType.GODOWNS]: 'godowns',
  [ExtractionType.COST_CATEGORIES]: 'costCategories',
  [ExtractionType.VOUCHER_TYPES]: 'voucherTypes',
};

/** Only valid for a non-derived type — see isDerivedLedgerType/
 *  isDerivedVoucherType's doc comments; callers must branch on both FIRST
 *  (ExtractionsProcessor.dispatch does). */
export function toTunnelAction(
  type: Exclude<ExtractableType, DerivedLedgerType | DerivedVoucherType>,
): TunnelAction {
  return TYPE_TO_ACTION[type];
}
