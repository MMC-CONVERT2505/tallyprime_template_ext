import { flattenAdditionalAddressesInRawRows } from './additional-address-columns.util';

describe('flattenAdditionalAddressesInRawRows', () => {
  it('splits a single real additionalAddresses entry into its own "..._1" columns, dropping the raw array key — real live shape (LAZZIZ AFAIR)', () => {
    const rows = [
      {
        name: 'Some Vendor',
        gstin: 'UNRELATED-TOP-LEVEL-GSTIN',
        additionalAddresses: [
          {
            addressName: 'LAZZIZ AFAIR',
            address: '6, Shopping Complex, 48,\nMalcha Marg,\nBlock C, Diplomatic Enclave,\nChanakyapuri,\nNew Delhi, Delhi 110021',
            state: 'Delhi',
            country: 'India',
            pincode: '110021',
            city: null,
            contactPerson: null,
            phone: null,
            mobile: null,
            fax: null,
            email: null,
            panNumber: null,
            tinNumber: null,
            cstNumber: null,
            gstin: '07AAFFF0306F1Z1',
            gstRegistrationType: 'Regular',
          },
        ],
      },
    ];
    const [row] = flattenAdditionalAddressesInRawRows(rows);
    expect(row).not.toHaveProperty('additionalAddresses');
    expect(row.additionalAddress_1).toBe(
      '6, Shopping Complex, 48,, Malcha Marg,, Block C, Diplomatic Enclave,, Chanakyapuri,, New Delhi, Delhi 110021',
    );
    expect(row.additionalCity_1).toBe('');
    expect(row.additionalState_1).toBe('Delhi');
    expect(row.additionalCountry_1).toBe('India');
    expect(row.additionalPincode_1).toBe('110021');
    expect(row.additionalGstin_1).toBe('07AAFFF0306F1Z1');
    expect(row.additionalGstRegistrationType_1).toBe('Regular');
    expect(row.additionalAddressName_1).toBe('LAZZIZ AFAIR');
    // No "...2" columns at all for a ledger with only one additional address.
    expect(row).not.toHaveProperty('additionalAddress_2');
    // The ledger's own top-level fields (unrelated to additionalAddresses)
    // pass through completely untouched.
    expect(row.name).toBe('Some Vendor');
    expect(row.gstin).toBe('UNRELATED-TOP-LEVEL-GSTIN');
  });

  it('gives each additional address its OWN numbered column set — never joins two addresses\' values into one cell (explicit correction: the first version of this fix used "; " joining, which is wrong)', () => {
    const rows = [
      {
        additionalAddresses: [
          { addressName: 'Branch A', city: 'Gurgaon', state: 'Haryana', gstin: 'GSTIN-A' },
          { addressName: 'Branch B', city: 'Lucknow', state: 'UP', gstin: 'GSTIN-B' },
        ],
      },
    ];
    const [row] = flattenAdditionalAddressesInRawRows(rows);
    expect(row.additionalCity_1).toBe('Gurgaon');
    expect(row.additionalState_1).toBe('Haryana');
    expect(row.additionalGstin_1).toBe('GSTIN-A');
    expect(row.additionalCity_2).toBe('Lucknow');
    expect(row.additionalState_2).toBe('UP');
    expect(row.additionalGstin_2).toBe('GSTIN-B');
    // Never a "; "-joined combined value anywhere.
    expect(Object.values(row).some((v) => typeof v === 'string' && v.includes(';'))).toBe(false);
  });

  it('scales to however many additional addresses one real ledger actually has (3 branches -> "..._1"/"..._2"/"..._3")', () => {
    const rows = [
      {
        additionalAddresses: [
          { city: 'Delhi' },
          { city: 'Mumbai' },
          { city: 'Chennai' },
        ],
      },
    ];
    const [row] = flattenAdditionalAddressesInRawRows(rows);
    expect(row.additionalCity_1).toBe('Delhi');
    expect(row.additionalCity_2).toBe('Mumbai');
    expect(row.additionalCity_3).toBe('Chennai');
    expect(row).not.toHaveProperty('additionalCity_4');
  });

  it('a ledger with fewer additional addresses than another row in the same batch simply has no higher-numbered keys (the generic debug-sheet writer leaves those columns blank for it)', () => {
    const rows = [
      { name: 'One Branch', additionalAddresses: [{ city: 'Delhi' }] },
      { name: 'Two Branches', additionalAddresses: [{ city: 'Mumbai' }, { city: 'Chennai' }] },
    ];
    const [oneBranch, twoBranches] = flattenAdditionalAddressesInRawRows(rows);
    expect(oneBranch.additionalCity_1).toBe('Delhi');
    expect(oneBranch).not.toHaveProperty('additionalCity_2');
    expect(twoBranches.additionalCity_1).toBe('Mumbai');
    expect(twoBranches.additionalCity_2).toBe('Chennai');
  });

  it('leaves a row with no additionalAddresses array completely unchanged (every other master type)', () => {
    const rows = [{ name: 'A Stock Item', hsnCode: '3923' }];
    const result = flattenAdditionalAddressesInRawRows(rows);
    expect(result).toEqual(rows);
    expect(result[0]).not.toHaveProperty('additionalAddress_1');
  });

  it('removes the raw additionalAddresses key and contributes zero numbered columns for a ledger with genuinely none (an empty array), rather than leaving a stray "additionalAddresses" column', () => {
    const rows = [{ name: 'No branches', additionalAddresses: [] }];
    const [row] = flattenAdditionalAddressesInRawRows(rows);
    expect(row).not.toHaveProperty('additionalAddresses');
    expect(row).not.toHaveProperty('additionalAddress_1');
    expect(row).toEqual({ name: 'No branches' });
  });
});
