import { CustomerMapper } from './customer.mapper';
import { GroupHierarchyResolver } from './group-hierarchy.resolver';

describe('CustomerMapper', () => {
  const hierarchy = new GroupHierarchyResolver([]);
  const mapper = new CustomerMapper(hierarchy);

  const baseLedger = {
    name: 'ABC Traders',
    parent: 'Sundry Debtors',
    description: null,
    openingBalance: null,
    closingBalance: null,
    alterId: 1,
    reservedName: null,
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

  it('includes only ledgers resolving to Sundry Debtors', () => {
    const rows = mapper.toCustomerRows([
      baseLedger,
      { ...baseLedger, name: 'XYZ Supplies', parent: 'Sundry Creditors' },
      { ...baseLedger, name: 'Cash', parent: 'Cash-in-Hand' },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]['Display Name']).toBe('ABC Traders');
  });

  it('maps GSTIN/PAN/contact/address fields straight through and derives GST Treatment from GSTIN presence', () => {
    const [row] = mapper.toCustomerRows([
      {
        ...baseLedger,
        gstin: '33AAAAA1111A1Z1',
        panNumber: 'AAAAA1111A',
        email: 'ap@abctraders.com',
        phone: '044-12345678',
        mobile: '9876543210',
        billingAddress: '50 Kovil Street\nAnna Nagar',
        billingState: 'Tamil Nadu',
        billingCountry: 'India',
        billingPincode: '600040',
      },
    ]);

    expect(row['GST Identification Number (GSTIN)']).toBe('33AAAAA1111A1Z1');
    expect(row['GST Treatment']).toBe('business_gst');
    expect(row['PAN Number']).toBe('AAAAA1111A');
    expect(row.EmailID).toBe('ap@abctraders.com');
    expect(row.Phone).toBe('044-12345678');
    expect(row.MobilePhone).toBe('9876543210');
    // Tally's multi-line ADDRESS.LIST splits across two Zoho columns instead
    // of cramming everything into one — see splitBillingAddress's doc
    // comment.
    expect(row['Billing Address']).toBe('50 Kovil Street');
    expect(row['Billing Street2']).toBe('Anna Nagar');
    expect(row['Billing State']).toBe('Tamil Nadu');
    expect(row['Billing Country']).toBe('India');
    expect(row['Billing Code']).toBe('600040');
  });

  it('maps ledger.description onto Notes — Customer.xlsx has no Description column of its own', () => {
    const [row] = mapper.toCustomerRows([
      { ...baseLedger, description: 'Key retail account, net-30 terms' },
    ]);
    expect(row.Notes).toBe('Key retail account, net-30 terms');
  });

  it('leaves Billing Street2 blank for a single-line address rather than fabricating a split', () => {
    const [row] = mapper.toCustomerRows([{ ...baseLedger, billingAddress: '50 Kovil Street' }]);
    expect(row['Billing Address']).toBe('50 Kovil Street');
    expect(row['Billing Street2']).toBe('');
  });

  it('falls back to GST Treatment "consumer" when there is no GSTIN', () => {
    const [row] = mapper.toCustomerRows([baseLedger]);
    expect(row['GST Treatment']).toBe('consumer');
  });

  it('derives GST Treatment from the real GSTREGISTRATIONTYPE, not GSTIN presence alone — an unregistered BUSINESS is "business_none", not the "consumer" (retail individual) the old GSTIN-only heuristic produced', () => {
    const [row] = mapper.toCustomerRows([
      { ...baseLedger, gstRegistrationType: 'Unregistered/Consumer' },
    ]);
    expect(row['GST Treatment']).toBe('business_none');
  });

  it('falls back to "consumer" for a Tally "Unknown" registration type, matching Zoho\'s own tool\'s catch-all', () => {
    const [row] = mapper.toCustomerRows([{ ...baseLedger, gstRegistrationType: 'Unknown' }]);
    expect(row['GST Treatment']).toBe('consumer');
  });

  it('maps Place Of Contact/Billing Attention/Payment Terms/Contact First Name (2026-09-10 field-mapping pass)', () => {
    const [row] = mapper.toCustomerRows([
      {
        ...baseLedger,
        gstPlaceOfSupply: 'Uttar Pradesh',
        mailingName: 'ABC Traders (Head Office)',
        creditPeriod: '30',
        contactPersonName: 'RR Patil',
      },
    ]);
    expect(row['Place Of Contact']).toBe('Uttar Pradesh');
    expect(row['Billing Attention']).toBe('ABC Traders (Head Office)');
    expect(row['Payment Terms']).toBe(30);
    expect(row['Payment Terms Label']).toBe('30 Days');
    expect(row['Contact First Name']).toBe('RR Patil');
  });

  it('leaves Place Of Contact/Billing Attention/Payment Terms/Contact First Name blank rather than guessing when the ledger has none', () => {
    const [row] = mapper.toCustomerRows([baseLedger]);
    expect(row['Place Of Contact']).toBe('');
    expect(row['Billing Attention']).toBe('');
    expect(row['Payment Terms']).toBe('');
    expect(row['Payment Terms Label']).toBe('');
    expect(row['Contact First Name']).toBe('');
  });

  it('leaves Payment Terms blank for a credit period not in Tally\'s "Days" format, matching this project\'s documented limitation', () => {
    const [row] = mapper.toCustomerRows([{ ...baseLedger, creditPeriod: 'Advance' }]);
    expect(row['Payment Terms']).toBe('');
    expect(row['Payment Terms Label']).toBe('');
  });

  it('takes the Opening Balance magnitude regardless of Tally Dr/Cr sign, with no separate Dr/Cr column', () => {
    const [row] = mapper.toCustomerRows([{ ...baseLedger, openingBalance: -1500 }]);
    expect(row['Opening Balance']).toBe(1500);
    expect(row).not.toHaveProperty('Debit or Credit');
  });

  it('leaves Opening Balance blank rather than 0 when Tally has no balance at all', () => {
    const [row] = mapper.toCustomerRows([baseLedger]);
    expect(row['Opening Balance']).toBe('');
  });

  it('maps Website/Credit Limit/Conact Display Name (2026-09-05 field-mapping pass)', () => {
    const [row] = mapper.toCustomerRows([
      { ...baseLedger, website: 'ssss123.com', creditLimit: 36000, contactPersonName: 'RR Patil' },
    ]);
    expect(row.Website).toBe('ssss123.com');
    expect(row['Credit Limit']).toBe(36000);
    expect(row['Conact Display Name']).toBe('RR Patil');
  });

  it('leaves Website/Credit Limit/Conact Display Name blank rather than guessing when the ledger has none', () => {
    const [row] = mapper.toCustomerRows([baseLedger]);
    expect(row.Website).toBe('');
    expect(row['Credit Limit']).toBe('');
    expect(row['Conact Display Name']).toBe('');
  });

  // Columns below added 2026-11-11 — see VendorMapper's identical columns'
  // spec for the fuller coverage (both mappers share the same new-field
  // wiring); this is a lighter spot-check specific to Customer.xlsx, which
  // — unlike Vendor.xlsx — had NO bank columns at all before this pass.
  it('maps Master ID/bank fields (Customer.xlsx had no bank columns at all before this pass) — real ledger "AU SF BANK A/C-2502263464485927", MasterID 38264', () => {
    const [row] = mapper.toCustomerRows([
      {
        ...baseLedger,
        masterId: 38264,
        ifscCode: 'AUBL0002634',
        branchName: 'Golf Course Road',
        swiftCode: 'AUBLINBBXXX',
        bsrCode: '002634',
        accountHolderName: 'AJP IMPEX PVT LTD',
      },
    ]);
    expect(row['Master ID']).toBe(38264);
    expect(row['IFSC Code']).toBe('AUBL0002634');
    expect(row.Branch).toBe('Golf Course Road');
    expect(row['SWIFT Code']).toBe('AUBLINBBXXX');
    expect(row['BSR Code']).toBe('002634');
    expect(row['Account Holder Name']).toBe('AJP IMPEX PVT LTD');
  });

  it('formats TDS/TCS/cost-centre booleans as Yes/No text and maps MSME/contact fields, same convention as VendorMapper', () => {
    const [row] = mapper.toCustomerRows([
      {
        ...baseLedger,
        isTdsApplicable: false,
        isTcsApplicable: true,
        defaultWhatsAppNumber: '+91-9811983459',
        msmeEnterpriseType: 'Micro',
      },
    ]);
    expect(row['Is TDS Deductible']).toBe('No');
    expect(row['Is TCS Applicable']).toBe('Yes');
    expect(row['Default WhatsApp No']).toBe('+91-9811983459');
    expect(row['MSME Enterprise Type']).toBe('Micro');
  });

  // Added 2026-11-18 — corrects an earlier bug: this column used to show the
  // literal label text ("Primary Mobile No.") with no real number. The
  // actual mobile/empty-CONTACTDETAILS fallback resolution now happens in
  // the PARSER (see TallyResponseParser.readDefaultWhatsAppNumber's doc
  // comment and its own dedicated tests in response.parser.spec.ts, e.g.
  // "3MELECTRO & COMM I (BANGLORE)") — this mapper is just a thin `?? ''`
  // pass-through of whatever defaultWhatsAppNumber the parser already
  // resolved, so only that pass-through needs covering here.
  it('passes the parser\'s already-resolved defaultWhatsAppNumber straight through', () => {
    const [row] = mapper.toCustomerRows([
      { ...baseLedger, defaultWhatsAppNumber: '+91-9811983459' },
    ]);
    expect(row['Default WhatsApp No']).toBe('+91-9811983459');
  });

  it('leaves Default WhatsApp No blank rather than fabricating one when the parser resolved none', () => {
    const [row] = mapper.toCustomerRows([{ ...baseLedger, defaultWhatsAppNumber: null }]);
    expect(row['Default WhatsApp No']).toBe('');
  });

  // Real live shape — ARYACORP PRIVATE LIMITED's own additional address
  // carries a real GSTIN/phone/contact person. Added 2026-11-21: the old
  // single combined "Additional Addresses" cell was split into separate
  // Address/City/State/Country/Pincode columns (each its own Excel column,
  // as explicitly requested) plus "Additional Address Contact Details" for
  // the label/contact-person/phone/GSTIN/etc. that would otherwise be lost.
  it('splits the additional address into separate Address/City/State/Country/Pincode columns, with contact/GSTIN details in their own column', () => {
    const [row] = mapper.toCustomerRows([
      {
        ...baseLedger,
        additionalAddresses: [
          {
            addressName: 'ARYACORP PRIVATE LIMITED',
            address: 'B -108\nSECTOR 62',
            state: 'Haryana',
            country: 'India',
            pincode: '122102',
            city: null,
            contactPerson: 'Mr. Sharma',
            phone: '9560713609',
            mobile: null,
            fax: null,
            email: null,
            panNumber: null,
            tinNumber: null,
            cstNumber: null,
            gstin: '06AAACA1234B1Z5',
            gstRegistrationType: 'Regular',
          },
        ],
      },
    ]);
    expect(row['Additional Address']).toBe('B -108, SECTOR 62');
    expect(row['Additional City']).toBe('');
    expect(row['Additional State']).toBe('Haryana');
    expect(row['Additional Country']).toBe('India');
    expect(row['Additional Pincode']).toBe('122102');
    expect(row['Additional Address Contact Details']).toBe(
      'ARYACORP PRIVATE LIMITED, Contact: Mr. Sharma, Phone: 9560713609, GSTIN: 06AAACA1234B1Z5',
    );
  });

  it('joins multiple additional addresses within each split column, in the same entry order', () => {
    const [row] = mapper.toCustomerRows([
      {
        ...baseLedger,
        additionalAddresses: [
          { addressName: 'BRANCH OFFICE:-', address: 'Garhi Road, Village Basai\nGurgaon', city: 'Gurgaon' },
          { addressName: 'U.P Bo', address: 'Vijay Roadways Compound', city: 'Lucknow' },
        ],
      },
    ]);
    expect(row['Additional Address']).toBe('Garhi Road, Village Basai, Gurgaon; Vijay Roadways Compound');
    expect(row['Additional City']).toBe('Gurgaon; Lucknow');
  });

  it('leaves every Additional * column blank (not a stray "; ") when the ledger has none', () => {
    const [row] = mapper.toCustomerRows([baseLedger]);
    expect(row['Additional Address']).toBe('');
    expect(row['Additional City']).toBe('');
    expect(row['Additional Address Contact Details']).toBe('');
  });

  // Added 2026-11-12 — writes into Zoho's own real "TDS Percentage" column,
  // but ONLY for a genuine non-zero override: VERIFIED live across all
  // 8,195 real ledgers on this company that tdsSpecialRate is uniformly 0
  // (not one genuine override configured anywhere), and Tally's raw XML
  // always carries "0" rather than an empty tag for this field — so 0 can't
  // be told apart from "never configured." Writing it as a flat percentage
  // would wrongly claim "0% TDS always applies" for every vendor.
  it('writes TDS Percentage only for a genuine non-zero tdsSpecialRate override, leaving it blank for the ubiquitous 0', () => {
    const [zero, nonZero] = mapper.toCustomerRows([
      { ...baseLedger, name: 'No Override', tdsSpecialRate: 0 },
      { ...baseLedger, name: 'Lower Deduction Cert', tdsSpecialRate: 2 },
    ]);
    expect(zero['TDS Percentage']).toBe('');
    expect(nonZero['TDS Percentage']).toBe(2);
  });
});
