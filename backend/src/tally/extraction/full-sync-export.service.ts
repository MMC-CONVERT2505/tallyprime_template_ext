import { BadRequestException, Inject, Injectable, Optional } from '@nestjs/common';
import Redis from 'ioredis';
import { flattenAdditionalAddressesInRawRows } from '../../excel/additional-address-columns.util';
import { ExcelGeneratorService } from '../../excel/excel-generator.service';
import { sanitizeSheetName } from '../../excel/sheet-name.util';
import { buildVoucherDebugSheets } from '../../excel/voucher-debug-sheets.builder';
import { ZipEntry, ZipService } from '../../excel/zip.service';
import { TallyStockItem, TallyVoucher } from '../interfaces/tally.interfaces';
import { ZOHO_ENTITIES, ZohoEntityKey, templatePathFor } from '../../mapping/zoho-entity.map';
import { withLock } from '../../redis/lock.util';
import { REDIS_CLIENT } from '../../redis/redis.module';
import { FULL_SYNC_QUICK_LOCK_TTL_MS } from './full-sync.constants';
import { TallyFullSyncMappingService } from './full-sync-mapping.service';
import { TallyFullSyncService } from './full-sync.service';

const NO_RECORDS_HEADER = ['(no records)'];

/**
 * Builds the one combined debug workbook the Full Sync Explorer's "Generate
 * Excel" button downloads: one sheet per RAW cached entity (masters + each
 * real voucher type, using whatever keys a fresh union of the cached rows
 * happens to have) PLUS one sheet per Zoho template (using the template's
 * real, full header list — computed via TallyFullSyncMappingService if not
 * already cached — so a column nothing ever populates still shows up,
 * blank). `VOUCHERS:ALL`/`COMPANY` are skipped: the former is redundant with
 * the per-type sheets and would just be one huge sparse-column sheet, the
 * latter is a single object, not a row list.
 */
@Injectable()
export class TallyFullSyncExportService {
  constructor(
    private readonly fullSync: TallyFullSyncService,
    private readonly mapping: TallyFullSyncMappingService,
    private readonly excel: ExcelGeneratorService,
    private readonly zip: ZipService,
    @Optional() @Inject(REDIS_CLIENT) private readonly redis?: Redis,
  ) {}

  async buildWorkbook(company: string): Promise<Buffer> {
    if (!this.redis) {
      throw new BadRequestException('Redis is not configured — the Excel export requires it.');
    }

    const result = await withLock(
      this.redis,
      this.fullSync.getLockKey(company),
      FULL_SYNC_QUICK_LOCK_TTL_MS,
      () => this.doBuildWorkbook(company),
    );
    if (result === null) {
      throw new BadRequestException(
        `A full sync for "${company}" is currently running — wait for it to finish (GET ` +
          '/tally/full-sync/status) before generating the Excel export.',
      );
    }
    return result;
  }

  private async doBuildWorkbook(company: string): Promise<Buffer> {
    const sheets = await this.buildRawSheets(company);
    if (sheets === null) {
      throw new BadRequestException(
        `"${company}" needs a completed full sync first — run POST /tally/full-sync and wait for ` +
          'it to succeed.',
      );
    }

    const usedNames = new Set(sheets.map((s) => s.name.toLowerCase()));
    const mapped = await this.getOrComputeMapped(company);
    for (const key of Object.keys(ZOHO_ENTITIES) as ZohoEntityKey[]) {
      const entity = mapped[key];
      sheets.push({
        name: this.uniqueSheetName(`ZOHO ${key}`, usedNames),
        headers: entity.headers,
        rows: entity.rows,
      });
    }

    return this.excel.buildDebugWorkbook(sheets);
  }

  /**
   * One sheet per raw cached entity (masters + each real voucher type) —
   * the raw half of `doBuildWorkbook` above, pulled out so the Zoho-free
   * `doBuildRawZip` below can reuse it without ever touching
   * `getOrComputeMapped`/`TallyFullSyncMappingService`. Returns `null`
   * (never throws directly) when full sync has never completed for
   * `company`, matching `listKnownEntityTypes`'s own "null means never
   * ran" contract — callers decide how to surface that.
   */
  private async buildRawSheets(
    company: string,
  ): Promise<Array<{ name: string; headers: string[]; rows: Array<Record<string, unknown>> }> | null> {
    const knownEntityTypes = await this.fullSync.listKnownEntityTypes(company);
    if (!knownEntityTypes) return null;

    const usedNames = new Set<string>();
    const sheets: Array<{ name: string; headers: string[]; rows: Array<Record<string, unknown>> }> =
      [];
    const rawEntityTypes = knownEntityTypes.filter(
      (type) => type !== 'COMPANY' && type !== 'VOUCHERS:ALL',
    );
    // Fetched once, outside the loop — every VOUCHERS:<type> sheet below
    // joins against the SAME cached STOCK_ITEMS snapshot (already fetched by
    // this same full sync run) for HSN/SAC/GST Rate/Type of Supply, exactly
    // like the Zoho-mapped Bill.xlsx/Invoice.xlsx already do via
    // buildStockItemIndex — see buildVoucherDebugSheets' doc comment.
    const stockItems =
      (await this.fullSync.getEntitySnapshot<TallyStockItem[]>(company, 'STOCK_ITEMS')) ?? [];
    for (const entityType of rawEntityTypes) {
      const rows =
        (await this.fullSync.getEntitySnapshot<Array<Record<string, unknown>>>(
          company,
          entityType,
        )) ?? [];
      // VOUCHERS:<type> (e.g. VOUCHERS:Purchase, VOUCHERS:Credit Note) gets
      // the same flat, one-row-per-inventory-line sheet as the single-job
      // VOUCHERS Excel download (TallyController.jobExcel) — the generic
      // one-row-per-voucher sheet below was collapsing every nested
      // ledgerEntries/inventoryEntries/billAllocations array into an
      // unreadable JSON blob, the same "bills not in multiple lines" defect
      // this builder exists to fix. See voucher-debug-sheets.builder.ts.
      if (entityType.startsWith('VOUCHERS:') && rows.length > 0) {
        for (const voucherSheet of buildVoucherDebugSheets(
          rows as unknown as TallyVoucher[],
          stockItems,
        )) {
          sheets.push({
            name: this.uniqueSheetName(`RAW ${entityType} - ${voucherSheet.name}`, usedNames),
            headers: voucherSheet.headers,
            rows: voucherSheet.rows,
          });
        }
        continue;
      }
      // LEDGERS (and anything else carrying a TallyLedger-shaped
      // additionalAddresses array — a no-op otherwise) gets the same
      // separate-columns flattening as the single-job Excel download — see
      // flattenAdditionalAddressesInRawRows' doc comment.
      const flatRows = flattenAdditionalAddressesInRawRows(rows);
      const headers = flatRows.length > 0 ? this.deriveDynamicHeaders(flatRows) : NO_RECORDS_HEADER;
      sheets.push({ name: this.uniqueSheetName(`RAW ${entityType}`, usedNames), headers, rows: flatRows });
    }
    return sheets;
  }

  /**
   * Zoho-free counterpart to `buildWorkbook` — the simplified
   * Tally→Redis→Excel→Zip pipeline's export step, one sheet per raw
   * function, zero Zoho computation ever triggered (unlike
   * `buildWorkbook`, which always computes/reuses all 9 Zoho entities).
   * Wraps the single combined `.xlsx` in a one-entry `.zip` via the same
   * `ZipService` `buildMappedZip` below uses.
   */
  async buildRawZip(company: string): Promise<Buffer> {
    if (!this.redis) {
      throw new BadRequestException('Redis is not configured — the Excel export requires it.');
    }

    const result = await withLock(
      this.redis,
      this.fullSync.getLockKey(company),
      FULL_SYNC_QUICK_LOCK_TTL_MS,
      () => this.doBuildRawZip(company),
    );
    if (result === null) {
      throw new BadRequestException(
        `A full sync for "${company}" is currently running — wait for it to finish (GET ` +
          '/tally/full-sync/status) before generating the raw data export.',
      );
    }
    return result;
  }

  private async doBuildRawZip(company: string): Promise<Buffer> {
    const sheets = await this.buildRawSheets(company);
    if (sheets === null) {
      throw new BadRequestException(
        `"${company}" needs a completed full sync first — run POST /tally/full-sync and wait for ` +
          'it to succeed.',
      );
    }
    const workbook = await this.excel.buildDebugWorkbook(sheets);
    return this.zip.buildZip([{ filename: 'raw-data.xlsx', buffer: workbook }]);
  }

  /**
   * All 9 Zoho entities, each written into its own real template file (same
   * layout as the "Master and Invoice or Bill" source templates), bundled
   * into one .zip — "download every function at once" instead of clicking
   * the per-entity download 9 times. Same filenames the production bulk
   * export's zip uses (ZOHO_ENTITIES[key].templateFile — see
   * BulkExportService.generateAllTemplates) so the two zips look identical
   * aside from where the data came from.
   */
  async buildMappedZip(company: string): Promise<Buffer> {
    if (!this.redis) {
      throw new BadRequestException('Redis is not configured — the Excel export requires it.');
    }

    const result = await withLock(
      this.redis,
      this.fullSync.getLockKey(company),
      FULL_SYNC_QUICK_LOCK_TTL_MS,
      () => this.doBuildMappedZip(company),
    );
    if (result === null) {
      throw new BadRequestException(
        `A full sync for "${company}" is currently running — wait for it to finish (GET ` +
          '/tally/full-sync/status) before generating the Zoho export.',
      );
    }
    return result;
  }

  private async doBuildMappedZip(company: string): Promise<Buffer> {
    const mapped = await this.getOrComputeMapped(company);
    const entries: ZipEntry[] = await Promise.all(
      (Object.keys(ZOHO_ENTITIES) as ZohoEntityKey[]).map(async (key) => ({
        filename: ZOHO_ENTITIES[key].templateFile,
        buffer: await this.excel.writeIntoTemplate(
          templatePathFor(key),
          ZOHO_ENTITIES[key].sheetName,
          mapped[key].rows,
        ),
      })),
    );
    return this.zip.buildZip(entries);
  }

  private async getOrComputeMapped(company: string) {
    const cached = await Promise.all(
      (Object.keys(ZOHO_ENTITIES) as ZohoEntityKey[]).map((key) => this.mapping.getMapped(company, key)),
    );
    if (cached.every((entity) => entity !== null)) {
      const result: Record<string, { headers: string[]; rows: Array<Record<string, unknown>> }> = {};
      (Object.keys(ZOHO_ENTITIES) as ZohoEntityKey[]).forEach((key, index) => {
        result[key] = cached[index]!;
      });
      return result as Record<ZohoEntityKey, { headers: string[]; rows: Array<Record<string, unknown>> }>;
    }
    // Not yet mapped (or partially expired) — compute it now, transparently,
    // rather than forcing the caller to click "Generate Zoho Mapping" first.
    // Uses the unlocked path since this method only ever runs inside
    // buildWorkbook's own withLock — calling the normal, self-locking
    // mapAll here would just fail to re-acquire the lock this call is
    // already holding.
    return this.mapping.mapAllUnlocked(company);
  }

  private deriveDynamicHeaders(rows: Array<Record<string, unknown>>): string[] {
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

  private uniqueSheetName(raw: string, usedLowercased: Set<string>): string {
    const name = sanitizeSheetName(raw, usedLowercased);
    usedLowercased.add(name.toLowerCase());
    return name;
  }
}
