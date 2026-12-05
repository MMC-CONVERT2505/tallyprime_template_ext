import { useMemo } from 'react';
import type { TallyStockItem, TallyVoucher } from '../api';
import { VoucherTypeResolver } from '../voucherTypeResolver';
import { ErrorBanner } from './JsonView';
import { RunButton, useTallyJob } from './ui';
import { VoucherResultView } from './VoucherResultView';

/**
 * One dedicated "Debit Note"/"Credit Note"/"Bills"/etc. function card —
 * added 2026-12-04 at explicit request, replacing "type the voucher type
 * into a free-text field on the generic Vouchers card" with one button per
 * standard Tally voucher behavior (see STANDARD_VOUCHER_FUNCTIONS below).
 *
 * Deliberately reuses the EXISTING 'VOUCHERS' job UNCHANGED — same
 * useTallyJob hook, same backend endpoint, same EnvelopeBuilder/
 * TransactionExtractionService/response.parser.ts/voucher-debug-sheets
 * pipeline this project already fixed and tested (846 backend tests) for
 * the Debit Note extraction work. This component adds NOTHING to that
 * pipeline — it only decides, CLIENT-SIDE, which of the job's own returned
 * vouchers to display, after the fact. Zero backend changes, by design.
 *
 * `voucherType` is deliberately left UNSET on the job payload (fetches every
 * voucher type in range) rather than passed as this card's own reserved
 * behavior name — this is NOT a shortcut, it's required for correctness:
 * TransactionExtractionService.filterByVoucherType only does an EXACT,
 * case-insensitive match against a voucher's own literal VOUCHERTYPENAME, so
 * passing e.g. "Debit Note" there would silently return nothing for any
 * company that renamed that type (see TallyVoucherType.reservedName's own
 * doc comment for the live-confirmed incident: AJP IMPEX PRIVATE LIMITED
 * (From 25 ) has zero real vouchers literally typed "Sales"). Filtering by
 * RESOLVED reserved behavior afterward, via the SAME VoucherTypeResolver
 * port VoucherFunctionCard uses, is the only way to find every real voucher
 * actually behaving as this type regardless of what it's been renamed to —
 * and it costs nothing extra: the backend already fetches every voucher
 * type for the range regardless of what `voucherType` is set to (confirmed
 * live, documented in EnvelopeBuilder.buildVouchersRequest's own doc
 * comment — a server-side VOUCHERTYPENAME filter never actually narrowed
 * Tally's response), so this card's Tally-side cost is IDENTICAL to typing
 * the same name into the generic Vouchers card.
 *
 * No "Download Excel" button here, deliberately: GET /tally/jobs/:id/excel
 * builds its sheet from this job's own FULL cached result (every voucher
 * type in range, the backend has no idea about this card's client-side
 * filter) — offering a button here would silently download everything,
 * not just this type. Use the generic Vouchers card's own Excel download
 * (type this function's name into its Voucher type field) for a real
 * single-type export file.
 */
export function VoucherFunctionCard({
  label,
  reservedBehavior,
  company,
  fromDate,
  toDate,
  resolver,
  resolverReady,
  stockItems,
}: {
  label: string;
  reservedBehavior: string;
  company: string;
  fromDate: string;
  toDate: string;
  resolver: VoucherTypeResolver | null;
  /** True once the Voucher Types card has actually been run (even if its
   *  result is an empty array) — distinct from `resolver` being non-null,
   *  so "haven't run it yet" and "ran it, zero types" render differently. */
  resolverReady: boolean;
  stockItems?: TallyStockItem[];
}) {
  const job = useTallyJob<TallyVoucher[]>('VOUCHERS');

  const matchedTypeNames = useMemo(() => {
    if (!resolver || !job.result) return [];
    const names = new Set<string>();
    for (const v of job.result) {
      if (v.voucherType && resolver.resolveReservedBehavior(v.voucherType) === reservedBehavior) {
        names.add(v.voucherType);
      }
    }
    return [...names].sort();
  }, [job.result, resolver, reservedBehavior]);

  const filtered = useMemo(() => {
    if (!job.result || !resolver) return null;
    return job.result.filter((v) => resolver.resolveReservedBehavior(v.voucherType) === reservedBehavior);
  }, [job.result, resolver, reservedBehavior]);

  return (
    <div className="card">
      <div className="card-header">
        <h3>{label}</h3>
        <RunButton
          busy={job.busy}
          status={job.status}
          onClick={() => void job.run({ company, from: fromDate, to: toDate })}
        />
      </div>
      {!resolverReady && (
        <p className="muted small">
          Run "Voucher Types" above first — this card resolves {label}'s real configured Tally type
          name(s) on this company (which may have been renamed) via its own RESERVEDNAME, the same
          fix already applied to the Invoice export.
        </p>
      )}
      <ErrorBanner message={job.error} />
      {resolverReady && job.result !== null && (
        <p className="muted small">
          {filtered?.length ?? 0} of {job.result.length} fetched voucher(s) resolve to "{reservedBehavior}"
          {matchedTypeNames.length > 0
            ? ` — real type name(s) on this company: ${matchedTypeNames.join(', ')}.`
            : resolver
              ? ` — this company has no Voucher Type configured with that reserved behavior (not an error; a legitimate zero).`
              : ''}
        </p>
      )}
      {filtered !== null && <VoucherResultView vouchers={filtered} stockItems={stockItems} />}
    </div>
  );
}

/**
 * TallyPrime's own standard "reserved behavior" voucher types — the same
 * RESERVEDNAME values VoucherTypeResolver resolves TO, not any company's own
 * literal (possibly renamed) type names. "Bills" (Purchase) and Debit
 * Note/Credit Note were explicitly requested; the rest are TallyPrime's
 * other standard accounting/inventory/order voucher types, included for the
 * same "individual function, like the others already in Direct Tally" reason
 * — each is a zero-cost, independently-run card until its own Run button is
 * clicked (same philosophy as every other Direct Tally card on this page).
 */
export const STANDARD_VOUCHER_FUNCTIONS: { reservedBehavior: string; label: string }[] = [
  { reservedBehavior: 'Sales', label: 'Sales' },
  { reservedBehavior: 'Purchase', label: 'Bills (Purchase)' },
  { reservedBehavior: 'Credit Note', label: 'Credit Note' },
  { reservedBehavior: 'Debit Note', label: 'Debit Note' },
  { reservedBehavior: 'Payment', label: 'Payment' },
  { reservedBehavior: 'Receipt', label: 'Receipt' },
  { reservedBehavior: 'Journal', label: 'Journal' },
  { reservedBehavior: 'Contra', label: 'Contra' },
  { reservedBehavior: 'Sales Order', label: 'Sales Order' },
  { reservedBehavior: 'Purchase Order', label: 'Purchase Order' },
  { reservedBehavior: 'Stock Journal', label: 'Stock Journal' },
  { reservedBehavior: 'Delivery Note', label: 'Delivery Note' },
  { reservedBehavior: 'Receipt Note', label: 'Receipt Note' },
];
