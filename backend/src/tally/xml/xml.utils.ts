/**
 * XML helpers shared by the request builder and response parser. Kept as pure
 * functions (no Nest DI) so they are trivial to unit-test in isolation.
 */

/**
 * Escape a value before injecting it into a request envelope. Critical for
 * company/ledger names containing `&`, `<`, `>`, quotes — a raw `&` in
 * "Smith & Co" would otherwise produce malformed XML that Tally rejects.
 */
export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Inverse of escapeXml, plus numeric character references. For the rare case
 * a parser needs to read text straight out of a raw XML string via regex
 * (bypassing fast-xml-parser, which would otherwise have decoded this
 * automatically) — see TallyResponseParser.mapGstRateSetupReport, whose
 * report groups rows in a way a tree parser's flattened per-tag arrays can't
 * represent, forcing a direct scan of the raw string instead.
 */
export function unescapeXml(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * Repair NON-standard escaping in Tally RESPONSES before handing them to a
 * strict XML parser. Older Tally builds emit bare `&` inside narrations/names
 * (e.g. "R&D", "Tom & Jerry") without encoding it, which is not well-formed XML
 * and makes strict parsers throw.
 *
 * We only touch `&` that is NOT already the start of a valid entity
 * (&amp; &lt; &gt; &quot; &apos; &#123; &#x1F;). Everything else is left alone,
 * so a correctly-encoded response passes through untouched.
 */
export function sanitizeTallyXml(xml: string): string {
  if (!xml) return xml;

  let out = xml;

  // Strip a UTF-8 BOM if present — it trips some parsers when it is not the
  // very first byte after decoding.
  if (out.charCodeAt(0) === 0xfeff) {
    out = out.slice(1);
  }

  // Encode stray ampersands that are not part of a recognised entity.
  out = out.replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g, '&amp;');

  return out;
}

/**
 * Tally returns a single object when a collection has one member and an array
 * when it has many (and `undefined` when zero). Every consumer needs a stable
 * array, so normalize once here. This single quirk is the source of most naive
 * Tally-parser bugs.
 */
export function toArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

/**
 * Parse a Tally amount string into a number, preserving sign.
 * Handles: "-11800.00", "1,18,000.00" (Indian grouping), " 500 ", "", undefined.
 *
 * Also handles Tally's bill-quantity/rate annotation, e.g.
 * `-₹638667.00 @ ₹ 25/? = -₹ 15966675.00` (confirmed live 2026-08-25 on a
 * real GST-registered ledger entry — the ₹ glyph itself can arrive mangled
 * to "?" depending on TALLY_RESPONSE_ENCODING, unrelated to this format).
 * Only the portion before " @ " is the entry's own amount; what follows is a
 * rate/multiplier breakdown (here, 638667 × 25 = 15966675) that plain
 * balance/quantity fields (ledger OPENINGBALANCE, stock item quantities,
 * ...) never carry — so stripping at " @ " is safe for every caller, not
 * just voucher ledger entries, and previously left the whole string's digits
 * concatenated across both halves, producing an unparseable NaN (silently
 * returned as null, discarding a real amount).
 *
 * Returns null when there is genuinely no parseable number.
 */
export function parseTallyAmount(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (raw === '') return null;

  const beforeRateBreakdown = raw.split(' @ ')[0];

  // Remove thousands separators (commas) and any stray currency symbols/spaces,
  // keep digits, sign and decimal point.
  const cleaned = beforeRateBreakdown.replace(/[,\s]/g, '').replace(/[^0-9.\-+]/g, '');
  if (cleaned === '' || cleaned === '-' || cleaned === '+') return null;

  // REAL BUG, fixed 2026-11-21: a quantity/rate whose unit abbreviation
  // itself ends with a period — Tally's own "Pcs."/"Nos."/"Ltr." style units
  // (VERIFIED live: a real Credit Note's "100.00 Pcs." ACTUALQTY and
  // "18.00/Pcs." RATE both silently came back null, while sibling lines
  // using a dot-free unit like "can" parsed fine) — leaves that unit's own
  // trailing '.' behind after the blanket non-numeric strip above (a lone
  // '.' is kept because it's a legitimate decimal-point character), turning
  // a value that already had its own decimal point into a malformed
  // two-decimal-point string ("100.00." / "18.00."); `Number()` on that is
  // NaN, silently discarding a real, correctly-fetched value. Only bites
  // when BOTH are true at once — the number has a decimal point of its own
  // AND the unit ends in '.' — which is why this went unnoticed: most
  // sampled quantities/rates fail only one of those two conditions. Re-
  // extracting just the leading well-formed numeric token (instead of
  // trusting the whole cleaned string) keeps every previously-working case
  // identical (a lone trailing '.' with no following digit, e.g. "100
  // Nos." -> "100.", already parsed fine via Number("100.") === 100) while
  // fixing this one.
  const match = cleaned.match(/^[-+]?\d+(?:\.\d+)?/);
  if (!match) return null;

  const n = Number(match[0]);
  return Number.isFinite(n) ? n : null;
}

/** Symbols that unambiguously indicate a genuinely foreign-currency amount —
 *  deliberately excludes '₹' and its mangled '?' rendering (see
 *  parseTallyAmount's doc comment), since those appear on BOTH sides of a
 *  same-currency quantity/rate breakdown too and would misfire here. */
const FOREIGN_CURRENCY_SYMBOLS = ['$', '€', '£', '¥'] as const;

/** Best-effort foreign-symbol -> ISO 4217 code, for the handful of symbols
 *  this project actually watches for. Extend as new symbols are confirmed
 *  live rather than guessing a comprehensive table upfront. */
const CURRENCY_CODE_BY_SYMBOL: Record<string, string> = {
  $: 'USD',
  '€': 'EUR',
  '£': 'GBP',
  '¥': 'JPY',
};

export interface TallyForeignAmount {
  /** Base/reporting-currency (INR) equivalent — what every caller should book. */
  amount: number | null;
  /** ISO 4217 code (e.g. 'USD'), or null for a plain domestic amount. */
  currencyCode: string | null;
  /** Units of foreign currency before conversion — null when not foreign. */
  foreignAmount: number | null;
  /** INR per 1 unit of foreign currency — null when not foreign. */
  exchangeRate: number | null;
}

/**
 * Currency-aware sibling of parseTallyAmount, for the small set of fields
 * where the caller also needs to know the ORIGINAL transaction currency
 * (voucher ledger/inventory entries) rather than just a plain INR number.
 *
 * Confirmed live 2026-09-05, COREDGE.IO INDIA PRIVATE LIMITED: ~5% of this
 * company's real ledger-entry amounts are foreign-currency, e.g.
 * `76225.00 $ @ ? 95.021/ $ = ? 7242975.73` (76,225 USD @ 95.021 -> ~72.4
 * lakh INR; '?' is '₹' mangled by TALLY_RESPONSE_ENCODING, same artifact
 * parseTallyAmount's own doc comment already documents). Calling plain
 * parseTallyAmount on this string silently returns 76225 — the DOLLAR face
 * value — because it only strips the " @ ..." rate-breakdown suffix; that
 * value was then being booked as if it were 76,225 RUPEES, understating this
 * line by roughly 95x. This function instead recognizes the presence of an
 * unambiguous foreign symbol ($/€/£/¥ — never ₹ or its mangled '?', which
 * also legitimately appears in a SAME-currency quantity/rate breakdown, see
 * parseTallyAmount) and returns the converted amount after the final '='
 * instead.
 *
 * Deliberately NOT folded into parseTallyAmount itself: that function is
 * shared by every numeric field this project reads, including ledger/stock
 * item master balances that have never been observed in a foreign-currency
 * shape — changing its core behavior would risk the already-live-verified
 * quantity/rate fix regressing for a case this project hasn't tested. This
 * sibling is opt-in, used only where a foreign-currency voucher amount is
 * actually plausible (TallyResponseParser.mapVoucher's ledger/inventory
 * entries).
 */
export function parseTallyForeignAmount(value: unknown): TallyForeignAmount {
  const raw = value === null || value === undefined ? '' : String(value).trim();
  const symbol = FOREIGN_CURRENCY_SYMBOLS.find((s) => raw.includes(s));

  if (!raw || !symbol || !raw.includes('=')) {
    return { amount: parseTallyAmount(raw), currencyCode: null, foreignAmount: null, exchangeRate: null };
  }

  const segments = raw.split('=');
  const converted = parseTallyAmount(segments[segments.length - 1]);
  // A leading '-' only ever appears once, at the very front of the whole
  // string (confirmed against both this and parseTallyAmount's own live
  // example) — the converted segment after '=' doesn't repeat it unless
  // Tally itself already included one there.
  const isNegative = raw.trimStart().startsWith('-');
  const amount = converted !== null && isNegative && converted > 0 ? -converted : converted;

  const hasRate = raw.includes('@');
  const foreignAmount = hasRate ? parseTallyAmount(raw.split('@')[0]) : null;
  const rateMatch = raw.match(/@\s*[^\d-]*(-?[\d,.]+)/);
  const exchangeRate = rateMatch ? parseTallyAmount(rateMatch[1]) : null;

  return {
    amount,
    currencyCode: CURRENCY_CODE_BY_SYMBOL[symbol] ?? null,
    foreignAmount,
    exchangeRate,
  };
}

/**
 * Tally prefixes references to certain built-in top-level objects (e.g. the
 * "Primary" group) with a marker that's a genuine XML numeric character
 * reference (`&#4;`, U+0004) in Tally's raw response — e.g. `&#4; Primary`
 * in a stock item/ledger PARENT field. Strip it so callers see the clean
 * name Tally's own UI shows, not this internal rendering artifact.
 *
 * Matches BOTH forms: the raw undecoded text `&#4;` (what every call site
 * saw before 2026-11-10, when the shared XMLParser had `htmlEntities: false`
 * — fast-xml-parser's default — so numeric character references were never
 * decoded at all) and the actual decoded control character (now that
 * `htmlEntities: true` is enabled — see response.parser.ts's parser config
 * doc comment for why: a company whose Tally raw XML contains a genuinely
 * literal `&#13;&#10;`-style CRLF inside a group name, e.g. real data
 * confirmed live, "Miscellaneous Expenses\r\n" — was being left as that
 * exact undecoded garbage text in every PARENT/Under field derived from it,
 * instead of what enabling proper entity decoding plus this function's own
 * existing `.trim()` now correctly produces: "Miscellaneous Expenses").
 */
const TALLY_LEVEL_MARKER = /^(?:&#\d+;|[\u0000-\u001f])\s*/;

/**
 * Read a value that Tally may deliver either as text or as `{ '#text': '...' }`
 * (fast-xml-parser wraps a tag that carries both attributes and text). Returns
 * a trimmed string, or null when the tag is absent/empty — never assume a key
 * exists, because Tally frequently OMITS empty fields entirely.
 */
export function readText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') {
    const text = (value as Record<string, unknown>)['#text'];
    if (text === undefined || text === null) return null;
    const s = String(text).trim().replace(TALLY_LEVEL_MARKER, '');
    return s === '' ? null : s;
  }
  const s = String(value).trim().replace(TALLY_LEVEL_MARKER, '');
  return s === '' ? null : s;
}

/** Parse an integer-ish tag (e.g. ALTERID) to number, or null. */
export function readInt(value: unknown): number | null {
  const s = readText(value);
  if (s === null) return null;
  const n = parseInt(s, 10);
  return Number.isFinite(n) ? n : null;
}

/** Interpret Tally's "Yes"/"No" booleans (case-insensitive). null if absent. */
export function readYesNo(value: unknown): boolean | null {
  const s = readText(value);
  if (s === null) return null;
  return s.toLowerCase() === 'yes';
}
