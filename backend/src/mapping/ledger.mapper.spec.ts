import { TallyLedger } from '../tally/interfaces/tally.interfaces';
import { GroupHierarchyResolver } from './group-hierarchy.resolver';
import { LedgerMapper } from './ledger.mapper';

describe('LedgerMapper', () => {
  const hierarchy = new GroupHierarchyResolver([
    { name: 'Employee', parent: 'Current Liabilities' },
    { name: 'Local Sales', parent: 'Sales Accounts' },
    // Real standard-group pair, VERIFIED live against this company's own
    // Tally UI (the bank ledger screenshot's "Under: Bank Accounts /
    // (Current Assets)") — used by the 'Under' column tests below.
    { name: 'Bank Accounts', parent: 'Current Assets' },
  ]);
  const mapper = new LedgerMapper(hierarchy);

  const enrichmentFieldsBlank = {
    gstin: null,
    gstRegistrationType: null,
    gstPlaceOfSupply: null,
    panNumber: null,
    email: null,
    phone: null,
    mobile: null,
    billingAddress: null,
    billingState: null,
    billingCountry: null,
    billingPincode: null,
    bankName: null,
    bankAccountNumber: null,
    website: null,
    creditLimit: null,
    contactPersonName: null,
    mailingName: null,
    creditPeriod: null,
  };

  const ledger = (overrides: Partial<TallyLedger>): TallyLedger => ({
    name: 'Unnamed',
    parent: null,
    description: null,
    openingBalance: null,
    closingBalance: null,
    alterId: 1,
    reservedName: null,
    ...enrichmentFieldsBlank,
    ...overrides,
  });

  it('excludes ledgers whose direct parent is Sundry Debtors/Creditors/Duties & Taxes (Customer/Vendor/Tax territory)', () => {
    const rows = mapper.toAccountRows([
      ledger({
        name: 'ABC Traders',
        parent: 'Sundry Debtors',
        openingBalance: 0,
        closingBalance: 0,
        alterId: 1,
      }),
      ledger({
        name: 'XYZ Supplies',
        parent: 'Sundry Creditors',
        openingBalance: 0,
        closingBalance: 0,
        alterId: 2,
      }),
      ledger({
        name: 'CGST',
        parent: 'Duties & Taxes',
        openingBalance: 0,
        closingBalance: 0,
        alterId: 3,
      }),
      ledger({
        name: 'Cash',
        parent: 'Cash-in-Hand',
        openingBalance: 0,
        closingBalance: 0,
        alterId: 4,
      }),
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0]['Account Name']).toBe('Cash');
  });

  it('resolves a custom sub-group through the hierarchy to its Account Type', () => {
    const [row] = mapper.toAccountRows([
      ledger({ name: 'Aaina Sinha', parent: 'Employee', openingBalance: 0, closingBalance: 0 }),
    ]);
    expect(row['Account Type']).toBe('Other Current Liability'); // Employee -> Current Liabilities
    expect(row['Parent Account']).toBe('Employee'); // raw Tally parent, not the resolved standard group
  });

  it('maps a Bank Accounts ledger to Account Type "Bank" with the balance in the single Opening Balance column', () => {
    const [row] = mapper.toAccountRows([
      ledger({
        name: 'HDFC Current A/c',
        parent: 'Bank Accounts',
        openingBalance: -50000,
        closingBalance: -40000,
      }),
    ]);
    expect(row['Account Type']).toBe('Bank');
    // The real COA.xlsx template has one Opening Balance column for every
    // account type — no split "Payment Account OB" column exists.
    expect(row['Opening Balance']).toBe(50000);
    expect(row['Debit or Credit']).toBe('Debit'); // negative = Debit, per the reference tool's own convention
  });

  it('maps a non-bank ledger balance to Opening Balance with the correct Debit/Credit split', () => {
    const [row] = mapper.toAccountRows([
      ledger({
        name: 'Local Sales',
        parent: 'Sales Accounts',
        openingBalance: 10000,
        closingBalance: 10000,
      }),
    ]);
    expect(row['Account Type']).toBe('Income');
    expect(row['Opening Balance']).toBe(10000);
    expect(row['Debit or Credit']).toBe('Credit');
  });

  it('falls back to the default Account Type for a group with no resolvable standard ancestor', () => {
    const [row] = mapper.toAccountRows([
      ledger({ name: 'Mystery Ledger', parent: 'Totally Unknown Group' }),
    ]);
    expect(row['Account Type']).toBe('Other Current Liability');
    expect(row['Opening Balance']).toBe('');
    expect(row['Debit or Credit']).toBe('');
  });

  it('passes through Description when present, and leaves the no-Tally-source columns blank', () => {
    const [row] = mapper.toAccountRows([
      ledger({
        name: 'Cash',
        parent: 'Cash-in-Hand',
        description: 'Petty cash float',
        openingBalance: 0,
        closingBalance: 0,
      }),
    ]);
    expect(row.Description).toBe('Petty cash float');
    expect(row['Account Code']).toBe('');
    expect(row['Account #']).toBe('');
    expect(row.Currency).toBe('INR');
  });

  // The columns below were added 2026-11-10 after a user report that this
  // exact data was already on TallyLedger but never reached the COA sheet
  // they actually review — see ZohoAccountRow's doc comment.
  describe('COA review columns (Master ID, Under, HSN/GST classification, bank configuration)', () => {
    it("builds 'Under' as Tally's own 'Parent (Grandparent)' display, distinct from the raw single-level 'Parent Account' column", () => {
      const [row] = mapper.toAccountRows([
        ledger({ name: 'AU SF BANK A/C-2502263464485927', parent: 'Bank Accounts', masterId: 38264 }),
      ]);
      expect(row['Parent Account']).toBe('Bank Accounts');
      expect(row.Under).toBe('Bank Accounts (Current Assets)');
    });

    it("falls back to the bare parent name for 'Under' when that parent has no parent of its own in this company's Group extract", () => {
      const [row] = mapper.toAccountRows([ledger({ name: 'Cash', parent: 'Cash-in-Hand' })]);
      expect(row.Under).toBe('Cash-in-Hand');
    });

    it("leaves 'Under' blank for a ledger with no parent at all", () => {
      const [row] = mapper.toAccountRows([ledger({ name: 'Orphan' })]);
      expect(row.Under).toBe('');
    });

    // VERIFIED live 2026-11-10 against the real Ledger "20101 10 AMP 1 WAY
    // SWITCH -FIANA" (MasterID 2559) — exact values from a direct TDL probe,
    // matching its "Ledger Alteration" screen: HSN/SAC Details "Specify
    // Details Here", HSN/SAC "8536", Description "SOCKET", GST Rate Details
    // "Specify Details Here", Taxability Type "Taxable", GST Rate "28 %",
    // Type of Supply "Services".
    it('surfaces Master ID, HSN/SAC and GST Rate classification (including the source-of-details labels) on the COA sheet', () => {
      const [row] = mapper.toAccountRows([
        ledger({
          name: '20101 10 AMP 1 WAY SWITCH -FIANA',
          parent: 'Local Sales',
          masterId: 2559,
          hsnCode: '8536',
          hsnDescription: 'SOCKET',
          hsnSourceOfDetails: 'Specify Details Here',
          gstTaxability: 'Taxable',
          gstRate: 28,
          gstSourceOfDetails: 'Specify Details Here',
          itemType: 'service',
          gstRateDetails: [
            { dutyHead: 'CGST', rate: 14 },
            { dutyHead: 'SGST/UTGST', rate: 14 },
            { dutyHead: 'IGST', rate: 28 },
            { dutyHead: 'Cess', rate: null },
          ],
        }),
      ]);
      expect(row['Master ID']).toBe(2559);
      expect(row['HSN/SAC Details']).toBe('Specify Details Here');
      expect(row['HSN/SAC']).toBe('8536');
      expect(row['HSN/SAC Description']).toBe('SOCKET');
      expect(row['GST Rate Details']).toBe('Specify Details Here');
      expect(row['Taxability Type']).toBe('Taxable');
      expect(row['GST Rate']).toBe(28);
      expect(row['GST Rate Breakdown']).toBe('CGST 14%, SGST/UTGST 14%, IGST 28%, Cess: N/A');
      expect(row['Type of Supply']).toBe('Services');
    });

    it("renders Type of Supply 'Goods' for itemType 'goods', and blank (not a stray string) when itemType is null", () => {
      const [goods] = mapper.toAccountRows([ledger({ name: 'A', parent: 'Local Sales', itemType: 'goods' })]);
      expect(goods['Type of Supply']).toBe('Goods');

      const [none] = mapper.toAccountRows([ledger({ name: 'B', parent: 'Local Sales', itemType: null })]);
      expect(none['Type of Supply']).toBe('');
    });

    it('leaves GST/HSN columns blank (not a thrown error) when a ledger carries no classification at all', () => {
      const [row] = mapper.toAccountRows([ledger({ name: 'Plain Expense Ledger', parent: 'Local Sales' })]);
      expect(row['Master ID']).toBe('');
      expect(row['HSN/SAC Details']).toBe('');
      expect(row['HSN/SAC']).toBe('');
      expect(row['GST Rate Details']).toBe('');
      expect(row['Taxability Type']).toBe('');
      expect(row['GST Rate']).toBe('');
      expect(row['GST Rate Breakdown']).toBe('');
    });

    // VERIFIED live against the real bank ledger "AU SF BANK
    // A/C-2502263464485927" (MasterID 38264): BRANCHNAME "Golf Course Road",
    // IFSCODE "AUBL0002634", SWIFTCODE "AUBLINBBXXX", BANKACCHOLDERNAME "AJP
    // IMPEX PVT LTD", BANKBSRCODE "002634" — this ledger's PAYMENTDETAILS.LIST
    // (the source of `bankName`/`bankAccountNumber`) was entirely empty, so
    // those two correctly stay blank alongside the populated flat fields,
    // not a sign the mapping is wrong.
    it("surfaces the ledger's own Bank Account Details configuration (IFSC/Branch/SWIFT/BSR/Account Holder) on the COA sheet", () => {
      const [row] = mapper.toAccountRows([
        ledger({
          name: 'AU SF BANK A/C-2502263464485927',
          parent: 'Bank Accounts',
          masterId: 38264,
          ifscCode: 'AUBL0002634',
          branchName: 'Golf Course Road',
          swiftCode: 'AUBLINBBXXX',
          bsrCode: '002634',
          accountHolderName: 'AJP IMPEX PVT LTD',
        }),
      ]);
      expect(row['IFSC Code']).toBe('AUBL0002634');
      expect(row.Branch).toBe('Golf Course Road');
      expect(row['SWIFT Code']).toBe('AUBLINBBXXX');
      expect(row['BSR Code']).toBe('002634');
      expect(row['Account Holder Name']).toBe('AJP IMPEX PVT LTD');
      expect(row['Bank Name']).toBe('');
      expect(row['Bank Account Number']).toBe('');
    });
  });
});
