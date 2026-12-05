import {
  escapeXml,
  parseTallyAmount,
  parseTallyForeignAmount,
  readInt,
  readText,
  readYesNo,
  sanitizeTallyXml,
  toArray,
} from './xml.utils';

describe('xml.utils', () => {
  describe('escapeXml', () => {
    it('escapes XML-significant characters in injected values', () => {
      expect(escapeXml('Smith & Co')).toBe('Smith &amp; Co');
      expect(escapeXml('<x>')).toBe('&lt;x&gt;');
      expect(escapeXml(`a"b'c`)).toBe('a&quot;b&apos;c');
    });
  });

  describe('sanitizeTallyXml', () => {
    it('encodes bare ampersands that are not valid entities', () => {
      expect(sanitizeTallyXml('<N>R&D</N>')).toBe('<N>R&amp;D</N>');
      expect(sanitizeTallyXml('<N>Tom & Jerry</N>')).toBe('<N>Tom &amp; Jerry</N>');
    });

    it('leaves already-valid entities untouched', () => {
      const good = '<N>R&amp;D</N> &lt; &gt; &#39; &#x27;';
      expect(sanitizeTallyXml(good)).toBe(good);
    });

    it('strips a leading BOM', () => {
      expect(sanitizeTallyXml('﻿<ENVELOPE/>')).toBe('<ENVELOPE/>');
    });
  });

  describe('toArray', () => {
    it('normalizes single object, array, and nullish into an array', () => {
      expect(toArray({ a: 1 })).toEqual([{ a: 1 }]);
      expect(toArray([{ a: 1 }, { a: 2 }])).toHaveLength(2);
      expect(toArray(undefined)).toEqual([]);
      expect(toArray(null)).toEqual([]);
    });
  });

  describe('parseTallyAmount', () => {
    it('parses signed decimals', () => {
      expect(parseTallyAmount('-11800.00')).toBe(-11800);
      expect(parseTallyAmount('10000.00')).toBe(10000);
    });

    it('handles Indian-grouped numbers and stray whitespace', () => {
      expect(parseTallyAmount('1,18,000.00')).toBe(118000);
      expect(parseTallyAmount('  500 ')).toBe(500);
    });

    it('returns null for empty / non-numeric / missing values', () => {
      expect(parseTallyAmount('')).toBeNull();
      expect(parseTallyAmount('   ')).toBeNull();
      expect(parseTallyAmount('-')).toBeNull();
      expect(parseTallyAmount(undefined)).toBeNull();
      expect(parseTallyAmount(null)).toBeNull();
    });

    // Confirmed live 2026-08-25: a same-currency (₹-on-both-sides) quantity/
    // rate breakdown must still resolve via the FIRST segment, exactly as
    // before — parseTallyForeignAmount below is what handles a genuine
    // currency change; this function must not regress this live incident.
    it('takes the first segment for a same-currency quantity/rate breakdown, not the total', () => {
      expect(parseTallyAmount('-₹638667.00 @ ₹ 25/? = -₹ 15966675.00')).toBe(-638667);
    });

    // REAL BUG, found live 2026-11-21 against a real Credit Note (#1,
    // AJP IMPEX PRIVATE LIMITED (From 25 ), dated 1-Apr-2026): a unit
    // abbreviation that itself ends with a period ("Pcs.", Tally's own
    // short form for "Pieces") left its own trailing '.' behind after the
    // old code's blanket non-numeric strip (a lone '.' survives because
    // it's a legitimate decimal-point character) — for a value that ALREADY
    // had its own decimal point, that produced a malformed two-decimal-point
    // string ("100.00." / "18.00."), which Number() silently turns into
    // NaN -> null. Two of this voucher's five inventory lines ("Toilet
    // Roll"/ACTUALQTY "100.00 Pcs.", RATE "18.00/Pcs."; "Tissue Box"/
    // ACTUALQTY "28.00 Pcs.", RATE "35.00/Pcs.") came back with a real,
    // Tally-confirmed quantity/rate silently discarded as null, while the
    // other three lines (unit "can", no trailing period) parsed correctly —
    // the bug only bites when BOTH the number has its own decimal point AND
    // the unit ends in '.'.
    it('parses a quantity/rate whose unit abbreviation itself ends with a period, without colliding with the value\'s own decimal point', () => {
      expect(parseTallyAmount('100.00 Pcs.')).toBe(100);
      expect(parseTallyAmount('28.00 Pcs.')).toBe(28);
      expect(parseTallyAmount('18.00/Pcs.')).toBe(18);
      expect(parseTallyAmount('35.00/Pcs.')).toBe(35);
    });

    it('still parses a whole-number quantity with a dot-terminated unit (no decimal point of its own to collide with)', () => {
      expect(parseTallyAmount('100 Nos.')).toBe(100);
    });
  });

  describe('parseTallyForeignAmount', () => {
    it('returns the converted (INR) amount for a genuine foreign-currency entry, not the face value', () => {
      // Confirmed live 2026-09-05: 76,225 USD @ 95.021 -> ~72.4 lakh INR;
      // plain parseTallyAmount would silently return 76225 (the dollar face
      // value), understating this line by ~95x.
      const result = parseTallyForeignAmount('76225.00 $ @ ? 95.021/ $ = ? 7242975.73');
      expect(result.amount).toBeCloseTo(7242975.73);
      expect(result.currencyCode).toBe('USD');
      expect(result.foreignAmount).toBe(76225);
      expect(result.exchangeRate).toBeCloseTo(95.021);
    });

    it('preserves a negative sign from the front of the string onto the converted amount', () => {
      const result = parseTallyForeignAmount('-76225.00 $ @ ? 95.021/ $ = ? 7242975.73');
      expect(result.amount).toBeCloseTo(-7242975.73);
    });

    it('falls back to plain parseTallyAmount for a same-currency (₹-only) breakdown', () => {
      const result = parseTallyForeignAmount('-₹638667.00 @ ₹ 25/? = -₹ 15966675.00');
      expect(result.amount).toBe(-638667);
      expect(result.currencyCode).toBeNull();
      expect(result.exchangeRate).toBeNull();
    });

    it('falls back to plain parseTallyAmount for an ordinary domestic amount', () => {
      const result = parseTallyForeignAmount('-11800.00');
      expect(result.amount).toBe(-11800);
      expect(result.currencyCode).toBeNull();
    });

    it('handles a RATE-shaped string with no "@" (per-unit rate, no exchange-rate segment)', () => {
      const result = parseTallyForeignAmount('762.25 $ = ? 72429.76/Nodes');
      expect(result.amount).toBeCloseTo(72429.76);
      expect(result.currencyCode).toBe('USD');
      expect(result.foreignAmount).toBeNull();
      expect(result.exchangeRate).toBeNull();
    });

    it('returns nulls for empty/missing values', () => {
      expect(parseTallyForeignAmount('').amount).toBeNull();
      expect(parseTallyForeignAmount(undefined).amount).toBeNull();
    });
  });

  describe('readText', () => {
    it('reads plain text and #text-wrapped nodes', () => {
      expect(readText('Cash')).toBe('Cash');
      expect(readText({ '#text': 'Cash', '@_ID': '1' })).toBe('Cash');
    });

    it('returns null for empty or absent values (omitted tags)', () => {
      expect(readText('')).toBeNull();
      expect(readText('   ')).toBeNull();
      expect(readText(undefined)).toBeNull();
      expect(readText({})).toBeNull();
    });

    it('strips Tally\'s non-standard "&#N; " level marker on built-in group references', () => {
      // Observed live on PARENT fields that point at a built-in top-level
      // group like "Primary" — `&#4; Primary` in Tally's raw response.
      expect(readText('&#4; Primary')).toBe('Primary');
      expect(readText({ '#text': '&#4; Primary' })).toBe('Primary');
      expect(readText('&#1; Primary')).toBe('Primary'); // marker digit may vary
    });

    // Added 2026-11-10 — the shared XMLParser now has htmlEntities:true (see
    // response.parser.ts's doc comment for the real bug this fixes: a
    // genuine trailing CRLF in a Group's PARENT field was previously left as
    // literal undecoded "&#13;&#10;" text). That means `&#4;` now reaches
    // readText as an ACTUAL control character (fast-xml-parser decodes it
    // before readText ever sees it), not the literal 4-character text above
    // — this covers that decoded form too, so the marker still strips
    // correctly post-decode.
    it('also strips the level marker once it has been decoded into a real control character', () => {
      const decoded = String.fromCharCode(4) + ' Primary';
      expect(readText(decoded)).toBe('Primary');
      expect(readText({ '#text': decoded })).toBe('Primary');
    });
  });

  describe('readInt / readYesNo', () => {
    it('parses ALTERID-style ints', () => {
      expect(readInt('42')).toBe(42);
      expect(readInt('')).toBeNull();
      expect(readInt(undefined)).toBeNull();
    });

    it('parses Yes/No case-insensitively', () => {
      expect(readYesNo('Yes')).toBe(true);
      expect(readYesNo('no')).toBe(false);
      expect(readYesNo(undefined)).toBeNull();
    });
  });
});
