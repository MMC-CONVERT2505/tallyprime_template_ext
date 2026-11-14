import { ExtractVouchersDto, RawReportDto } from './dto/extract.dto';
import { MasterExtractionService } from './extraction/master-extraction.service';
import { TransactionExtractionService } from './extraction/transaction-extraction.service';
import { TallyDiagnosticsService } from './tally-diagnostics.service';
import { TunnelAction } from '../tunnel/tunnel-protocol';

export interface ExtractionDispatchServices {
  masters: MasterExtractionService;
  transactions: TransactionExtractionService;
  diagnostics: TallyDiagnosticsService;
}

/**
 * Maps a generic action + payload to the concrete typed extraction call.
 * Shared by two callers that otherwise have nothing to do with each other:
 * AgentTunnelClient (dispatching a command that arrived over the WebSocket
 * tunnel, against the connector machine's own Tally) and the cloud backend's
 * own local-mode job processor (dispatching a queued /tally/jobs request
 * directly, no agent involved). Same action vocabulary, same payload shape —
 * only which service instances (and therefore which Tally the calls actually
 * reach) differ, so this is the one place that logic needs to live.
 *
 * No manual DTO validation here (unlike the HTTP controllers, which get it
 * for free from the global ValidationPipe) — the local-mode job processor's
 * payload did pass through a DTO first, but the agent-tunnel path
 * (AgentTunnelClient dispatching a command straight off the WebSocket) never
 * runs it through class-validator at all; `payload as unknown as X` below is
 * a bare cast, not a validated conversion. In practice this has been safe
 * for VOUCHERS specifically because TransactionExtractionService.getVouchers
 * now tolerates (and auto-resolves) a missing `from`/`to` itself rather than
 * assuming upstream validation guaranteed they're present — see that
 * method's doc comment. A genuinely malformed payload for any other action
 * can still reach its target method's own argument validation instead of a
 * DTO's.
 */
export function dispatchExtraction(
  action: TunnelAction,
  payload: Record<string, unknown>,
  services: ExtractionDispatchServices,
  signal?: AbortSignal,
  // The queued job (TallyJobsService, ExtractionsProcessor) that's polling
  // GET /tally/jobs/:id or /extractions/:id for this dispatch's outcome —
  // threaded through so a batched LEDGERS/STOCK_ITEMS/VOUCHERS fetch's live
  // "batch N/M" progress lands on the SAME row the caller can see, not a
  // second, invisible one — see TallyExtractionServiceBase.runExtraction's
  // externalJobId doc comment for the bug this fixes.
  externalJobId?: string,
): Promise<unknown> {
  const { masters, transactions, diagnostics } = services;
  switch (action) {
    case 'probe':
      return diagnostics.probe(signal);
    case 'companies':
      return masters.getCompanies(payload.fresh !== true);
    case 'ledgers':
      return masters.getLedgers(
        payload.company as string | undefined,
        payload.fromDate as string | undefined,
        payload.toDate as string | undefined,
        signal,
        externalJobId,
      );
    case 'stockItems':
      return masters.getStockItems(
        payload.company as string | undefined,
        payload.fromDate as string | undefined,
        payload.toDate as string | undefined,
        signal,
        externalJobId,
      );
    case 'groups':
      return masters.getGroups(payload.company as string | undefined);
    case 'costCentres':
      return masters.getCostCentres(payload.company as string | undefined);
    case 'stockGroups':
      return masters.getStockGroups(payload.company as string | undefined);
    case 'stockCategories':
      return masters.getStockCategories(payload.company as string | undefined);
    case 'units':
      return masters.getUnits(payload.company as string | undefined);
    case 'currencies':
      return masters.getCurrencies(payload.company as string | undefined);
    case 'godowns':
      return masters.getGodowns(payload.company as string | undefined);
    case 'costCategories':
      return masters.getCostCategories(payload.company as string | undefined);
    case 'voucherTypes':
      return masters.getVoucherTypes(payload.company as string | undefined);
    case 'vouchers':
      return transactions.getVouchers(
        payload as unknown as ExtractVouchersDto,
        signal,
        externalJobId,
      );
    case 'raw':
      return diagnostics.getRaw(payload as unknown as RawReportDto, signal);
  }
}
