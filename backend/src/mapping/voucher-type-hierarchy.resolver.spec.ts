import { VoucherTypeHierarchyResolver } from './voucher-type-hierarchy.resolver';

describe('VoucherTypeHierarchyResolver', () => {
  it('resolves a self-referential root type to its own RESERVEDNAME', () => {
    const resolver = new VoucherTypeHierarchyResolver([
      { name: 'Purchase', parent: 'Purchase', reservedName: 'Purchase' },
    ]);
    expect(resolver.resolveReservedBehavior('Purchase')).toBe('Purchase');
  });

  // Real live shape: AJP IMPEX PRIVATE LIMITED (From 25 ) renamed its
  // Sales-behavior type to "Invoice" (self-referential, RESERVEDNAME
  // "Sales") and built "TAX INVOICE" as a custom variant on top of it (own
  // RESERVEDNAME genuinely empty) — the exact bug this resolver exists to
  // fix (see TallyVoucherType.reservedName's doc comment).
  it('walks up a renamed standard type to find its real RESERVEDNAME behavior', () => {
    const resolver = new VoucherTypeHierarchyResolver([
      { name: 'Invoice', parent: 'Invoice', reservedName: 'Sales' },
      { name: 'TAX INVOICE', parent: 'Invoice', reservedName: '' },
    ]);
    expect(resolver.resolveReservedBehavior('Invoice')).toBe('Sales');
    expect(resolver.resolveReservedBehavior('TAX INVOICE')).toBe('Sales');
  });

  it('walks up multiple levels of custom variants', () => {
    const resolver = new VoucherTypeHierarchyResolver([
      { name: 'Invoice', parent: 'Invoice', reservedName: 'Sales' },
      { name: 'Invoice Before Booked', parent: 'Invoice', reservedName: '' },
    ]);
    expect(resolver.resolveReservedBehavior('Invoice Before Booked')).toBe('Sales');
  });

  // Real live shape: "Credit Note-1" is the self-referential root
  // (RESERVEDNAME "Credit Note"), while "Credit Note" itself points TO it
  // as its own parent — backwards from the usual "custom type points at the
  // standard one" direction, but the same resolution logic handles it
  // correctly either way.
  it('resolves correctly when the standard-sounding name is the child, not the root', () => {
    const resolver = new VoucherTypeHierarchyResolver([
      { name: 'Credit Note-1', parent: 'Credit Note-1', reservedName: 'Credit Note' },
      { name: 'Credit Note', parent: 'Credit Note-1', reservedName: '' },
    ]);
    expect(resolver.resolveReservedBehavior('Credit Note')).toBe('Credit Note');
    expect(resolver.resolveReservedBehavior('Credit Note-1')).toBe('Credit Note');
  });

  it('returns null for a name absent from this company\'s Voucher Type extract', () => {
    const resolver = new VoucherTypeHierarchyResolver([]);
    expect(resolver.resolveReservedBehavior('Unknown Type')).toBeNull();
  });

  it('returns null for a null input', () => {
    const resolver = new VoucherTypeHierarchyResolver([]);
    expect(resolver.resolveReservedBehavior(null)).toBeNull();
  });

  it('returns null when the whole chain never sets a RESERVEDNAME (defensive — should not happen in real Tally data)', () => {
    const resolver = new VoucherTypeHierarchyResolver([
      { name: 'Mystery Type', parent: 'Also Unknown', reservedName: null },
    ]);
    expect(resolver.resolveReservedBehavior('Mystery Type')).toBeNull();
  });

  it('does not infinite-loop on a cyclic parent chain (defensive — should never happen in real Tally data)', () => {
    const resolver = new VoucherTypeHierarchyResolver([
      { name: 'A', parent: 'B', reservedName: null },
      { name: 'B', parent: 'A', reservedName: null },
    ]);
    expect(resolver.resolveReservedBehavior('A')).toBeNull();
  });
});
