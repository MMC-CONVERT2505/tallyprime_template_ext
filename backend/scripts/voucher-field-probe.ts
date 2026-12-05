/**
 * One-off, REUSABLE live field-discovery tool for Tally VOUCHER data — NOT
 * part of the production pipeline, and never substituted for it. Fires a
 * `TYPE=Voucher` Collection with `NATIVEMETHOD=*`
 * (EnvelopeBuilder.buildVoucherWildcardProbeRequest) against one or a few
 * real vouchers and dumps every tag Tally actually returns, so a new
 * field's exact TDL name can be VERIFIED live before being wired into
 * EnvelopeBuilder.buildVouchersRequest / TallyResponseParser /
 * tally.interfaces.ts — the same discipline every other field in this
 * project's history was held to (see the many "VERIFIED live via a
 * wildcard NATIVEMETHOD=* probe" doc comments throughout envelope.builder.ts
 * / response.parser.ts / tally.interfaces.ts). Kept as a permanent script
 * (same precedent as live-extraction-audit.ts), not deleted after one use —
 * the next field request reuses it.
 *
 * Bypasses Nest DI (same reasoning as live-extraction-audit.ts) — only needs
 * Tally reachable via TALLY_HOST/TALLY_PORT (.env).
 *
 * Usage:
 *   npx ts-node scripts/voucher-field-probe.ts <voucherType> <fromDate> <toDate> [voucherNumber] [--fetch=A.List,B.List]
 *
 *   voucherType   Either a literal Voucher Type NAME on this company, or a
 *                 standard reserved-behavior name (Purchase/Sales/Credit
 *                 Note/...) — resolved against this company's real Voucher
 *                 Types via VoucherTypeHierarchyResolver in case it's been
 *                 renamed (the same resolver the real export pipeline uses),
 *                 so "Purchase"/"Credit Note" work even if this company
 *                 renamed those types.
 *   fromDate/toDate  YYYYMMDD.
 *   voucherNumber    Optional — narrows to exactly one real voucher.
 *   --fetch=         Optional, comma-separated dotted-path fields to FETCH
 *                 explicitly alongside NATIVEMETHOD=* — needed because a
 *                 bare wildcard does NOT cascade into a nested `.LIST`
 *                 container's own content (VERIFIED live 2026-11-19 — see
 *                 EnvelopeBuilder.buildVoucherWildcardProbeRequest's doc
 *                 comment). Try 'AllLedgerEntries.List,AllInventoryEntries.List'
 *                 first for ledger/inventory-line-level fields.
 *
 * Output: audit-output/voucher-probe-<timestamp>/<literal-type-name>/
 *   _raw.json            Full parsed voucher object(s), every tag/value.
 *   _tag-checklist.txt   Every distinct tag name seen, grouped by nesting
 *                        level (voucher -> each top-level .LIST -> each
 *                        entry's own .LIST), for a quick "does field X
 *                        exist at all, and under what name" scan.
 */
import axios from 'axios';
import * as iconv from 'iconv-lite';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as dotenv from 'dotenv';
dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

import { XMLParser } from 'fast-xml-parser';
import { EnvelopeBuilder } from '../src/tally/xml/envelope.builder';
import { TallyResponseParser } from '../src/tally/xml/response.parser';
import { buildTallyConfig } from '../src/config/configuration';
import { sanitizeTallyXml, toArray } from '../src/tally/xml/xml.utils';
import { VoucherTypeHierarchyResolver } from '../src/mapping/voucher-type-hierarchy.resolver';

const tally = buildTallyConfig();
const builder = new EnvelopeBuilder();
const parser = new TallyResponseParser();

// Same shape as TallyResponseParser's own private parser config — duplicated
// here rather than exposed, since this script deliberately bypasses
// mapVoucher's fixed field assumptions and needs the raw tree instead.
const rawParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  processEntities: { enabled: true, maxTotalExpansions: 1_000_000, maxExpandedLength: 10_000_000 },
  htmlEntities: true,
  ignoreDeclaration: true,
  ignorePiTags: true,
});

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function post(xml: string, label: string): Promise<string> {
  const startedAt = Date.now();
  const response = await axios.post(tally.baseUrl, xml, {
    responseType: 'arraybuffer',
    timeout: tally.timeoutMs,
    headers: { 'Content-Type': 'text/xml; charset=utf-8', Accept: 'text/xml, application/xml' },
    validateStatus: () => true,
    maxContentLength: Infinity,
    maxBodyLength: Infinity,
  });
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`${label}: HTTP ${response.status}`);
  }
  const buffer = Buffer.isBuffer(response.data) ? response.data : Buffer.from(response.data);
  const contentType = String(response.headers?.['content-type'] ?? '');
  const match = contentType.match(/charset=([^;]+)/i);
  let encoding = match ? match[1].trim().toLowerCase() : 'utf-8';
  if (encoding === 'utf8') encoding = 'utf-8';
  if (!iconv.encodingExists(encoding)) encoding = 'utf-8';
  const body = iconv.decode(buffer, encoding);
  console.log(`  [${label}] ${response.status} in ${Date.now() - startedAt}ms (${body.length} chars)`);
  return body;
}

/** Same BODY.DATA.COLLECTION.VOUCHER lookup as TallyResponseParser.collectionItems. */
function extractVouchers(rawXml: string): any[] {
  const xml = sanitizeTallyXml(rawXml ?? '');
  if (!xml || /^<ENVELOPE\s*\/?>(\s*<\/ENVELOPE>)?$/i.test(xml.replace(/<\?xml[^>]*\?>/i, '').trim())) {
    return [];
  }
  const tree: any = rawParser.parse(xml);
  const envelope = tree?.ENVELOPE ?? {};
  const collection = envelope?.BODY?.DATA?.COLLECTION ?? envelope?.BODY?.DATA ?? {};
  const collections = toArray<any>(collection);
  const items: any[] = [];
  for (const col of collections) {
    items.push(...toArray<any>(col?.VOUCHER));
  }
  return items;
}

function tagsOf(node: unknown): string[] {
  const obj = Array.isArray(node) ? node[0] : node;
  if (!obj || typeof obj !== 'object') return [];
  return Object.keys(obj);
}

/** Flattened tag report: voucher -> each top-level .LIST -> each entry's own .LIST. */
function describeVoucher(voucher: any): string[] {
  const lines: string[] = [];
  const topTags = tagsOf(voucher);
  lines.push(`VOUCHER top-level tags (${topTags.length}): ${topTags.join(', ')}`);

  for (const listKey of topTags.filter((k) => k.endsWith('.LIST'))) {
    const entries = toArray<any>(voucher[listKey]).filter((e) => e && typeof e === 'object');
    if (entries.length === 0) {
      lines.push(`  ${listKey}: present but empty / no object entries`);
      continue;
    }
    const entryTags = tagsOf(entries[0]);
    lines.push(
      `  ${listKey} (${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}) tags: ${entryTags.join(', ')}`,
    );
    for (const nestedKey of entryTags.filter((k) => k.endsWith('.LIST'))) {
      const nestedEntries = toArray<any>(entries[0][nestedKey]).filter(
        (e) => e && typeof e === 'object',
      );
      if (nestedEntries.length === 0) {
        lines.push(`    ${nestedKey}: present but empty / no object entries`);
        continue;
      }
      lines.push(`    ${nestedKey} (${nestedEntries.length}) tags: ${tagsOf(nestedEntries[0]).join(', ')}`);
    }
  }
  return lines;
}

async function main() {
  const args = process.argv.slice(2);
  const fetchArg = args.find((a) => a.startsWith('--fetch='));
  const extraFetchFields = fetchArg
    ? fetchArg
        .slice('--fetch='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const positional = args.filter((a) => !a.startsWith('--'));
  const [voucherTypeArg, fromDate, toDate, voucherNumber] = positional;
  if (!voucherTypeArg || !fromDate || !toDate) {
    console.error(
      'Usage: npx ts-node scripts/voucher-field-probe.ts <voucherType> <fromDate YYYYMMDD> <toDate YYYYMMDD> [voucherNumber] [--fetch=A.List,B.List]',
    );
    process.exitCode = 1;
    return;
  }

  console.log(`Tally base URL: ${tally.baseUrl}`);

  console.log('\n[1/3] Probing companies...');
  const companiesXml = await post(builder.buildCompaniesRequest(), 'companies');
  const companies = parser.mapCompanies(companiesXml);
  if (companies.length === 0) {
    throw new Error('No company loaded in Tally — open a company in TallyPrime first.');
  }
  const company = companies[0].name;
  console.log(`  Using company: "${company}"`);

  await sleep(300);
  console.log('\n[2/3] Resolving real literal name(s) for this Voucher Type...');
  const voucherTypesXml = await post(builder.buildVoucherTypesRequest(company), 'voucher-types');
  const voucherTypes = parser.mapVoucherTypes(voucherTypesXml);
  const resolver = new VoucherTypeHierarchyResolver(voucherTypes);

  const target = voucherTypeArg.trim().toLowerCase();
  const exactMatch = voucherTypes.find((vt) => vt.name.trim().toLowerCase() === target);
  const literalNames = exactMatch
    ? [exactMatch.name]
    : voucherTypes
        .filter((vt) => (resolver.resolveReservedBehavior(vt.name) ?? '').trim().toLowerCase() === target)
        .map((vt) => vt.name);

  if (literalNames.length === 0) {
    console.error(`\nNo Voucher Type on "${company}" named or behaving as "${voucherTypeArg}".`);
    console.error('Available Voucher Type names on this company:');
    for (const vt of voucherTypes) {
      console.error(`  ${vt.name}  (reserved behavior: ${resolver.resolveReservedBehavior(vt.name) ?? '?'})`);
    }
    process.exitCode = 1;
    return;
  }
  console.log(`  Literal name(s) to probe: ${literalNames.join(', ')}`);

  const outDir = path.resolve(__dirname, '..', 'audit-output', `voucher-probe-${Date.now()}`);
  await fs.mkdir(outDir, { recursive: true });

  for (const literalName of literalNames) {
    await sleep(300);
    console.log(`\n[3/3] Wildcard-probing "${literalName}" vouchers ${fromDate}-${toDate}${voucherNumber ? ` #${voucherNumber}` : ''}...`);
    const xml = builder.buildVoucherWildcardProbeRequest(
      company,
      fromDate,
      toDate,
      literalName,
      voucherNumber,
      extraFetchFields,
    );
    const rawXml = await post(xml, `probe:${literalName}`);
    const vouchers = extractVouchers(rawXml);
    console.log(`  ${vouchers.length} matching voucher(s)`);
    if (vouchers.length === 0) continue;

    const typeDir = path.join(outDir, literalName.replace(/[^a-zA-Z0-9]+/g, '_'));
    await fs.mkdir(typeDir, { recursive: true });
    await fs.writeFile(path.join(typeDir, '_raw.json'), JSON.stringify(vouchers, null, 2));

    const checklist: string[] = [];
    vouchers.forEach((v, i) => {
      checklist.push(`=== Voucher ${i + 1}/${vouchers.length} ===`);
      checklist.push(...describeVoucher(v));
      checklist.push('');
    });
    await fs.writeFile(path.join(typeDir, '_tag-checklist.txt'), checklist.join('\n'));
    console.log(`  Written: ${typeDir}`);
  }

  console.log(`\nDone. Output directory: ${outDir}`);
}

main().catch((err) => {
  console.error('\nVOUCHER FIELD PROBE FAILED:', err);
  process.exitCode = 1;
});
