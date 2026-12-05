import { BadRequestException, Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ExtractionJob } from '@prisma/client';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '../../redis/redis.module';
import {
  TallyCompany,
  TallyCostCategory,
  TallyCostCentre,
  TallyCurrency,
  TallyGodown,
  TallyGroup,
  TallyGstRateDetail,
  TallyLedger,
  TallyStockCategory,
  TallyStockGroup,
  TallyStockItem,
  TallyUnit,
  TallyVoucherType,
} from '../interfaces/tally.interfaces';
import { TALLY_CONNECTOR, TallyConnector } from '../tally-connector.interface';
import { EnvelopeBuilder } from '../xml/envelope.builder';
import { TallyResponseParser } from '../xml/response.parser';
import { XmlParseWorkerService } from '../xml/xml-parse-worker.service';
import {
  ExtractionJobRepository,
  ExtractionType,
  TallyExtractionServiceBase,
} from './tally-extraction.base';

const COMPANIES_CACHE_KEY = 'tally:companies';
const COMPANIES_CACHE_TTL_SECONDS = 15;

/**
 * One independently-callable, independently-testable method per Tally master
 * type. Today: Companies, Ledgers, Groups, Stock Items, Cost Centres — the
 * masters this project's Tally↔Zoho mapping (docs/tally-zoho-function-mapping.md)
 * actually needs right now. Adding another master (Godowns, Currencies, ...)
 * means one more method here plus one more EnvelopeBuilder/
 * TallyResponseParser pair — nothing else in this class needs to change.
 */
@Injectable()
export class MasterExtractionService extends TallyExtractionServiceBase {
  constructor(
    @Inject(XmlParseWorkerService) private readonly parserWorker: XmlParseWorkerService,
    @Inject(EnvelopeBuilder) builder: EnvelopeBuilder,
    @Inject(TALLY_CONNECTOR) connector: TallyConnector,
    @Inject(TallyResponseParser) parser: TallyResponseParser,
    @Inject(ConfigService) config: ConfigService,
    @Optional() @Inject('EXTRACTION_JOB_REPOSITORY') jobs: ExtractionJobRepository | undefined,
    @Optional() @Inject(REDIS_CLIENT) redis: Redis | undefined,
  ) {
    super(builder, connector, parser, config, jobs, redis);
  }

  async getCompanies(useCache = true): Promise<TallyCompany[]> {
    if (useCache) {
      const cached = await this.readCache<TallyCompany[]>(COMPANIES_CACHE_KEY);
      if (cached) return cached;
    }

    const result = await this.runExtraction(ExtractionType.COMPANIES, null, {}, async () => {
      const xml = this.builder.buildCompaniesRequest();
      const raw = await this.connector.post(xml);
      return this.parser.mapCompanies(raw);
    });

    await this.writeCache(COMPANIES_CACHE_KEY, result, COMPANIES_CACHE_TTL_SECONDS);
    return result;
  }

  /**
   * Resolves the real date range to fetch for `company`: an explicit
   * fromDate/toDate always wins (returned unchanged, without even looking up
   * the company), otherwise falls back to Tally's own company record
   * through today. Pulled out here so every caller (full sync, voucher
   * extraction, bulk export) shares one answer to "what does 'full history'
   * mean for this company" instead of each guessing independently. Each side
   * resolves independently: an explicit fromDate with no toDate still
   * defaults the end to today, not the other way around.
   *
   * Prefers BooksFrom over StartingFrom for the default `from` — confirmed
   * live 2026-10-30 against a real split company (AJP IMPEX PRIVATE LIMITED
   * (From 25)) that these two can diverge by MONTHS: StartingFrom read
   * 20240401 (just that company record's financial-year label) while
   * BooksFrom read 20241201 (when its books actually start) — defaulting to
   * StartingFrom meant every VOUCHERS fetch wastefully walked 8 months of
   * guaranteed-empty date range before reaching any real data, each empty
   * chunk still paying Tally's full per-request collection-scan overhead
   * (~7s, confirmed live) for nothing. StartingFrom is kept as a fallback
   * for a company where BooksFrom is absent, not removed outright — some
   * Tally installations don't populate it.
   *
   * Existing to fix a real gap, not a hypothetical one: TransactionExtractionService.
   * getVouchers previously required from/to and would otherwise fetch a
   * narrow/wrong manually-guessed range (or, via the agent-tunnel dispatch
   * path, crash deep in the date-range chunker when they were omitted
   * entirely) — see that class's doc comment.
   */
  async resolveDateRange(
    company: string,
    fromDate?: string,
    toDate?: string,
  ): Promise<{ from: string; to: string }> {
    if (fromDate && toDate) return { from: fromDate, to: toDate };

    const companies = await this.getCompanies();
    const companyInfo = companies.find(
      (c) => c.name.trim().toLowerCase() === company.trim().toLowerCase(),
    );
    return {
      from: fromDate ?? companyInfo?.booksFrom ?? companyInfo?.startingFrom ?? '20000101',
      to: toDate ?? this.today(),
    };
  }

  private today(): string {
    return new Date().toISOString().slice(0, 10).replace(/-/g, '');
  }

  async getLedgers(
    company?: string,
    fromDate?: string,
    toDate?: string,
    signal?: AbortSignal,
    externalJobId?: string,
  ): Promise<TallyLedger[]> {
    const resolved = this.resolveCompany(company);
    if (fromDate && toDate) this.assertDateRange(fromDate, toDate);
    return this.runExtraction(
      ExtractionType.LEDGERS,
      resolved,
      { company: resolved, fromDate: fromDate ?? null, toDate: toDate ?? null },
      async (job) => {
        const ledgers = await this.fetchLedgersBatched(resolved, fromDate, toDate, signal, job);
        return this.enrichLedgersWithUnder(ledgers, resolved, signal);
      },
      externalJobId,
    );
  }

  /**
   * `under` (the ledger's own Group's parent, e.g. "Indirect Expenses" for
   * a ledger Under "Office Exp") — named after Tally's own "Under" display
   * (not "grandparent"), per explicit request. Same technique as getGroups'
   * under/getStockGroups' grandparent: a single Ledger's own TDL response
   * has no way to look up its Group's parent, so this needs a one-off
   * Groups fetch to build the name->parent map. Added 2026-11-13, VERIFIED
   * live against "10502 WH 20amp Skt Petra" (MasterID 39702, Under "Office
   * Exp" which itself is Under "Indirect Expenses") — previously only the
   * COA dispatch path (ExtractionsProcessor.dispatchDerivedLedgers) computed
   * this; the plain Ledgers extraction left TallyLedger.under undefined for
   * every row, which is exactly the gap a user screenshot flagged (Tally's
   * own "Under: Office Exp (Indirect Expenses)" second line missing from
   * the extracted data).
   *
   * Best-effort, same pattern as fetchGstRateSetupReport: a Groups fetch
   * failure degrades to the ledgers unmodified (`under` stays undefined on
   * every row, the SAME behavior this project had before this enrichment
   * existed) rather than failing the whole getLedgers call over an
   * enrichment that isn't load-bearing.
   */
  private async enrichLedgersWithUnder(
    ledgers: TallyLedger[],
    company: string,
    signal?: AbortSignal,
  ): Promise<TallyLedger[]> {
    try {
      const groupsXml = this.builder.buildGroupsRequest(company);
      const groupsRaw = await this.connector.post(groupsXml, { signal, retries: 0 });
      const groups = this.parser.mapGroups(groupsRaw);
      const parentByName = new Map(groups.map((g) => [g.name, g.parent]));
      // `under` is spread in right after name/parent (NOT appended at the
      // end via `...l, under`) — added 2026-11-14 after a user report that
      // the column was effectively invisible/"missing" buried as the very
      // last of 60 columns on a real Ledgers export; keeping it next to
      // `parent` (the column it directly explains — Tally's own "Under:
      // X (Y)" display keeps them adjacent too) is what the dynamic Excel
      // header actually reflects, since column order there is just this
      // object's own key insertion order.
      return ledgers.map((l) => {
        const { name, parent, ...rest } = l;
        return {
          name,
          parent,
          under: parent ? (parentByName.get(parent) ?? null) : null,
          ...rest,
        };
      });
    } catch (err) {
      this.logger.warn(
        `Could not fetch Groups to compute Under for LEDGERS for "${company}" (continuing ` +
          `without it — every other ledger field is unaffected): ${String(err)}`,
      );
      return ledgers;
    }
  }

  /**
   * "Company-dominant" GST classification — added 2026-11-14 after a live
   * investigation (real Group "Advance for Land-CP3", MasterID 15622)
   * proved Tally's own Group Alteration screen shows "Taxability Type:
   * Taxable / IGST Rate: 18%" for a Group with NO own classification
   * (SRCOFGSTDETAILS "As per Company/Group") via a row explicitly labeled
   * "Nature of Transaction: System Inferred" — confirming this is NOT a
   * stored field at all (a full wildcard dump of this exact Group's every
   * native field showed TAXABILITY empty and GSTRATE 0 on every duty head;
   * the Company master's own full wildcard dump has no GST field either),
   * but a live UI computation Tally performs with no TDL export mechanism.
   *
   * This approximates that inference using data this project ALREADY
   * fetches and trusts (the "GST Rate Setup" report, the same one backing
   * TallyStockGroup/TallyStockItem's `effectiveGstRate`): the single most
   * common (Taxability, Rate) pair across every one of this company's real
   * Stock Item/Group GST classifications. VERIFIED this matches live: this
   * company's dominant classification is Taxable/18%, exactly what Tally's
   * own "System Inferred" row showed for the test Group.
   *
   * Deliberately NOT named/treated as this Group's own `gstRate` —
   * `TallyGroup.companyDominantGstRate`'s doc comment explains why it's a
   * separate, clearly-labeled field instead: it's a company-wide aggregate,
   * not verified per-Group, and would be actively misleading (not just
   * blank) applied to a Group with no real GST relevance at all (e.g.
   * "Bank Accounts", "Capital Account").
   */
  private computeDominantGstClassification(
    resolvedGst: Map<string, { taxability: string | null; rate: number | null; hsnCode: string | null }>,
  ): { taxability: string | null; rate: number | null } {
    const counts = new Map<string, { taxability: string | null; rate: number | null; count: number }>();
    for (const entry of resolvedGst.values()) {
      if (entry.taxability === null && entry.rate === null) continue;
      const key = `${entry.taxability ?? ''}|${entry.rate ?? ''}`;
      const existing = counts.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(key, { taxability: entry.taxability, rate: entry.rate, count: 1 });
      }
    }
    let best: { taxability: string | null; rate: number | null; count: number } | null = null;
    for (const candidate of counts.values()) {
      if (!best || candidate.count > best.count) best = candidate;
    }
    return best ? { taxability: best.taxability, rate: best.rate } : { taxability: null, rate: null };
  }

  async getGroups(company?: string): Promise<TallyGroup[]> {
    const resolved = this.resolveCompany(company);
    return this.runExtraction(ExtractionType.GROUPS, resolved, { company: resolved }, async () => {
      const xml = this.builder.buildGroupsRequest(resolved);
      const raw = await this.connector.post(xml);
      const groups = this.parser.mapGroups(raw);
      // `under` (this Group's own parent's parent, e.g. "Current Assets"
      // for "Advance for Land-CP3") — named after Tally's own "Under"
      // display (not "grandparent"), per explicit request. A single
      // Group's own TDL response has no way to look up another Group's
      // parent, so this needs the full fetch's own name->parent map, built
      // here rather than reusing GroupHierarchyResolver (a src/mapping/
      // concern — this method stays a pure raw-extraction one, no
      // Zoho-mapping import).
      const parentByName = new Map(groups.map((g) => [g.name, g.parent]));
      // See computeDominantGstClassification's doc comment — same report
      // fetch getStockGroups/getStockItems already use.
      const resolvedGst = await this.fetchGstRateSetupReport(resolved);
      const dominant = this.computeDominantGstClassification(resolvedGst);
      const dominantHalf = dominant.rate !== null ? dominant.rate / 2 : null;
      // Spread in right after name/parent, not appended at the end — see
      // enrichLedgersWithUnder's matching 2026-11-14 doc comment for why
      // (buried-at-the-end columns read as "missing" to a user scanning
      // left to right). companyDominant* fields are inserted right after
      // this Group's own cgstRate/sgstRate/igstRate (immediately before
      // currencyCode) for direct side-by-side comparison.
      return groups.map((g) => {
        const { name, parent, currencyCode, ...beforeCurrency } = g;
        return {
          name,
          parent,
          under: parent ? (parentByName.get(parent) ?? null) : null,
          ...beforeCurrency,
          companyDominantGstTaxability: dominant.taxability,
          companyDominantGstRate: dominant.rate,
          companyDominantCgstRate: dominantHalf,
          companyDominantSgstRate: dominantHalf,
          companyDominantIgstRate: dominant.rate,
          currencyCode,
        };
      });
    });
  }

  async getCostCentres(company?: string): Promise<TallyCostCentre[]> {
    const resolved = this.resolveCompany(company);
    return this.runExtraction(
      ExtractionType.COST_CENTRES,
      resolved,
      { company: resolved },
      async () => {
        const xml = this.builder.buildCostCentresRequest(resolved);
        const raw = await this.connector.post(xml);
        return this.parser.mapCostCentres(raw);
      },
    );
  }

  /**
   * Remaining standard master types (added 2026-09-19 for comprehensive
   * extraction — see TallyFullSyncService, the orchestrator that calls all
   * of these plus getLedgers/getStockItems/getGroups/getCostCentres/
   * getVouchers together and caches the lot in Redis). None of these need
   * fetchLedgersBatched/fetchStockItemsBatched's AlterID-range batching —
   * VERIFIED live that every one of them is small on a real company (0-56
   * records), unlike Ledgers/Stock Items which can run into the thousands.
   */
  async getStockGroups(company?: string): Promise<TallyStockGroup[]> {
    const resolved = this.resolveCompany(company);
    return this.runExtraction(
      ExtractionType.STOCK_GROUPS,
      resolved,
      { company: resolved },
      async () => {
        const xml = this.builder.buildStockGroupsRequest(resolved);
        const raw = await this.connector.post(xml);
        const groups = this.parser.mapStockGroups(raw);
        const resolvedGst = await this.fetchGstRateSetupReport(resolved);
        // grandparent (this Stock Group's own parent's parent, e.g. "3M" for
        // "Buffing Pad(SG)") — same technique as getGroups' grandparent: a
        // single Stock Group's own TDL response has no way to look up
        // another Stock Group's parent, so this needs the full fetch's own
        // name->parent map, built here.
        const byName = new Map(groups.map((g) => [g.name, g]));
        const parentByName = new Map(groups.map((g) => [g.name, g.parent]));
        return groups.map((g) => {
          // See TallyStockGroup.effectiveGstRateDetails' doc comment: prefers
          // the first ancestor's own REAL gstRateDetails; only derives a
          // synthetic CGST/SGST/IGST split (Cess deliberately omitted) from
          // the report's single combined rate once the chain is exhausted.
          const gstRateDetailsResolved = this.resolveUpStockGroupChain<TallyGstRateDetail[]>(
            g.name,
            byName,
            (group) => (group.gstRateDetails.length > 0 ? group.gstRateDetails : null),
            (name) => {
              const rate = resolvedGst.get(name)?.rate ?? null;
              if (rate === null) return null;
              const half = rate / 2;
              return [
                { dutyHead: 'CGST', rate: half },
                { dutyHead: 'SGST/UTGST', rate: half },
                { dutyHead: 'IGST', rate },
              ];
            },
          );
          const effectiveGstRateDetails = gstRateDetailsResolved?.value ?? [];
          // See TallyStockGroup.effectiveCgstRate's doc comment — the same
          // breakdown above, pulled into its own flat columns so a raw
          // Excel download shows readable "CGST Rate"/"SGST/UTGST Rate"/
          // "IGST Rate" values instead of one cell of stringified JSON.
          const rateByDutyHead = (dutyHead: string) =>
            effectiveGstRateDetails.find((d) => d.dutyHead === dutyHead)?.rate ?? null;
          // See TallyStockGroup.effectiveCessRate's doc comment — same
          // flattening, for the duty head CGST/SGST/IGST deliberately don't
          // cover.
          const valuationTypeByDutyHead = (dutyHead: string) =>
            effectiveGstRateDetails.find((d) => d.dutyHead === dutyHead)?.valuationType ?? null;
          const gstTaxabilityResolved = this.resolveUpStockGroupChain(
            g.name,
            byName,
            (group) => group.gstTaxability,
            (name) => resolvedGst.get(name)?.taxability ?? null,
          );
          const gstRateResolved = this.resolveUpStockGroupChain(
            g.name,
            byName,
            (group) => group.gstRate,
            (name) => resolvedGst.get(name)?.rate ?? null,
          );
          const hsnCodeResolved = this.resolveUpStockGroupChain(
            g.name,
            byName,
            (group) => group.hsnCode,
            (name) => resolvedGst.get(name)?.hsnCode ?? null,
          );
          return {
            ...g,
            effectiveGstTaxability: gstTaxabilityResolved?.value ?? null,
            effectiveGstRate: gstRateResolved?.value ?? null,
            effectiveHsnCode: hsnCodeResolved?.value ?? null,
            // See TallyStockGroup.effectiveHsnSourceName/
            // effectiveGstSourceName's doc comment. `source` is null (not
            // the group's own name) when the group's OWN value resolved it
            // — Tally's UI only shows this row at all when the top-level
            // "HSN/SAC Details"/"GST Rate Details" selector itself already
            // says "As per Company/Stock Group" (i.e. hsnSourceOfDetails/
            // gstSourceOfDetails above, not this field).
            effectiveHsnSourceName:
              hsnCodeResolved && hsnCodeResolved.source !== g.name ? hsnCodeResolved.source : null,
            effectiveGstSourceName:
              gstRateResolved && gstRateResolved.source !== g.name ? gstRateResolved.source : null,
            effectiveGstRateDetails,
            effectiveCgstRate: rateByDutyHead('CGST'),
            effectiveSgstRate: rateByDutyHead('SGST/UTGST'),
            effectiveIgstRate: rateByDutyHead('IGST'),
            effectiveCessRate: rateByDutyHead('Cess'),
            effectiveCessValuationType: valuationTypeByDutyHead('Cess'),
            grandparent: g.parent ? (parentByName.get(g.parent) ?? null) : null,
          };
        });
      },
    );
  }

  /**
   * Walks UP a Stock Group's parent chain (this group, then its parent, then
   * its parent's parent, ...) looking for the first ancestor that resolves a
   * value — either that ancestor's OWN explicit field, or that SAME
   * ancestor's entry in the "GST Rate Setup" report. Added 2026-11-12 after
   * a live-verified gap: the single-level check this replaced
   * (`g.gstTaxability ?? resolvedGst.get(g.name)?.taxability`) only ever
   * looked at the Stock Group itself, so a Stock Group buried several levels
   * deep (e.g. "Buffing Pad(SG)" -> "Saint Gobin" -> "3M") stayed
   * unresolved even though Tally's own "Under" display clearly shows a
   * cascaded value for it (Taxable/18%) — because the report only covers
   * 1330 of this company's ~5492 real Stock Item/Group masters (VERIFIED
   * live: an opaque Tally-internal scoping this project found no TDL control
   * over, not a bug), and "Saint Gobin" specifically isn't one of them, but
   * its own parent "3M" IS. Confirmed live: "3M" itself also fully inherits
   * (own gstTaxability null) yet resolves via the report to Taxable/18% —
   * proving the report's resolution for ONE node is exactly what an
   * ancestor further down the chain should inherit, the same way Tally's UI
   * cascades it.
   */
  /**
   * Return shape changed 2026-11-18 from `T | null` to `{ value, source } |
   * null` — `source` is the name of whichever ancestor (Stock Group, or the
   * starting Stock Item itself when called from getStockItems) actually
   * resolved the value. This is Tally's own "Source of details" row on the
   * HSN/SAC Details/GST Rate Details screens — VERIFIED live this exact row
   * exists (e.g. "Plastic" on Stock Item "Steel Dustbin", MasterID 6413,
   * whose own HSN/SAC is blank but cascades from its parent Stock Group
   * "Plastic") but is NOT exposed via TDL Collection or any discovered
   * report (see TallyGroup.reverseChargeApplicable's doc comment for the
   * exhaustive search that already concluded this for a Stock Group's own
   * cascade). Rather than give up a second time, this COMPUTES the
   * equivalent: `source` is simply which node's `ownValue`/`reportValue`
   * this walk actually used, which is already exactly the information
   * needed — Tally's UI isn't reading an extra hidden field either, it's
   * display logic over the identical cascade this method already performs.
   */
  private resolveUpStockGroupChain<T>(
    startName: string,
    byName: Map<string, TallyStockGroup>,
    ownValue: (group: TallyStockGroup) => T | null | undefined,
    reportValue: (name: string) => T | null,
  ): { value: T; source: string } | null {
    let current: string | null = startName;
    const seen = new Set<string>();
    while (current && !seen.has(current)) {
      seen.add(current);
      const group = byName.get(current);
      const own = group ? (ownValue(group) ?? null) : null;
      if (own !== null) return { value: own, source: current };
      const fromReport = reportValue(current);
      if (fromReport !== null) return { value: fromReport, source: current };
      current = group?.parent ?? null;
    }
    return null;
  }

  /**
   * Best-effort fetch of the "GST Rate Setup" report — see
   * TallyResponseParser.mapGstRateSetupReport's doc comment for what this
   * is and why getStockGroups needs it (Tally's own RESOLVED/cascaded GST
   * classification for a Stock Group that inherits rather than overrides).
   * Never throws: a company whose Tally version/config doesn't expose this
   * report (or a transient failure) degrades to "no resolved backfill,
   * just the raw own-classification fields" — the SAME behavior this
   * project had before this report was discovered — rather than failing
   * the whole getStockGroups call over an enrichment that's explicitly
   * best-effort, not load-bearing.
   */
  private async fetchGstRateSetupReport(
    company: string,
  ): Promise<Map<string, { taxability: string | null; rate: number | null; hsnCode: string | null }>> {
    try {
      const xml = this.builder.buildReportRequest({ reportName: 'GST Rate Setup', company });
      const raw = await this.connector.post(xml, { retries: 0 });
      return this.parser.mapGstRateSetupReport(raw);
    } catch (err) {
      this.logger.warn(
        `Could not fetch the "GST Rate Setup" report for "${company}" (continuing without the ` +
          `resolved-GST backfill — Stock Groups' own raw classification is unaffected): ${String(err)}`,
      );
      return new Map();
    }
  }

  async getStockCategories(company?: string): Promise<TallyStockCategory[]> {
    const resolved = this.resolveCompany(company);
    return this.runExtraction(
      ExtractionType.STOCK_CATEGORIES,
      resolved,
      { company: resolved },
      async () => {
        const xml = this.builder.buildStockCategoriesRequest(resolved);
        const raw = await this.connector.post(xml);
        return this.parser.mapStockCategories(raw);
      },
    );
  }

  async getUnits(company?: string): Promise<TallyUnit[]> {
    const resolved = this.resolveCompany(company);
    return this.runExtraction(ExtractionType.UNITS, resolved, { company: resolved }, async () => {
      const xml = this.builder.buildUnitsRequest(resolved);
      const raw = await this.connector.post(xml);
      return this.parser.mapUnits(raw);
    });
  }

  async getCurrencies(company?: string): Promise<TallyCurrency[]> {
    const resolved = this.resolveCompany(company);
    return this.runExtraction(
      ExtractionType.CURRENCIES,
      resolved,
      { company: resolved },
      async () => {
        const xml = this.builder.buildCurrenciesRequest(resolved);
        const raw = await this.connector.post(xml);
        return this.parser.mapCurrencies(raw);
      },
    );
  }

  async getGodowns(company?: string): Promise<TallyGodown[]> {
    const resolved = this.resolveCompany(company);
    return this.runExtraction(
      ExtractionType.GODOWNS,
      resolved,
      { company: resolved },
      async () => {
        const xml = this.builder.buildGodownsRequest(resolved);
        const raw = await this.connector.post(xml);
        return this.parser.mapGodowns(raw);
      },
    );
  }

  async getCostCategories(company?: string): Promise<TallyCostCategory[]> {
    const resolved = this.resolveCompany(company);
    return this.runExtraction(
      ExtractionType.COST_CATEGORIES,
      resolved,
      { company: resolved },
      async () => {
        const xml = this.builder.buildCostCategoriesRequest(resolved);
        const raw = await this.connector.post(xml);
        return this.parser.mapCostCategories(raw);
      },
    );
  }

  async getVoucherTypes(company?: string): Promise<TallyVoucherType[]> {
    const resolved = this.resolveCompany(company);
    return this.runExtraction(
      ExtractionType.VOUCHER_TYPES,
      resolved,
      { company: resolved },
      async () => {
        const xml = this.builder.buildVoucherTypesRequest(resolved);
        const raw = await this.connector.post(xml);
        return this.parser.mapVoucherTypes(raw);
      },
    );
  }

  /**
   * Period-scoped (fromDate/toDate) requests are REJECTED by default — see
   * TallyConfig.stockItemsPeriodScopingEnabled's doc comment. Confirmed live
   * 2026-08-22 against a real Tally instance: unlike LEDGERS (safe once
   * batched to periodBatchSize=4 and reserved ledgers excluded), a
   * period-scoped Stock Item value request wedged Tally's engine solid even
   * at a batch size of ONE item — batch size was never the actual variable;
   * something about computing a period-scoped OpeningValue/ClosingValue for
   * this company's stock items (several of which are service/subscription
   * line items, not physical inventory — "Not Applicable" units) is fatal
   * regardless. Rather than continuing to offer a "smaller batch" mitigation
   * that's now proven not to work, this fails fast with a clear reason
   * instead of wedging Tally again on every attempt.
   */
  async getStockItems(
    company?: string,
    fromDate?: string,
    toDate?: string,
    signal?: AbortSignal,
    externalJobId?: string,
  ): Promise<TallyStockItem[]> {
    const resolved = this.resolveCompany(company);
    if (fromDate && toDate) {
      this.assertDateRange(fromDate, toDate);
      if (!this.tally.stockItemsPeriodScopingEnabled) {
        throw new BadRequestException(
          'Period-scoped Stock Item fetches (fromDate/toDate) are disabled — confirmed live to ' +
            "wedge Tally's engine regardless of batch size, unlike Ledgers. Omit fromDate/toDate " +
            'for the safe, current-state fetch (which is also what a Zoho Item import wants — an ' +
            'opening balance, not a balance scoped to an arbitrary date range). If you have ' +
            'verified your own Tally instance handles this correctly, opt back in with ' +
            'TALLY_STOCK_ITEMS_PERIOD_SCOPING_ENABLED=true.',
        );
      }
    }
    return this.runExtraction(
      ExtractionType.STOCK_ITEMS,
      resolved,
      { company: resolved, fromDate: fromDate ?? null, toDate: toDate ?? null },
      async (job) => {
        const items = await this.fetchStockItemsBatched(resolved, fromDate, toDate, signal, job);
        // One report fetch for the whole call regardless of how many
        // AlterID batches fetchStockItemsBatched needed — see
        // TallyStockItem.effectiveGstTaxability's doc comment and
        // getStockGroups' identical use of this same report/method.
        const resolvedGst = await this.fetchGstRateSetupReport(resolved);
        // See TallyStockItem.effectiveHsnSourceName's doc comment for the
        // live bug this fixes: the two checks above (the item's own value,
        // then the GST Rate Setup report keyed by the ITEM's own name) never
        // walked into the item's PARENT STOCK GROUP chain at all — so an
        // item that inherits from its group (the common case: "HSN/SAC
        // Details: As per Company/Stock Group" in Tally's own UI) came back
        // null whenever that item's own name also wasn't one of the ~1330
        // (of ~5492) real masters the report happens to cover. VERIFIED
        // live on Stock Item "Steel Dustbin" (MasterID 6413): own hsnCode
        // null, not in the report by its own name either, yet its parent
        // Stock Group "Plastic" resolves HSN "3923" — exactly what Tally's
        // UI shows and this project was silently dropping. A lightweight,
        // best-effort raw Stock Groups fetch (same bypass-the-full-wrapper
        // pattern as enrichLedgersWithUnder) reuses the SAME
        // resolveUpStockGroupChain walk getStockGroups already proves
        // correct, started from each item's own `parent` instead of a
        // group's own name.
        let groupsByName = new Map<string, TallyStockGroup>();
        try {
          const groupsXml = this.builder.buildStockGroupsRequest(resolved);
          const groupsRaw = await this.connector.post(groupsXml, { signal, retries: 0 });
          const groups = this.parser.mapStockGroups(groupsRaw);
          groupsByName = new Map(groups.map((g) => [g.name, g]));
        } catch (err) {
          this.logger.warn(
            `Stock Items for "${resolved}": could not fetch Stock Groups for the parent-chain ` +
              `GST/HSN cascade (${err instanceof Error ? err.message : String(err)}) — falling ` +
              'back to each item\'s own value/report lookup only, same as before this fix.',
          );
        }
        return items.map((item) => {
          const ownGstRate = item.gstRate ?? resolvedGst.get(item.name)?.rate ?? null;
          const ownGstTaxability = item.gstTaxability ?? resolvedGst.get(item.name)?.taxability ?? null;
          const ownHsnCode = item.hsnCode ?? resolvedGst.get(item.name)?.hsnCode ?? null;

          const groupGstTaxability =
            ownGstTaxability === null && item.parent
              ? this.resolveUpStockGroupChain(
                  item.parent,
                  groupsByName,
                  (group) => group.gstTaxability,
                  (name) => resolvedGst.get(name)?.taxability ?? null,
                )
              : null;
          const groupGstRate =
            ownGstRate === null && item.parent
              ? this.resolveUpStockGroupChain(
                  item.parent,
                  groupsByName,
                  (group) => group.gstRate,
                  (name) => resolvedGst.get(name)?.rate ?? null,
                )
              : null;
          const groupHsnCode =
            ownHsnCode === null && item.parent
              ? this.resolveUpStockGroupChain(
                  item.parent,
                  groupsByName,
                  (group) => group.hsnCode,
                  (name) => resolvedGst.get(name)?.hsnCode ?? null,
                )
              : null;

          const effectiveGstTaxability = ownGstTaxability ?? groupGstTaxability?.value ?? null;
          const effectiveGstRate = ownGstRate ?? groupGstRate?.value ?? null;
          const effectiveHsnCode = ownHsnCode ?? groupHsnCode?.value ?? null;
          // CGST/SGST/IGST backfill — TallyStockItem.effectiveCgstRate's doc
          // comment: the parser already flattens the item's OWN
          // gstRateDetails into these three columns; an item that inherits
          // its rate (no gstRateDetails of its own, only a resolved
          // effectiveGstRate from the report/group chain) still deserves a
          // sensible split rather than three blank columns — same
          // CGST+SGST=IGST legal-equivalence this interface's gstRate doc
          // comment already relies on, same half-rate derivation already
          // proven live for TallyStockGroup.
          const halfRate = effectiveGstRate !== null ? effectiveGstRate / 2 : null;
          return {
            ...item,
            effectiveGstTaxability,
            effectiveGstRate,
            effectiveHsnCode,
            // See TallyStockItem.effectiveHsnSourceName/
            // effectiveGstSourceName's doc comment — the Stock Group that
            // actually provided the value, null when it was the item's own
            // (matches Tally's UI only showing this "Source of details" row
            // once the top-level selector already says "As per Company/
            // Stock Group").
            effectiveHsnSourceName: ownHsnCode === null ? (groupHsnCode?.source ?? null) : null,
            effectiveGstSourceName: ownGstRate === null ? (groupGstRate?.source ?? null) : null,
            effectiveCgstRate: item.effectiveCgstRate ?? halfRate,
            effectiveSgstRate: item.effectiveSgstRate ?? halfRate,
            effectiveIgstRate: item.effectiveIgstRate ?? effectiveGstRate,
          };
        });
      },
      externalJobId,
    );
  }

  /**
   * A large company's ledger collection can make Tally hang or time out if
   * asked for in one unbounded request. Below `masterBatchSize` this is
   * exactly the single request it always was — no behavior change for the
   * common case. Above it, a cheap Name+AlterID pass establishes the total
   * count, which is then split into batches, each fetched as a normal
   * full-field request scoped via an AlterID range filter (see
   * EnvelopeBuilder.buildLedgersRequest's `alterIdRange` param) — a plain
   * integer, not a name. Two name-based approaches were tried first and both
   * broke on real data: an alphabetical range mismatched Tally's own string
   * collation against JavaScript's sort order (one batch returned zero
   * records, another more than its slice), and exact-name matching silently
   * missed ~4% of records whose names contained a literal `&#13;&#10;`
   * marker (Tally's own encoding of an embedded CR/LF pasted into a name
   * field, which doesn't round-trip through a TDL string literal the same
   * way Tally compares it internally). AlterID has none of that ambiguity —
   * it's a plain number Tally bumps on every change, already one of the
   * fields fetched here.
   *
   * Each batch uses `retries: 0` — same reasoning as
   * TransactionExtractionService's date chunking: batching already trades one
   * big risky call for several small reliable ones, so a batch that times out
   * anyway is more likely a genuinely stuck Tally than a transient blip.
   *
   * The final count cross-check exists because a subtly wrong filter would
   * otherwise silently drop or duplicate records rather than error —
   * unacceptable for financial data. The expected total is the FULL cheap-pass
   * count (before filtering out any record with a null AlterID, which
   * shouldn't happen for a real persisted record but is not assumed away) —
   * any mismatch, including one caused by an unexpectedly null AlterID,
   * throws instead of returning partial data. This is exactly what caught
   * both name-based bugs during testing, before either could ship
   * incomplete data.
   */
  private async fetchLedgersBatched(
    company: string,
    fromDate?: string,
    toDate?: string,
    signal?: AbortSignal,
    job?: ExtractionJob | null,
  ): Promise<TallyLedger[]> {
    const isPeriodScoped = Boolean(fromDate && toDate);
    const namesXml = await this.connector.post(this.builder.buildLedgerNamesRequest(company), {
      signal,
    });
    const allEntries = await this.parserWorker.mapLedgers(namesXml);
    const totalCount = allEntries.length;

    // Tally's own system-computed ledgers (RESERVEDNAME set — e.g. "Profit &
    // Loss A/c") reliably wedge Tally when a *period-scoped* balance is
    // requested, even alone — see TallyLedger.reservedName's doc comment.
    // Confirmed live on this company: harmless for the all-time (unscoped)
    // path, so only pulled out of the batchable set when period-scoped.
    // They still appear in the result, just without a period balance —
    // silently dropping them would under-count against totalCount below.
    const reserved = isPeriodScoped ? allEntries.filter((l) => l.reservedName) : [];
    if (reserved.length > 0) {
      this.logger.warn(
        `LEDGERS for "${company}": ${reserved.length} reserved ledger(s) ` +
          `(${reserved.map((l) => l.name).join(', ')}) excluded from the period-scoped ` +
          'balance fetch — Tally cannot reliably compute a period balance for its own ' +
          'system-computed ledgers via this API. Returned with a null opening/closing balance.',
      );
    }
    const reservedNames = new Set(reserved.map((l) => l.name));
    const batchable = allEntries
      .filter((l): l is TallyLedger & { alterId: number } => l.alterId !== null)
      .filter((l) => !reservedNames.has(l.name))
      .sort((a, b) => a.alterId - b.alterId);
    const skippedCount = totalCount - reserved.length - batchable.length;
    if (skippedCount !== 0) {
      this.logger.warn(
        `LEDGERS for "${company}": ${skippedCount} record(s) have no AlterID ` +
          'and cannot be batched — the count cross-check below will catch this.',
      );
    }

    // Period-scoped (fromDate/toDate) requests get a much smaller batch
    // ceiling — see TallyConfig.periodBatchSize's doc comment: bisected
    // live against this Tally instance (ordinary ledgers only, reserved
    // ones already excluded above): 4 consistently fine, 10 consistently
    // wedged. This is independent of the reserved-ledger issue above — even
    // a batch of ordinary ledgers has a real ceiling.
    const batchSize = isPeriodScoped ? this.tally.periodBatchSize : this.tally.masterBatchSize;

    // Compares against totalCount, not batchable.length: a record missing
    // its AlterID still comes back correctly from this unfiltered
    // single-request path (it only needs AlterID for the batched/filtered
    // path below), so it must still count toward "small enough for one
    // request" — otherwise a company with one AlterID-less straggler would
    // wrongly skip straight to batching. The plain, unfiltered single-
    // request path only applies when there's no `reserved` set to carve
    // out — otherwise that plain request would ask Tally for the reserved
    // ledger's period balance too, right back into the hang this whole
    // method exists to avoid. With any reserved ledgers present we always
    // go through the AlterID-range batching path below, which excludes
    // them by construction (`batchable` already excludes them).
    if (reserved.length === 0 && totalCount <= batchSize) {
      const xml = this.builder.buildLedgersRequest(company, fromDate, toDate);
      const raw = await this.connector.post(xml, { signal });
      return this.parserWorker.mapLedgers(raw);
    }

    const batchCount = Math.max(1, Math.ceil(batchable.length / batchSize));
    this.logger.log(
      `LEDGERS for "${company}": ${totalCount} record(s) — batching into ` +
        `${batchCount} request(s) of at most ${batchSize}${reserved.length ? ` (+${reserved.length} reserved, balance-less)` : ''}.`,
    );

    // Reserved ledgers already have name/alterId/reservedName from the cheap
    // names pass above and null balances (that pass never asked for them) —
    // exactly the shape we want, no separate request needed.
    const results: TallyLedger[] = [...reserved];
    for (let i = 0; i < batchable.length; i += batchSize) {
      if (signal?.aborted) throw new Error('Extraction cancelled.');
      const batch = batchable.slice(i, i + batchSize);
      const startedAt = Date.now();
      const alterIdRange = { from: batch[0].alterId, to: batch[batch.length - 1].alterId };
      const xml = this.builder.buildLedgersRequest(company, fromDate, toDate, alterIdRange);
      const raw = await this.connector.post(xml, { retries: 0, signal });
      const parsed = await this.parserWorker.mapLedgers(raw);
      results.push(...parsed);
      const progressMsg =
        `batch ${i / batchSize + 1}/${batchCount} ` +
        `(AlterID ${alterIdRange.from}-${alterIdRange.to}, ${batch.length} expected): ` +
        `${parsed.length} record(s) in ${Date.now() - startedAt}ms, ${results.length}/${totalCount} total so far`;
      this.logger.log(`  ${progressMsg}`);
      await this.reportProgress(job ?? null, progressMsg, results.length);

      const isLastBatch = i + batchSize >= batchable.length;
      if (!isLastBatch && this.tally.chunkDelayMs > 0) {
        await this.sleep(this.tally.chunkDelayMs, signal);
      }
    }

    if (results.length !== totalCount) {
      throw new Error(
        `Batched LEDGERS fetch for "${company}" returned ${results.length} record(s), ` +
          `expected ${totalCount} — a batch likely dropped or duplicated ` +
          'records. Not returning partial data.',
      );
    }
    return results;
  }

  /** Stock-item counterpart of fetchLedgersBatched — see its doc comment for the full rationale. */
  private async fetchStockItemsBatched(
    company: string,
    fromDate?: string,
    toDate?: string,
    signal?: AbortSignal,
    job?: ExtractionJob | null,
  ): Promise<TallyStockItem[]> {
    const namesXml = await this.connector.post(this.builder.buildStockItemNamesRequest(company), {
      signal,
    });
    const allEntries = await this.parserWorker.mapStockItems(namesXml);
    const totalCount = allEntries.length;
    const batchable = allEntries
      .filter((s): s is TallyStockItem & { alterId: number } => s.alterId !== null)
      .sort((a, b) => a.alterId - b.alterId);
    if (batchable.length !== totalCount) {
      this.logger.warn(
        `STOCK_ITEMS for "${company}": ${totalCount - batchable.length} record(s) have no AlterID ` +
          'and cannot be batched — the count cross-check below will catch this.',
      );
    }

    // A SEPARATE, more conservative ceiling from fetchLedgersBatched's —
    // period-scoped stock valuation (FIFO/weighted-average costing across
    // potentially many purchase/sale lots per item) is NOT equivalent in
    // cost to summing a ledger's transactions; see
    // TallyConfig.periodBatchSizeStockItems's doc comment for the live
    // incident that disproved sharing the LEDGERS-bisected value here.
    const batchSize =
      fromDate && toDate ? this.tally.periodBatchSizeStockItems : this.tally.masterBatchSize;

    if (totalCount <= batchSize) {
      const xml = this.builder.buildStockItemsRequest(company, fromDate, toDate);
      const raw = await this.connector.post(xml, { signal });
      return this.parserWorker.mapStockItems(raw);
    }

    const batchCount = Math.ceil(batchable.length / batchSize);
    this.logger.log(
      `STOCK_ITEMS for "${company}": ${totalCount} record(s) — batching into ` +
        `${batchCount} request(s) of at most ${batchSize}.`,
    );

    const results: TallyStockItem[] = [];
    for (let i = 0; i < batchable.length; i += batchSize) {
      if (signal?.aborted) throw new Error('Extraction cancelled.');
      const batch = batchable.slice(i, i + batchSize);
      const startedAt = Date.now();
      const alterIdRange = { from: batch[0].alterId, to: batch[batch.length - 1].alterId };
      const xml = this.builder.buildStockItemsRequest(company, fromDate, toDate, alterIdRange);
      const raw = await this.connector.post(xml, { retries: 0, signal });
      const parsed = await this.parserWorker.mapStockItems(raw);
      results.push(...parsed);
      const progressMsg =
        `batch ${i / batchSize + 1}/${batchCount} ` +
        `(AlterID ${alterIdRange.from}-${alterIdRange.to}, ${batch.length} expected): ` +
        `${parsed.length} record(s) in ${Date.now() - startedAt}ms, ${results.length}/${totalCount} total so far`;
      this.logger.log(`  ${progressMsg}`);
      await this.reportProgress(job ?? null, progressMsg, results.length);

      const isLastBatch = i + batchSize >= batchable.length;
      if (!isLastBatch && this.tally.chunkDelayMs > 0) {
        await this.sleep(this.tally.chunkDelayMs, signal);
      }
    }

    if (results.length !== totalCount) {
      throw new Error(
        `Batched STOCK_ITEMS fetch for "${company}" returned ${results.length} record(s), ` +
          `expected ${totalCount} — a batch likely dropped or duplicated ` +
          'records. Not returning partial data.',
      );
    }
    return results;
  }
}
