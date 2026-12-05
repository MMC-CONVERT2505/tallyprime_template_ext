import { GroupHierarchyResolver } from './group-hierarchy.resolver';
import { VendorMapper } from './vendor.mapper';

describe('VendorMapper', () => {
  const hierarchy = new GroupHierarchyResolver([]);
  const mapper = new VendorMapper(hierarchy);

  const baseLedger = {
    name: 'Reliable Supplies Co',
    parent: 'Sundry Creditors',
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

  it('includes only ledgers resolving to Sundry Creditors', () => {
    const rows = mapper.toVendorRows([
      baseLedger,
      { ...baseLedger, name: 'ABC Traders', parent: 'Sundry Debtors' },
      { ...baseLedger, name: 'Cash', parent: 'Cash-in-Hand' },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]['Display Name']).toBe('Reliable Supplies Co');
  });

  it('maps bank details, unlike CustomerMapper which has no such columns to fill', () => {
    const [row] = mapper.toVendorRows([
      { ...baseLedger, bankName: 'HDFC Bank', bankAccountNumber: '000123456789' },
    ]);
    expect(row['Bank Name']).toBe('HDFC Bank');
    expect(row['Bank Account Number']).toBe('000123456789');
  });

  it('derives GST Treatment from GSTIN presence, same as CustomerMapper', () => {
    const [withGstin] = mapper.toVendorRows([{ ...baseLedger, gstin: '33AAAAA1111A1Z1' }]);
    const [withoutGstin] = mapper.toVendorRows([baseLedger]);
    expect(withGstin['GST Treatment']).toBe('business_gst');
    expect(withoutGstin['GST Treatment']).toBe('consumer');
  });

  it('derives GST Treatment from the real GSTREGISTRATIONTYPE, not GSTIN presence alone, same fix as CustomerMapper', () => {
    const [row] = mapper.toVendorRows([
      { ...baseLedger, gstRegistrationType: 'Unregistered/Consumer' },
    ]);
    expect(row['GST Treatment']).toBe('business_none');
  });

  it('maps Source Of Supply/Billing Attention/Payment Terms/Contact First Name (2026-09-10 field-mapping pass)', () => {
    const [row] = mapper.toVendorRows([
      {
        ...baseLedger,
        gstPlaceOfSupply: 'Uttar Pradesh',
        mailingName: 'Reliable Supplies Co (Warehouse)',
        creditPeriod: '20 Days',
        contactPersonName: 'Sachin',
      },
    ]);
    expect(row['Source Of Supply']).toBe('Uttar Pradesh');
    expect(row['Billing Attention']).toBe('Reliable Supplies Co (Warehouse)');
    expect(row['Payment Terms']).toBe(20);
    expect(row['Payment Terms Label']).toBe('20 Days');
    expect(row['Contact First Name']).toBe('Sachin');
  });

  it('leaves Source Of Supply/Billing Attention/Payment Terms/Contact First Name blank rather than guessing when the ledger has none', () => {
    const [row] = mapper.toVendorRows([baseLedger]);
    expect(row['Source Of Supply']).toBe('');
    expect(row['Billing Attention']).toBe('');
    expect(row['Payment Terms']).toBe('');
    expect(row['Contact First Name']).toBe('');
  });

  it('takes the Opening Balance magnitude regardless of Tally Dr/Cr sign', () => {
    const [row] = mapper.toVendorRows([{ ...baseLedger, openingBalance: 2500 }]);
    expect(row['Opening Balance']).toBe(2500);
  });

  it('maps ledger.description onto Notes and splits a multi-line billing address across Billing Address/Street2', () => {
    const [row] = mapper.toVendorRows([
      {
        ...baseLedger,
        description: 'Preferred hardware supplier',
        billingAddress: 'Plot 12, Industrial Area\nPhase 2',
      },
    ]);
    expect(row.Notes).toBe('Preferred hardware supplier');
    expect(row['Billing Address']).toBe('Plot 12, Industrial Area');
    expect(row['Billing Street2']).toBe('Phase 2');
  });

  it('maps Website/Conact Display Name — Vendor.xlsx has no Credit Limit column (2026-09-05 field-mapping pass)', () => {
    const [row] = mapper.toVendorRows([
      { ...baseLedger, website: 'ssss123.com', contactPersonName: 'RR Patil' },
    ]);
    expect(row.Website).toBe('ssss123.com');
    expect(row['Conact Display Name']).toBe('RR Patil');
    expect(row).not.toHaveProperty('Credit Limit');
  });

  it('leaves Website/Conact Display Name blank rather than guessing when the ledger has none', () => {
    const [row] = mapper.toVendorRows([baseLedger]);
    expect(row.Website).toBe('');
    expect(row['Conact Display Name']).toBe('');
  });

  // Columns below added 2026-11-11 — see TallyLedger's corresponding fields'
  // doc comments for the live-verification evidence. VERIFIED here against
  // the real ledger "3C SALES & SERVICE PRIVATE LIMITED" (MasterID 2566).
  it('maps Master ID/Transaction Type/IFSC Code/Account Holder Name (real vendor "3C SALES & SERVICE PRIVATE LIMITED", MasterID 2566)', () => {
    const [row] = mapper.toVendorRows([
      {
        ...baseLedger,
        name: '3C SALES & SERVICE PRIVATE LIMITED',
        masterId: 2566,
        transactionType: 'Inter Bank Transfer',
        ifscCode: 'ICIC0001146',
        accountHolderName: '3C SALES & SERVICE PRIVATE LIMITED',
        bankName: 'ICICI Bank (India)',
        bankAccountNumber: '114605001857',
      },
    ]);
    expect(row['Master ID']).toBe(2566);
    expect(row['Transaction Type']).toBe('Inter Bank Transfer');
    expect(row['IFSC Code']).toBe('ICIC0001146');
    expect(row['Account Holder Name']).toBe('3C SALES & SERVICE PRIVATE LIMITED');
    expect(row['Bank Name']).toBe('ICICI Bank (India)');
  });

  it('formats TDS/TCS/cost-centre booleans as Tally\'s own Yes/No text, blank when never fetched', () => {
    const [withFlags] = mapper.toVendorRows([
      {
        ...baseLedger,
        isTdsApplicable: true,
        tdsDeducteeType: 'Individual/HUF - Resident',
        tdsSpecialRate: 5,
        deductTdsInSameVoucher: true,
        isTcsApplicable: false,
        applyCostCentres: true,
      },
    ]);
    expect(withFlags['Is TDS Deductible']).toBe('Yes');
    expect(withFlags['TDS Deductee Type']).toBe('Individual/HUF - Resident');
    expect(withFlags['TDS Special Rate']).toBe(5);
    expect(withFlags['Deduct TDS in Same Voucher']).toBe('Yes');
    expect(withFlags['Is TCS Applicable']).toBe('No');
    expect(withFlags['Apply Cost Centres for Ledgers']).toBe('Yes');
    // A genuine non-zero override also lands in Zoho's own real "TDS
    // Percentage" column — see this field's own doc comment.
    expect(withFlags['TDS Percentage']).toBe(5);

    const [withoutFlags] = mapper.toVendorRows([baseLedger]);
    expect(withoutFlags['Is TDS Deductible']).toBe('');
    expect(withoutFlags['Is TCS Applicable']).toBe('');
    expect(withoutFlags['Apply Cost Centres for Ledgers']).toBe('');
  });

  // Added 2026-11-12 — see customer.mapper.spec.ts's identical test for the
  // full live-verification evidence (0 genuine overrides across all 8,195
  // real ledgers on this company).
  it('writes TDS Percentage only for a genuine non-zero tdsSpecialRate override, leaving it blank for the ubiquitous 0', () => {
    const [zero] = mapper.toVendorRows([{ ...baseLedger, tdsSpecialRate: 0 }]);
    expect(zero['TDS Percentage']).toBe('');
  });

  it('maps MSME fields and splits Additional Addresses into separate Address/City/State/Country/Pincode columns (real values: MasterID 39271 / 27072)', () => {
    const [row] = mapper.toVendorRows([
      {
        ...baseLedger,
        msmeEnterpriseType: 'Micro',
        msmeUdyamRegistrationNumber: 'UDYAM-HR-05-0023635',
        msmeActivityType: 'Manufacturing',
        additionalAddresses: [
          { addressName: 'BRANCH OFFICE:-', address: 'Garhi Road, Village Basai\nGurgaon' },
          { addressName: 'U.P Bo', address: 'Vijay Roadways Compound' },
        ],
      },
    ]);
    expect(row['MSME Enterprise Type']).toBe('Micro');
    expect(row['UDYAM Registration Number']).toBe('UDYAM-HR-05-0023635');
    expect(row['MSME Activity Type']).toBe('Manufacturing');
    expect(row['Additional Address']).toBe('Garhi Road, Village Basai, Gurgaon; Vijay Roadways Compound');
    expect(row['Additional City']).toBe('');
    expect(row['Additional Address Contact Details']).toBe('BRANCH OFFICE:-; U.P Bo');
  });

  it('leaves every Additional * column blank (not a stray "; ") when the ledger has none', () => {
    const [row] = mapper.toVendorRows([baseLedger]);
    expect(row['Additional Address']).toBe('');
    expect(row['Additional City']).toBe('');
    expect(row['Additional Address Contact Details']).toBe('');
  });

  it('maps Fax/CC Email/Default WhatsApp No/Tally Notes, distinct from the existing Notes column (ledger.description)', () => {
    const [row] = mapper.toVendorRows([
      {
        ...baseLedger,
        description: 'Preferred hardware supplier',
        fax: '91-413-2279403',
        emailCc: 'ashutosh.Sharma@awfis.com',
        defaultWhatsAppNumber: '+91-9811983459',
        notes: 'New Property-Plot CP-3',
      },
    ]);
    expect(row.Fax).toBe('91-413-2279403');
    expect(row['CC Email']).toBe('ashutosh.Sharma@awfis.com');
    expect(row['Default WhatsApp No']).toBe('+91-9811983459');
    expect(row['Tally Notes']).toBe('New Property-Plot CP-3');
    // The pre-existing Notes column (ledger.description) is untouched.
    expect(row.Notes).toBe('Preferred hardware supplier');
  });

  // Added 2026-11-18 — corrects an earlier bug: this column used to show the
  // literal label text ("Primary Mobile No.") with no real number. The
  // actual mobile/empty-CONTACTDETAILS fallback resolution now happens in
  // the PARSER (see TallyResponseParser.readDefaultWhatsAppNumber's doc
  // comment and its own dedicated tests in response.parser.spec.ts) — this
  // mapper is just a thin `?? ''` pass-through of whatever
  // defaultWhatsAppNumber the parser already resolved.
  it('passes the parser\'s already-resolved defaultWhatsAppNumber straight through', () => {
    const [row] = mapper.toVendorRows([
      { ...baseLedger, defaultWhatsAppNumber: '+91-9811983459' },
    ]);
    expect(row['Default WhatsApp No']).toBe('+91-9811983459');
  });
});
