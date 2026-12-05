import { TallyVoucherType } from '../tally/interfaces/tally.interfaces';

/**
 * Resolves any Voucher Type name (standard or a company's own renamed/custom
 * variant) to Tally's TRUE, non-renameable behavior — the RESERVEDNAME
 * attribute on the self-referential root of its Parent chain. See
 * TallyVoucherType.reservedName's doc comment for the live-confirmed bug
 * this exists to fix: this project's Invoice/Bill/Credit Note/Stock Journal
 * export previously matched a voucher's own type NAME against a hardcoded
 * literal ("Sales"/"Purchase"/...), silently excluding every voucher whose
 * type had been renamed or was a custom variant based on one (AJP IMPEX
 * PRIVATE LIMITED (From 25 ) renamed its Sales-behavior type to "Invoice" —
 * zero real vouchers there are literally typed "Sales").
 *
 * Built from a full Voucher Type extraction for one company — construct
 * fresh per company, never shared/cached across companies, same convention
 * as GroupHierarchyResolver.
 */
export class VoucherTypeHierarchyResolver {
  private readonly byName = new Map<string, Pick<TallyVoucherType, 'parent' | 'reservedName'>>();

  constructor(voucherTypes: Pick<TallyVoucherType, 'name' | 'parent' | 'reservedName'>[]) {
    for (const vt of voucherTypes) {
      this.byName.set(vt.name, { parent: vt.parent, reservedName: vt.reservedName ?? null });
    }
  }

  /**
   * Walks the Parent chain from `name` (inclusive) looking for the first
   * node carrying a real RESERVEDNAME — that's always the self-referential
   * root (parent === name) for every real voucher type observed live, but
   * this doesn't assume that shape, just the first non-null value found.
   * Returns null when `name` isn't in this company's Voucher Type extract,
   * or the whole chain runs out without ever setting one (shouldn't happen
   * for a real standard-behavior-based type, but not fabricated here).
   */
  resolveReservedBehavior(name: string | null): string | null {
    if (!name) return null;

    const visited = new Set<string>();
    let current: string | null = name;
    while (current && !visited.has(current)) {
      const entry = this.byName.get(current);
      if (!entry) return null;
      if (entry.reservedName) return entry.reservedName;
      visited.add(current);
      current = entry.parent;
    }
    return null;
  }
}
