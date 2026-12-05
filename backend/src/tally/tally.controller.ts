import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Res,
  StreamableFile,
} from '@nestjs/common';
import { ExtractionType } from '@prisma/client';
import { Response } from 'express';
import { flattenAdditionalAddressesInRawRows } from '../excel/additional-address-columns.util';
import { ExcelGeneratorService } from '../excel/excel-generator.service';
import { sanitizeSheetName } from '../excel/sheet-name.util';
import { buildVoucherDebugSheets } from '../excel/voucher-debug-sheets.builder';
import { ZOHO_ENTITIES, templatePathFor } from '../mapping/zoho-entity.map';
import { TallyVoucher } from './interfaces/tally.interfaces';
import { CreateTallyJobDto } from './dto/create-tally-job.dto';
import {
  ExtractLedgersDto,
  ExtractVouchersDto,
  FullSyncDataQueryDto,
  FullSyncMappedQueryDto,
  FullSyncStartDto,
  RawReportDto,
} from './dto/extract.dto';
import { TallyFullSyncExportService } from './extraction/full-sync-export.service';
import { TallyFullSyncMappingService } from './extraction/full-sync-mapping.service';
import { TallyFullSyncService } from './extraction/full-sync.service';
import { MasterExtractionService } from './extraction/master-extraction.service';
import { TransactionExtractionService } from './extraction/transaction-extraction.service';
import { TallyDiagnosticsService } from './tally-diagnostics.service';
import { TallyJobsService } from './tally-jobs.service';

/**
 * Direct Tally endpoints — kept for dev/testing against a Tally on the same
 * machine/network (see docs/architecture.md). The tunnel/job path
 * (POST /extractions, POST /extractions/fetch-master) is what the web app
 * actually uses in production, driving the same underlying services through
 * the connector agent instead.
 *
 * Two ways to call these: the synchronous GET/POST routes below block until
 * Tally answers (fine for a quick Probe, risky for a big LEDGERS/VOUCHERS
 * pull — see the timeout/retry pain this caused live). POST /tally/jobs is
 * the async alternative — queue, poll GET /tally/jobs/:id, fetch
 * GET /tally/jobs/:id/result — same queue/worker/result-caching machinery as
 * the agent-mediated job API, just dispatched locally. Both stay available;
 * neither is deprecated.
 */
@Controller('tally')
export class TallyController {
  constructor(
    private readonly masters: MasterExtractionService,
    private readonly transactions: TransactionExtractionService,
    private readonly diagnostics: TallyDiagnosticsService,
    private readonly jobs: TallyJobsService,
    private readonly fullSync: TallyFullSyncService,
    private readonly fullSyncMapping: TallyFullSyncMappingService,
    private readonly fullSyncExport: TallyFullSyncExportService,
    private readonly excel: ExcelGeneratorService,
  ) {}

  /**
   * Connectivity + discovery probe. Returns the list of companies currently
   * open in Tally and how long the round-trip took. First thing to hit after
   * pointing TALLY_HOST/PORT at a client's machine.
   */
  @Get('probe')
  probe() {
    return this.diagnostics.probe();
  }

  /** All companies loaded in Tally (short-cached). */
  @Get('companies')
  companies(@Query('fresh') fresh?: string) {
    return this.masters.getCompanies(fresh !== 'true');
  }

  /** Lean ledger master list (Name, Parent, Opening/Closing balance, AlterID). */
  @Get('ledgers')
  ledgers(@Query() query: ExtractLedgersDto) {
    return this.masters.getLedgers(query.company, query.fromDate, query.toDate);
  }

  /** Lean stock item master list (Name, Parent, BaseUnits, Opening/Closing balance+value, AlterID). */
  @Get('stock-items')
  stockItems(@Query() query: ExtractLedgersDto) {
    return this.masters.getStockItems(query.company, query.fromDate, query.toDate);
  }

  /** Group master list (Name, Parent, AlterID) — resolves ledger/stock-item hierarchy, no Zoho entity of its own. */
  @Get('groups')
  groups(@Query() query: ExtractLedgersDto) {
    return this.masters.getGroups(query.company);
  }

  /** Cost Centre master list (Name, Parent, AlterID) — maps to Zoho Books' Reporting Tag. */
  @Get('cost-centres')
  costCentres(@Query() query: ExtractLedgersDto) {
    return this.masters.getCostCentres(query.company);
  }

  /**
   * Vouchers for a date range, optionally filtered by voucher type.
   *
   * Wires the HTTP response's `close` event into an AbortSignal — confirmed
   * live 2026-10-30 that without this, a caller giving up (browser tab
   * closed, a client-side timeout, a test script moving on) does NOT stop
   * the extraction server-side: it keeps running against TallyHttpClient's
   * single-request-at-a-time queue, silently delaying every OTHER request
   * queued behind it. `!res.writableEnded` guards against firing on the
   * ordinary "connection closes after a normal response" case — `close`
   * fires then too, not just on a genuine client-initiated abort.
   */
  @Get('vouchers')
  vouchers(@Query() query: ExtractVouchersDto, @Res({ passthrough: true }) res: Response) {
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    return this.transactions.getVouchers(query, controller.signal);
  }

  /**
   * Remaining standard master types (added 2026-09-19 — see
   * TallyFullSyncService's doc comment for the comprehensive-extraction
   * effort these belong to). Same shape/style as the master routes above.
   */
  @Get('stock-groups')
  stockGroups(@Query() query: ExtractLedgersDto) {
    return this.masters.getStockGroups(query.company);
  }

  @Get('stock-categories')
  stockCategories(@Query() query: ExtractLedgersDto) {
    return this.masters.getStockCategories(query.company);
  }

  @Get('units')
  units(@Query() query: ExtractLedgersDto) {
    return this.masters.getUnits(query.company);
  }

  @Get('currencies')
  currencies(@Query() query: ExtractLedgersDto) {
    return this.masters.getCurrencies(query.company);
  }

  @Get('godowns')
  godowns(@Query() query: ExtractLedgersDto) {
    return this.masters.getGodowns(query.company);
  }

  @Get('cost-categories')
  costCategories(@Query() query: ExtractLedgersDto) {
    return this.masters.getCostCategories(query.company);
  }

  @Get('voucher-types')
  voucherTypes(@Query() query: ExtractLedgersDto) {
    return this.masters.getVoucherTypes(query.company);
  }

  /**
   * Extracts EVERY master type plus every voucher (every type, full date
   * range) and caches each entity's raw result in Redis under
   * `tally:full:{company}:*` — see TallyFullSyncService's doc comment.
   * Fire-and-forget: queues the run and returns immediately (202-style —
   * kept HttpStatus.OK for backwards compatibility with existing callers of
   * this route, the body's `status: 'RUNNING'` is the real signal). VERIFIED
   * live against COREDGE.IO INDIA PRIVATE LIMITED (1,409 ledgers, 13,312
   * vouchers spanning 2020-04-01..today): the whole sweep took ~8 minutes —
   * poll GET /tally/full-sync/status?company=... until it reports SUCCESS
   * or FAILED rather than waiting on this call. `fromDate`/`toDate` default
   * to the company's own StartingFrom..today.
   *
   * `resume=true` re-attempts only the entities that failed/weren't reached
   * in the run being resumed, reusing everything else's already-cached data
   * — see TallyFullSyncService.start's doc comment. Uses `FullSyncStartDto`,
   * not `ExtractLedgersDto` — see that DTO's own doc comment: the global
   * ValidationPipe's `forbidNonWhitelisted` rejects `resume` outright
   * otherwise, even with a separate ad-hoc `@Query('resume')` alongside it
   * (confirmed live 2026-10-30 — "property resume should not exist").
   */
  @Post('full-sync')
  @HttpCode(HttpStatus.OK)
  fullSyncRun(@Query() query: FullSyncStartDto) {
    return this.fullSync.start(query.company, query.fromDate, query.toDate, query.resume === 'true');
  }

  /** Poll target for the run kicked off above — NOT_STARTED / RUNNING /
   *  SUCCESS (+ manifest) / FAILED (+ error). */
  @Get('full-sync/status')
  fullSyncStatus(@Query() query: ExtractLedgersDto) {
    return this.fullSync.getStatus(this.fullSync.resolveCompany(query.company));
  }

  /**
   * One raw cached entity's rows — the "view extracted data" step of the
   * Full Sync Explorer. `entityType` must be one of the strings
   * GET .../status's manifest lists (e.g. "LEDGERS", "VOUCHERS:Sales");
   * anything else is rejected before touching Redis.
   */
  @Get('full-sync/data')
  async fullSyncData(@Query() query: FullSyncDataQueryDto) {
    const company = this.fullSync.resolveCompany(query.company);
    const known = await this.fullSync.listKnownEntityTypes(company);
    if (!known) {
      throw new BadRequestException(
        `"${company}" needs a completed full sync first — run POST /tally/full-sync and wait for ` +
          'it to succeed.',
      );
    }
    if (!known.includes(query.entityType)) {
      throw new BadRequestException(
        `"${query.entityType}" is not part of the current extraction for "${company}" — known ` +
          `types right now: ${known.join(', ')}.`,
      );
    }
    return this.fullSync.getEntitySnapshot(company, query.entityType);
  }

  /**
   * All raw cached entities (masters + every real voucher type) as ONE
   * combined .xlsx — one sheet per function — zipped into a single
   * downloadable .zip. Zero Zoho involvement, unlike the combined debug
   * workbook below (see TallyFullSyncExportService.buildRawZip's doc
   * comment). The "Download Raw Data (.zip)" button's endpoint.
   */
  @Get('full-sync/data/excel-zip')
  async fullSyncDataExcelZip(
    @Query() query: ExtractLedgersDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const company = this.fullSync.resolveCompany(query.company);
    const buffer = await this.fullSyncExport.buildRawZip(company);
    res.set({
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${this.sanitizeFilename(company)}-full-sync-raw.zip"`,
    });
    return new StreamableFile(buffer);
  }

  /**
   * Maps every currently-cached raw entity into all 9 Zoho template shapes
   * (same mappers the production export uses — see
   * TallyFullSyncMappingService's doc comment) and caches the result. The
   * "Generate Zoho Mapping" step — run after full-sync succeeds, before
   * browsing GET .../mapped-data or generating GET .../excel.
   */
  @Post('full-sync/map')
  @HttpCode(HttpStatus.OK)
  fullSyncMap(@Query() query: ExtractLedgersDto) {
    return this.fullSyncMapping.mapAll(this.fullSync.resolveCompany(query.company));
  }

  /** One already-mapped Zoho entity's rows + its template's full header
   *  list (including columns nothing populates) — run POST .../map first. */
  @Get('full-sync/mapped-data')
  async fullSyncMappedData(@Query() query: FullSyncMappedQueryDto) {
    const company = this.fullSync.resolveCompany(query.company);
    const mapped = await this.fullSyncMapping.getMapped(company, query.entity);
    if (!mapped) {
      throw new BadRequestException(
        `No Zoho mapping cached yet for "${company}" — run POST /tally/full-sync/map first.`,
      );
    }
    return mapped;
  }

  /**
   * One Zoho entity's mapped rows written into its REAL template file (same
   * layout as the "Master and Invoice or Bill" source templates) — the
   * per-function counterpart to the combined debug workbook below. Run
   * POST .../map first.
   */
  @Get('full-sync/mapped-data/excel')
  async fullSyncMappedDataExcel(
    @Query() query: FullSyncMappedQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const company = this.fullSync.resolveCompany(query.company);
    const buffer = await this.fullSyncMapping.exportMappedExcel(company, query.entity);
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${this.sanitizeFilename(company)}-${query.entity}.xlsx"`,
    });
    return new StreamableFile(buffer);
  }

  /**
   * All 9 Zoho entities at once, each its own real template file, bundled
   * into one .zip — the "download every function in one go" counterpart to
   * the single-entity route above (computed on the fly if POST .../map
   * hasn't been run yet, same as the combined debug workbook below).
   */
  @Get('full-sync/mapped-data/excel-all')
  async fullSyncMappedDataExcelAll(
    @Query() query: ExtractLedgersDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const company = this.fullSync.resolveCompany(query.company);
    const buffer = await this.fullSyncExport.buildMappedZip(company);
    res.set({
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${this.sanitizeFilename(company)}-zoho-mapped.zip"`,
    });
    return new StreamableFile(buffer);
  }

  /**
   * The combined debug workbook: one sheet per raw cached entity plus one
   * sheet per Zoho template (computed on the fly if POST .../map hasn't
   * been run yet) — see TallyFullSyncExportService's doc comment.
   */
  @Post('full-sync/excel')
  @HttpCode(HttpStatus.OK)
  async fullSyncExcel(@Query() query: ExtractLedgersDto, @Res({ passthrough: true }) res: Response) {
    const company = this.fullSync.resolveCompany(query.company);
    const buffer = await this.fullSyncExport.buildWorkbook(company);
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${this.sanitizeFilename(company)}-full-sync-debug.xlsx"`,
    });
    // Must be StreamableFile, not a bare Buffer — see
    // ExtractionsController.downloadExcel's identical doc comment for the
    // live-confirmed "Nest silently JSON-serializes a raw Buffer" bug this
    // avoids.
    return new StreamableFile(buffer);
  }

  /**
   * Escape hatch: request any Tally report by name and get the raw XML back.
   * For onboarding/exploration of a new client's Tally setup.
   */
  @Post('raw')
  @HttpCode(HttpStatus.OK)
  raw(@Body() body: RawReportDto) {
    return this.diagnostics.getRaw(body);
  }

  /**
   * Queues the same fetch the synchronous routes above run inline, and
   * returns immediately instead of blocking on Tally — poll GET
   * /tally/jobs/:id for status, then GET /tally/jobs/:id/result once
   * SUCCESS. Prevents a slow/stuck Tally from tying up the HTTP request for
   * however long that takes (see the 180s+ timeouts this project hit before
   * this endpoint existed).
   */
  @Post('jobs')
  @HttpCode(HttpStatus.ACCEPTED)
  createJob(@Body() dto: CreateTallyJobDto) {
    return this.jobs.create(dto);
  }

  @Get('jobs/:id')
  jobStatus(@Param('id') id: string) {
    return this.jobs.getStatus(id);
  }

  /** Raw JSON result. Only available while status=SUCCESS and within the result TTL. */
  @Get('jobs/:id/result')
  jobResult(@Param('id') id: string) {
    return this.jobs.getResult(id);
  }

  /**
   * The same job's result as a one-sheet .xlsx — Tally Direct's "download
   * what I just ran" counterpart to the Extractions tab's Zoho-template
   * download. Every type except INVOICE/VOUCHERS is a raw TallyLedger[]/
   * TallyGroup[]/... array, not Zoho-import-shaped rows, so those reuse the
   * Full Sync Explorer's same dynamic-header debug-sheet builder instead of
   * writeIntoTemplate (see ExcelGeneratorService.buildDebugWorkbook).
   * INVOICE (added 2026-11-17 — see extraction-action.map.ts's
   * DERIVED_VOUCHER_TYPES doc comment) is the one exception: its result is
   * already real ZohoInvoiceRow objects, so this writes them into the exact
   * same Invoice.xlsx template Full Sync's exportMappedExcel uses — the
   * whole point of adding this job type was a real Zoho-import-ready file,
   * not another debug sheet. VOUCHERS (added 2026-11-19) is the other
   * exception, for a different reason: the generic one-row-per-voucher
   * debug sheet was collapsing every TallyVoucher's nested ledgerEntries/
   * inventoryEntries/billAllocations into unreadable JSON blobs — exactly
   * why "bills weren't appearing in multiple lines" — so this builds
   * buildVoucherDebugSheets' own flat sheet instead (one row per inventory
   * line, every voucher/ledger field repeated — see that file's doc
   * comment for the full shape, CHANGED 2026-11-21 from an earlier 3-sheet
   * Header/Ledger Entries/Inventory Entries split to a single sheet per
   * explicit request). Only meaningful for a tabular (array) result; Probe/
   * RAW-report jobs return a single object, not a record list, so this
   * fails loudly for those rather than fabricating a one-row sheet nobody
   * asked for.
   */
  @Get('jobs/:id/excel')
  async jobExcel(@Param('id') id: string, @Res({ passthrough: true }) res: Response) {
    const job = await this.jobs.getStatus(id);
    const result = await this.jobs.getResult(id);
    if (!Array.isArray(result)) {
      throw new BadRequestException(
        `Job ${id} (${job.type}) result isn't a list of records — only tabular results ` +
          '(every master/voucher type; not Probe or the raw-report escape hatch) can be exported as Excel.',
      );
    }
    const rows = result as Record<string, unknown>[];

    const buffer =
      job.type === ExtractionType.INVOICE
        ? await this.excel.writeIntoTemplate(
            templatePathFor('INVOICE'),
            ZOHO_ENTITIES.INVOICE.sheetName,
            rows,
          )
        : job.type === ExtractionType.VOUCHERS
          ? await this.excel.buildDebugWorkbook(
              buildVoucherDebugSheets(
                rows as unknown as TallyVoucher[],
                // Best-effort HSN/SAC + GST Rate + Type of Supply join (see
                // buildVoucherDebugSheets' doc comment) — a single extra
                // unscoped Stock Items fetch, same lean call
                // live-extraction-audit.ts already uses, acceptable here
                // since this is an on-demand download, not a hot path.
                // Swallows a failure (e.g. Tally unreachable right now)
                // rather than failing the whole Excel download over a
                // join that's additive, not essential.
                await this.masters.getStockItems(job.company ?? undefined).catch(() => []),
              ),
            )
          : await this.buildDebugWorkbookFor(job.type, rows);
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${this.sanitizeFilename(job.company ?? job.type)}-${job.type}.xlsx"`,
    });
    return new StreamableFile(buffer);
  }

  /** The non-INVOICE/non-VOUCHERS branch of jobExcel, split out to keep that
   *  method readable — same dynamic-header debug-sheet building it always
   *  did, now flattening additionalAddresses (LEDGERS/CUSTOMER/VENDOR/COA)
   *  into separate columns first — see
   *  flattenAdditionalAddressesInRawRows' doc comment for why: the generic
   *  per-cell formatter was squashing it into one unreadable blob, the same
   *  "bills not in multiple lines" class of defect voucher-debug-sheets.
   *  builder.ts already fixes for VOUCHERS. A no-op for every other job
   *  type (STOCK_ITEMS, GROUPS, ...), which carry no such field. */
  private async buildDebugWorkbookFor(
    jobType: string,
    rawRows: Record<string, unknown>[],
  ): Promise<Buffer> {
    const rows = flattenAdditionalAddressesInRawRows(rawRows);
    // Same "(no records)" fallback as TallyFullSyncExportService's raw
    // sheets — a genuinely empty result still downloads as a valid sheet,
    // not a blank/malformed header row.
    const headers = rows.length > 0 ? this.deriveDynamicHeaders(rows) : ['(no records)'];
    const sheetName = sanitizeSheetName(jobType, new Set());
    return this.excel.buildDebugWorkbook([{ name: sheetName, headers, rows }]);
  }

  /** Union of keys across every row, in first-seen order — same convention
   *  as TallyFullSyncExportService's identical private helper (a field
   *  that's occasionally absent on some rows shouldn't lose its column). */
  private deriveDynamicHeaders(rows: Record<string, unknown>[]): string[] {
    const seen = new Set<string>();
    const headers: string[] = [];
    for (const row of rows) {
      for (const key of Object.keys(row)) {
        if (!seen.has(key)) {
          seen.add(key);
          headers.push(key);
        }
      }
    }
    return headers;
  }

  /** Filesystem/header-safe filename segment — mirrors
   *  BulkExportService.sanitizeForPath's reasoning (strip everything but
   *  alphanumerics/-/_ so a company name can't break the Content-Disposition
   *  header or smuggle a path segment into the downloaded filename). */
  private sanitizeFilename(value: string): string {
    return value.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 60) || 'company';
  }
}
