import type { TallyVoucherType } from './api';

/**
 * Frontend port of backend/src/mapping/voucher-type-hierarchy.resolver.ts's
 * VoucherTypeHierarchyResolver — same logic, ported rather than shared (no
 * shared frontend/backend module today, same convention as
 * VoucherResultView.tsx's own ports of voucher-debug-sheets.builder.ts).
 *
 * Resolves any Voucher Type NAME (standard or a company's own renamed/custom
 * variant) to Tally's TRUE, non-renameable behavior — the RESERVEDNAME
 * attribute on the self-referential root of its Parent chain. Exists so
 * VoucherFunctionCard's dedicated "Debit Note"/"Credit Note"/"Bills"/etc.
 * buttons find every real voucher actually behaving as that type, even when
 * a company has renamed it or built custom variants on top of it — see
 * TallyVoucherType.reservedName's doc comment (backend) for the live-
 * confirmed incident this guards against (AJP IMPEX PRIVATE LIMITED (From
 * 25 ) has zero real vouchers literally typed "Sales"; its real Sales-
 * behavior type is named "Invoice").
 */
export class VoucherTypeResolver {
  private readonly byName = new Map<string, { parent: string | null; reservedName: string | null }>();

  constructor(voucherTypes: TallyVoucherType[]) {
    for (const vt of voucherTypes) {
      this.byName.set(vt.name, { parent: vt.parent, reservedName: vt.reservedName ?? null });
    }
  }

  /** Walks the Parent chain from `name` (inclusive) to the first node
   *  carrying a real RESERVEDNAME — see the backend original's doc comment
   *  for why this isn't assumed to always be exactly one hop. Returns null
   *  when `name` isn't in this company's Voucher Type extract, or the chain
   *  runs out without ever setting one. */
  resolveReservedBehavior(name: string | null | undefined): string | null {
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
