import { buildVoucherDebugSheets } from './voucher-debug-sheets.builder';
import { TallyVoucher } from '../tally/interfaces/tally.interfaces';

function baseVoucher(overrides: Partial<TallyVoucher> = {}): TallyVoucher {
  return {
    date: '20260401',
    voucherType: 'Purchase',
    voucherNumber: 'AJP/26-27/347',
    partyLedgerName: 'RAYJON ENTERPRISES',
    narration: null,
    reference: null,
    alterId: 686793,
    ledgerEntries: [],
    inventoryEntries: [],
    partyGstin: null,
    placeOfSupply: null,
    partyGstRegistrationType: null,
    gstRegistration: null,
    currencyCode: 'INR',
    exchangeRate: null,
    ...overrides,
  };
}

// CHANGED 2026-11-21 at explicit request — this used to return 3 separately-
// normalized sheets (Voucher Header/Ledger Entries/Inventory Entries); the
// user wanted one file/one table instead, so it now returns exactly ONE
// sheet, one row per (voucher, inventory line) — see this file's own doc
// comment for the full design (ledger entries can't share that row grain,
// so they're represented as Bill Type/Name/Credit Days/Due Date/Amount
// columns from the first bill-carrying ledger entry, plus a readable
// "Ledger Entries" text summary of every posting, never a raw blob).
describe('buildVoucherDebugSheets', () => {
  it('returns exactly one sheet', () => {
    const sheets = buildVoucherDebugSheets([baseVoucher()]);
    expect(sheets).toHaveLength(1);
    expect(sheets[0].name).toBe('Vouchers');
  });

  it('emits one row per inventory line, repeating every voucher-level field on each', () => {
    const voucher = baseVoucher({
      voucherNumber: 'AJP/CN/1',
      narration: 'INVOICE IN CURRENT DATE',
      inventoryEntries: [
        { stockItemName: 'Toilet Roll', quantity: 100, rate: 18, amount: -1800, discountPercent: 0, accountLedgerName: 'GST INTER-STATE SALE', rateUnit: 'Pcs.' },
        { stockItemName: 'Tissue Box', quantity: 28, rate: 35, amount: -980, discountPercent: 0, accountLedgerName: 'GST INTER-STATE SALE', rateUnit: 'Pcs.' },
      ],
    });
    const [sheet] = buildVoucherDebugSheets([voucher]);
    expect(sheet.rows).toHaveLength(2);
    expect(sheet.rows.every((r) => r['Voucher Key'] === sheet.rows[0]['Voucher Key'])).toBe(true);
    expect(sheet.rows.every((r) => r.narration === 'INVOICE IN CURRENT DATE')).toBe(true);
    expect(sheet.rows[0]['Stock Item Name']).toBe('Toilet Roll');
    expect(sheet.rows[0].Quantity).toBe(100);
    expect(sheet.rows[1]['Stock Item Name']).toBe('Tissue Box');
    expect(sheet.rows[1].Quantity).toBe(28);
  });

  it('emits exactly one row (item columns blank) for a voucher with no inventory lines — never dropped', () => {
    const voucher = baseVoucher({ inventoryEntries: [] });
    const [sheet] = buildVoucherDebugSheets([voucher]);
    expect(sheet.rows).toHaveLength(1);
    expect(sheet.rows[0]['Stock Item Name']).toBeNull();
    expect(sheet.rows[0].Quantity).toBeNull();
  });

  it('pulls Bill Type/Bill Name/Bill Credit Days/Due Date/Bill Amount from the first ledger entry that actually carries a bill allocation, repeated on every item row', () => {
    const voucher = baseVoucher({
      date: '20260401',
      ledgerEntries: [
        {
          ledgerName: 'Cargo Flash Infotech Pvt Ltd',
          amount: 5065.3,
          isDeemedPositive: true,
          isDebit: false,
          billCreditPeriodDays: 30,
          billAllocations: [
            { name: 'AJP/24-25/2602', amount: 5065.3, billType: 'Agst Ref', billCreditPeriodDays: 30 },
          ],
        },
        {
          ledgerName: 'GST INTER-STATE SALE',
          amount: -4292.63,
          isDeemedPositive: true,
          isDebit: true,
          billCreditPeriodDays: null,
          billAllocations: [],
        },
      ],
      inventoryEntries: [
        { stockItemName: 'Toilet Roll', quantity: 100, rate: 18, amount: -1800, discountPercent: 0, accountLedgerName: 'GST INTER-STATE SALE' },
        { stockItemName: 'Tissue Box', quantity: 28, rate: 35, amount: -980, discountPercent: 0, accountLedgerName: 'GST INTER-STATE SALE' },
      ],
    });
    const [sheet] = buildVoucherDebugSheets([voucher]);
    for (const row of sheet.rows) {
      expect(row['Bill Type']).toBe('Agst Ref');
      expect(row['Bill Name']).toBe('AJP/24-25/2602');
      expect(row['Bill Credit Days']).toBe(30);
      expect(row['Bill Amount']).toBe(5065.3);
      const dueDate = row['Due Date'] as Date;
      expect(dueDate).toBeInstanceOf(Date);
      expect(dueDate.toISOString().slice(0, 10)).toBe('2026-05-01');
    }
  });

  it('leaves Bill Type/Name/Credit Days/Due Date/Amount null when no ledger entry carries a bill allocation', () => {
    const voucher = baseVoucher({
      ledgerEntries: [
        { ledgerName: 'Local Gst Purchase', amount: -39600, isDeemedPositive: true, isDebit: true, billCreditPeriodDays: null, billAllocations: [] },
      ],
    });
    const [sheet] = buildVoucherDebugSheets([voucher]);
    expect(sheet.rows[0]['Bill Type']).toBeNull();
    expect(sheet.rows[0]['Bill Name']).toBeNull();
    expect(sheet.rows[0]['Due Date']).toBeNull();
    expect(sheet.rows[0]['Bill Amount']).toBeNull();
  });

  it('summarizes EVERY ledger entry as readable text in the "Ledger Entries" column, not a raw blob, including bill allocation info', () => {
    const voucher = baseVoucher({
      ledgerEntries: [
        {
          ledgerName: 'Cargo Flash Infotech Pvt Ltd',
          amount: 5065.3,
          isDeemedPositive: true,
          isDebit: false,
          billCreditPeriodDays: 30,
          billAllocations: [
            { name: 'AJP/24-25/2602', amount: 5065.3, billType: 'Agst Ref', billCreditPeriodDays: 30 },
          ],
        },
        {
          ledgerName: 'Output IGST @ 18%',
          amount: -772.67,
          isDeemedPositive: true,
          isDebit: true,
          billCreditPeriodDays: null,
          billAllocations: [],
        },
      ],
    });
    const [sheet] = buildVoucherDebugSheets([voucher]);
    expect(sheet.rows[0]['Ledger Entries']).toBe(
      'Cargo Flash Infotech Pvt Ltd: 5065.3 (Agst Ref AJP/24-25/2602); Output IGST @ 18%: -772.67',
    );
  });

  it('includes a ledger entry\'s own narration ("Provide Additional Descriptions for Ledgers") in the summary, not just ledger name/amount/bill info', () => {
    const voucher = baseVoucher({
      ledgerEntries: [
        {
          ledgerName: 'Electricity Expenses',
          amount: -3328,
          isDeemedPositive: true,
          isDebit: true,
          billCreditPeriodDays: null,
          billAllocations: [],
          narration: 'April bill, meter reading 4521',
        },
      ],
    });
    const [sheet] = buildVoucherDebugSheets([voucher]);
    expect(sheet.rows[0]['Ledger Entries']).toBe(
      'Electricity Expenses: -3328 [April bill, meter reading 4521]',
    );
  });

  it('sums CGST+SGST ledger entries into a "GST Amount" column with GST Kind \'GST\' (intra-state) — VERIFIED against the real Debit Note screenshot this feature was built from (DN/26-27/5, AJP IMPEX)', () => {
    const voucher = baseVoucher({
      voucherType: 'Debit Note',
      voucherNumber: 'DN/26-27/5',
      partyLedgerName: 'Lemon Tree Hotel , Sohna Road',
      ledgerEntries: [
        { ledgerName: 'Lemon Tree Hotel , Sohna Road', amount: -10879.6, isDeemedPositive: true, isDebit: false, billCreditPeriodDays: null },
        { ledgerName: 'Local Gst Sale', amount: 9220, isDeemedPositive: true, isDebit: true, billCreditPeriodDays: null },
        { ledgerName: 'Output CGST @ 9%', amount: 829.8, isDeemedPositive: true, isDebit: true, billCreditPeriodDays: null },
        { ledgerName: 'Output SGST @ 9%', amount: 829.8, isDeemedPositive: true, isDebit: true, billCreditPeriodDays: null },
      ],
    });
    const [sheet] = buildVoucherDebugSheets([voucher]);
    expect(sheet.rows[0]['GST Amount']).toBe(1659.6);
    expect(sheet.rows[0]['GST Kind']).toBe('GST');
  });

  it('reports GST Kind \'IGST\' for an inter-state ledger entry, and null GST Amount when no GST ledger is posted at all', () => {
    const igstVoucher = baseVoucher({
      ledgerEntries: [
        { ledgerName: 'Output IGST @ 18%', amount: -772.67, isDeemedPositive: true, isDebit: true, billCreditPeriodDays: null },
      ],
    });
    const [igstSheet] = buildVoucherDebugSheets([igstVoucher]);
    expect(igstSheet.rows[0]['GST Kind']).toBe('IGST');
    expect(igstSheet.rows[0]['GST Amount']).toBe(772.67);

    const noGstVoucher = baseVoucher({
      ledgerEntries: [
        { ledgerName: 'Electricity Expenses', amount: -3328, isDeemedPositive: true, isDebit: true, billCreditPeriodDays: null },
      ],
    });
    const [noGstSheet] = buildVoucherDebugSheets([noGstVoucher]);
    expect(noGstSheet.rows[0]['GST Amount']).toBeNull();
    expect(noGstSheet.rows[0]['GST Kind']).toBeNull();
  });

  it('groups rows from multiple vouchers correctly via distinct Voucher Key values', () => {
    const v1 = baseVoucher({ voucherNumber: 'AJP/26-27/1', alterId: 1 });
    const v2 = baseVoucher({ voucherNumber: 'AJP/26-27/2', alterId: 2 });
    const [sheet] = buildVoucherDebugSheets([v1, v2]);
    const keys = sheet.rows.map((r) => r['Voucher Key']);
    expect(new Set(keys).size).toBe(2);
    expect(keys[0]).not.toEqual(keys[1]);
  });

  it('includes every Inventory field the user asked for (Quantity/Rate/Per/Disc%/Item Amount/Account Ledger Name/Godown/Batch Name/Line Description)', () => {
    const voucher = baseVoucher({
      inventoryEntries: [
        {
          stockItemName: 'Toilet Roll _6 in 1',
          quantity: 150,
          rate: 60,
          amount: 9000,
          discountPercent: 0,
          accountLedgerName: 'Local Gst Purchase',
          rateUnit: 'Pack',
          godown: 'Main Location',
          batchName: 'Primary Batch',
          lineDescription: null,
        },
      ],
    });
    const [sheet] = buildVoucherDebugSheets([voucher]);
    expect(sheet.headers).toEqual(
      expect.arrayContaining([
        'Voucher Key',
        'Stock Item Name',
        'Quantity',
        'Rate',
        'Per',
        'Disc %',
        'Item Amount',
        'Account Ledger Name',
        'Godown',
        'Batch Name',
        'Line Description',
      ]),
    );
    expect(sheet.rows[0]).toMatchObject({
      'Stock Item Name': 'Toilet Roll _6 in 1',
      Quantity: 150,
      Rate: 60,
      Per: 'Pack',
      'Disc %': 0,
      'Item Amount': 9000,
      Godown: 'Main Location',
      'Batch Name': 'Primary Batch',
    });
  });

  it('falls back to a synthetic, visibly-marked key only when alterId is genuinely absent', () => {
    const voucher = baseVoucher({ alterId: null });
    const [sheet] = buildVoucherDebugSheets([voucher]);
    expect(String(sheet.rows[0]['Voucher Key'])).toContain('noAlterId-0');
  });

  it('joins HSN/SAC, GST Rate, GST Taxability and Type of Supply from the Stock Item master when stockItems is supplied, matched by name', () => {
    const voucher = baseVoucher({
      inventoryEntries: [
        { stockItemName: 'Toilet Roll _6 in 1', quantity: 150, rate: 60, amount: 9000, discountPercent: 0, accountLedgerName: 'Local Gst Purchase' },
      ],
    });
    const stockItems = [
      {
        name: 'Toilet Roll _6 in 1',
        parent: null,
        description: null,
        baseUnit: 'Pack',
        openingBalance: null,
        openingValue: null,
        closingBalance: null,
        closingValue: null,
        alterId: null,
        hsnCode: '48181000',
        gstRate: 18,
        gstTaxability: 'Taxable',
        itemType: 'goods' as const,
        typeOfSupply: 'Goods',
      },
    ];
    const [sheet] = buildVoucherDebugSheets([voucher], stockItems as any);
    expect(sheet.rows[0]).toMatchObject({
      'HSN/SAC': '48181000',
      'GST Rate %': 18,
      'GST Taxability': 'Taxable',
      'Type of Supply': 'Goods',
    });
  });

  it('omits the HSN/SAC/GST/Type-of-Supply columns entirely (not fabricated blanks) when no stockItems are supplied', () => {
    const voucher = baseVoucher({
      inventoryEntries: [
        { stockItemName: 'Toilet Roll _6 in 1', quantity: 150, rate: 60, amount: 9000, discountPercent: 0, accountLedgerName: 'Local Gst Purchase' },
      ],
    });
    const [sheet] = buildVoucherDebugSheets([voucher]);
    expect(sheet.headers).not.toContain('HSN/SAC');
    expect(sheet.rows[0]).not.toHaveProperty('HSN/SAC');
  });

  it('includes Cost Centre/Class and Ledger/Inventory Entry Count (voucher-level) on every row', () => {
    const voucher = baseVoucher({
      costCentreName: 'Electricity Expenses',
      ledgerEntries: [
        { ledgerName: 'Electricity Expenses', amount: -3328, isDeemedPositive: true, isDebit: true, billCreditPeriodDays: null, billAllocations: [] },
      ],
    });
    const [sheet] = buildVoucherDebugSheets([voucher]);
    expect(sheet.rows[0].costCentreName).toBe('Electricity Expenses');
    expect(sheet.rows[0]['Ledger Entry Count']).toBe(1);
    expect(sheet.rows[0]['Inventory Entry Count']).toBe(0);
  });

  it('uses the "(no records)" placeholder header instead of crashing on an empty sheet', () => {
    const [sheet] = buildVoucherDebugSheets([]);
    expect(sheet.rows).toHaveLength(0);
    expect(sheet.headers).toEqual(['(no records)']);
  });
});
