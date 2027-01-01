import { downloadBlob } from "@/lib/download";
import i18n from "@/i18n";
import type { NiftyPositioningResponse } from "@/lib/niftyPositioning";
import type { NiftyIntradayResponse } from "@/lib/niftyIntraday";
import { authHeaders, withAuthTicket } from "@/lib/apiAuth";
import { apiLabel, resolveApiBase } from "@/lib/apiBase";
import { fetchWithTimeout, RequestTimeoutError, REQUEST_TIMEOUT_MS, fetchStream } from "@/lib/apiTransport";
import { STALL_MS, watchForStall } from "@/stores/connection";
import type {
  ExecutionAdvisorResponse,
  IndiaOptionsResearchResponse,
  IndiaOptionsSource,
  IndiaUnderlyingsResponse,
  OptionsChainResponse,
  OptionsPayoffRequest,
  TimeSurface,
  OptionsPayoffResponse,
  PopOverlayResponse,
  SelectorCandidate,
  SelectorRankBy,
  SelectorResponse,
  VolatilitySurfaceRequest,
  VolatilitySurfaceResponse,
} from "@/lib/options";
import type {
  NewsDerivedConceptsResponse,
  FactorDetailResponse,
  FinancialKnowledgeStatusResponse,
  StrategyListResponse,
  TrackRecordResponse,
  WikiListResponse,
  WikiPage,
} from "@/lib/knowledgeEngine";
import type { SurfaceDiagnosticsRequest, SurfaceDiagnosticsResponse } from "@/lib/surfaceDiagnostics";
import type {
  DeskCatalog, DeskDebate, DeskDefinition, DeskEvidence, DeskPlan, DeskRoleLibrary, DeskRunSummary,
} from "@/components/desk/types";

const BASE = resolveApiBase();

export interface QVerisConfig {
  enabled: boolean;
  base_url: string;
  api_key_masked: string;
  mode: "free" | "paid";
  budget_credits_per_session: number;
  configured: boolean;
  signup_url: string;
  invite_code: string;
}

export interface QVerisStatus {
  enabled: boolean;
  ok: boolean;
  error: string | null;
  remaining_credits: number | null;
  recent: Array<{
    ts: string;
    tool_id: string;
    cost: number;
    charge_outcome: string;
  }>;
  signup_url: string;
  invite_code: string;
}

const METADATA_TIMEOUT_MS = Math.min(REQUEST_TIMEOUT_MS, 15_000);

/** Bound both the connection and body read; never automatically replay writes. */
async function performRequest<T>(
  path: string,
  options: RequestInit,
  read: (response: Response) => Promise<T>,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<T> {
  // Only reads keep a screen current. One given its own long timeout is expected to be slow.
  const isRead = !options.method || options.method.toUpperCase() === "GET";
  const answered = isRead && (timeoutMs <= STALL_MS || timeoutMs === REQUEST_TIMEOUT_MS) ? watchForStall() : undefined;
  try {
    return await fetchWithTimeout(`${BASE}${path}`, options, async (response) => {
      if (!response.ok) throw await errorFromResponse(response, !isRead && !(options.method && options.method.toUpperCase() === "HEAD"));
      return read(response);
    }, timeoutMs);
  } catch (error) {
    if (error instanceof RequestTimeoutError) {
      const mutation = options.method && !["GET", "HEAD"].includes(options.method.toUpperCase());
      throw new ApiError(i18n.t(mutation ? "connection.requestTimeoutMutation" : "connection.requestTimeout"), 0, "request_timeout");
    }
    if (options.signal?.aborted || error instanceof ApiError) throw error;
    if (error instanceof TypeError) {
      // A dropped connection does not prove a write never arrived.
      const mutation = options.method && !["GET", "HEAD"].includes(options.method.toUpperCase());
      throw new ApiError(i18n.t(mutation ? "connection.requestFailedMutation" : "connection.requestFailed"), 0, "network_error");
    }
    throw error;
  } finally {
    answered?.();
  }
}

export async function downloadGeneratedReport(reportId: string, filename: string): Promise<void> {
  const blob = await performRequest(`/api/reports/${encodeURIComponent(reportId)}`, { headers: authHeaders() }, (response) => response.blob());
  downloadBlob(blob, filename, 1000);
}

export interface WrittenOutput {
  session_id: string;
  filename: string;
  seq: number;
  sha256: string;
}

export async function downloadWrittenOutput(file: WrittenOutput): Promise<void> {
  const path = `/sessions/${encodeURIComponent(file.session_id)}/outputs/${encodeURIComponent(file.seq)}/${encodeURIComponent(file.sha256)}`;
  const blob = await performRequest(path, { headers: authHeaders() }, (response) => response.blob());
  downloadBlob(blob, file.filename, 1000);
}

/** A write whose refusal is not certain (no reply, timeout or 5xx): the server may have applied it, so re-read. */
export function writeOutcomeUnknown(err: unknown): boolean {
  return !(err instanceof ApiError && err.status >= 400 && err.status < 500);
}

/** The persistent warning for a basket that may or may not have reached the broker (no reply at all, or the
 * server's own "Order outcome unknown"), else `null`: resending it could place it twice. */
export function orderOutcomeUnknown(err: unknown): string | null {
  if (!(err instanceof ApiError)) return null;
  // 500 / 504: a gateway or a crash after the send, not the server refusing the basket (that is 4xx, 502, 503).
  if (err.status === 0 || err.status === 500 || err.status === 504) return "No response from the server — the order status is unknown. Check your positions before retrying.";
  return err.status === 502 && err.message.startsWith("Order outcome unknown") ? err.message : null;
}

export class ApiError extends Error {
  status: number;
  detail?: unknown;
  code?: string;

  constructor(message: string, status: number, code?: string, detail?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.detail = detail;
    this.code = code;
  }
}

function formatApiDetail(detail: unknown): string {
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    // FastAPI's request-validation 422: one {loc, msg} per bad input.
    const issues = detail.flatMap((issue) => {
      const { loc, msg } = (issue ?? {}) as { loc?: unknown[]; msg?: unknown };
      return typeof msg === "string" ? [`${loc?.[loc.length - 1] ?? "input"}: ${msg}`] : [];
    });
    if (issues.length) return issues.join("; ");
  }
  if (detail && typeof detail === "object") {
    const d = detail as Record<string, unknown>;
    if (d.error === "open_positions") {
      const count = d.count ?? "?";
      return `Agent has ${count} open position(s). Close them first or confirm flatten.`;
    }
    if (d.error === "flatten_incomplete") {
      const count = d.count ?? "?";
      const openalgo = d.openalgo_remaining ?? 0;
      return `Flatten incomplete — ${count} position(s) remain in OpenAlgo (${openalgo}). Retry when market is open.`;
    }
    if (d.error === "position_lookup_failed") {
      return String(d.message || "Could not verify open positions. Retry or confirm flatten.");
    }
    if (typeof d.message === "string") return d.message;
  }
  return "Request failed";
}

/** The server's own reason (auth required, 409 detail, timeout) when there is one, else `fallback`.
 * A bare "Failed to X" drops the reason, which hides an auth failure on a mutating route. */
export function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function autonomousDeleteErrorMessage(error: unknown): string {
  return errorText(error, "Delete failed");
}

const AUTH_REQUIRED_MESSAGE_KEY = "agent.authRequired";

function getAuthRequiredMessage(): string {
  return i18n.t(AUTH_REQUIRED_MESSAGE_KEY as never);
}

// Keep the existing string export compatible with consumers while updating its
// live ES-module binding whenever the active locale changes.
export let AUTH_REQUIRED_MESSAGE = getAuthRequiredMessage();
i18n.on("languageChanged", () => {
  AUTH_REQUIRED_MESSAGE = getAuthRequiredMessage();
});

/** A 401, the 403 that asks for a key (`API_AUTH_KEY ...`), or a 403 that gives no reason. Other 403s (cross-site,
 * risk gate, read-only) refuse for their own reason, which must be shown. */
function isAuthRefusal(status: number | undefined, detail: unknown): boolean {
  return status === 401 || (status === 403 && (!detail || (typeof detail === "string" && detail.includes("API_AUTH_KEY"))));
}

export function isAuthRequiredError(error: unknown): boolean {
  return error instanceof ApiError && isAuthRefusal(error.status, error.detail);
}

export interface CorrelationResponse {
  labels: string[];
  // Undefined pairs (zero-variance leg — halted series, pegged stablecoin,
  // fresh listing) come back as null: missing evidence, not 0.0. Mirrors the
  // regime endpoint's (number | null)[] density convention.
  matrix: (number | null)[][];
}

export interface CorrelationAnalysisResponse {
  correlation: CorrelationResponse | null;
  regime: CorrelationRegimeResponse | null;
  errors: { correlation?: string; regime?: string };
  coverage: { requested: string[]; missing: string[]; observations: number; first_date: string | null; last_date: string | null;
    diagnostics: Record<string, { symbol: string; market: string; source: string | null; attempts: Array<{ source: string; reason: "source_unavailable" | "fetch_failed" | "no_data" }> }> };
}

export interface RegimeEpisode {
  start: string;
  end: string | null;
}

export interface CorrelationRegimeResponse {
  labels: string[];
  dates: string[];
  density: (number | null)[];
  smoothed: (number | null)[];
  fused: number[];
  episodes: RegimeEpisode[];
  params: {
    days: number;
    corr_window: number;
    edge_threshold: number;
    smooth_window: number;
    enter_threshold: number;
    exit_threshold: number;
  };
}

export interface PortfolioPosition {
  listing_symbol?: string | null;
  contract_exposure_usd?: number | null;
  portfolio_id?: string;
  portfolio_name?: string;
  source_mtime?: string;
  instrument_id_kind?: string;
  source_id?: string;
  profile_id?: string;
  source_label?: string;
  broker: string;
  symbol: string;
  name: string;
  asset_type: string;
  market: string;
  currency: string;
  quantity: number;
  cost_price?: number | null;
  market_price?: number | null;
  market_value_usd: number;
  market_value_cny: number;
  unrealized_pnl_usd?: number | null;
  priced: boolean;
  updated_at: string;
  pricing_basis?: string;
  price_as_of?: string;
  price_error?: string;
}

export interface PortfolioConnectorCompatibility {
  level: "native" | "contract_tested" | "experimental";
  contract_version: number;
  asset_scope: string;
  note: string;
}

/**
 * One portfolio source as of the last refresh.
 *
 * A source that could not be read has `status === "error"`, no totals, and
 * contributes nothing to the snapshot totals; `last_success_at` (when present)
 * is the timestamp of the last read that did succeed, and is only ever shown
 * as history — never as a current valuation.
 */
export interface PortfolioAccount {
  can_reconcile_shadow?: boolean;
  environment?: "live" | "paper" | "import" | "unknown";
  read_origin?: string;
  include_cash?: boolean;
  valuation_basis?: "holdings_only" | "cash_excluded";
  balance_details?: {
    currency: string | null;
    max_finance_amount: number | null;
    remaining_finance_amount: number | null;
    cash_infos: Array<{
      currency: string | null;
      withdraw_cash: number | null;
    } & ({
      balance: number | null;
    } | {
      available_cash: number | null;
      frozen_cash: number | null;
      settling_cash: number | null;
    })>;
  }[];
  source_kind?: "connection" | "extraetf";
  import_metadata?: { source_mtime: string; expires_at: string; as_of_source: string } | null;
  source_id?: string;
  profile_id?: string;
  label?: string;
  broker: string;
  status: "ok" | "error";
  last_success_at?: string;
  total_usd?: number | null;
  total_cny?: number | null;
  total_display?: number | null;
  priced_value_usd?: number;
  cash_usd?: number | null;
  unpriced_or_other_usd?: number;
  position_count?: number;
  priced_position_count?: number;
  unpriced_position_count?: number;
  error_code?: string;
  error?: string;
  failure_kind?: "authorization" | "transient" | "configuration";
  reconnect_required?: boolean;
  auth?: {
    method: string;
    renewal: "automatic" | "session" | "provider_managed";
    readonly: boolean;
    detail: string;
  };
  portfolio_compatibility?: PortfolioConnectorCompatibility;
}

export interface PortfolioSnapshot {
  environments?: string[];
  includes_test_data?: boolean;
  snapshot_id: string;
  created_at: string;
  /** False whenever any enabled source did not reach `status === "ok"`. */
  complete: boolean;
  display_currency?: string;
  totals: { usd: number; cny: number; display?: number };
  valuation?: {
    priced_usd: number;
    cash_usd: number | null;
    identified_cash_usd?: number;
    unpriced_or_other_usd: number;
    identified_coverage: number;
  };
  fx: { unavailable_currencies?: string[]; as_of?: string | null; source?: string; usd_cny: number; usd_hkd: number; rates?: Record<string, number>; fetched_at: string; stale: boolean };
  accounts: PortfolioAccount[];
  positions: PortfolioPosition[];
  combined_holdings?: Array<{
    valuation_incomplete?: boolean;
    canonical_id?: string;
    symbol: string;
    market_value_usd: number;
    asset_type?: string;
    brokers?: string[];
    unrealized_pnl_usd?: number | null;
  }>;
  warning_details?: Array<{ code: string; message: string; items?: string[]; modified?: string; expires?: string; rate?: string; observed?: string }>;
  warnings: string[];
}

export interface PortfolioHistoryPoint {
  converted_totals?: Record<string, string>;
  total_eur?: string | null;
  id: string;
  created_at: string;
  complete: number;
  total_usd: string | null;
  total_cny: string | null;
  fx_stale?: boolean;
  fx_as_of?: string | null;
  partial_valuation?: boolean;
  includes_test_data?: boolean;
  environments?: string[];
  /** Historical HKD value at this snapshot’s FX rate; absent means unavailable. */
  total_hkd?: string | null;
}

export interface RebalanceProposal {
  mode: "proposal_only";
  snapshot_id: string;
  currency: string;
  rows: Array<{ canonical_id: string; current_value: number; target_value: number; change_value: number }>;
}

export interface PortfolioRefreshState {
  running: boolean;
  current: string | null;
  sources?: Record<string, { status: "idle" | "pending" | "refreshing" | "ok" | "error"; error?: string | null }>;
  brokers?: Record<string, { status: "idle" | "pending" | "refreshing" | "ok" | "error"; error?: string | null }>;
}

export interface PortfolioReconnectState {
  running: boolean;
  source_id: string | null;
  status: "idle" | "authorizing" | "authorized" | "error" | "timeout";
  error: string | null;
  started_at: string | null;
  finished_at: string | null;
}

export interface PortfolioSourceSettings {
  source_kind?: "connection" | "extraetf";
  connection_id: string;
  label: string;
  enabled: boolean;
  order: number;
  include_cash: boolean;
}

export interface PortfolioSettings {
  display_currency: string;
  sources: PortfolioSourceSettings[];
}

export interface PortfolioSourceCatalogItem {
  margin_limits_only?: boolean;
  paper_reads_unverified?: boolean;
  source_kind?: "connection" | "extraetf";
  id: string;
  connection_id: string;
  profile_id: string;
  connector: string;
  label: string;
  environment: "paper" | "live" | "import";
  transport: "local_tws" | "remote_mcp" | "broker_sdk" | "local_plugin" | "file_import";
  capabilities: string[];
  readonly: boolean;
  notes: string;
  selected: boolean;
  source_id?: string | null;
  supports_reconnect: boolean;
  credential_fields: CredentialField[];
  credential_status: Record<string, boolean>;
  credentials_configured: boolean;
  portfolio_compatibility: PortfolioConnectorCompatibility | null;
}

export interface CredentialField {
  name: string;
  label: string;
  secret: boolean;
  required: boolean;
}

export interface ConnectorOnboarding {
  schema_version: number;
  auth_type: string;
  credential_fields: CredentialField[];
  dependency: string | null;
  install_command: string | null;
  test_operation: string;
  setup_hint: string;
  secret_storage: "os_keyring" | null;
}

export interface SocketEndpoint {
  host: string;
  port: number;
}

export interface LocalConnection {
  margin_limits_only?: boolean;
  paper_reads_unverified?: boolean;
  portfolio_eligible?: boolean;
  id: string;
  profile_id: string;
  label: string;
  /** Broker account the reads are scoped to; empty until the user selects one. */
  account_ref: string;
  /** True when this connection reads nothing until an account is selected. */
  account_selection_required: boolean;
  endpoint?: SocketEndpoint | null;
  effective_endpoint?: SocketEndpoint;
  endpoint_error?: string;
  connector: string;
  environment: "paper" | "live";
  transport: "local_tws" | "remote_mcp" | "broker_sdk" | "local_plugin";
  readonly: boolean;
  capabilities: string[];
  supports_reconnect: boolean;
  credential_fields: CredentialField[];
  credential_status: Record<string, boolean>;
  credentials_configured: boolean;
  onboarding?: ConnectorOnboarding;
  portfolio_compatibility: PortfolioConnectorCompatibility;
}

export interface ReadonlyConnectionProfile {
  margin_limits_only?: boolean;
  paper_reads_unverified?: boolean;
  portfolio_eligible?: boolean;
  id: string;
  connector: string;
  label: string;
  environment: "paper" | "live";
  transport: "local_tws" | "remote_mcp" | "broker_sdk" | "local_plugin";
  capabilities: string[];
  readonly: boolean;
  notes: string;
  local_plugin: boolean;
  credential_fields: CredentialField[];
  onboarding?: ConnectorOnboarding;
  supports_reconnect: boolean;
  account_selection_required: boolean;
  portfolio_compatibility: PortfolioConnectorCompatibility;
  invalid_plugin?: boolean;
  directory?: string;
  error?: string;
}

/** One account a broker login can reach, as the backend maps it for a picker. */
export interface BrokerAccountChoice {
  account_ref: string;
  label: string;
  is_default: boolean;
  agentic_allowed: boolean;
  sdk_binding_available?: boolean;
  deactivated: boolean;
}

export interface ConnectionsResponse {
  status: string;
  connections: LocalConnection[];
  profiles: ReadonlyConnectionProfile[];
  plugin_directory: string;
  duplicate_ids?: string[];
}

export interface PortfolioSettingsResponse {
  display_currencies?: string[];
  status: string;
  settings: PortfolioSettings;
  catalog: PortfolioSourceCatalogItem[];
}

/**
 * A 200 whose body lacks the list a page reads is an unknown, not an empty answer: `request()` hands back `{}` for
 * an empty body and `null` for `null`, and a page that reads `.agents.length` off that crashed (R7). Pages that
 * show money or a forecast get their list through this, so the failure reads as a load error, not a calm "none".
 */
function requireList<T>(value: unknown, what: string, path: string): T[] {
  if (!Array.isArray(value)) throw new ApiError(`${path} returned no ${what} list (unexpected response)`, 200);
  return value as T[];
}

/** `requireList` for a whole reply: each `pick` reads one list off the body a page would map over. */
async function withLists<T>(path: string, reply: Promise<T>, ...picks: Array<[string, (body: T) => unknown]>): Promise<T> {
  const body = await reply;
  for (const [what, pick] of picks) requireList(body == null ? undefined : pick(body), what, path.split("?")[0]);
  return body;
}

/** A portfolio reply: `snapshot: null` is "none read yet"; anything else short of its accounts is unreadable. */
async function withSnapshot<T extends { snapshot: PortfolioSnapshot | null }>(path: string, reply: Promise<T>): Promise<T> {
  const body = await reply;
  if (body?.snapshot === null) return body;
  requireList(body?.snapshot?.accounts, "accounts", path);
  requireList(body.snapshot?.warnings, "warnings", path);
  return body;
}

async function errorFromResponse(res: Response, mutation = false): Promise<ApiError> {
  let detail: unknown = `HTTP ${res.status}`;
  let code: string | undefined;
  // A structured refusal keyed by `error` (agent delete's `open_positions`) is handed on whole: callers branch on it.
  let structuredError: unknown;
  try {
    const body = await res.json();
    // Options endpoints report errors under an `error` key
    // ({status:"error", error} / {ok:false, error}) rather than detail/message.
    const raw = body.detail ?? body.message ?? body.error;
    if (typeof raw === "string" && raw) {
      detail = raw;
    } else if (Array.isArray(raw)) {
      const details = raw.flatMap((entry) => {
        if (!entry || typeof entry !== "object") return [];
        const { loc, msg } = entry as { loc?: unknown; msg?: unknown };
        if (typeof msg !== "string" || !msg) return [];
        const location = Array.isArray(loc)
          ? loc.filter((part) => typeof part === "string" || typeof part === "number").join(".")
          : "";
        return [location ? `${location}: ${msg}` : msg];
      });
      if (details.length) detail = details.join("; ");
    } else if (raw && typeof raw === "object") {
      const structured = raw as { code?: unknown; message?: unknown; max_length?: unknown; error?: unknown };
      if (typeof structured.error === "string") structuredError = raw;
      if (typeof structured.code === "string" && structured.code) code = structured.code;
      if (typeof structured.message === "string" && structured.message) detail = structured.message;
      else if (code) detail = code;
      if (code === "message_too_long" && typeof structured.max_length === "number") {
        detail = i18n.t("agent.messageTooLong", { limit: structured.max_length.toLocaleString("en-IN") });
      }
    }
  } catch {
    // A gateway page for a write does not prove the write never ran: say so rather than "cannot reach the server".
    if (res.status >= 500) detail = i18n.t(mutation ? "connection.requestFailedMutation" : "connection.requestFailed");
  }
  if (isAuthRefusal(res.status, detail)) {
    return new ApiError(AUTH_REQUIRED_MESSAGE, res.status, code, detail);
  }
  return new ApiError(formatApiDetail(detail), res.status, code, structuredError ?? detail);
}

export async function request<T>(path: string, options?: RequestInit & { timeoutMs?: number; nullable?: boolean }, timeoutMs?: number): Promise<T> {
  const { headers, timeoutMs: optionTimeoutMs, nullable, ...rest } = options ?? {};
  const mergedHeaders: Record<string, string> = { "Content-Type": "application/json", ...authHeaders() };
  if (headers) {
    new Headers(headers).forEach((value, key) => {
      mergedHeaders[key] = value;
    });
  }
  return performRequest(path, {
    ...rest,
    headers: mergedHeaders,
  }, async (res) => {
    const text = await res.text();
    if (!text) return {} as T;

    const contentType = res.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) {
      const preview = text.slice(0, 80).replace(/\s+/g, " ");
      // An HTML page here means the request reached the SPA server, not the API.
      const hint = /^\s*</.test(text) ? ` Open the Trade UI or restart the API at ${apiLabel()}.` : "";
      throw new ApiError(
        `Expected JSON from ${path}, got ${contentType || "unknown content type"}: ${preview}${hint}`,
        res.status,
      );
    }

    const body: unknown = JSON.parse(text);
    // A read that answers `null` has answered nothing; a screen reading a field off it showed the raw TypeError.
    if (body === null && !nullable && (rest.method ?? "GET").toUpperCase() === "GET") {
      throw new ApiError(`${path.split("?")[0]} returned no data (unexpected response)`, res.status);
    }
    return body as T;
  }, timeoutMs ?? optionTimeoutMs);
}

export interface UploadResult {
  status: string;
  file_path: string;
  filename: string;
}

// One id per message the person means to send (D927). It is kept only while a send got no clear answer,
// so sending the same words again is that same message and the server starts it once.
// ponytail: held in this page only; after a reload the thread shows whether the message arrived.
const unansweredSends = new Map<string, string>();

async function sendMessage(sid: string, content: string): Promise<SendMessageResult> {
  const key = JSON.stringify([sid, content]);
  // randomUUID is missing on a page served over plain http from another machine.
  const id = unansweredSends.get(key) ?? globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  unansweredSends.set(key, id);
  try {
    const sent = await request<SendMessageResult>(`/sessions/${encodeURIComponent(sid)}/messages`, { method: "POST", body: JSON.stringify({ content, client_message_id: id }) });
    unansweredSends.delete(key);
    return sent;
  } catch (error) {
    if (error instanceof ApiError && error.status >= 400 && error.status < 500) unansweredSends.delete(key);
    throw error;
  }
}

async function uploadFile(file: File, signal?: AbortSignal): Promise<UploadResult> {
  const form = new FormData();
  form.append("file", file);
  return performRequest("/upload", { method: "POST", headers: authHeaders(), body: form, signal }, (res) => res.json());
}

function appendQueryParam(url: string, key: string, value: string): string {
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
}

export type ProjectStatus = "active" | "archived";
export type IdeaKind = "hypothesis" | "strategy" | "factor";
export type ExportFormat = "json" | "markdown";

/** A research project (#2518): ideas, versioned notes and their links. */
export interface ResearchProject {
  project_id: string;
  name: string;
  question: string;
  status: ProjectStatus;
  source: string;
  session_id: string | null;
  turn_id: string | null;
  created_at: string;
  updated_at: string;
}

/** A project row of `GET /api/projects`, with its counts. */
export interface ProjectSummary extends ResearchProject {
  idea_count: number;
  note_count: number;
  run_count: number;
  latest_run?: { run_id: string; codes?: string[] } &
    Partial<Record<"total_return" | "annual_return" | "sharpe" | "max_drawdown", number>>;
}

export interface ProjectIdeaSummary {
  idea_id: string;
  kind: IdeaKind;
  title: string;
  stage: string;
  lifecycle: string | null;
  universe: string;
}

export interface ProjectNoteSummary {
  model?: string;
  note_id: string;
  subject: string;
  revision: number;
  data_as_of: string;
  idea_id: string | null;
}

/** One relation of `links.jsonl`; `dst` is an id, a symbol, a goal id or a run reference. */
export interface ProjectEdge {
  edge_id: string;
  kind: string;
  src: string;
  dst: unknown;
  attrs: Record<string, unknown>;
  source: string;
  session_id: string | null;
  turn_id: string | null;
  created_at: string;
  stale: boolean;
}

export interface PublicBrokerFailure extends PublicBrokerRead {
  reason: string;
  endpoint_count?: number;
  adapter_count?: number;
}
export interface PublicBrokerRead { symbol: string; client: string; at: string; market_at?: string; bar_opens?: string[]; source_match?: boolean | null; client_match?: boolean | null }

export interface BrokerEvidenceRow {
  public_listing_example?: string | null;
  paper_reads_unverified?: boolean;
  test_operation: string;
  local_dependency: { package: string; version: string | null; status: "present" | "missing" | "unknown" } | null;
  local_orders: boolean;
  local_pending_orders?: boolean;
  connector: string; profile_id: string; environment: string; transport: string; readonly: boolean;
  operations: { name: string; declared: boolean; handler: string | null; broker_verified: boolean; execution_scope?: "trading212_page" | "kis_order_totals" | "okx_recent_fills" | "etoro_closed_trades" | "zerodha_today" | "shoonya_today" | "dhan_today" | "longbridge_today" | "openalgo_today" | "ibkr_session_fills" | "recent_spot_pair" | "upbit_order_totals" | "toss_order_totals" | "mt5_pending_lots" | "us_stock_limit_buys"; sell_scope?: "covered_stock_limits"; limit_time_in_force?: string[]; cancel_scope?: "request_only" | "pending_only"; cancel_receipt?: string; public_read?: PublicBrokerRead | null; public_failures?: PublicBrokerFailure[]; additional_public_reads?: PublicBrokerRead[]; history_periods?: {period: string; read: PublicBrokerRead | null; failure?: PublicBrokerFailure}[] }[];
  portfolio_readable: boolean;
  portfolio_reads: { connection_id: string; at: string; result: "read" | "refresh_failed" }[];
}

export interface PaperPerformance {
  paper_periods?: ReturnPeriod[];
  performance_start?: string;
  paper_return?: string;
  paper_drawdown?: string;
  performance_gap?: "pending" | "missing" | "excluded" | "invalid" | "nonpositive_base";
  performance_gap_date?: string;
  basket_version_gap?: string;
}

export interface ProjectDetail {
  research?: Array<PaperPerformance & {
    launch_matches?: boolean; launch_sha256?: string;
    entry_id: string; linked_at: string; kind: "run" | "study" | "paper"; available: boolean;
    confirmed_sessions?: number; confirmed_through?: string | null;
    factor_audit?: boolean; audit_files?: number; replay_files?: number; checked_files?: number; has_lab_prices?: boolean; run_id?: string; study_id?: string; report_sha256?: string; version?: string; account_id?: string; binding_id?: string;
  }>;
  project: ResearchProject;
  ideas: ProjectIdeaSummary[];
  notes: ProjectNoteSummary[];
  links: ProjectEdge[];
}

export interface ProjectIdea {
  idea_id: string;
  project_id: string;
  kind: IdeaKind;
  title: string;
  universe: string;
  stage: string;
  lifecycle: string | null;
  thesis: string;
  signal_definition: string;
  data_sources: string[];
  instruments: string[];
  invalidation_notes: string;
  entry_rules: string | null;
  exit_rules: string | null;
  position_sizing: string | null;
  derived_from: string | null;
  disabled_at: string | null;
  disabled_reason: string | null;
  validation_status: string;
  source: string;
  created_at: string;
  updated_at: string;
  [field: string]: unknown;
}

/** A run linked to an idea, with the metrics snapshot taken when it was linked. */
export interface IdeaRunLink {
  launch_matches?: boolean;
  report_sha256?: string;
  available?: boolean;
  study_id?: string;
  run: { root?: string; path?: string; unrooted?: boolean } | string;
  metrics?: Record<string, unknown>;
  validation?: Record<string, unknown>;
  notes?: string;
}

export interface IdeaGovernance {
  registered: boolean;
  four_eyes_violation: boolean;
  note?: string;
}

export interface IdeaBench {
  launch_matches?: boolean;
  bench_type: string;
  category: string | null;
  sharpe: number | null;
  annual_return: number | null;
  max_drawdown: number | null;
  ic_mean: number | null;
  ir: number | null;
  test_start: string | null;
  test_end: string | null;
  created_at: string;
  [field: string]: unknown;
}

export interface IdeaDecaySnapshot {
  definition_matches?: boolean | null;
  definition_sha256?: string | null;
  decay_signal: string | null;
  ic_ratio: number | null;
  rolling_ir: number | null;
  consecutive_warnings: number;
  detail: string | null;
  created_at: string;
  [field: string]: unknown;
}

export interface RegimeEvidenceRow {
  definition_sha256?: string | null;
  definition_matches?: boolean | null;
  regime: string;
  trades_in_regime: number;
  return_in_regime: number | null;
  excess_in_regime: number | null;
  sharpe_in_regime: number | null;
  max_drawdown_in_regime: number | null;
  evidence_quality: string;
  decay_status?: string;
  warnings: string[];
  last_verified: string;
  [field: string]: unknown;
}

export interface IdeaDetail {
  idea: ProjectIdea;
  runs: IdeaRunLink[];
  links: ProjectEdge[];
  governance?: IdeaGovernance;
  bench_history?: IdeaBench[];
  decay_history?: IdeaDecaySnapshot[];
  evidence?: { found?: boolean; rows?: RegimeEvidenceRow[]; note?: string; lifecycle_note?: string; [field: string]: unknown };
}

export interface NoteRevision {
  schema?: string | null;
  review_links?: Array<PaperPerformance & {
    idea_id?: string;
    idea_title?: string;
    idea_stage?: string;
    idea_definition_sha256?: string;
    launch_sha256?: string;
    edge_id: string;
    kind: "run" | "study" | "paper" | "investigation";
    project_revision?: string;
    filing_status?: InvestigationStatus;
    run_id?: string;
    report_sha256?: string;
    version?: string;
    source_card_sha256?: string;
    request_sha256?: string;
    audit_sha256?: string;
    audit_files?: number;
    factor_audit?: boolean;
    replay_sha256?: string;
    replay_files?: number;
    available_at_filing?: boolean;
    confirmed_sessions?: number;
    confirmed_through?: string;
    confirmed_sha256?: string;
    attachment_sha256?: string;
    history_schema?: string;
    holding_sessions?: number;
    recorded_fills?: number;
    recorded_orders?: number;
    recorded_corporate_events?: number;
    transfers_sha256?: string;
    transfer_details_sha256?: string;
    baskets_sha256?: string;
    recorded_baskets?: number;
    compared_revision?: number;
    compared_identity?: string;
    new_confirmed_sessions?: number;
    confirmed_history_changed?: boolean;
    changed_sections?: string;
    checked_files?: number;
  }>;
  revision_id: string;
  note_id: string;
  project_id: string;
  revision_number: number;
  previous_revision_id: string | null;
  subject: string;
  universe: string;
  content: string;
  identity_hash?: string;
  content_hash: string;
  provenance_hash: string;
  data_as_of: string;
  created_at: string;
  evidence: Array<Record<string, unknown>>;
  evidence_missing: boolean;
  verification_status: string;
  completeness: string;
  idea_id: string | null;
  goal_id: string | null;
  session_id: string | null;
  run_id: string | null;
  source: string;
}

export interface NoteRevisionSummary {
  identity_hash: string;
  filing_kind?: "investigation";
  project_revision?: string;
  revision_id: string;
  revision_number: number;
  data_as_of: string;
  verification_status: string;
  created_at: string;
}

type InvestigationStatus = "matches" | "changed" | "unavailable" | "no_baseline" | "invalid_revision";

export interface NoteDetail {
  revision_history_incomplete?: boolean;
  investigation_check?: {
    receipt: InvestigationStatus;
    note_text?: "matches" | "changed";
    details?: "matches" | "changed";
    changed_fields?: string[];
    prior_receipts?: InvestigationStatus;
    snapshots?: InvestigationStatus;
    market_files?: InvestigationStatus;
    reports: { status: InvestigationStatus; run_id?: string; report_sha256?: string; checked_files?: number }[];
  };
  review_checks?: Record<string, PaperPerformance & {
    current_status?: InvestigationStatus;
    newer_revision?: boolean;
    revision_history_incomplete?: boolean;
    launch_matches?: boolean;
    idea_status?: "matches" | "changed" | "unavailable" | "no_baseline";
    current_stage?: string;
    status: "matches" | "changed" | "unavailable" | "extended" | "no_baseline" | "invalid_revision";
    new_confirmed_sessions?: number;
    changed_sections?: string[];
  }>;
  /** The requested filing or the latest revision for a bare note ID. */
  note: NoteRevision;
  revisions: NoteRevisionSummary[];
}

interface RevisionComparisonSide {
  identity_hash: string;
  revision_id: string;
  revision_number: number;
  created_at: string;
  content_hash: string;
  provenance_hash: string;
}

interface FiledPaperSide extends PaperPerformance {
  run_id?: string;
  version: string;
  available_at_filing: boolean;
  confirmed_sessions?: number;
  confirmed_through?: string;
}

export interface NoteComparison {
  paper_comparison?: Array<{
    edge_id: string;
    from: FiledPaperSide | null;
    to: FiledPaperSide | null;
    status: "added" | "removed" | "unavailable" | "rebound" | "no_baseline" | "changed" | "matches" | "extended";
    new_confirmed_sessions?: number;
    changed_sections?: string[];
  }>;
  note_id: string;
  from: RevisionComparisonSide;
  to: RevisionComparisonSide;
  content: {
    changed: boolean;
    from_hash: string;
    to_hash: string;
    from_line_count: number;
    to_line_count: number;
    from_newline_style: string;
    to_newline_style: string;
    diff: string[];
    truncated: boolean;
  };
  evidence: {
    added: Array<Record<string, unknown>>;
    removed: Array<Record<string, unknown>>;
    unchanged_count: number;
    order_changed: boolean;
    changed: boolean;
  };
  metadata: Record<string, { from: unknown; to: unknown }>;
}

/** A downloadable rendering (`NoteExport.to_dict`). */
export interface NoteExport {
  filename: string;
  media_type: string;
  content: string;
  sha256: string;
}

export interface CreateIdeaRequest {
  instruments?: string[];
  invalidation?: string;
  kind: IdeaKind;
  title: string;
  thesis?: string;
  universe?: string;
  stage?: string;
}

export interface SaveNoteRequest {
  subject?: string;
  body: string;
  data_as_of: string;
  idea_id?: string;
  universe?: string;
  evidence?: Array<Record<string, unknown>>;
  verification_status?: string;
}

export interface LinkedProject {
  project_id: string;
  name: string;
  status: ProjectStatus;
}

/** The research project attached to a chat session. */
export interface SessionProject {
  project_id: string;
  pinned: boolean;
  name: string | null;
  status: ProjectStatus | "missing";
}

export type LabAction = "execution" | "cost_sensitivity" | "walk_forward" | "factor_audit" | "replay";
export interface LabCatalog {
  runs: Array<{ id: string; daily_cash?: boolean; codes: string[]; start_date: string; end_date: string; has_prices: boolean; has_trace: boolean; source_card_sha256?: string | null; parameters: Record<string, string | number | boolean | null> }>;
  cases: Array<{ id: string; scenario: string; prompt: string; checks: string[] }>;
}
interface LabMetrics { total_return: number; max_drawdown: number; sharpe: number }
interface LabFold { fold: number; name: string; parameters: Record<string, unknown>; test_start: string; test_end: string; test: { metrics: LabMetrics; run_dir: string } }
type TapeJournal = {
  settlement?: { status: "exercise" | "assignment" | "expired" | "flat"; delivered: number; equity: string; legs: Array<{symbol:string;quantity:number;price:string}> };
  rolls?: Array<{ outgoing: string; incoming: string; contracts: number }>;
  comparison?: Array<{day: string; submitted: number; minute_requested: number; minute_fill: number; daily_fill: number;
    daily_price?: string | null; minute_price?: string | null; daily_fee?: string | null; minute_fee?: string;
    price_difference?: { fill_change: string; open_change: string; daily_execution: string; minute_execution: string } | null }>;
  net_cash_flow?: string;
  pending_sales?: Array<{ at: string; amount: string; currency: string }>;
  receivables?: Array<{ symbol: string; amount: string; currency: string; ex_date: string; pay_date: string | null }>;
  position?: number; positions?: Record<string, number>; equity?: string; balance: string; fills: Array<{ symbol?: string; at: string; quantity: number; price: string; fee: string; currency?: string; venue?: string }>; orders: Array<{ requested: number; filled: number; ahead?: number; cancelled?: number }> };
export interface FundingBreakdown {
  base: string;
  pending_sales_base?: number;
  dividend_receivable_base?: number;
  undated_dividend_base?: number;
  undated_dividend_count?: number;
  quote_date?: string | null;
  units_per_usd?: Record<string, string>;
}
export type LabResult =
  | FundingBreakdown & { kind: "shared_paper"; paper_id: string; cursor: string; closing: number; settled_cash: number; unsettled: number; fx_cost: number; fills: number; positions: Record<string, number>; pending: Array<[string,string,string]> }
  | { kind: "execution"; feed: string; engine: string; version: string; identical: boolean; differences: string[]; simulation_identical?: boolean;
      broker_check?: { status: "matched" | "partial" | "mismatch"; checked: string[]; unchecked: string[]; differences: Record<string, unknown> };
      batch: TapeJournal; incremental: TapeJournal }
  | { kind: "cost_sensitivity"; rows: Array<LabMetrics & { name: string; fee_multiplier: number; extra_slippage_bps: number; initial_cash?: number; final_value?: number; capacity?: {status:string;first?:unknown}; execution?: AlphaPortfolio["execution"]; replay?: { identical: boolean; changed: string[] }; consolidated?: FundingBreakdown & { start: string; end: string; total_return: number; mode?: string; local_pnl?: number; fx_pnl?: number; settled_cash?: number; unsettled?: number; fx_cost?: number; fills?: number } }>; break_even_brackets: Array<{ fee_multiplier_interval: number[]; extra_slippage_bps: number; initial_cash?: number }> }
  | { kind: "walk_forward"; history_audit?: Record<string, unknown>; position_policy?: string; folds: LabFold[]; oos_total_return: number; holdout: (LabFold & { total_return: number }) | null }
  | { kind: "factor_audit"; count: number; finding_count: number; rows: Array<{ id: string; minimum_bars: number; policy: "full_window" | "recursive_seed" | "partial_window" | "conditional_sample"; valid: boolean; findings?: string[] }> }
  | { kind: "replay"; evaluation_status: "passed" | "failed" | "not_evaluable" | "invalid_artifact"; summary: { evaluation_coverage: number }; reports: Array<{ case_id: string; verdicts: Array<{ status: string; code: string; detail?: string }> }> };
export interface LabJob {
  history_observations?: Record<string, unknown>;
  source_check?: { status: "verified" | "unavailable"; checked_files: number;
    variant?: {run: string; name: string; sha256: string; version: string} };
  evidence_check?: { status: "verified" | "report_only" | "unavailable"; checked_files: number };
  input_hashes?: { source_card_sha256?: string; audit_sha256?: string; replay_sha256?: string };
  report_sha256?: string;
  id: string; action: LabAction; status: "pending" | "running" | "completed" | "failed";
  progress?: { completed: number; total: number; phase: string; label?: string };
  result?: LabResult; error?: string; request?: Record<string, unknown>;
}

export interface ScanJob { id: string; state: string; total: number; completed: number; failed: number; remaining: number; retries: number; last_error: string | null }
export interface HistoryStorage { quota_bytes: number; retention_days: number; used_bytes: number; reserved_bytes: number; path: string }
export interface HistorySpec { codes: string[]; start_date: string; end_date: string; interval: string; source?: string }
export interface HistoryJob { auto_resume?: number; retry_at?: number; retry_count?: number; sources?: string[]; id: string; state: string; pinned: number; error: string | null; spec?: HistorySpec; rows?: number; completed_chunks?: number; total_chunks?: number }
export interface GatewayCapabilities { history_datasets: { markets: string[]; intervals: string[]; sources: Array<{ source: string; markets: string[]; intervals: string[] | null; requires_auth: boolean }> } }
export interface HistoryPlan { routes?: Record<string, { market: string; candidates: string[] }>; chunks: number; estimated_max_rows: number; estimated_uncompressed_bytes: number; storage: HistoryStorage }

export interface SoftwareUpdate {
  current_version: string;
  latest_version: string | null;
  available: boolean;
  method: "wheel" | "editable" | "checkout" | "vcs" | "container" | "desktop" | "desktop-manual" | "desktop-unconfigured";
  recovery?: string;
}

async function reportFile(row: Pick<PublishedReport, "source" | "run_id" | "variant" | "version">, part: ReportPart, signal?: AbortSignal) {
  const params = new URLSearchParams({ version: row.version, part, variant: row.variant });
  const path = `/api/reports/${encodeURIComponent(row.source)}/${encodeURIComponent(row.run_id)}/export?${params}`;
  return performRequest(path, { headers: authHeaders(), signal }, (response) => response.blob());
}

function publishedDeskReport(id: string, version: string) {
  return reportFile({ source: "desk", run_id: id, variant: "", version }, "markdown");
}

function parseSseChunk(
  buffer: string,
  onEvent: (eventType: string, data: Record<string, unknown>) => void,
): string {
  const parts = buffer.split("\n\n");
  const remainder = parts.pop() ?? "";
  for (const block of parts) {
    if (!block.trim()) continue;
    let eventType = "message";
    let dataLine = "";
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) eventType = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLine += line.slice(5).trim();
    }
    if (!dataLine) continue;
    try {
      onEvent(eventType, JSON.parse(dataLine) as Record<string, unknown>);
    } catch {
      /* ignore malformed chunk */
    }
  }
  return remainder;
}

export interface StreamIndexPredictionHandlers {
  onLog?: (entry: PipelineLogEntry) => void;
  onDone?: (artifact: IndexPredictionArtifact) => void;
  onError?: (message: string) => void;
}

export interface StreamExternalPredictionsHandlers {
  onLog?: (entry: PipelineLogEntry) => void;
  onSourceComplete?: (snapshot: ExternalPredictionSnapshot, sourceId?: string) => void;
  onDone?: (snapshot: ExternalPredictionSnapshot) => void;
  onError?: (message: string) => void;
}

async function consumeExternalPredictionsSse(
  res: Response,
  handlers: StreamExternalPredictionsHandlers,
): Promise<boolean> {
  if (!res.body) {
    throw new ApiError("Empty stream body", res.status);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let gotDone = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    buffer = parseSseChunk(buffer, (eventType, data) => {
      if (eventType === "log" && data.entry) {
        handlers.onLog?.(data.entry as PipelineLogEntry);
        return;
      }
      if (eventType === "source_complete" && data.partial_snapshot) {
        handlers.onSourceComplete?.(
          data.partial_snapshot as ExternalPredictionSnapshot,
          typeof data.source_id === "string" ? data.source_id : undefined,
        );
        return;
      }
      if (eventType === "done" && data.snapshot) {
        gotDone = true;
        handlers.onDone?.(data.snapshot as ExternalPredictionSnapshot);
        return;
      }
      if (eventType === "error") {
        gotDone = true;
        handlers.onError?.(String(data.message ?? "Refresh failed"));
      }
    });
  }
  return gotDone;
}

async function fetchExternalPredictionsRefreshJobSnapshot(
  jobId: string,
): Promise<{ status?: string; snapshot?: ExternalPredictionSnapshot; error?: string } | null> {
  try {
    const payload = await fetchWithTimeout(
      `${BASE}/trade/index-prediction/external-predictions/refresh/${encodeURIComponent(jobId)}`,
      { headers: authHeaders() },
      async (res) =>
        res.ok
          ? ((await res.json()) as {
              job?: { status?: string; snapshot?: ExternalPredictionSnapshot; error?: string };
            })
          : null,
    );
    return payload?.job ?? null;
  } catch {
    return null;
  }
}

async function recoverExternalPredictionsJobFromPoll(
  jobId: string,
  handlers: StreamExternalPredictionsHandlers,
): Promise<boolean> {
  const job = await fetchExternalPredictionsRefreshJobSnapshot(jobId);
  if (!job) return false;
  if (job.status === "done" && job.snapshot) {
    handlers.onDone?.(job.snapshot);
    return true;
  }
  if (job.status === "error") {
    handlers.onError?.(job.error || "Refresh failed");
    return true;
  }
  return false;
}

export async function streamExternalPredictionsJob(
  jobId: string,
  handlers: StreamExternalPredictionsHandlers,
  signal?: AbortSignal,
): Promise<void> {
  let res: Response;
  try {
    res = await fetchStream(
      `${BASE}/trade/index-prediction/external-predictions/refresh/${encodeURIComponent(jobId)}/stream`,
      {
        headers: authHeaders(),
        signal,
      },
    );
  } catch (err) {
    const hint = ` Check the Vibe API is running at ${apiLabel()}.`;
    throw new ApiError(
      `Network error reaching refresh stream.${hint} ${err instanceof Error ? err.message : ""}`.trim(),
      0,
    );
  }
  if (!res.ok) {
    throw await errorFromResponse(res);
  }
  const gotDone = await consumeExternalPredictionsSse(res, handlers);
  if (!gotDone) {
    const recovered = await recoverExternalPredictionsJobFromPoll(jobId, handlers);
    if (recovered) return;
    handlers.onError?.("Refresh stream ended without a result — the server may have timed out.");
  }
}

async function consumeIndexPredictionSse(
  res: Response,
  handlers: StreamIndexPredictionHandlers,
): Promise<boolean> {
  if (!res.body) {
    throw new ApiError("Empty stream body", res.status);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let gotDone = false;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    buffer = parseSseChunk(buffer, (eventType, data) => {
      if (eventType === "log" && data.entry) {
        handlers.onLog?.(data.entry as PipelineLogEntry);
        return;
      }
      if (eventType === "done" && data.artifact) {
        gotDone = true;
        const artifact = data.artifact as IndexPredictionArtifact;
        if (Array.isArray(data.warnings) && data.warnings.length) {
          artifact.warnings = data.warnings as string[];
        }
        handlers.onDone?.(artifact);
        return;
      }
      if (eventType === "error") {
        gotDone = true;
        handlers.onError?.(String(data.message ?? "Analysis failed"));
      }
    });
  }
  return gotDone;
}

async function fetchIndexPredictionRunJobSnapshot(
  jobId: string,
  signal?: AbortSignal,
): Promise<IndexPredictionRunJobSnapshot | null> {
  try {
    const payload = await fetchWithTimeout(
      `${BASE}/trade/index-prediction/run/${encodeURIComponent(jobId)}`,
      { headers: authHeaders(), signal },
      async (res) => (res.ok ? ((await res.json()) as IndexPredictionRunJobResponse) : null),
    );
    return payload?.job ?? null;
  } catch {
    return null;
  }
}

/**
 * A snapshot fetch that fails (network, 5xx, job gone) reads as `null`. One miss is a blip; this many in a row means
 * the job can no longer be followed, which must surface instead of polling silently until the 45 min / 8 h cap.
 */
const POLL_MAX_CONSECUTIVE_MISSES = 12;

const ACTIVE_PREDICTION_JOB_STATUSES = new Set(["queued", "running"]);
const POLL_REATTACH_MS = 3000;
const POLL_REATTACH_MAX_MS = 45 * 60 * 1000;

function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const onAbort = () => {
      window.clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = window.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function pollIndexPredictionJobUntilDone(
  jobId: string,
  handlers: StreamIndexPredictionHandlers,
  signal?: AbortSignal,
  options?: { onReconnecting?: (reconnecting: boolean) => void; skipLogsBefore?: number },
): Promise<void> {
  const started = Date.now();
  let lastLogCount = Math.max(0, options?.skipLogsBefore ?? 0);
  let misses = 0;
  options?.onReconnecting?.(true);
  try {
    while (Date.now() - started < POLL_REATTACH_MAX_MS) {
      if (signal?.aborted) return;
      const job = await fetchIndexPredictionRunJobSnapshot(jobId, signal);
      if (signal?.aborted) return;
      misses = job ? 0 : misses + 1;
      if (misses >= POLL_MAX_CONSECUTIVE_MISSES) {
        handlers.onError?.("Lost contact with the analysis job (the server stopped answering status requests)");
        return;
      }
      if (job?.logs && job.logs.length > lastLogCount) {
        for (let i = lastLogCount; i < job.logs.length; i += 1) {
          handlers.onLog?.(job.logs[i]!);
        }
        lastLogCount = job.logs.length;
      }
      if ((job?.status === "done" || job?.status === "done_with_warnings") && job.artifact) {
        if (job.warnings?.length) job.artifact.warnings = job.warnings;
        handlers.onDone?.(job.artifact);
        return;
      }
      if (job?.status === "error") {
        handlers.onError?.(job.error || "Analysis failed");
        return;
      }
      if (job?.status && !ACTIVE_PREDICTION_JOB_STATUSES.has(job.status)) {
        handlers.onError?.("Analysis ended unexpectedly");
        return;
      }
      await sleepMs(POLL_REATTACH_MS, signal);
    }
    handlers.onError?.("Analysis timed out waiting for completion (45 min)");
  } catch (err) {
    if (signal?.aborted) return;
    throw err;
  } finally {
    options?.onReconnecting?.(false);
  }
}

async function recoverIndexPredictionJobFromPoll(
  jobId: string,
  handlers: StreamIndexPredictionHandlers,
): Promise<boolean> {
  const job = await fetchIndexPredictionRunJobSnapshot(jobId);
  if (!job) return false;
  if ((job.status === "done" || job.status === "done_with_warnings") && job.artifact) {
    if (job.warnings?.length) job.artifact.warnings = job.warnings;
    handlers.onDone?.(job.artifact);
    return true;
  }
  if (job.status === "error") {
    handlers.onError?.(job.error || "Analysis failed");
    return true;
  }
  return false;
}

export async function streamIndexPredictionJob(
  jobId: string,
  handlers: StreamIndexPredictionHandlers,
  signal?: AbortSignal,
  options?: { onReconnecting?: (reconnecting: boolean) => void; skipLogsBefore?: number },
): Promise<void> {
  let res: Response;
  try {
    res = await fetchStream(
      `${BASE}/trade/index-prediction/run/${encodeURIComponent(jobId)}/stream`,
      {
        headers: authHeaders(),
        signal,
      },
    );
  } catch (err) {
    const hint = ` Check the Vibe API is running at ${apiLabel()}.`;
    throw new ApiError(
      `Network error reaching analysis stream.${hint} ${err instanceof Error ? err.message : ""}`.trim(),
      0,
    );
  }
  if (!res.ok) {
    throw await errorFromResponse(res);
  }
  const gotDone = await consumeIndexPredictionSse(res, handlers);
  if (!gotDone) {
    const recovered = await recoverIndexPredictionJobFromPoll(jobId, handlers);
    if (recovered) return;
    const job = await fetchIndexPredictionRunJobSnapshot(jobId);
    if (job?.status && ACTIVE_PREDICTION_JOB_STATUSES.has(job.status)) {
      await pollIndexPredictionJobUntilDone(jobId, handlers, signal, {
        onReconnecting: options?.onReconnecting,
        skipLogsBefore: options?.skipLogsBefore ?? job.logs?.length ?? 0,
      });
      return;
    }
    handlers.onError?.(
      "Analysis stream ended without a result — the server may have timed out. Try without “Refresh all constituents”.",
    );
  }
}


export interface StreamRecordingHandlers {
  onLog?: (entry: PipelineLogEntry) => void;
  onDone?: (result: RecordingResult) => void;
  onError?: (message: string) => void;
}

async function consumeRecordingSse(
  res: Response,
  handlers: StreamRecordingHandlers,
): Promise<boolean> {
  if (!res.body) {
    throw new ApiError("Empty stream body", res.status);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let gotDone = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    buffer = parseSseChunk(buffer, (eventType, data) => {
      if (eventType === "log" && data.entry) {
        handlers.onLog?.(data.entry as PipelineLogEntry);
        return;
      }
      if (eventType === "done") {
        gotDone = true;
        if (data.result == null) handlers.onError?.("Recording finished without a result");
        else handlers.onDone?.(data.result as RecordingResult);
        return;
      }
      if (eventType === "error") {
        gotDone = true;
        handlers.onError?.(String(data.message ?? "Recording failed"));
      }
    });
  }
  return gotDone;
}

async function fetchRecordingJobSnapshot(
  jobId: string,
  signal?: AbortSignal,
): Promise<RecordingJobSnapshot | null> {
  try {
    const payload = await fetchWithTimeout(
      `${BASE}/trade/recording/${encodeURIComponent(jobId)}`,
      { headers: authHeaders(), signal },
      async (res) => (res.ok ? ((await res.json()) as RecordingJobResponse) : null),
    );
    return payload?.job ?? null;
  } catch {
    return null;
  }
}

const ACTIVE_RECORDING_STATUSES = new Set(["queued", "running"]);
const RECORDING_POLL_REATTACH_MS = 5000;
const RECORDING_POLL_REATTACH_MAX_MS = 8 * 60 * 60 * 1000; // a full trading session

async function pollRecordingJobUntilDone(
  jobId: string,
  handlers: StreamRecordingHandlers,
  signal?: AbortSignal,
  options?: { skipLogsBefore?: number },
): Promise<void> {
  const started = Date.now();
  let lastLogCount = Math.max(0, options?.skipLogsBefore ?? 0);
  let misses = 0;
  while (Date.now() - started < RECORDING_POLL_REATTACH_MAX_MS) {
    if (signal?.aborted) return;
    const job = await fetchRecordingJobSnapshot(jobId, signal);
    if (signal?.aborted) return;
    misses = job ? 0 : misses + 1;
    if (misses >= POLL_MAX_CONSECUTIVE_MISSES) {
      handlers.onError?.("Lost contact with the recording job (the server stopped answering status requests)");
      return;
    }
    if (job?.logs && job.logs.length > lastLogCount) {
      for (let i = lastLogCount; i < job.logs.length; i += 1) {
        handlers.onLog?.(job.logs[i]!);
      }
      lastLogCount = job.logs.length;
    }
    if (job?.status === "done" && job.result) {
      handlers.onDone?.(job.result);
      return;
    }
    if (job?.status === "error") {
      handlers.onError?.(job.error || "Recording failed");
      return;
    }
    if (job?.status && !ACTIVE_RECORDING_STATUSES.has(job.status)) {
      handlers.onError?.("Recording ended unexpectedly");
      return;
    }
    await sleepMs(RECORDING_POLL_REATTACH_MS, signal);
  }
  handlers.onError?.("Recording stream timed out waiting for completion");
}

export async function streamRecordingJob(
  jobId: string,
  handlers: StreamRecordingHandlers,
  signal?: AbortSignal,
): Promise<void> {
  let res: Response;
  try {
    res = await fetchStream(`${BASE}/trade/recording/${encodeURIComponent(jobId)}/stream`, {
      headers: authHeaders(),
      signal,
    });
  } catch (err) {
    throw new ApiError(
      `Network error reaching recording stream. ${err instanceof Error ? err.message : ""}`.trim(),
      0,
    );
  }
  if (!res.ok) {
    throw await errorFromResponse(res);
  }
  const gotDone = await consumeRecordingSse(res, handlers);
  if (!gotDone) {
    const job = await fetchRecordingJobSnapshot(jobId);
    if (job?.status && ACTIVE_RECORDING_STATUSES.has(job.status)) {
      await pollRecordingJobUntilDone(jobId, handlers, signal, {
        skipLogsBefore: job.logs?.length ?? 0,
      });
      return;
    }
    if (job?.status === "done" && job.result) {
      handlers.onDone?.(job.result);
      return;
    }
    if (job?.status === "error") {
      handlers.onError?.(job.error || "Recording failed");
      return;
    }
    handlers.onError?.("Recording stream ended without a result.");
  }
}

export interface StreamForecastEngineRunHandlers {
  onLog?: (entry: ForecastEngineRunLogEntry) => void;
  onDone?: (result: ForecastEngineRunResult) => void;
  onError?: (message: string) => void;
}

async function consumeForecastEngineRunSse(
  res: Response,
  handlers: StreamForecastEngineRunHandlers,
): Promise<boolean> {
  if (!res.body) {
    throw new ApiError("Empty stream body", res.status);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let gotDone = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    buffer = parseSseChunk(buffer, (eventType, data) => {
      if (eventType === "log" && data.entry) {
        handlers.onLog?.(data.entry as ForecastEngineRunLogEntry);
        return;
      }
      if (eventType === "done") {
        gotDone = true;
        if (data.result == null) handlers.onError?.("Forecast engine run finished without a result");
        else handlers.onDone?.(data.result as ForecastEngineRunResult);
        return;
      }
      if (eventType === "error") {
        gotDone = true;
        handlers.onError?.(String(data.message ?? "Forecast engine run failed"));
      }
    });
  }
  return gotDone;
}

async function fetchForecastEngineRunJobSnapshot(
  jobId: string,
  signal?: AbortSignal,
): Promise<ForecastEngineRunJobSnapshot | null> {
  try {
    const payload = await fetchWithTimeout(
      `${BASE}/trade/index-prediction/forecast-engine-run/${encodeURIComponent(jobId)}`,
      { headers: authHeaders(), signal },
      async (res) => (res.ok ? ((await res.json()) as ForecastEngineRunJobResponse) : null),
    );
    return payload?.job ?? null;
  } catch {
    return null;
  }
}

const ACTIVE_FORECAST_ENGINE_RUN_STATUSES = new Set(["queued", "running"]);
const FORECAST_ENGINE_RUN_POLL_REATTACH_MS = 5000;
const FORECAST_ENGINE_RUN_POLL_REATTACH_MAX_MS = 60 * 60 * 1000; // a real TimesFM run is multi-minute, not multi-hour

async function pollForecastEngineRunJobUntilDone(
  jobId: string,
  handlers: StreamForecastEngineRunHandlers,
  signal?: AbortSignal,
  options?: { skipLogsBefore?: number },
): Promise<void> {
  const started = Date.now();
  let lastLogCount = Math.max(0, options?.skipLogsBefore ?? 0);
  let misses = 0;
  while (Date.now() - started < FORECAST_ENGINE_RUN_POLL_REATTACH_MAX_MS) {
    if (signal?.aborted) return;
    const job = await fetchForecastEngineRunJobSnapshot(jobId, signal);
    if (signal?.aborted) return;
    misses = job ? 0 : misses + 1;
    if (misses >= POLL_MAX_CONSECUTIVE_MISSES) {
      handlers.onError?.("Lost contact with the forecast engine run (the server stopped answering status requests)");
      return;
    }
    if (job?.logs && job.logs.length > lastLogCount) {
      for (let i = lastLogCount; i < job.logs.length; i += 1) {
        handlers.onLog?.(job.logs[i]!);
      }
      lastLogCount = job.logs.length;
    }
    if (job?.status === "done" && job.result) {
      handlers.onDone?.(job.result);
      return;
    }
    if (job?.status === "error") {
      handlers.onError?.(job.error || "Forecast engine run failed");
      return;
    }
    if (job?.status && !ACTIVE_FORECAST_ENGINE_RUN_STATUSES.has(job.status)) {
      handlers.onError?.("Forecast engine run ended unexpectedly");
      return;
    }
    await sleepMs(FORECAST_ENGINE_RUN_POLL_REATTACH_MS, signal);
  }
  handlers.onError?.("Forecast engine run stream timed out waiting for completion");
}

export async function streamForecastEngineRunJob(
  jobId: string,
  handlers: StreamForecastEngineRunHandlers,
  signal?: AbortSignal,
): Promise<void> {
  let res: Response;
  try {
    res = await fetchStream(
      `${BASE}/trade/index-prediction/forecast-engine-run/${encodeURIComponent(jobId)}/stream`,
      { headers: authHeaders(), signal },
    );
  } catch (err) {
    throw new ApiError(
      `Network error reaching forecast engine run stream. ${err instanceof Error ? err.message : ""}`.trim(),
      0,
    );
  }
  if (!res.ok) {
    throw await errorFromResponse(res);
  }
  const gotDone = await consumeForecastEngineRunSse(res, handlers);
  if (!gotDone) {
    const job = await fetchForecastEngineRunJobSnapshot(jobId);
    if (job?.status && ACTIVE_FORECAST_ENGINE_RUN_STATUSES.has(job.status)) {
      await pollForecastEngineRunJobUntilDone(jobId, handlers, signal, {
        skipLogsBefore: job.logs?.length ?? 0,
      });
      return;
    }
    if (job?.status === "done" && job.result) {
      handlers.onDone?.(job.result);
      return;
    }
    if (job?.status === "error") {
      handlers.onError?.(job.error || "Forecast engine run failed");
      return;
    }
    handlers.onError?.("Forecast engine run stream ended without a result.");
  }
}

export const api = {
  dataScans: () => withLists("/data/scans", request<ScanJob[]>("/data/scans"), ["scan jobs", (b) => b]),
  createDataScan: (spec: HistorySpec) => request<ScanJob>("/data/scans", { method: "POST", body: JSON.stringify(spec) }),
  cancelDataScan: (id: string) => request<ScanJob>(`/data/scans/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
  dataCapabilities: () => withLists("/data/capabilities", request<GatewayCapabilities>("/data/capabilities"), ["sources", (b) => b.history_datasets?.sources]),
  historyStorage: () => request<HistoryStorage>("/data/history/storage"),
  saveHistoryStorage: (quota_bytes: number, retention_days: number) => request<HistoryStorage>("/data/history/storage", { method: "PUT", body: JSON.stringify({ quota_bytes, retention_days }) }),
  historyJobs: () => withLists("/data/history/jobs", request<HistoryJob[]>("/data/history/jobs"), ["history jobs", (b) => b]),
  planHistory: (spec: HistorySpec) => request<HistoryPlan>("/data/history/plan", { method: "POST", body: JSON.stringify(spec) }),
  createHistory: (spec: HistorySpec) => request<HistoryJob>("/data/history/jobs", { method: "POST", body: JSON.stringify(spec) }),
  historyAction: (id: string, action: "resume" | "cancel") => request<HistoryJob>(`/data/history/jobs/${encodeURIComponent(id)}/${encodeURIComponent(action)}`, { method: "POST" }),
  pinHistory: (id: string, pinned: boolean) => request<HistoryJob>(`/data/history/jobs/${encodeURIComponent(id)}/pin?pinned=${pinned}`, { method: "PUT" }),
  deleteHistory: (id: string) => request(`/data/history/jobs/${encodeURIComponent(id)}`, { method: "DELETE" }),
  pruneHistory: () => request<HistoryStorage>("/data/history/prune", { method: "POST" }),

  checkForUpdates: () => request<SoftwareUpdate>("/api/system/update"),
  getResearchLabCatalog: () => withLists("/api/research-lab/catalog", request<LabCatalog>("/api/research-lab/catalog"),
    ["runs", (b) => b.runs], ["cases", (b) => b.cases]),
  startResearchLabJob: (action: LabAction, body: Record<string, unknown>) =>
    request<LabJob>("/api/research-lab/jobs", { method: "POST", body: JSON.stringify({ action, request: body }) }),
  getResearchLabJob: (id: string) => request<LabJob>(`/api/research-lab/jobs/${encodeURIComponent(id)}`),
  downloadResearchLabReport: (id: string, digest: string): Promise<Blob> =>
    performRequest(`/api/research-lab/jobs/${encodeURIComponent(id)}/report?report_sha256=${encodeURIComponent(digest)}`, { headers: authHeaders() }, (response) => response.blob()),
  downloadResearchLabAccounts: (id: string, digest: string, scenario: number): Promise<Blob> =>
    performRequest(`/api/research-lab/jobs/${encodeURIComponent(id)}/report?format=consolidated_csv&scenario=${scenario}&report_sha256=${encodeURIComponent(digest)}`, { headers: authHeaders() }, (response) => response.blob()),
  downloadResearchLabOosEquity: (id: string, digest?: string): Promise<Blob> =>
    performRequest(`/api/research-lab/jobs/${encodeURIComponent(id)}/report?format=oos_equity_csv${digest == null ? "" : "&report_sha256=" + encodeURIComponent(digest)}`, { headers: authHeaders() }, (response) => response.blob()),
  downloadResearchLabFoldSummary: (id: string, digest?: string): Promise<Blob> =>
    performRequest(`/api/research-lab/jobs/${encodeURIComponent(id)}/report?format=folds_csv${digest == null ? "" : "&report_sha256=" + encodeURIComponent(digest)}`, { headers: authHeaders() }, (response) => response.blob()),
  uploadFile,
  transcribeVoice: (audio: ArrayBuffer, language: string, signal: AbortSignal) =>
    performRequest<{ text: string }>('/api/market/transcribe?language=' + encodeURIComponent(language), {
      method: "POST", headers: { ...authHeaders(), "Content-Type": "application/octet-stream" }, body: audio, signal,
    }, res => res.json(), 60000),
  listProjects: (status: ProjectStatus | "all" = "active") =>
    withLists("/api/projects", request<{ projects: ProjectSummary[] }>(`/api/projects?status=${status}`), ["projects", (b) => b.projects]),
  getProject: (projectId: string) => request<ProjectDetail>(`/api/projects/${encodeURIComponent(projectId)}`),
  createProject: (body: { name: string; question: string }) =>
    request<{ project: ResearchProject; created: boolean }>("/api/projects", { method: "POST", body: JSON.stringify(body) }),
  updateProject: (projectId: string, body: { name?: string; question?: string; status?: ProjectStatus }) =>
    request<{ project: ResearchProject }>(`/api/projects/${encodeURIComponent(projectId)}`, { method: "PATCH", body: JSON.stringify(body) }),
  createProjectIdea: (projectId: string, body: CreateIdeaRequest) =>
    request<{ idea: ProjectIdea; created: boolean }>(`/api/projects/${encodeURIComponent(projectId)}/ideas`, { method: "POST", body: JSON.stringify(body) }),
  getProjectIdea: (ideaId: string) => request<IdeaDetail>(`/api/projects/ideas/${encodeURIComponent(ideaId)}`),
  setIdeaLifecycle: (ideaId: string, action: "enable" | "disable", reason?: string) =>
    request<{ idea: ProjectIdea }>(`/api/projects/ideas/${encodeURIComponent(ideaId)}/${encodeURIComponent(action)}`, {
      method: "POST",
      body: JSON.stringify({ reason: reason || null }),
    }),
  getProjectNote: (noteId: string) => request<NoteDetail>(`/api/projects/notes/${encodeURIComponent(noteId)}`),
  createProjectNote: (projectId: string, body: SaveNoteRequest) =>
    request<{ revision: NoteRevision; created: boolean }>(`/api/projects/${encodeURIComponent(projectId)}/notes`, { method: "POST", body: JSON.stringify(body) }),
  reviseProjectNote: (noteId: string, body: SaveNoteRequest) =>
    request<{ revision: NoteRevision; created: boolean }>(`/api/projects/notes/${encodeURIComponent(noteId)}/revisions`, { method: "POST", body: JSON.stringify(body) }),
  compareProjectNote: (noteId: string, fromRevision: number, toRevision: number, pins: { from_identity: string; to_identity: string }) => {
    const search = new URLSearchParams({ ...pins, from_revision: String(fromRevision), to_revision: String(toRevision) });
    return request<{ comparison: NoteComparison }>(`/api/projects/notes/${encodeURIComponent(noteId)}/compare?${search}`);
  },
  exportProjectNoteComparison: (noteId: string, fromRevision: number, toRevision: number, format: ExportFormat, pins: { from_identity: string; to_identity: string }) => {
    const search = new URLSearchParams({ ...pins, from_revision: String(fromRevision), to_revision: String(toRevision), format });
    return request<{ export: NoteExport }>(`/api/projects/notes/${encodeURIComponent(noteId)}/compare?${search}`);
  },
  exportProjectNote: (noteId: string, format: ExportFormat) =>
    request<{ export: NoteExport }>(`/api/projects/notes/${encodeURIComponent(noteId)}/export?format=${format}`),
  getLinkedProjects: (target: { run_id: string } | { study_id: string }) =>
    request<{ projects: LinkedProject[] }>(`/api/projects/linked?${new URLSearchParams(target)}`),
  getCorrelationAnalysis: (codes: string, days: number, method: "pearson" | "spearman", includeRegime: boolean, signal?: AbortSignal) =>
    request<CorrelationAnalysisResponse>(`/correlation/analysis?${new URLSearchParams({ codes, days: String(days), method, include_regime: String(includeRegime) })}`, { signal }),
  getPortfolio: () =>
    withSnapshot("/api/portfolio", request<{ status: string; snapshot: PortfolioSnapshot | null }>("/api/portfolio")),
  getPortfolioAnalysisContext: (snapshotId: string) =>
    request<{ status: string; context: Record<string, unknown> }>(`/api/portfolio/analysis-context?snapshot_id=${encodeURIComponent(snapshotId)}`),
  refreshPortfolio: () =>
    withSnapshot("/api/portfolio/refresh", request<{ status: string; snapshot: PortfolioSnapshot }>("/api/portfolio/refresh", { method: "POST" })),
  getPortfolioRefreshStatus: () => request<{ status: string; refresh: PortfolioRefreshState }>("/api/portfolio/refresh-status"),
  reconnectPortfolioSource: (sourceId: string) =>
    request<{ status: string; reconnect: PortfolioReconnectState }>(`/api/portfolio/sources/${encodeURIComponent(sourceId)}/reconnect`, { method: "POST" }),
  getPortfolioReconnectStatus: () =>
    request<{ status: string; reconnect: PortfolioReconnectState }>("/api/portfolio/reconnect-status"),
  getPortfolioSettings: async () => {
    const res = await request<PortfolioSettingsResponse>("/api/portfolio/settings");
    requireList(res?.catalog, "source catalog", "/api/portfolio/settings");
    if (!res.settings || typeof res.settings !== "object") {
      throw new ApiError("/api/portfolio/settings returned no settings (unexpected response)", 200);
    }
    return res;
  },
  updatePortfolioSettings: (settings: PortfolioSettings) =>
    request<PortfolioSettingsResponse>("/api/portfolio/settings", {
      method: "PUT",
      body: JSON.stringify(settings),
    }),
  getQverisConfig: () => request<QVerisConfig>("/qveris/config"),
  getQverisStatus: () => request<QVerisStatus>("/qveris/status"),
  putQverisConfig: (payload: {
    enabled: boolean;
    base_url: string;
    mode: QVerisConfig["mode"];
    budget_credits_per_session: number;
    api_key?: string;
  }) => request<QVerisConfig>("/qveris/config", { method: "PUT", body: JSON.stringify(payload) }),
  getConnections: () => request<ConnectionsResponse>("/api/connections"),
  createConnection: (payload: { id: string; profile_id: string; label: string }) =>
    request<{ status: string; connection: LocalConnection }>("/api/connections", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  saveConnectionCredentials: (connectionId: string, values: Record<string, string>) =>
    request<{ status: string; credential_status: Record<string, boolean> }>(
      `/api/connections/${encodeURIComponent(connectionId)}/credentials`,
      { method: "POST", body: JSON.stringify({ values }) },
    ),
  saveConnectionEndpoint: (connectionId: string, endpoint: SocketEndpoint) =>
    request<{ status: string }>(
      `/api/connections/${encodeURIComponent(connectionId)}/endpoint`,
      { method: "PUT", body: JSON.stringify(endpoint) },
    ),
  checkConnection: (connectionId: string) =>
    request<{ status: string; connection_id: string; report: Record<string, unknown> }>(
      `/api/connections/${encodeURIComponent(connectionId)}/check`,
      { method: "POST" },
    ),
  getConnectionAccounts: (connectionId: string) =>
    request<{ status: string; connection_id: string; account_ref: string; accounts: BrokerAccountChoice[] }>(
      `/api/connections/${encodeURIComponent(connectionId)}/accounts`,
    ),
  selectConnectionAccount: (connectionId: string, accountRef: string) =>
    request<{ status: string; connection: LocalConnection }>(
      `/api/connections/${encodeURIComponent(connectionId)}/account`,
      { method: "PUT", body: JSON.stringify({ account_ref: accountRef }) },
    ),
  deleteConnection: (connectionId: string) =>
    request<{ status: string; deleted: string }>(
      `/api/connections/${encodeURIComponent(connectionId)}`,
      { method: "DELETE" },
    ),
  importExtraEtf: (payload: { csv_text: string; label: string; source_mtime: string; expected_positions: number; max_age_days: number }) =>
    request<{ status: string; import: { id: string } }>("/api/portfolio/imports/extraetf", { method: "POST", body: JSON.stringify(payload) }),
  reviewPortfolio: (payload: Record<string, unknown>) =>
    request<Record<string, import("@/components/projects/researchInputs").Field>>("/api/portfolio/review", { method: "POST", body: JSON.stringify(payload) }),
  proposePortfolioRebalance: (snapshotId: string, targetWeights: Record<string, number>) =>
    request<{ status: string; proposal: RebalanceProposal }>("/api/portfolio/rebalance", { method: "POST", body: JSON.stringify({ snapshot_id: snapshotId, target_weights: targetWeights }) }),
  getPortfolioHistory: (limit = 180) =>
    withLists("/api/portfolio/history",
      request<{ status: string; history: PortfolioHistoryPoint[]; withheld?: boolean }>(`/api/portfolio/history?limit=${encodeURIComponent(String(limit))}`),
      ["history points", (b) => b.history]),
  downloadPortfolioCsv: async (snapshotId: string) => {
    return performRequest(`/api/portfolio/export.csv?snapshot_id=${encodeURIComponent(snapshotId)}`, { headers: authHeaders() }, (response) => response.blob());
  },
  reports: (query: URLSearchParams, signal?: AbortSignal) =>
    withLists("/api/reports", request<ReportPage>(`/api/reports?${query}`, { signal }),
      ["reports", (b) => b.items], ["source errors", (b) => b.errors], ["statuses", (b) => b.statuses]),
  reportFile,
  listRuns: (limit?: number) => request<RunListItem[]>(`/runs${limit ? `?limit=${encodeURIComponent(String(limit))}` : ""}`),
  getRun: (id: string, params: RunDetailParams = {}) =>
    request<RunData>(`/runs/${encodeURIComponent(id)}${reportQuery(params)}`),
  getRunPreview: (id: string) => request<RunPreview>(`/runs/${encodeURIComponent(id)}/preview`),
  getRunCode: (id: string, pin?: string, result?: RunDetailParams) =>
    request<Record<string, string>>(`/runs/${encodeURIComponent(id)}/code${reportQuery({...result, report_sha256: pin})}`),
  getRunFactor: (id: string, scope?: RunDetailParams) =>
    reportPart<FactorReportPayload>(id, "factor", scope),
  getRunAttribution: (id: string, scope?: RunDetailParams) =>
    reportPart<AttributionResponse>(id, "attribution", scope),
  getRunPine: (id: string) => request<PineScriptResult>(`/runs/${encodeURIComponent(id)}/pine`),
  searchSessions: (q: string, signal?: AbortSignal) =>
    request<Pick<SessionItem, "session_id" | "title">[]>("/api/sessions/search", {
      method: "POST", body: JSON.stringify({ q }), signal,
    }, METADATA_TIMEOUT_MS),
  listSessions: () => request<SessionItem[]>("/sessions", undefined, METADATA_TIMEOUT_MS),
  // Web chat attaches to a research project on the first research save (#2518).
  createSession: (title?: string, modelSelection?: ModelChoice, attachPolicy: "auto" | "explicit" = "auto") => request<SessionItem>("/sessions", { method: "POST", body: JSON.stringify({ title: title || "", config: { attach_policy: attachPolicy, model_selection: modelSelection } }) }),
  getSessionProject: (sid: string) =>
    request<{ project: SessionProject | null }>(`/sessions/${encodeURIComponent(sid)}/project`),
  /** Pin a project to an idle session, or detach it with null; 409 while a turn runs or input waits. */
  setSessionProject: (sid: string, projectId: string | null) =>
    request<{ project: SessionProject | null }>(`/sessions/${encodeURIComponent(sid)}/project`, {
      method: "PUT",
      body: JSON.stringify({ project_id: projectId }),
    }),
  forkSession: (sid: string, turnId: string, title?: string) => request<SessionItem>(`/sessions/${encodeURIComponent(sid)}/fork`, { method: "POST", body: JSON.stringify({ turn_id: turnId, title: title || "" }) }),
  deleteSession: (sid: string) => request<{ status: string }>(`/sessions/${encodeURIComponent(sid)}`, { method: "DELETE" }),
  renameSession: (sid: string, title: string) => request<{ status: string }>(`/sessions/${encodeURIComponent(sid)}`, { method: "PATCH", body: JSON.stringify({ title }) }),
  // Codex-style LLM summary title from the first exchange; backend refuses to
  // overwrite a manual rename, so this is safe to fire-and-forget.
  autoTitleSession: (sid: string) => request<{ status: string; title: string }>(`/sessions/${encodeURIComponent(sid)}/title/auto`, { method: "POST" }),
  getSessionModel: (sid: string) => request<SessionModelSelection>(`/sessions/${encodeURIComponent(sid)}/model`),
  setSessionModel: (sid: string, selection: { provider: string; model: string; reasoning_effort?: string }) => request<SessionModelSelection>(`/sessions/${encodeURIComponent(sid)}/model`, { method: "PUT", body: JSON.stringify(selection) }),
  clearSessionModel: (sid: string) => request<SessionModelSelection>(`/sessions/${encodeURIComponent(sid)}/model`, { method: "DELETE" }),
  compactSession: (sid: string, focus = "") => request<{ session_id: string; summary: string; seq: number; focus: string }>(`/sessions/${encodeURIComponent(sid)}/compact`, { method: "POST", body: JSON.stringify({ focus }) }),
  // Scheduled research: cadence + timezone are stored as authored (local
  // wall-clock cron + IANA key), so list rows render without any UTC math.
  listScheduledRuns: async (signal?: AbortSignal) =>
    requireList<ScheduledRun>(await request<unknown>("/scheduled-runs", { signal }), "runs", "/scheduled-runs"),
  createScheduledRun: (body: CreateScheduledRunRequest) =>
    request<ScheduledRun>("/scheduled-runs", { method: "POST", body: JSON.stringify(body) }),
  updateScheduledRun: (id: string, body: UpdateScheduledRunRequest, revision: string) =>
    request<ScheduledRun>(`/scheduled-runs/${encodeURIComponent(id)}?revision=${encodeURIComponent(revision)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteScheduledRun: (id: string, revision: string) =>
    request<void>(`/scheduled-runs/${encodeURIComponent(id)}?revision=${encodeURIComponent(revision)}`, { method: "DELETE" }),
  pauseScheduledRun: (id: string) =>
    request<ScheduledRun>(`/scheduled-runs/${encodeURIComponent(id)}/pause`, { method: "POST" }),
  resumeScheduledRun: (id: string) =>
    request<ScheduledRun>(`/scheduled-runs/${encodeURIComponent(id)}/resume`, { method: "POST" }),
  cancelScheduledRun: (id: string) =>
    request<ScheduledRun>(`/scheduled-runs/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
  // Fires a job immediately without changing its paused/enabled state.
  // 409s if the job is paused or already running.
  triggerScheduledRun: (id: string) =>
    request<ScheduledRun>(`/scheduled-runs/${encodeURIComponent(id)}/trigger`, { method: "POST" }),
  // Read-only: description + best-effort live preview, safe to refetch on every expand.
  getScheduledRunPreview: (id: string) =>
    request<ScheduledJobPreview>(`/scheduled-runs/${encodeURIComponent(id)}/preview`),
  // Live-log-tail for one job's in-flight run — see LiveLogTail.tsx. Ticket-
  // authed like the other SSE endpoints (EventSource can't send a header).
  scheduledRunStreamUrl: (id: string) =>
    withAuthTicket(`${BASE}/scheduled-runs/${encodeURIComponent(id)}/stream`),
  // A registry entry's `live_log_stream_url`: always a path on this API (the stock_simulator or
  // openalgo relay), ticket-authed, so no service's secret ever reaches the browser.
  liveLogStreamUrl: (path: string) => withAuthTicket(`${BASE}${path}`),
  // Live log of one stock_simulator stream (a coverage backfill run's `stream_key`, D195),
  // relayed by the agent so the simulator's token never reaches the browser.
  stockSimulatorLogStreamUrl: (key: string) =>
    withAuthTicket(`${BASE}/trade/stock-simulator/log-stream/${encodeURIComponent(key)}`),
  // Cross-service scheduler entries beyond this process's own jobs: today
  // stock_simulator's recorder categories and openalgo's five scheduler
  // instances, both pause/resume/trigger-now capable. A down/unconfigured
  // source degrades to an empty list plus a `sources.<name>` status, never a
  // failed request — see scheduler_registry_routes.py's module docstring.
  listSchedulerRegistry: (signal?: AbortSignal) =>
    request<SchedulerRegistryResponse>("/scheduler-registry", { signal }),
  // openalgo entries: `source` is that entry's `section` (openalgo DTOs use
  // the scheduler name — "flow"/"historify"/"strategy"/"chartink"/
  // "python_strategy" — as both), and `jobId` is entry.id with the
  // "C:<source>:" prefix stripped.
  pauseSchedulerRegistryEntry: (source: string, jobId: string) =>
    request<{ status: string }>(
      `/scheduler-registry/openalgo/${encodeURIComponent(source)}/${encodeURIComponent(jobId)}/pause`,
      { method: "POST" },
    ),
  resumeSchedulerRegistryEntry: (source: string, jobId: string) =>
    request<{ status: string }>(
      `/scheduler-registry/openalgo/${encodeURIComponent(source)}/${encodeURIComponent(jobId)}/resume`,
      { method: "POST" },
    ),
  triggerSchedulerRegistryEntry: (source: string, jobId: string) =>
    request<{ status: string }>(
      `/scheduler-registry/openalgo/${encodeURIComponent(source)}/${encodeURIComponent(jobId)}/trigger`,
      { method: "POST" },
    ),
  // stock_simulator entries: `jobId` is entry.id used as-is (the full
  // "B:recorder:<name>:<category>" id) — no splitting, unlike openalgo above.
  pauseStockSimSchedulerEntry: (jobId: string) =>
    request<{ status: string }>(
      `/scheduler-registry/stock-simulator/${encodeURIComponent(jobId)}/pause`,
      { method: "POST" },
    ),
  resumeStockSimSchedulerEntry: (jobId: string) =>
    request<{ status: string }>(
      `/scheduler-registry/stock-simulator/${encodeURIComponent(jobId)}/resume`,
      { method: "POST" },
    ),
  triggerStockSimSchedulerEntry: (jobId: string) =>
    request<{ status: string }>(
      `/scheduler-registry/stock-simulator/${encodeURIComponent(jobId)}/trigger-now`,
      { method: "POST" },
    ),
  // Global scheduler dispatch loop always boots paused; a session's Resume
  // click is the only thing that starts it, and it never persists across
  // a restart (matches the autonomous-agent pause-on-boot model).
  getSchedulerStatus: (signal?: AbortSignal) =>
    request<{ enabled: boolean; running: boolean }>("/scheduled-runs/scheduler/status", { signal }),
  resumeScheduler: () =>
    request<{ status: string; running: boolean }>("/scheduled-runs/scheduler/resume", { method: "POST" }),
  pauseScheduler: () =>
    request<{ status: string; running: boolean }>("/scheduled-runs/scheduler/pause", { method: "POST" }),
  commitScheduledResearchProposal: (proposalId: string) =>
    request<ScheduledResearchProposal>(
      `/scheduled-runs/proposals/${encodeURIComponent(proposalId)}/commit`,
      { method: "POST" },
    ),
  discardScheduledResearchProposal: (proposalId: string) =>
    request<ScheduledResearchProposal>(
      `/scheduled-runs/proposals/${encodeURIComponent(proposalId)}/discard`,
      { method: "POST" },
    ),
  /** Start a turn, or queue the message behind the running one (HTTP 202, `status: "queued"`). */
  sendMessage,
  backgroundTasks: (sid: string) => request<{ tasks: BackgroundTask[] }>(`/sessions/${encodeURIComponent(sid)}/background`),
  stopBackground: (sid: string, id: string) => request(`/sessions/${encodeURIComponent(sid)}/background/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
  cancelSession: (sid: string) => request<CancelSessionResult>(`/sessions/${encodeURIComponent(sid)}/cancel`, { method: "POST" }),
  /** One page of the session's conversation thread, as display items ordered by seq. */
  getSessionThread: (sid: string, options: { after?: number; limit?: number } = {}) => {
    let path = `/sessions/${encodeURIComponent(sid)}/thread`;
    if (options.after) path = appendQueryParam(path, "after", String(options.after));
    if (options.limit) path = appendQueryParam(path, "limit", String(options.limit));
    return request<ThreadPage>(path);
  },
  listPendingInputs: (sid: string) => request<{ session_id: string; items: PendingInputView[] }>(`/sessions/${encodeURIComponent(sid)}/pending-inputs`),
  discardPendingInput: (sid: string, inputId: string) =>
    request<{ status: string; session_id: string; input: PendingInputView }>(
      `/sessions/${encodeURIComponent(sid)}/pending-inputs/${encodeURIComponent(inputId)}`,
      { method: "DELETE" },
    ),
  getSessionProvenance: (sid: string) =>
    request<ProvenanceListResponse>(`/sessions/${encodeURIComponent(sid)}/provenance`),
  createGoal: (sid: string, body: CreateGoalRequest) =>
    request<GoalSnapshot>(`/sessions/${encodeURIComponent(sid)}/goal`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  /** null = the session has no current goal (200); 404 means an unknown session. */
  getGoal: (sid: string) => request<GoalSnapshot | null>(`/sessions/${encodeURIComponent(sid)}/goal`, { nullable: true }),
  updateGoal: (sid: string, body: UpdateGoalRequest) =>
    request<UpdateGoalResponse>(`/sessions/${encodeURIComponent(sid)}/goal`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  updateGoalStatus: (sid: string, body: UpdateGoalStatusRequest) =>
    request<UpdateGoalStatusResponse>(`/sessions/${encodeURIComponent(sid)}/goal/status`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  // Returns the bare stream URL (no auth in the query string). The SSE ticket
  // is minted per connect/reconnect inside useSSE (tickets are single-use, so
  // baking one into a cached URL would break reconnection).
  sseUrl: (sid: string, options?: { replay?: "active"; cursor?: number }) => {
    let url = `${BASE}/sessions/${encodeURIComponent(sid)}/events`;
    if (options?.replay) url = appendQueryParam(url, "replay", options.replay);
    // A thread seq: every recorded item after it is re-read from disk first.
    if (options?.cursor !== undefined) url = appendQueryParam(url, "cursor", String(options.cursor));
    return url;
  },
  // Command Center dashboard's real-time push stream — see CommandCenter.tsx.
  // Same "no auth in the query string, useSSE mints a ticket per connect" convention as
  // sseUrl above.
  commandCenterStreamUrl: (agentId: string, ticker = "NIFTY") => {
    let url = `${BASE}/trade/command-center/stream`;
    url = appendQueryParam(url, "ticker", ticker);
    if (agentId) url = appendQueryParam(url, "agent_id", agentId);
    return url;
  },

  // Desk API
  desk: {
    catalog: () => withLists("/api/desk/catalog", request<DeskCatalog>("/api/desk/catalog"),
      ["templates", (b) => b.templates], ["definitions", (b) => b.definitions]),
    compose: (prompt: string) =>
      request<{ definition: DeskDefinition }>("/api/desk/compose", { method: "POST", body: JSON.stringify({ prompt }) }),
    roles: () => request<DeskRoleLibrary>("/api/desk/roles"),
    definition: (id: string, signal?: AbortSignal) =>
      request<DeskDefinition>(`/api/desk/definitions/${encodeURIComponent(id)}`, { signal }),
    create: (id: string) =>
      request<DeskDefinition>(`/api/desk/definitions?${new URLSearchParams({ definition_id: id })}`, { method: "POST" }),
    copy: (source: string, id: string) =>
      request<DeskDefinition>(`/api/desk/definitions/copy?${new URLSearchParams({ source_id: source, definition_id: id })}`, {
        method: "POST",
      }),
    save: (document: DeskDefinition) =>
      request<DeskDefinition>(`/api/desk/definitions/${encodeURIComponent(document.definition_id)}`, {
        method: "PUT", body: JSON.stringify(document),
      }),
    remove: (id: string, revision: number) =>
      request<void>(`/api/desk/definitions/${encodeURIComponent(id)}?revision=${revision}`, { method: "DELETE" }),
    validate: (document: DeskDefinition, signal: AbortSignal) =>
      request<{ valid: boolean }>("/api/desk/validate", { method: "POST", body: JSON.stringify(document), signal }),
    plan: (id: string, asOf?: string) => {
      const params = new URLSearchParams({ definition_id: id });
      if (asOf) params.set("as_of", asOf);
      return request<DeskPlan>(`/api/desk/plan?${params}`);
    },
    launch: (body: { definition_id: string; revision: number; as_of?: string; language?: string; user_vars: Record<string, string> }) =>
      request<{ id: string; status: string }>("/api/desk/runs", {
        method: "POST", body: JSON.stringify(body),
      }),
    runs: (sessionId?: string) => withLists("/api/desk/runs", request<DeskRunSummary[]>(
      `/api/desk/runs${sessionId ? `?${new URLSearchParams({ session_id: sessionId })}` : ""}`,
    ), ["runs", (b) => b]),
    evidence: (id: string, nodeId?: string, snapshotId?: string) => {
      const params = new URLSearchParams();
      if (nodeId) params.set("node_id", nodeId);
      if (snapshotId) params.set("snapshot_id", snapshotId);
      return request<DeskEvidence>(`/api/desk/runs/${encodeURIComponent(id)}/evidence?${params}`);
    },
    debates: (id: string) => request<DeskDebate[]>(`/api/desk/runs/${encodeURIComponent(id)}/debates`),
    published: async (id: string, version: string) => (await publishedDeskReport(id, version)).text(),
    download: async (id: string, version?: string) => {
      const blob = version !== undefined
        ? await publishedDeskReport(id, version)
        : await performRequest(`/api/desk/runs/${encodeURIComponent(id)}/report`, { headers: authHeaders() },
          (response) => response.blob());
      downloadBlob(blob, "report.md", 1000);
    },
  },

  // Desk and historical Swarm run details, events and cancellation.
  getDeskRun: (id: string) => request<Record<string, unknown>>(`/api/desk/runs/${encodeURIComponent(id)}`),
  deskSseUrl: (id: string, lastIndex = 0) => {
    const url = `${BASE}/api/desk/runs/${encodeURIComponent(id)}/events`;
    return withAuthTicket(lastIndex ? appendQueryParam(url, "last_index", String(lastIndex)) : url);
  },
  cancelDeskRun: (id: string) =>
    request<{ status: string }>(`/api/desk/runs/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
  retryDeskRun: (id: string, resume = false) =>
    request<{ id: string; status: string; preset_name: string }>(`/api/desk/runs/${encodeURIComponent(id)}/retry${resume ? "?resume=true" : ""}`, { method: "POST" }),
  getLLMReadiness: (selection: Pick<SessionModelSelection, "provider" | "model"> | null, signal: AbortSignal) => {
    const query = selection ? "?" + new URLSearchParams({ provider: selection.provider ?? "", model: selection.model ?? "" }) : "";
    return request<LLMReadiness>(`/api/system/llm-readiness${query}`, { signal }, METADATA_TIMEOUT_MS);
  },
  getLLMSettings: () => request<LLMSettings>("/settings/llm"),
  updateLLMSettings: (settings: UpdateLLMSettingsRequest) =>
    request<LLMSettings>("/settings/llm", {
      method: "PUT",
      body: JSON.stringify(settings),
    }),
  listLLMModels: (settings: ListLLMModelsRequest) =>
    request<LLMModelsResponse>("/settings/llm/models", {
      method: "POST",
      body: JSON.stringify(settings),
    }),
  listCustomProviders: () =>
    request<{ status: string; providers: CustomProviderProfile[] }>("/settings/custom-providers"),
  testCustomProvider: (settings: { base_url: string; model: string; api_key: string }) =>
    request<CustomProviderTestResponse>("/settings/custom-providers/test", {
      method: "POST",
      body: JSON.stringify(settings),
    }),
  saveCustomProvider: (settings: CustomProviderSaveRequest) =>
    request<{ status: string; provider: CustomProviderProfile }>("/settings/custom-providers", {
      method: "POST",
      body: JSON.stringify(settings),
    }),
  activateCustomProvider: (profileId: string) =>
    request<{ status: string; active_id: string; model: string; base_url: string }>(
      `/settings/custom-providers/${encodeURIComponent(profileId)}/activate`, {
        method: "POST",
        body: JSON.stringify({ confirm: true }),
      },
    ),
  getDataSourceSettings: () => request<DataSourceSettings>("/settings/data-sources"),
  updateDataSourceSettings: (settings: UpdateDataSourceSettingsRequest) =>
    request<DataSourceSettings>("/settings/data-sources", {
      method: "PUT",
      body: JSON.stringify(settings),
    }),
  getChannelStatus: () => request<ChannelRuntimeStatus>("/channels/status"),
  startChannels: () => request<ChannelRuntimeActionResponse>("/channels/start", { method: "POST" }),
  stopChannels: () => request<ChannelRuntimeActionResponse>("/channels/stop", { method: "POST" }),
  // Web-based IM channel configuration; non-2xx (400/422) throws ApiError.
  getChannelsConfig: () => request<ChannelsConfigResponse>("/channels/config"),
  putChannelConfig: (name: string, body: ChannelPutBody) =>
    request<ChannelPutResult>(`/channels/config/${encodeURIComponent(name)}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  testChannel: (name: string, body?: ChannelTestBody) =>
    request<ChannelTestResult>(`/channels/${encodeURIComponent(name)}/test`, {
      method: "POST",
      body: JSON.stringify(body ?? {}),
    }),
  // Alpha Zoo API
  createAlphaStrategy: (spec: Record<string, unknown>) =>
    request<{ run_id: string; report_sha256: string }>("/alpha/strategy", {
      method: "POST", body: JSON.stringify(spec),
    }, 600000),
  getAlphaReadiness: () => request<AlphaReadiness>("/alpha/readiness", {}, METADATA_TIMEOUT_MS),
  getAlphaBenchJob: (jobId: string) => request<AlphaJobSnapshot<AlphaBenchResult>>(`/alpha/bench/${encodeURIComponent(jobId)}`, {}, METADATA_TIMEOUT_MS),
  getAlphaCompareJob: (jobId: string) => request<AlphaJobSnapshot<AlphaCompareResult>>(`/alpha/compare/${encodeURIComponent(jobId)}`, {}, METADATA_TIMEOUT_MS),
  listAlphas: (params: AlphaListParams = {}) => {
    const q = new URLSearchParams();
    if (params.zoo) q.set("zoo", params.zoo);
    if (params.theme) q.set("theme", params.theme);
    if (params.universe) q.set("universe", params.universe);
    if (params.limit !== undefined) q.set("limit", String(params.limit));
    const qs = q.toString();
    return withLists("/alpha/list", request<AlphaListResponse>(`/alpha/list${qs ? `?${qs}` : ""}`), ["alphas", (b) => b.alphas]);
  },
  getAlpha: (alphaId: string) =>
    request<AlphaDetailResponse>(`/alpha/${encodeURIComponent(alphaId)}`),
  createAlphaBench: (body: AlphaBenchRequest) =>
    request<{ status: string; job_id: string }>("/alpha/bench", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  alphaBenchStreamUrl: (jobId: string) =>
    withAuthTicket(`${BASE}/alpha/bench/${encodeURIComponent(jobId)}/stream`),
  createAlphaCompare: (body: AlphaCompareRequest) =>
    request<{ status: string; job_id: string }>("/alpha/compare", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  alphaCompareStreamUrl: (jobId: string) =>
    withAuthTicket(`${BASE}/alpha/compare/${encodeURIComponent(jobId)}/stream`),

  // Options Lab
  optionsTimeSurface: (body: OptionsPayoffRequest, signal: AbortSignal) =>
    request<TimeSurface>("/options/time-surface", {
      method: "POST", body: JSON.stringify(body), signal,
    }),
  analyzeOptionsPayoff: async (body: OptionsPayoffRequest, signal?: AbortSignal) => {
    const res = await request<OptionsPayoffResponse>("/options/payoff", {
      method: "POST",
      body: JSON.stringify(body),
      signal,
    });
    // The page reads these lists unguarded: a reply without them must be an error, not a crashed page.
    requireList(res?.limitations, "limitations", "/options/payoff");
    requireList(res.expiry_curve?.spot, "expiry curve", "/options/payoff");
    return res;
  },
  computeVolatilitySurface: (body: VolatilitySurfaceRequest, signal?: AbortSignal) =>
    request<VolatilitySurfaceResponse>("/options/volatility-surface", {
      method: "POST",
      body: JSON.stringify(body),
      signal,
    }),
  diagnoseVolatilitySurface: (body: SurfaceDiagnosticsRequest, signal?: AbortSignal) =>
    request<SurfaceDiagnosticsResponse>("/options/volatility-surface/diagnostics", {
      method: "POST",
      body: JSON.stringify(body),
      signal,
    }),
  getOptionsChain: (
    ticker: string,
    expiration?: number,
    nearSpotCount?: number,
    opts?: { market?: string; source?: IndiaOptionsSource },
  ) => {
    const q = new URLSearchParams();
    q.set("ticker", ticker);
    if (expiration !== undefined) q.set("expiration", String(expiration));
    if (nearSpotCount !== undefined) q.set("near_spot_count", String(nearSpotCount));
    if (opts?.market) q.set("market", opts.market);
    if (opts?.source) q.set("source", opts.source);
    return request<OptionsChainResponse>(`/options/chain?${q.toString()}`);
  },
  getIndiaUnderlyings: (source: IndiaOptionsSource) =>
    request<IndiaUnderlyingsResponse>(
      `/options/india/underlyings?source=${encodeURIComponent(source)}`,
    ),
  getIndiaOptionsResearch: (ticker: string, expiryDate?: string) => {
    const q = new URLSearchParams();
    q.set("ticker", ticker);
    if (expiryDate) q.set("expiry_date", expiryDate);
    // The backend pipeline runs several sequential external-data stages and
    // a real successful run measures ~156s end to end (server-side ceiling
    // is 180s) — the default client timeout would abort every request,
    // successful or not, well before the server could ever answer.
    return request<IndiaOptionsResearchResponse>(`/options/research?${q.toString()}`, {
      timeoutMs: 190_000,
    });
  },
  getIndiaOptionsSelector: (
    ticker: string,
    targetProfit: number,
    opts?: { expiryDate?: string; horizonDays?: number; rankBy?: SelectorRankBy; nPaths?: number },
  ) => {
    const q = new URLSearchParams();
    q.set("ticker", ticker);
    q.set("target_profit", String(targetProfit));
    if (opts?.expiryDate) q.set("expiry_date", opts.expiryDate);
    if (opts?.horizonDays !== undefined) q.set("horizon_days", String(opts.horizonDays));
    if (opts?.rankBy) q.set("rank_by", opts.rankBy);
    if (opts?.nPaths !== undefined) q.set("n_paths", String(opts.nPaths));
    // Fetches the live chain, generates candidates, then Monte Carlo-scores
    // each one's POP-by-T — fewer sequential external-data stages than
    // /options/research above, but still well past the default.
    return request<SelectorResponse>(`/options/india/selector?${q.toString()}`, {
      timeoutMs: 60_000,
    });
  },
  // 2026-08-27-options-chain-pop-overlay-ui-missing: full chain scored by
  // Monte Carlo PoP-by-horizon (module 4), distinct from the selector above
  // (module 5's filtered/ranked candidates) — this returns every strike.
  getIndiaOptionsPopOverlay: (
    ticker: string,
    opts?: {
      expiryDate?: string;
      horizonDays?: number;
      source?: IndiaOptionsSource;
      nPaths?: number;
      applyLiquidityDiscount?: boolean;
      useIvTermStructure?: boolean;
      ivDecayHalfLifeDays?: number;
      ivDecayFloorFraction?: number;
    },
  ) => {
    const q = new URLSearchParams();
    q.set("ticker", ticker);
    if (opts?.expiryDate) q.set("expiry_date", opts.expiryDate);
    if (opts?.horizonDays !== undefined) q.set("horizon_days", String(opts.horizonDays));
    if (opts?.source) q.set("source", opts.source);
    if (opts?.nPaths !== undefined) q.set("n_paths", String(opts.nPaths));
    if (opts?.applyLiquidityDiscount) q.set("apply_liquidity_discount", "true");
    if (opts?.useIvTermStructure) q.set("use_iv_term_structure", "true");
    if (opts?.ivDecayHalfLifeDays !== undefined) {
      q.set("iv_decay_half_life_days", String(opts.ivDecayHalfLifeDays));
    }
    if (opts?.ivDecayFloorFraction !== undefined) {
      q.set("iv_decay_floor_fraction", String(opts.ivDecayFloorFraction));
    }
    // Monte Carlo over the whole chain — same cost order as the selector above.
    return request<PopOverlayResponse>(`/options/india/pop-overlay?${q.toString()}`, {
      timeoutMs: 60_000,
    });
  },
  // 2026-08-25-selector-driven-manual-orders-invisible-to-outcome-ledger: builds a widget
  // directly from the *exact* candidate the user reviewed (not a ticker+name lookup against
  // a different pipeline), so approving it and calling executeTradeBasket makes the order
  // visible to outcome_ledger the same way the chat/Advisory-board widget flows are.
  prepareSelectorWidget: (
    ticker: string,
    candidate: SelectorCandidate,
    snapshot: { as_of?: string; spot?: number; expiry_date?: string },
  ) =>
    request<SelectorPrepareWidgetResponse>("/options/india/selector/prepare-widget", {
      method: "POST",
      body: JSON.stringify({ ticker, candidate, ...snapshot }),
    }),

  // Execution advisor (module 7) — advisory-only, never mutates an order.
  // Polled every 15s by the UI, so this must never serve a browser-cached
  // response — a stale positions snapshot would defeat the whole point of a
  // live monitor.
  getExecutionAdvisorAdvisories: () =>
    request<ExecutionAdvisorResponse>("/execution-advisor/positions", { cache: "no-store" }),

  // Knowledge engine (module 8) — read-only wiki/strategy-catalog/news-derived
  // concept browser. Same query functions the agent's own knowledge_engine_tool
  // uses, so results match what the agent sees.
  queryKnowledgeWiki: (params: { text?: string; tags?: string[]; wikiType?: string; limit?: number }) => {
    const q = new URLSearchParams();
    if (params.text) q.set("text", params.text);
    if (params.tags?.length) q.set("tags", params.tags.join(","));
    if (params.wikiType) q.set("wiki_type", params.wikiType);
    if (params.limit) q.set("limit", String(params.limit));
    return request<WikiListResponse>(`/knowledge/wiki?${q.toString()}`);
  },
  getKnowledgeWikiPage: (slug: string) =>
    request<WikiPage>(`/knowledge/wiki/${encodeURIComponent(slug)}`),
  queryKnowledgeStrategies: (params: {
    marketView?: string;
    riskProfile?: string;
    horizon?: string;
    tags?: string[];
    limit?: number;
  }) => {
    const q = new URLSearchParams();
    if (params.marketView) q.set("market_view", params.marketView);
    if (params.riskProfile) q.set("risk_profile", params.riskProfile);
    if (params.horizon) q.set("horizon", params.horizon);
    if (params.tags?.length) q.set("tags", params.tags.join(","));
    if (params.limit) q.set("limit", String(params.limit));
    return request<StrategyListResponse>(`/knowledge/strategies?${q.toString()}`);
  },
  queryKnowledgeNewsDerivedStrategies: (params: { text?: string; tags?: string[]; limit?: number }) => {
    const q = new URLSearchParams();
    if (params.text) q.set("text", params.text);
    if (params.tags?.length) q.set("tags", params.tags.join(","));
    if (params.limit) q.set("limit", String(params.limit));
    return request<NewsDerivedConceptsResponse>(`/knowledge/news-derived-strategies?${q.toString()}`);
  },
  getKnowledgeTrackRecord: (params: { window?: number; ticker?: string; strategy?: string } = {}) => {
    const q = new URLSearchParams();
    if (params.window) q.set("window", String(params.window));
    if (params.ticker) q.set("ticker", params.ticker);
    if (params.strategy) q.set("strategy", params.strategy);
    return request<TrackRecordResponse>(`/knowledge/track-record?${q.toString()}`, { cache: "no-store" });
  },
  getKnowledgeFactor: (factorKey: string, market = "IN") =>
    request<FactorDetailResponse>(
      `/knowledge/factors/${encodeURIComponent(factorKey)}?${new URLSearchParams({ market }).toString()}`,
      { cache: "no-store" },
    ),
  getFinancialKnowledgeStatus: () =>
    request<FinancialKnowledgeStatusResponse>("/knowledge/financial-knowledge/status", {
      cache: "no-store",
    }),
  // Connector runtime channel — privileged surface actions (NOT agent tools).
  // commit is the ONLY action that writes a mandate; halt trips the kill switch.
  getLiveAccounts: (broker: string) =>
    request<{ status: string; broker: string; account_selection_required: boolean; accounts: BrokerAccountChoice[] }>(
      `/live/accounts?broker=${encodeURIComponent(broker)}`,
    ),
  commitMandate: (body: CommitMandateRequest) =>
    request<CommitMandateResponse>("/mandate/commit", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  listAutonomousAgents: async () => {
    const res = await request<AutonomousAgentsListResponse>("/autonomous-agents");
    requireList(res?.agents, "agents", "/autonomous-agents");
    return res;
  },
  getAutonomousAgent: (agentId: string) =>
    request<AutonomousAgentInstance>(`/autonomous-agents/${encodeURIComponent(agentId)}`),
  commitAutonomousAgent: (body: CommitAutonomousAgentRequest) =>
    request<CommitAutonomousAgentResponse>("/autonomous-agents/commit", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  createDraftAutonomousAgent: () =>
    request<DraftAutonomousAgentResponse>("/autonomous-agents/drafts", {
      method: "POST",
    }),
  getLatestAutonomousProposal: (orchestratorSessionId: string) =>
    request<{ status: string; proposal: AutonomousAgentProposal | null }>(
      `/autonomous-agents/proposals/latest?orchestrator_session_id=${encodeURIComponent(orchestratorSessionId)}`,
    ),
  recoverAutonomousConversation: (agentId: string) =>
    request<{ created: boolean; agent: AutonomousAgentInstance }>(
      `/autonomous-agents/${encodeURIComponent(agentId)}/recover-conversation`,
      { method: "POST" },
    ),
  pauseAutonomousAgent: (agentId: string) =>
    request<{ status: string; agent: AutonomousAgentInstance; notice?: string }>(
      `/autonomous-agents/${encodeURIComponent(agentId)}/pause`,
      { method: "POST" },
    ),
  /** Retire for good: no resume. Positions are not closed; the reply says whether their stops stay watched. */
  stopAutonomousAgent: (agentId: string) =>
    request<{ status: string; agent: AutonomousAgentInstance; notice?: string }>(
      `/autonomous-agents/${encodeURIComponent(agentId)}/stop`,
      { method: "POST" },
    ),
  // seenHalt: the halt the operator was shown. The server lifts no other one.
  resumeAutonomousAgent: (agentId: string, seenHalt?: string) =>
    request<{ status: string; agent: AutonomousAgentInstance; halt_cleared?: string | null; warning?: string }>(
      `/autonomous-agents/${encodeURIComponent(agentId)}/resume` +
        (seenHalt ? `?seen_halt=${encodeURIComponent(seenHalt)}` : ""),
      { method: "POST" },
    ),
  deleteAutonomousAgent: (agentId: string, opts?: { flattenPositions?: boolean }) => {
    const q = opts?.flattenPositions ? "?flatten_positions=true" : "";
    return request<{ status: string; deleted: string }>(
      `/autonomous-agents/${encodeURIComponent(agentId)}${q}`,
      { method: "DELETE" },
    );
  },
  approveAutonomousPlan: (agentId: string, widgetId?: string) =>
    request<{ status: string; agent: AutonomousAgentInstance; watch_activation_warnings?: string[] }>(
      `/autonomous-agents/${encodeURIComponent(agentId)}/approve-plan`,
      {
        method: "POST",
        body: JSON.stringify(widgetId ? { widget_id: widgetId } : {}),
      },
    ),
  rejectAutonomousPlan: (agentId: string, note?: string) =>
    request<{ status: string; agent: AutonomousAgentInstance }>(
      `/autonomous-agents/${encodeURIComponent(agentId)}/reject-plan`,
      { method: "POST", body: JSON.stringify({ note: note || "" }) },
    ),
  getSimulationState: (agentId: string) =>
    request<SimulationPromptState>(
      `/autonomous-agents/${encodeURIComponent(agentId)}/simulation`,
    ),
  answerNextSimulation: (
    agentId: string,
    body: { configuration: NextSimulationChoice; consent_ack?: boolean; session_id?: string },
  ) =>
    request<NextSimulationResponse>(
      `/autonomous-agents/${encodeURIComponent(agentId)}/next-simulation`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  // Pause and flatten only, nothing deleted: one agent, or all of them.
  closeAgentPositions: (agentId?: string) =>
    agentId
      ? request<CloseAgentPositionsResponse>(`/autonomous-agents/${encodeURIComponent(agentId)}/close-positions`, {
          method: "POST",
        })
      : request<CloseAgentPositionsResponse>("/autonomous-agents/close-positions", { method: "POST" }),
  clearAllAutonomousAgents: () =>
    request<ClearAllAutonomousAgentsResponse>("/autonomous-agents/clear-all", {
      method: "POST",
    }),

  listAgentMemory: (params: {
    agentId?: string;
    memoryType?: string;
    unscopedOnly?: boolean;
  }) => {
    const q = new URLSearchParams();
    if (params.agentId) q.set("agent_id", params.agentId);
    if (params.memoryType) q.set("memory_type", params.memoryType);
    if (params.unscopedOnly) q.set("unscoped_only", "true");
    const qs = q.toString();
    return request<MemoryEntryListResponse>(`/memory/entries${qs ? `?${qs}` : ""}`);
  },
  getMemoryEntry: (entryId: string) =>
    request<MemoryEntryDetail>(`/memory/entries/${encodeURIComponent(entryId)}`),
  updateMemoryEntry: (entryId: string, body: { body?: string; description?: string }) =>
    request<MemoryEntryDetail>(`/memory/entries/${encodeURIComponent(entryId)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  archiveMemoryEntry: (entryId: string) =>
    request<{ status: string; id: string; action: string }>(
      `/memory/entries/${encodeURIComponent(entryId)}`,
      { method: "DELETE" },
    ),
  getMemoryEntryHistory: (entryId: string) =>
    request<MemoryHistoryResponse>(`/memory/entries/${encodeURIComponent(entryId)}/history`),
  getMemoryEntryDiff: (entryId: string, fromSha: string, toSha: string) =>
    request<MemoryDiffResponse>(
      `/memory/entries/${encodeURIComponent(entryId)}/diff?from=${encodeURIComponent(fromSha)}&to=${encodeURIComponent(toSha)}`,
    ),
  invalidateMemoryCache: () =>
    request<{ status: string; reindexed: number }>("/memory/cache/invalidate", {
      method: "POST",
    }),

  getWatchesLive: (params: { sessionId?: string; agentId?: string }) => {
    const q = new URLSearchParams();
    if (params.agentId) {
      q.set("agent_id", params.agentId);
    } else if (params.sessionId) {
      q.set("session_id", params.sessionId);
    }
    const qs = q.toString();
    return request<WatchesLiveResponse>(`/watches/live${qs ? `?${qs}` : ""}`);
  },
  deleteWatch: (watchId: string) =>
    request<{ status: string; watch_id: string }>(`/watches/${encodeURIComponent(watchId)}`, {
      method: "DELETE",
    }),

  haltLive: (session_id?: string, broker?: string, reason?: string) =>
    request<HaltLiveResponse>("/live/halt", {
      method: "POST",
      body: JSON.stringify({ session_id, broker, reason }),
    }),
  // seen_tripped_at: the trip the operator was shown. The server clears no newer one.
  resumeLive: (session_id?: string, broker?: string, seen_tripped_at?: string) =>
    request<HaltLiveResponse>("/live/resume", {
      method: "POST",
      body: JSON.stringify({ session_id, broker, seen_tripped_at }),
    }),
  getRestingEntries: (signal?: AbortSignal) =>
    request<{ orders: RestingEntry[] | null; order_book_url: string }>("/trade/resting-entries", { signal }),
  // Read the persistent runtime status across all authorized brokers (SPEC §7.5).
  // Polled by the RunnerStatus panel; a plain authenticated GET, never a chat message.
  publicListing: (profile_id: string, symbol: string) => request<{
    profile_id: string; query: string;
    instruments: { exchange: string; symbol: string; security_id?: string; exchange_segment?: string;
      instrument_token?: string; exchange_token?: string; native_symbol?: string; series?: string;
      isin?: string; name?: string; currency?: string;
      warning?: boolean; caution?: boolean; active?: boolean; exchange_symbol?: string }[];
  }>("/api/connections/public-listing", { method: "POST", body: JSON.stringify({ profile_id, symbol }) }),
  brokerEvidence: () => request<{ profiles: BrokerEvidenceRow[] }>("/api/connections/evidence"),
  getLiveStatus: async (signal?: AbortSignal) => {
    const res = await request<LiveStatus>("/live/status", { signal });
    requireList(res?.brokers, "brokers", "/live/status");
    return res;
  },
  getTradingConnectors: async (signal?: AbortSignal) => {
    const res = await request<TradingConnectorsResponse>("/trading/connectors", { signal });
    requireList(res?.profiles, "profiles", "/trading/connectors");
    return res;
  },
  selectTradingConnector: (profileId: string) =>
    request<SelectTradingConnectorResponse>("/trading/connectors/select", {
      method: "POST",
      body: JSON.stringify({ profile_id: profileId }),
    }),
  checkTradingConnector: (profileId: string, signal?: AbortSignal) =>
    request<TradingConnectorCheckResponse>(
      `/trading/connectors/${encodeURIComponent(profileId)}/check`,
      { signal },
    ),
  verifyConnector: (profileId: string) =>
    request<ConnectorVerifyResponse>(`/live/connectors/${encodeURIComponent(profileId)}/verify?force=true`, {
      method: "POST",
    }),
  authorizeLive: (broker: string) =>
    request<LiveAuthorizeResponse>("/live/authorize", {
      method: "POST",
      body: JSON.stringify({ broker }),
    }),
  // Start/stop the persistent runner (SPEC §7.5). Privileged surface actions, not agent tools.
  startLiveRunner: (broker: string) =>
    request<LiveRunnerResponse>("/live/runner/start", {
      method: "POST",
      body: JSON.stringify({ broker }),
    }),
  saveRunnerSettings: (broker: string, settings: LiveDecisionSettings) =>
    request<LiveDecisionBudget>(`/live/runner/settings?broker=${encodeURIComponent(broker)}`, {
      method: "PUT",
      body: JSON.stringify(settings),
    }),
  stopLiveRunner: (broker: string) =>
    request<LiveRunnerResponse>("/live/runner/stop", {
      method: "POST",
      body: JSON.stringify({ broker }),
    }),

  // execute-basket chains multiple OpenAlgo calls upstream (backend timeout=45s
  // per call); give it headroom above the default so the UI doesn't report
  // a timeout while the order is still landing.
  executeTradeBasket: (body: ExecuteTradeBasketRequest) =>
    request<ExecuteTradeBasketResponse>("/trade/execute-basket", {
      method: "POST",
      body: JSON.stringify(body),
      timeoutMs: 60_000,
    }),
  getTradeMargin: (orders: Array<Record<string, unknown>>) =>
    request<{ margin_inr: number; estimate?: boolean }>("/trade/margin", {
      method: "POST",
      body: JSON.stringify({ orders }),
      timeoutMs: 45_000,
    }),
  fetchTradeCharges: (body: TradeChargesRequest) =>
    request<TradeChargesResponse>("/trade/charges", {
      method: "POST",
      body: JSON.stringify(body),
      timeoutMs: 45_000,
    }),
  getTradeWidget: (widgetId: string) =>
    request<TradePlanWidget>(`/trade/widget/${encodeURIComponent(widgetId)}`),
  getTradeExecutionMode: async () => {
    const res = await request<TradeExecutionMode>("/trade/execution-mode");
    // an absent flag would read as "not analyze mode", i.e. LIVE: a partial answer is unknown
    if (typeof res?.analyze_mode !== "boolean") {
      throw new ApiError("/trade/execution-mode returned no order mode (unexpected response)", 200);
    }
    return res;
  },
  getPlanContext: (ticker: string) =>
    request<PlanContextResponse>(`/trade/plan-context/${encodeURIComponent(ticker)}`),
  getHubPlan: (ticker: string, asset = "options", refresh = false) =>
    request<HubPlanResponse>(
      `/trade/hub-plan?ticker=${encodeURIComponent(ticker)}&asset=${encodeURIComponent(asset)}&refresh=${refresh}`,
    ),
  getAgentDebate: (ticker: string) =>
    request<AgentDebateResponse>(`/trade/agent-debate?ticker=${encodeURIComponent(ticker)}`),
  runAgentDebate: (body: RunAgentDebateRequest) =>
    request<AgentDebateResponse>("/trade/run-debate", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getIndexPrediction: (ticker = "NIFTY", horizonDays?: number, refresh = false) => {
    const params = new URLSearchParams({ ticker });
    if (horizonDays != null) params.set("horizon_days", String(horizonDays));
    if (refresh) params.set("refresh", "true");
    return request<IndexPredictionResponse>(`/trade/index-prediction?${params}`);
  },
  startIndexPredictionRun: (body: RunIndexPredictionRequest) =>
    request<IndexPredictionRunStartResponse>("/trade/index-prediction/run/start", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getActiveIndexPredictionRun: (ticker = "NIFTY") =>
    request<IndexPredictionRunActiveResponse>(
      `/trade/index-prediction/run/active?ticker=${encodeURIComponent(ticker)}`,
    ),
  getIndexPredictionRunJob: (jobId: string) =>
    request<IndexPredictionRunJobResponse>(
      `/trade/index-prediction/run/${encodeURIComponent(jobId)}`,
    ),
  cancelIndexPredictionRun: (jobId: string) =>
    request<{ status: string; message?: string }>(
      `/trade/index-prediction/run/${encodeURIComponent(jobId)}/cancel`,
      { method: "POST" },
    ),
  streamIndexPredictionJob: streamIndexPredictionJob,
  startRecording: (body: StartRecordingRequest) =>
    request<RecordingRunStartResponse>("/trade/recording/start", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getActiveRecording: () => request<RecordingActiveResponse>("/trade/recording/active"),
  getAutoRecord: () => request<AutoRecordStatusResponse>("/trade/recording/auto-record"),
  setAutoRecord: (body: AutoRecordRequest) =>
    request<AutoRecordStatusResponse>("/trade/recording/auto-record", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getRecordingJob: (jobId: string) =>
    request<RecordingJobResponse>(`/trade/recording/${encodeURIComponent(jobId)}`),
  stopRecording: (jobId: string) =>
    request<{ status: string; message?: string }>(
      `/trade/recording/${encodeURIComponent(jobId)}/stop`,
      { method: "POST" },
    ),
  getRecordingConstituents: () =>
    request<RecordingConstituentsResponse>("/trade/recording/constituents"),
  streamRecordingJob: streamRecordingJob,
  startReplay: (day: string, body: StartReplayRequest = {}) =>
    request<ReplayStatusResponse>(`/trade/recording/${encodeURIComponent(day)}/replay`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getReplayStatus: () => request<ReplayStatusResponse>("/trade/recording/replay/status"),
  pauseReplay: () =>
    request<ReplayStatusResponse>("/trade/recording/replay/pause", { method: "POST" }),
  resumeReplay: () =>
    request<ReplayStatusResponse>("/trade/recording/replay/resume", { method: "POST" }),
  /** Scrub the sim clock to an arbitrary point. `time` is "HH:MM[:SS]" on the
   * currently armed day, or a full ISO datetime. */
  seekReplay: (time: string) =>
    request<ReplayStatusResponse>("/trade/recording/replay/seek", {
      method: "POST",
      body: JSON.stringify({ time }),
    }),
  /** Change the replay rate live, without unloading/re-arming the clock. */
  setReplaySpeed: (speed: number) =>
    request<ReplayStatusResponse>("/trade/recording/replay/speed", {
      method: "POST",
      body: JSON.stringify({ speed }),
    }),
  stopReplay: () =>
    request<ReplayStatusResponse>("/trade/recording/replay/stop", { method: "POST" }),
  getReplayCalendar: () => withLists("/trade/recording/replay/calendar", request<ReplayCalendarResponse>("/trade/recording/replay/calendar"), ["days", (b) => b.days]),
  // /trade/hub/stock_history/* — Phase 8 client surface.
  _hubStockHistoryQS(params: Record<string, string | number | undefined>): string {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === "") continue;
      qs.set(k, String(v));
    }
    const s = qs.toString();
    return s ? `?${s}` : "";
  },
  getHubMarketDataTicks: (params: {
    symbol?: string;
    exchange?: string;
    since_minutes?: number;
    limit?: number;
    /** When true, the bridge routes through the simulator's ReplayService
     *  instead of Timescale / live broker. Pass when armed. */
    replay?: boolean;
  }) =>
    request<HubMarketDataTicksResponse>(
      `/trade/hub/market-data/ticks${api._hubStockHistoryQS({
        symbol: params.symbol ?? "NIFTY",
        exchange: params.exchange ?? "NSE_INDEX",
        since_minutes: params.since_minutes,
        limit: params.limit,
        replay: params.replay ? "1" : undefined,
      })}`,
    ),
  getHubMarketDataSpot: (params: { symbol?: string; exchange?: string; replay?: boolean }) =>
    request<HubMarketDataSpotResponse>(
      `/trade/hub/market-data/spot${api._hubStockHistoryQS({
        symbol: params.symbol ?? "NIFTY",
        exchange: params.exchange ?? "NSE_INDEX",
        replay: params.replay ? "1" : undefined,
      })}`,
    ),
  getHubMarketDataOptionChain: (params: {
    symbol?: string;
    exchange?: string;
    strike_count?: number;
    expiry_date?: string;
    replay?: boolean;
  }) =>
    request<HubMarketDataOptionChainResponse>(
      `/trade/hub/market-data/option-chain${api._hubStockHistoryQS({
        symbol: params.symbol ?? "NIFTY",
        exchange: params.exchange ?? "NSE_INDEX",
        strike_count: params.strike_count,
        expiry_date: params.expiry_date,
        replay: params.replay ? "1" : undefined,
      })}`,
    ),
  getHubNiftyPositioning: (params: { day?: string; sessions?: number } = {}) =>
    request<NiftyPositioningResponse>(
      `/trade/hub/market-data/nifty-positioning${api._hubStockHistoryQS({
        day: params.day,
        sessions: params.sessions,
      })}`,
      // Uncached sessions are fetched from NSE one by one (~3 s each, up to 60).
      { timeoutMs: 300_000 },
    ),
  getHubNiftyPositioningIntraday: (params: { day?: string } = {}) =>
    request<NiftyIntradayResponse>(
      `/trade/hub/market-data/nifty-positioning/intraday${api._hubStockHistoryQS({ day: params.day })}`,
      { timeoutMs: 60_000 },
    ),
  getHubMarketDataOptionExpiries: (params: { symbol?: string; exchange?: string; replay?: boolean }) =>
    request<HubMarketDataOptionExpiriesResponse>(
      `/trade/hub/market-data/option-expiries${api._hubStockHistoryQS({
        symbol: params.symbol ?? "NIFTY",
        exchange: params.exchange ?? "NSE_INDEX",
        replay: params.replay ? "1" : undefined,
      })}`,
    ),
  getHubIndexHistoryDays: (params: { symbol?: string; exchange?: string }) =>
    request<HubIndexHistoryDaysResponse>(
      `/trade/hub/index-history/days${api._hubStockHistoryQS({
        symbol: params.symbol ?? "NIFTY",
        exchange: params.exchange ?? "NSE_INDEX",
      })}`,
    ),
  getHubIndexHistoryBars: (params: { symbol?: string; exchange?: string; since_ist?: string; until_ist?: string }) =>
    request<HubIndexHistoryBarsResponse>(
      `/trade/hub/index-history/bars${api._hubStockHistoryQS({
        symbol: params.symbol ?? "NIFTY",
        exchange: params.exchange ?? "NSE_INDEX",
        since_ist: params.since_ist,
        until_ist: params.until_ist,
      })}`,
    ),
  getHubReplayDayOverview: (date: string) =>
    request<HubReplayDayOverviewResponse>(
      `/trade/hub/replay/day-overview${api._hubStockHistoryQS({ date })}`,
    ),
  // /trade/hub/stock-history/coverage — per-week bucket availability gate.
  // ~90 buckets x 5 days of on-disk/parquet existence checks routinely takes
  // 20-40s (observed directly) — the default 20s abort was cutting this off
  // before it could finish, surfacing as a false "timed out" error.
  getHubStockHistoryCoverage: async (params: {
    week: string;
    symbol?: string;
    include_optional?: boolean;
  }) => {
    const res = await request<HubStockHistoryCoverageResponse>(
      `/trade/hub/stock-history/coverage${api._hubStockHistoryQS({
        week: params.week,
        symbol: params.symbol ?? "NIFTY",
        include_optional: params.include_optional ? "1" : undefined,
      })}`,
      { timeoutMs: 120_000 },
    );
    if (res?.status === "ok") {
      requireList(res.days, "days", "/trade/hub/stock-history/coverage");
      requireList(res.bucket_labels, "bucket labels", "/trade/hub/stock-history/coverage");
    }
    return res;
  },
  // /trade/hub/stock-history/backfill-runs — background per-day backfill (D195): start returns
  // at once with a run whose `stream_url` is the live-log SSE; poll `get` for status/summary.
  startHubStockHistoryBackfillRun: (req: HubStockHistoryBackfillRunRequest) =>
    request<HubStockHistoryBackfillRunResponse>("/trade/hub/stock-history/backfill-runs", {
      method: "POST",
      body: JSON.stringify(req),
    }),
  getHubStockHistoryBackfillRun: (runId: string) =>
    request<HubStockHistoryBackfillRunResponse>(
      `/trade/hub/stock-history/backfill-runs/${encodeURIComponent(runId)}`,
    ),
  getActiveHubStockHistoryBackfillRun: () =>
    request<HubStockHistoryBackfillRunResponse>("/trade/hub/stock-history/backfill-runs/active"),
  cancelHubStockHistoryBackfillRun: (runId: string) =>
    request<HubStockHistoryBackfillRunResponse>(
      `/trade/hub/stock-history/backfill-runs/${encodeURIComponent(runId)}/cancel`,
      { method: "POST" },
    ),
  // /trade/markets/* — global-markets vertical (see the type block above).
  getMarketRegistry: () => request<MarketRegistryResponse>("/trade/markets/registry"),
  getMarketIndexHistory: (country: string, index: string, period = "1y") =>
    request<MarketIndexHistoryResponse>(
      `/trade/markets/${encodeURIComponent(country)}/index/${encodeURIComponent(index)}${api._hubStockHistoryQS({
        period,
      })}`,
    ),
  getMarketEconomyFactor: (country: string, series: string) =>
    request<MarketEconomyFactorResponse>(
      `/trade/markets/${encodeURIComponent(country)}/economy/${encodeURIComponent(series)}`,
    ),
  getMarketFactorCoverage: () =>
    request<MarketFactorCoverageResponse>("/trade/markets/factor_coverage"),
  getMarketBundle: async (country: string, period = "3mo") => {
    const path = `/trade/markets/${encodeURIComponent(country)}/bundle`;
    const res = await request<MarketBundleResponse>(`${path}${api._hubStockHistoryQS({ period })}`);
    requireList(res?.data?.headline, "headline entries", path);
    requireList(res.data.sectors, "sector entries", path);
    return res;
  },
  getMarketTopConstituents: (country: string, topN = 10) =>
    request<MarketTopConstituentsResponse>(
      `/trade/markets/${encodeURIComponent(country)}/top_constituents${api._hubStockHistoryQS({ top_n: topN })}`,
    ),
  // Per-country `market_ticks` day calendar + idempotent backfill — the non-India analog of
  // the India-tab Replay calendar.
  getMarketReplayCalendar: (country: string, opts?: { lookbackDays?: number; before?: string }) =>
    request<MarketReplayCalendarResponse>(
      `/trade/markets/${encodeURIComponent(country)}/replay/calendar${api._hubStockHistoryQS({
        lookback_days: opts?.lookbackDays,
        before: opts?.before,
      })}`,
    ),
  // Cross-market `global_macro_store` series — currencies (usd_inr/usd_cny/usd_jpy/usd_rub/
  // usd_sar/usd_brl) and global factors (gold, oil_brent_daily, oil_wti_daily, vix_daily, us_10y).
  getGlobalMacroHistory: (
    series: string,
    opts?: { start?: string; end?: string; field?: string },
  ) =>
    request<GlobalMacroHistoryResponse>(
      `/trade/markets/global_macro/${encodeURIComponent(series)}${api._hubStockHistoryQS({
        start: opts?.start,
        end: opts?.end,
        field: opts?.field,
      })}`,
    ),
  getGlobalMacroLiveSpot: (
    series: string,
    opts?: { max_age_seconds?: number; force_refresh?: boolean },
  ) =>
    request<MarketLiveSpotResponse>(
      `/trade/markets/global_macro/${encodeURIComponent(series)}/live_spot${api._hubStockHistoryQS({
        max_age_seconds: opts?.max_age_seconds,
        force_refresh: opts?.force_refresh ? "1" : undefined,
      })}`,
    ),
  // Registry-driven card metadata for `GlobalMarketsPanel.tsx`'s GLOBAL/CURRENCY tabs — see
  // `StockHistory.global_market_ui_cards()`'s docstring for the shape and how it's assembled.
  getGlobalMacroUiCards: async () => {
    const res = await request<GlobalMacroUiCardsResponse>("/trade/markets/global_macro/ui_cards");
    requireList(res?.data?.global, "global cards", "/trade/markets/global_macro/ui_cards");
    requireList(res.data.currency, "currency cards", "/trade/markets/global_macro/ui_cards");
    return res;
  },
  // Tick recording for non-India markets (`kind: "index"` for a country's headline indices,
  // `kind: "fx"` for USD-anchored currency pairs) — fronts `stock_simulator`'s
  // `/tick_recording/*` routes via `StockSimulatorClient`. In-memory job state on the simulator
  // side (no disk persistence) — a simulator restart drops any running job.
  startMarketTickRecording: (body: StartMarketTickRecordingRequest) =>
    request<MarketTickRecordingStartResponse>("/trade/markets/recording/start", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  stopMarketTickRecording: (jobId: string) =>
    request<MarketTickRecordingStopResponse>(
      `/trade/markets/recording/${encodeURIComponent(jobId)}/stop`,
      { method: "POST" },
    ),
  getActiveMarketTickRecordings: () =>
    request<MarketTickRecordingActiveResponse>("/trade/markets/recording/active"),
  // Multi-market simultaneous replay — one UTC master clock watching several markets at once.
  // Fronts `stock_simulator`'s `/multi_market/*` routes. Live-forward tick data + backfilled
  // daily closes only for non-India markets — see MultiMarketReplayPanel.tsx's own note.
  armMultiMarketReplay: (body: ArmMultiMarketRequest) =>
    request<MultiMarketStatusResponse>("/trade/markets/multi_market/arm", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getMultiMarketStatus: () =>
    request<MultiMarketStatusResponse>("/trade/markets/multi_market/status"),
  pauseMultiMarketReplay: () =>
    request<MultiMarketStatusResponse>("/trade/markets/multi_market/pause", { method: "POST" }),
  resumeMultiMarketReplay: () =>
    request<MultiMarketStatusResponse>("/trade/markets/multi_market/resume", { method: "POST" }),
  seekMultiMarketReplay: (time: string) =>
    request<MultiMarketStatusResponse>("/trade/markets/multi_market/seek", {
      method: "POST",
      body: JSON.stringify({ time }),
    }),
  setMultiMarketReplaySpeed: (speed: number) =>
    request<MultiMarketStatusResponse>("/trade/markets/multi_market/speed", {
      method: "POST",
      body: JSON.stringify({ speed }),
    }),
  stopMultiMarketReplay: () =>
    request<{ status: string; message: string }>("/trade/markets/multi_market/stop", { method: "POST" }),
  getMultiMarketQuote: (params: { market: string; symbol: string; exchange: string }) =>
    request<MultiMarketQuoteResponse>(
      `/trade/markets/multi_market/quote${api._hubStockHistoryQS({
        market: params.market,
        symbol: params.symbol,
        exchange: params.exchange,
      })}`,
    ),
  getIndexPredictionFactors: () =>
    request<IndexFactorCatalogResponse>("/trade/index-prediction/factors"),
  simulateIndexPrediction: (body: SimulateIndexPredictionRequest) =>
    request<SimulateIndexPredictionResponse>("/trade/index-prediction/simulate", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getIndexPlaygroundContext: (ticker = "NIFTY", refresh = false) => {
    const params = new URLSearchParams({ ticker });
    if (refresh) params.set("refresh", "true");
    return request<IndexPlaygroundContextResponse>(
      `/trade/index-prediction/playground-context?${params}`,
    );
  },
  getIndexPredictionRefreshGate: (ticker = "NIFTY") =>
    request<{ ticker: string; skip_reason: string | null }>(
      `/trade/index-prediction/refresh-gate?${new URLSearchParams({ ticker })}`,
    ),
  refreshIndexPrediction: (body: RefreshIndexPredictionRequest) =>
    // Light refresh usually returns quickly (cached spot touch), but on macro
    // drift/material news it runs the full momentum + prediction pipeline
    // server-side (budgeted up to 420s) — the default client timeout
    // aborts and misreports those legitimate runs as failures.
    request<IndexPredictionRefreshResponse>("/trade/index-prediction/refresh", {
      method: "POST",
      body: JSON.stringify(body),
      timeoutMs: 90_000,
    }),
  getIndexPredictionHistory: (ticker = "NIFTY", limit = 50, horizonDays?: number) => {
    const params = new URLSearchParams({ ticker, limit: String(limit) });
    if (horizonDays != null) params.set("horizon_days", String(horizonDays));
    return request<IndexPredictionHistoryResponse>(`/trade/index-prediction/history?${params}`);
  },
  getForecastReplay: (p: ForecastReplayParams, signal?: AbortSignal) => {
    const params = new URLSearchParams({
      ticker: p.ticker,
      sources: p.sources.join(","),
      start: p.start,
      end: p.end,
      horizon: String(p.horizon),
      provenance: p.provenance,
    });
    return request<ForecastReplayResponse>(`/trade/index-prediction/forecast-replay?${params}`, { signal });
  },
  getIndexFactorHistory: (ticker = "NIFTY", days = 90, factors?: string[]) => {
    const params = new URLSearchParams({ ticker, days: String(days) });
    if (factors?.length) params.set("factors", factors.join(","));
    return request<IndexFactorHistoryResponse>(`/trade/index-prediction/factor-history?${params}`);
  },
  getIndexDerivativesHistory: (days = 365, factors?: string[]) => {
    const factorList =
      factors ?? ["nifty_pcr", "fii_idx_opt_put_call_short_ratio", "fii_net_5d", "dii_net_5d", "fii_fut_long_short_ratio"];
    const params = new URLSearchParams({ ticker: "NIFTY", days: String(days), factors: factorList.join(",") });
    return request<IndexFactorHistoryResponse>(`/trade/index-prediction/factor-history?${params}`);
  },
  getForecastEngineRecipes: () =>
    request<ForecastEngineRecipesResponse>(`/trade/index-prediction/forecast-engine-recipes`),
  getForecastEngineLatest: (ticker = "NIFTY", recipe?: string) => {
    const params = new URLSearchParams({ ticker });
    if (recipe) params.set("recipe", recipe);
    return request<ForecastEngineArtifactResponse>(`/trade/index-prediction/forecast-engine-latest?${params}`);
  },
  getForecastEngineEvaluation: (ticker = "NIFTY", recipe?: string) => {
    const params = new URLSearchParams({ ticker });
    if (recipe) params.set("recipe", recipe);
    return request<ForecastEngineEvaluationResponse>(`/trade/index-prediction/forecast-engine-evaluation?${params}`);
  },
  startForecastEngineRun: (params: { ticker?: string; recipe: string; start: string; end: string; horizon?: number }) =>
    request<ForecastEngineRunStartResponse>(`/trade/index-prediction/forecast-engine-run/start`, {
      method: "POST",
      body: JSON.stringify({ ticker: params.ticker ?? "NIFTY", ...params }),
    }),
  getForecastEngineRuns: (ticker = "NIFTY", recipe?: string) => {
    const params = new URLSearchParams({ ticker });
    if (recipe) params.set("recipe", recipe);
    return request<ForecastEngineRunListResponse>(`/trade/index-prediction/forecast-engine-runs?${params}`);
  },
  getForecastEngineRunDetail: (ticker: string, recipe: string, runId: string) => {
    const params = new URLSearchParams({ ticker, recipe, run_id: runId });
    return request<ForecastEngineEvaluationResponse>(`/trade/index-prediction/forecast-engine-run-detail?${params}`);
  },
  streamForecastEngineRunJob: streamForecastEngineRunJob,
  getIndexDayAttribution: (date: string, days = 365) =>
    request<DayAttributionResponse>(
      `/trade/index-prediction/day-attribution?date=${encodeURIComponent(date)}&days=${days}`,
    ),
  getConstituentHistory: (symbol: string, days = 90) => {
    const params = new URLSearchParams({ symbol, days: String(days) });
    return request<ConstituentHistoryResponse>(
      `/trade/index-prediction/constituent-history?${params}`,
    );
  },
  getIndexPredictionBacktest: (
    ticker = "NIFTY",
    refresh = false,
    days = 180,
    horizonDays?: number,
    includeBottomUp = false,
  ) => {
    const params = new URLSearchParams({
      ticker,
      refresh: String(refresh),
      days: String(days),
      include_bottom_up: String(includeBottomUp),
    });
    if (horizonDays != null) params.set("horizon_days", String(horizonDays));
    return request<IndexBacktestResponse>(`/trade/index-prediction/backtest?${params}`);
  },
  /** The cached scoreboard (a GET never recomputes): read `report.stale`/`as_of`/`refresh_job`. */
  getIndexTrackScoreboard: (ticker = "NIFTY", days = 365, horizonDays?: number) => {
    const params = new URLSearchParams({ ticker, days: String(days) });
    if (horizonDays != null) params.set("horizon_days", String(horizonDays));
    return request<IndexTrackScoreboardResponse>(`/trade/index-prediction/track-scoreboard?${params}`);
  },
  /** Start the (single-flight, background) recompute; poll getIndexTrackScoreboard's `report.refresh_job`. */
  refreshIndexTrackScoreboard: (ticker = "NIFTY", days = 365, horizonDays?: number, evalStep = 5) => {
    const params = new URLSearchParams({ ticker, days: String(days), eval_step: String(evalStep) });
    if (horizonDays != null) params.set("horizon_days", String(horizonDays));
    return request<{ status: string; started: boolean; job: { job_id: string; state: string } }>(
      `/trade/index-prediction/track-scoreboard/refresh?${params}`,
      { method: "POST" },
    );
  },
  getIndexPredictionMissAnalysis: (ticker = "NIFTY", refresh = false, days = 365, horizonDays?: number) => {
    const params = new URLSearchParams({
      ticker,
      refresh: String(refresh),
      days: String(days),
    });
    if (horizonDays != null) params.set("horizon_days", String(horizonDays));
    return request<IndexMissAnalysisResponse>(`/trade/index-prediction/miss-analysis?${params}`);
  },
  getIndexQuantReview: (ticker = "NIFTY", refresh = false, horizonDays?: number) => {
    const params = new URLSearchParams({ ticker, refresh: String(refresh) });
    if (horizonDays != null) params.set("horizon_days", String(horizonDays));
    return request<IndexQuantReviewResponse>(`/trade/index-prediction/quant-review?${params}`);
  },
  /** The live ledger's reconciled misses: RCA + counterfactual + surprise_flag (same row shape as the backtest miss report). */
  getIndexLedgerMisses: (limit = 200) =>
    request<IndexLedgerMissesResponse>(`/trade/index-prediction/ledger-misses?limit=${limit}`),
  getOptionsLedgerMisses: (underlying: string) =>
    request<OptionsLedgerMissesResponse>(`/trade/index-prediction/options-ledger-misses?underlying=${encodeURIComponent(underlying)}`),
  getIndexFanDelta: () => request<IndexReportResponse<FanDeltaReport>>(`/trade/index-prediction/fan-delta`),
  getIndexExecutionBacktest: (refresh = false) =>
    request<IndexReportResponse<ExecutionBacktestReport>>(`/trade/index-prediction/execution-backtest?refresh=${refresh}`),
  getIndexPredictionCounterfactual: (ticker = "NIFTY", refresh = false, days = 365, horizonDays = 14) => {
    const params = new URLSearchParams({
      ticker,
      refresh: String(refresh),
      days: String(days),
      horizon_days: String(horizonDays),
    });
    return request<IndexCounterfactualResponse>(`/trade/index-prediction/counterfactual?${params}`);
  },
  getIndexPredictionNewsImpact: (
    ticker = "NIFTY",
    refresh = false,
    horizonDays = 14,
    includeRejected = false,
  ) => {
    const params = new URLSearchParams({
      ticker,
      refresh: String(refresh),
      horizon_days: String(horizonDays),
      include_rejected: String(includeRejected),
    });
    return request<IndexNewsImpactResponse>(`/trade/index-prediction/news-impact?${params}`);
  },
  getNewsFactorScenarioTimeline: (
    ticker = "NIFTY",
    factorId: string,
    shockPct?: number,
    horizonDays = 14,
  ) => {
    const params = new URLSearchParams({
      ticker,
      factor_id: factorId,
      horizon_days: String(horizonDays),
    });
    if (shockPct != null) params.set("shock_pct", String(shockPct));
    return request<NewsFactorScenarioTimelineResponse>(
      `/trade/index-prediction/news-impact/factor-timeline?${params}`,
    );
  },
  createNewsScenarioSession: (body: NewsScenarioSessionRequest) =>
    request<NewsScenarioSessionResponse>("/trade/index-prediction/news-scenarios/session", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  patchNewsScenarioSession: (sessionId: string, body: NewsScenarioSessionPatchRequest) =>
    request<NewsScenarioSessionResponse>(
      `/trade/index-prediction/news-scenarios/session/${encodeURIComponent(sessionId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(body),
      },
    ),
  getNewsScenario: (scenarioId: string, ticker = "NIFTY") =>
    request<NewsEventScenarioResponse>(
      `/trade/index-prediction/news-scenarios/${encodeURIComponent(scenarioId)}?ticker=${encodeURIComponent(ticker)}`,
    ),
  listRecentNewsScenarios: (ticker = "NIFTY", limit = 10) =>
    request<NewsEventScenarioResponse>(
      `/trade/index-prediction/news-scenarios/recent?ticker=${encodeURIComponent(ticker)}&limit=${encodeURIComponent(String(limit))}`,
    ),
  getExternalPredictions: (ticker = "NIFTY", horizonDays = 14) =>
    request<ExternalPredictionsResponse>(
      `/trade/index-prediction/external-predictions?ticker=${encodeURIComponent(ticker)}&horizon_days=${encodeURIComponent(String(horizonDays))}`,
    ),
  refreshExternalPredictions: (ticker = "NIFTY", horizonDays = 14) =>
    request<ExternalPredictionsResponse>("/trade/index-prediction/external-predictions/refresh", {
      method: "POST",
      body: JSON.stringify({ ticker, horizon_days: horizonDays }),
    }),
  startExternalPredictionsRefresh: (ticker = "NIFTY", horizonDays = 14, signal?: AbortSignal) =>
    request<ExternalPredictionsRefreshStartResponse>(
      "/trade/index-prediction/external-predictions/refresh/start",
      {
        method: "POST",
        body: JSON.stringify({ ticker, horizon_days: horizonDays }),
        signal,
      },
    ),
  getActiveExternalPredictionsRefresh: (ticker = "NIFTY", horizonDays = 14, signal?: AbortSignal) =>
    request<ExternalPredictionsRefreshActiveResponse>(
      `/trade/index-prediction/external-predictions/refresh/active?ticker=${encodeURIComponent(ticker)}&horizon_days=${encodeURIComponent(String(horizonDays))}`,
      { signal },
    ),
  getExternalPredictionsRefreshJob: (jobId: string, signal?: AbortSignal) =>
    request<ExternalPredictionsRefreshJobResponse>(
      `/trade/index-prediction/external-predictions/refresh/${encodeURIComponent(jobId)}`,
      { signal },
    ),
  streamExternalPredictionsJob: streamExternalPredictionsJob,
  addExternalPredictionSource: (body: ExternalPredictionSourceRequest, ticker = "NIFTY") =>
    request<ExternalPredictionSourcesResponse>(
      `/trade/index-prediction/external-predictions/sources?ticker=${encodeURIComponent(ticker)}`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  removeExternalPredictionSource: (sourceId: string, ticker = "NIFTY") =>
    request<ExternalPredictionSourcesResponse>(
      `/trade/index-prediction/external-predictions/sources/${encodeURIComponent(sourceId)}?ticker=${encodeURIComponent(ticker)}`,
      { method: "DELETE" },
    ),
  approveExternalPredictionPath: (sourceId: string, ticker = "NIFTY", horizonDays = 14) =>
    request<ExternalPredictionSourcesResponse>(
      `/trade/index-prediction/external-predictions/sources/${encodeURIComponent(sourceId)}/approve-path?ticker=${encodeURIComponent(ticker)}&horizon_days=${encodeURIComponent(String(horizonDays))}`,
      { method: "POST" },
    ),
  discoverExternalPredictionSources: (ticker = "NIFTY", limit = 12) =>
    request<ExternalPredictionSourcesResponse>(
      `/trade/index-prediction/external-predictions/discover?ticker=${encodeURIComponent(ticker)}&limit=${encodeURIComponent(String(limit))}`,
    ),
  getIndexPredictionJobs: () =>
    request<IndexPredictionJobsResponse>("/trade/index-prediction/jobs"),
  cancelIndexPredictionJob: (jobId: string) =>
    request<IndexPredictionJobsResponse>(`/trade/index-prediction/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: "POST",
    }),
  triggerIndexPredictionJob: (jobId: string) =>
    request<IndexPredictionJobsResponse>(`/trade/index-prediction/jobs/${encodeURIComponent(jobId)}/trigger`, {
      method: "POST",
    }),
  getCaptureRegistry: (entityId = "NIFTY") =>
    request<CaptureRegistryResponse>(`/trade/capture-registry?entity_id=${encodeURIComponent(entityId)}`),
  updateCaptureRegistry: (body: CaptureRegistryUpdateRequest) =>
    request<CaptureRegistryResponse>("/trade/capture-registry", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  runCaptureBackfill: (body: CaptureRegistryBackfillRequest) =>
    request<Record<string, unknown>>("/trade/capture-registry/backfill", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  runCaptureIntraday: (entityId = "NIFTY") =>
    request<Record<string, unknown>>(
      `/trade/capture-registry/intraday?entity_id=${encodeURIComponent(entityId)}`,
      { method: "POST" },
    ),
  getHubStatus: (entityId = "NIFTY", query: HubStatusQuery = {}) => {
    const params = new URLSearchParams({ entity_id: entityId });
    if (query.search) params.set("search", query.search);
    if (query.sort) params.set("sort", query.sort);
    if (query.page) params.set("page", String(query.page));
    if (query.pageSize) params.set("page_size", String(query.pageSize));
    if (query.windowHours) params.set("window_hours", String(query.windowHours));
    if (query.provenance) params.set("provenance", query.provenance);
    return request<HubStatusResponse>(`/trade/hub/status?${params.toString()}`);
  },
  getObservabilitySummary: () =>
    request<ObservabilitySummaryResponse>("/trade/observability/summary"),
  getObservabilityIssues: () =>
    withLists("/trade/observability/issues", request<ObservabilityIssuesResponse>("/trade/observability/issues?status=open&limit=100"), ["issues", (b) => b.issues]),
  resolveObservabilityIssue: (issueId: string) =>
    request<{ issue_id: string; resolved: boolean }>(
      `/trade/observability/issues/${encodeURIComponent(issueId)}/resolve`,
      { method: "POST" },
    ),
  getHubNewsPipelineConfig: () =>
    request<HubNewsPipelineConfigResponse>("/trade/hub/news-pipeline/config"),
  updateHubNewsPipelineConfig: (body: HubNewsPipelineConfigUpdate) =>
    request<HubNewsPipelineConfigResponse>("/trade/hub/news-pipeline/config", {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  getHubNewsEventsCalendar: (params: { start?: string; end?: string; ticker?: string } = {}) => {
    const query = new URLSearchParams();
    if (params.start) query.set("start", params.start);
    if (params.end) query.set("end", params.end);
    if (params.ticker) query.set("ticker", params.ticker);
    const qs = query.toString();
    // list_extracted_future_events() scans the full events corpus on every call (no
    // caching) — routinely takes ~30s, so this needs a longer-than-default timeout.
    return request<HubNewsEventsCalendarResponse>(
      `/trade/hub/news-events/calendar${qs ? `?${qs}` : ""}`,
      { timeoutMs: 60_000 },
    );
  },
  getIndexPredictionUpcomingEventsHistory: (
    params: { start?: string; end?: string; ticker?: string } = {},
  ) => {
    const query = new URLSearchParams();
    if (params.start) query.set("start", params.start);
    if (params.end) query.set("end", params.end);
    if (params.ticker) query.set("ticker", params.ticker);
    const qs = query.toString();
    return request<HistoricalUpcomingEventsResponse>(
      `/trade/index-prediction/upcoming-events/history${qs ? `?${qs}` : ""}`,
    );
  },
  getModelAdapters: () => request<ModelAdaptersResponse>("/trade/model-adapters"),
  updateModelAdapter: (adapterId: string, body: ModelAdapterUpdate) =>
    request<ModelAdaptersResponse>(
      `/trade/model-adapters/${encodeURIComponent(adapterId)}`,
      { method: "PATCH", body: JSON.stringify(body) },
    ),
  // Backend `run_hub_news_ingest` chains multiple source legs (RSS, Currents, web-search
  // waterfall, LLM relevance/distillation); its own docstring documents an 11+ minute
  // worst case for a single leg on "full" mode. The default 20s abort was cutting a
  // legitimately-slow full ingest off before it could finish.
  runHubNewsIngest: (body: HubNewsIngestRequest = { mode: "full" }) =>
    request<HubStagingDrainResponse>("/trade/hub/news-pipeline/ingest", {
      method: "POST",
      body: JSON.stringify(body),
      timeoutMs: 900_000,
    }),
  // Chains repair + backfill + compact + cleanup + rollup over up to 730 days —
  // at least as heavy as ingest above, same timeout reasoning.
  runHubNewsMaintenance: (entityId = "NIFTY", lookbackDays = 365) =>
    request<HubStagingDrainResponse>(
      `/trade/hub/news-pipeline/maintenance?entity_id=${encodeURIComponent(entityId)}&lookback_days=${encodeURIComponent(String(lookbackDays))}`,
      { method: "POST", timeoutMs: 900_000 },
    ),
  listFactorRegistryGaps: (status?: string, limit = 100) =>
    request<FactorRegistryGapReviewResponse>(
      `/trade/hub/factor-registry-gaps?limit=${encodeURIComponent(String(limit))}${
        status ? `&status=${encodeURIComponent(status)}` : ""
      }`,
    ),
  decideFactorRegistryGap: (body: FactorRegistryGapDecisionRequest) =>
    request<FactorRegistryGapDecisionResponse>("/trade/hub/factor-registry-gaps/decision", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  discardHubNews: (body: HubNewsDiscardRequest) =>
    request<HubNewsDiscardResponse>("/trade/hub/news/discard", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  undoHubNewsDiscard: (body: HubNewsDiscardUndoRequest) =>
    request<HubNewsDiscardResponse>("/trade/hub/news/discard/undo", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  drainHubStaging: (entityId = "NIFTY", limit = 20) =>
    request<HubStagingDrainResponse>(
      `/trade/hub/staging/drain?entity_id=${encodeURIComponent(entityId)}&limit=${encodeURIComponent(String(limit))}`,
      { method: "POST" },
    ),
  getHubNewsPipelineTraceSummary: (entityId = "NIFTY") =>
    request<HubNewsPipelineTraceSummaryResponse>(
      `/trade/hub/news-pipeline/trace/summary?entity_id=${encodeURIComponent(entityId)}`,
    ),
  listHubNewsPipelineTraceItems: (params: {
    entityId?: string;
    source?: string;
    stage?: string;
    status?: string;
    finalStatus?: string;
    limit?: number;
  } = {}) => {
    const search = new URLSearchParams();
    search.set("entity_id", params.entityId ?? "NIFTY");
    if (params.source) search.set("source", params.source);
    if (params.stage) search.set("stage", params.stage);
    if (params.status) search.set("status", params.status);
    if (params.finalStatus) search.set("final_status", params.finalStatus);
    search.set("limit", String(params.limit ?? 40));
    return request<HubNewsPipelineTraceItemsResponse>(
      `/trade/hub/news-pipeline/trace/items?${search.toString()}`,
    );
  },

  // --- Board 2 (Agent) — 2026-08-25-dual-board-advisory-agent-ui ---
  getAgentBoardSummary: async (agentId: string) => {
    const res = await request<AgentBoardSummary>(`/board/agent/${encodeURIComponent(agentId)}/summary`);
    if (!res?.pnl_summary || !res.alignment) throw new ApiError("/board/agent summary returned no P&L figures (unexpected response)", 200);
    return res;
  },
  getAgentBoardWealthCurve: (agentId: string, pricingMethod?: string) => {
    const q = pricingMethod ? `?pricing_method=${encodeURIComponent(pricingMethod)}` : "";
    return withLists("/board/agent/wealth-curve", request<AgentBoardWealthCurveResponse>(
      `/board/agent/${encodeURIComponent(agentId)}/wealth-curve${q}`,
    ), ["points", (b) => b.points]);
  },
  getAgentBoardHindsight: (agentId: string) =>
    withLists("/board/agent/hindsight", request<AgentBoardHindsightSummary>(`/board/agent/${encodeURIComponent(agentId)}/hindsight`),
      ["candidates", (b) => b.candidates], ["attribution rows", (b) => b.attribution_factor_rollup]),
  getAgentBoardHindsightCurves: (agentId: string) =>
    withLists("/board/agent/hindsight-curves", request<AgentBoardHindsightCurvesResponse>(
      `/board/agent/${encodeURIComponent(agentId)}/hindsight-curves`,
    ), ["curves", (b) => b.curves]),
  getAgentDecisionQuality: async (agentId: string, horizon = "T+1d") => {
    const res = await request<AgentDecisionQualityResponse>(
      `/board/agent/${encodeURIComponent(agentId)}/decision-quality?horizon=${encodeURIComponent(horizon)}`,
    );
    if (res?.metrics === undefined) throw new ApiError("/board/agent decision quality returned no metrics (unexpected response)", 200);
    return res;
  },
  getAgentGradedDecisions: (agentId: string, horizon = "T+1d", limit = 100) =>
    withLists("/board/agent/decisions", request<AgentGradedDecisionsResponse>(
      `/board/agent/${encodeURIComponent(agentId)}/decisions?horizon=${encodeURIComponent(horizon)}&limit=${limit}`,
    ), ["decisions", (b) => b.decisions]),
  getModelVersionTimeline: (params: { agentId?: string; weightId?: string; windowDays?: number } = {}) => {
    const search = new URLSearchParams();
    if (params.agentId) search.set("agent_id", params.agentId);
    if (params.weightId) search.set("weight_id", params.weightId);
    if (params.windowDays) search.set("window_days", String(params.windowDays));
    const qs = search.toString();
    return withLists("/board/model-version-timeline", request<ModelVersionTimelineResponse>(
      `/board/model-version-timeline${qs ? `?${qs}` : ""}`,
    ), ["timeline entries", (b) => b.timeline]);
  },
  getPendingWeightProposals: (weightId?: string) => {
    const q = weightId ? `?weight_id=${encodeURIComponent(weightId)}` : "";
    return request<PendingWeightProposalsResponse>(`/board/weight-proposals${q}`).then((res) => {
      requireList(res?.proposals, "proposals", "/board/weight-proposals");
      return res;
    });
  },
  getAppliedWeightProposals: (weightId?: string) => {
    const q = weightId ? `?weight_id=${encodeURIComponent(weightId)}` : "";
    return request<PendingWeightProposalsResponse>(`/board/weight-proposals/applied${q}`).then((res) => {
      requireList(res?.proposals, "proposals", "/board/weight-proposals/applied");
      return res;
    });
  },
  applyWeightProposal: (proposalId: string) =>
    request<ApplyWeightProposalResponse>(
      `/board/weight-proposals/${encodeURIComponent(proposalId)}/apply`,
      { method: "POST" },
    ),
  rejectWeightProposal: (proposalId: string, reason: string) =>
    request<ApplyWeightProposalResponse>(
      `/board/weight-proposals/${encodeURIComponent(proposalId)}/reject`,
      { method: "POST", body: JSON.stringify({ reason }) },
    ),
  revertWeightProposal: (proposalId: string, reason: string) =>
    request<ApplyWeightProposalResponse>(
      `/board/weight-proposals/${encodeURIComponent(proposalId)}/revert`,
      { method: "POST", body: JSON.stringify({ reason }) },
    ),
  getPendingRetrainProposals: async () => {
    const res = await request<RetrainProposalsResponse>("/board/retrain-proposals");
    requireList(res?.proposals, "proposals", "/board/retrain-proposals");
    return res;
  },
  applyRetrainProposal: (proposalId: string) =>
    request<ApplyRetrainProposalResponse>(
      `/board/retrain-proposals/${encodeURIComponent(proposalId)}/apply`,
      { method: "POST" },
    ),
  rejectRetrainProposal: (proposalId: string, reason: string) =>
    request<ApplyRetrainProposalResponse>(
      `/board/retrain-proposals/${encodeURIComponent(proposalId)}/reject`,
      { method: "POST", body: JSON.stringify({ reason }) },
    ),
  getLearningActivity: async () => {
    const res = await request<LearningActivityResponse>("/board/learning-activity");
    requireList(res?.entries, "entries", "/board/learning-activity");
    return res;
  },

  // --- Board 1 (Advisory) — 2026-08-25-advisory-board-live-prediction-approve-reject-ui ---
  getAdvisoryCandidates: async () => {
    const res = await request<AdvisoryCandidatesResponse>("/board/advisory/candidates");
    // keyed by ticker: every value must carry its candidates
    for (const entry of Object.values(res)) requireList(entry?.candidates, "candidates", "/board/advisory/candidates");
    return res;
  },
  // 2026-08-27-advisory-candidate-detail-view: doc-level prediction explanation + that
  // candidate's legs/rationale only — the richer per-candidate numbers (payoff curve,
  // risk/reward, predicted trajectory) already reached the frontend via
  // getAdvisoryCandidates and aren't recomputed here.
  getAdvisoryCandidateDetail: (ticker: string, strategyName: string) => {
    const q = new URLSearchParams({ ticker, strategy_name: strategyName });
    return request<AdvisoryCandidateDetailResponse>(`/board/advisory/candidate-detail?${q.toString()}`);
  },
  prepareAdvisoryWidget: (body: { ticker: string; strategyName?: string }) =>
    request<AdvisoryPrepareResponse>("/board/advisory/approve", {
      method: "POST",
      body: JSON.stringify({ ticker: body.ticker, strategy_name: body.strategyName }),
      // Building a widget can run fresh options research when no fresh cache exists
      // (build_options_trade_widget -> ensure_research_complete) — same 60s allowance as
      // getIndiaOptionsSelector's "scoring the live chain can take up to a minute".
      timeoutMs: 60_000,
    }),

  // --- Live positions forecast board — 2026-08-25-live-positions-forecast-band-board ---
  getAgentLivePositions: (agentId: string) =>
    withLists("/board/positions", request<AgentLivePositionsResponse>(`/board/positions/${encodeURIComponent(agentId)}`),
      ["groups", (b) => b.groups], ["skipped positions", (b) => b.skipped]),
};

// --- Scheduled research types ---

export interface VerdictItem {
  symbol: string;
  state: string;
  reason: string;
}

export interface VerdictRecord {
  session_id: string;
  recorded_at: number;
  parse: string;
  outcome: string;
  items: VerdictItem[];
  previous: VerdictRecord | null;
}

export interface ScheduledRun {
  revision: string;
  execution_result?: string | null;
  run_history?: {
    at: number;
    result: string;
    session_id: string | null;
    tokens: number | null;
    project_attachment_failed?: boolean;
    project_filing?: "pending" | "filed" | "failed" | "cancelled";
    filed_project_id?: string;
    project_revision?: string;
    briefing_observed_at?: number;
    filing_attempts?: number;
    filing_retry_at?: number;
  }[];
  id: string;
  prompt: string;
  title: string;
  source_type: "prompt" | "playbook" | "system";
  playbook_slug: string | null;
  end_at: number | null;
  schedule: string;
  next_run_at: number;
  status: string;
  created_at: number;
  last_run_at: number | null;
  consecutive_failures: number;
  last_error: string | null;
  failure_kind: string | null;
  paused?: boolean;
  // Non-null only when `paused` was set by the system (e.g. hot-reload/
  // crash recovery) rather than by the user — lets the UI show "auto-paused
  // (restart)" instead of a plain "paused" someone would have to investigate.
  auto_paused_reason: string | null;
  config: Record<string, unknown>;
  timezone: string | null;
  // Delivery is opt-in per monitor: a null channel means results stay in the
  // app, which is what every monitor created before this did.
  delivery_channel: string | null;
  delivery_target: string | null;
  delivery_format: "html" | "pdf" | null;
  protect_pdf: boolean;
  delivery_target_ref: string | null;
  delivery_target_label: string | null;
  delivery_status: string;
  delivery_error: string | null;
  delivery_updated_at: number | null;
  delivery_attempts: number;
  delivery_provider_message_id: string | null;
  /** Research project every run works in (#2518), and the job's note in it once written. */
  project_id?: string | null;
  project_note_id?: string | null;
  // The latest run's parsed verdict, embedded with its predecessor so the list
  // renders a delta in one query. Null until a completed run records one.
  last_verdict: VerdictRecord | null;
  // Grouping key for the Scheduler tab's section strip, derived server-side
  // from config.job_type ("prediction", "options", "trade_data", "hub",
  // "autonomous_agent", "recording", or "general" for an ad-hoc job).
  section: string;
  // The handler's compact result of the latest run (status/had_errors/reason/error ...), present for
  // every job type; null until a run has finished. How a `degraded`/`partial` run shows up.
  last_result_summary: Record<string, unknown> | null;
  // Why a due, unpaused job will never dispatch on this process (e.g. a collection job off release).
  dispatch_blocked_reason: string | null;
}

// Plain-English description + best-effort live preview for one job, fetched
// on-demand when its "Details" row is expanded. See ScheduledJobDetailPanel.
export interface ScheduledJobPreview {
  description: string;
  preview_available: boolean;
  preview_items: unknown[];
  preview_note: string | null;
  preview_error: string | null;
}

// A cross-service scheduler entry: one stock_simulator recorder category or
// one openalgo APScheduler job, both pause/resume/trigger_now capable per
// their own `controls` flags — see the unified-scheduler-registry backlog
// item and 2026-09-04-vibetrading-scheduler-registry-dashboard-gaps.
export interface SchedulerRegistryEntry {
  id: string;
  source: string;
  section: string;
  label: string;
  description: string | null;
  schedule_kind: string;
  schedule_display: string;
  enabled: boolean;
  status: string;
  cancel_requested: boolean;
  next_run_at: number | null;
  last_run_at: number | null;
  last_error: string | null;
  auto_paused_reason: string | null;
  supports_live_log: boolean;
  live_log_stream_url: string | null;
  // stock_simulator entries only (openalgo entries omit this field, so it's
  // undefined there): None/undefined = no explicit pause/resume choice ever
  // persisted for this category (falls back to the recorder's own static
  // config on restart); true/false = the last explicit choice, which is
  // re-applied on the recorder's next restart. See
  // scheduler_introspection.list_recorder_categories()'s own docstring.
  persisted_default_enabled?: boolean | null;
  controls: {
    pause: boolean;
    resume: boolean;
    cancel: boolean;
    delete: boolean;
    trigger_now: boolean;
  };
}

export interface SchedulerRegistryResponse {
  status: string;
  entries: SchedulerRegistryEntry[];
  sources: Record<string, { status: string; error?: string }>;
}

export interface CreateScheduledRunRequest {
  id?: string;
  title?: string | null;
  prompt: string;
  schedule: string;
  timezone?: string | null;
  end_at?: number | null;
  config?: Record<string, unknown>;
  delivery_channel?: string | null;
  delivery_target?: string | null;
  delivery_format?: "html" | "pdf" | null;
  protect_pdf?: boolean;
  delivery_target_ref?: string | null;
  project_id?: string | null;
}

export interface UpdateScheduledRunRequest {
  title?: string | null;
  /** question prompt reuses the prompt field declared above */
  schedule?: string;
  timezone?: string | null;
  end_at?: number | null;
  config?: Record<string, unknown> | null;
  delivery_channel?: string | null;
  delivery_target?: string | null;
  delivery_target_ref?: string | null;
  delivery_format?: "html" | "pdf" | null;
  protect_pdf?: boolean;
  /** null removes the project. */
  project_id?: string | null;
}

export interface ScheduledResearchProposalJob {
  project_id?: string | null;
  project_note_id?: string | null;
  id: string;
  title: string;
  state: string;
  source: { kind: string; playbook_slug?: string | null; prompt?: string | null };
  schedule: {
    expression: string;
    timezone: string | null;
    next_run_at: number | null;
    end_at: number | null;
  };
  delivery: {
    channel: string | null;
    target_ref: string | null;
    target_label: string | null;
    format?: "html" | "pdf" | null;
    protect_pdf?: boolean;
    status: string;
  };
}

export interface ScheduledResearchProposal {
  type: "scheduled_research.proposal";
  proposal_id: string;
  operation: "create" | "cancel" | "pause" | "resume" | "check";
  status: "pending" | "committed" | "discarded" | "expired";
  expires_at: number;
  job: ScheduledResearchProposalJob;
  job_id?: string | null;
  committed_job_id?: string | null;
}

// --- Swarm types ---

export interface LLMProviderOption {
  backend?: string;
  automatic_model_list?: boolean;
  model_options?: string[];
  name: string;
  label: string;
  api_key_env?: string | null;
  base_url_env: string;
  default_model: string;
  default_base_url: string;
  base_url_options?: string[];
  api_key_required: boolean;
  auth_type?: string;
  login_command?: string | null;
  /** Reasoning effort levels the provider accepts, besides "" (provider default). */
  reasoning_efforts?: string[];
}

export interface LLMSettings {
  effort_rules?: Record<string, { prefixes: string[]; hosts: string[]; levels: string[] }>;
  provider: string;
  model_name: string;
  base_url: string;
  api_key_env?: string | null;
  api_key_configured: boolean;
  api_key_hint?: string | null;
  api_key_required: boolean;
  temperature: number;
  timeout_seconds: number;
  max_retries: number;
  reasoning_effort: string;
  sse_timeout_seconds: number;
  env_path: string;
  providers: LLMProviderOption[];
  saved_base_urls?: Record<string, string>;
}

export interface UpdateLLMSettingsRequest {
  provider: string;
  model_name: string;
  base_url: string;
  api_key?: string;
  clear_api_key?: boolean;
  temperature: number;
  timeout_seconds: number;
  max_retries: number;
  reasoning_effort?: string;
}

export interface ListLLMModelsRequest {
  provider: string;
  base_url?: string;
  api_key?: string;
  refresh?: boolean;
}

export interface CustomProviderProfile {
  id: string;
  label: string;
  base_url: string;
  model: string;
  api_key_configured: boolean;
  active: boolean;
  last_tested_at?: string | null;
}

export interface CustomProviderTestResponse {
  status: "ok";
  test_id: string;
  response_preview: string;
  latency_ms: number;
}

export interface CustomProviderSaveRequest {
  id: string;
  label: string;
  base_url: string;
  model: string;
  api_key: string;
  test_id: string;
}

export interface LLMModelsResponse {
  provider: string;
  models: string[];
  source: "provider" | "default";
  warning_code?:
    | "oauth_discovery_unsupported"
    | "api_key_required"
    | "model_list_unavailable"
    | null;
  /** Model id -> reasoning effort levels it accepts; empty means none. */
  effort_levels?: Record<string, string[]> | null;
  model_labels?: Record<string, string> | null;
  default_effort_levels?: Record<string, string> | null;
}

export interface SourceOrderEntry {
  market: string;
  env_var: string;
  default_order: string[];
  effective_order: string[];
  override?: string[] | null;
  override_invalid: boolean;
}

export interface SourceOrderUpdate {
  market: string;
  /** New order (permutation of default_order). null/omitted = reset to default. */
  order?: string[] | null;
}

export const gildataFeatures = [
  "fin_query",
  "stock_selection",
  "symbol_search",
  "shannon",
  "market_quotes",
  "fund_nav",
  "macro_series",
  "announcements",
  "broker_reports",
] as const;
export type GildataFeature = typeof gildataFeatures[number];

export interface DataSourceSettings {
  gildata_features?: GildataFeature[];
  tushare_token_configured: boolean;
  tushare_token_hint?: string | null;
  gildata_token_configured: boolean;
  gildata_token_hint?: string | null;
  baostock_supported: boolean;
  baostock_installed: boolean;
  baostock_message: string;
  env_path: string;
  source_orders?: SourceOrderEntry[];
}

export interface UpdateDataSourceSettingsRequest {
  gildata_features?: GildataFeature[];
  tushare_token?: string;
  clear_tushare_token?: boolean;
  gildata_token?: string;
  clear_gildata_token?: boolean;
  source_orders?: SourceOrderUpdate[];
}

export interface DeliveryTargetSuggestion {
  target: string;
  kind?: string;
  label?: string;
}

export interface ChannelAdapterStatus {
  name: string;
  display_name: string;
  configured: boolean;
  enabled: boolean;
  available: boolean;
  loaded: boolean;
  running: boolean;
  error?: string;
  install_hint?: string;
  delivery_target_label?: string;
  delivery_target_kind?: string;
  delivery_target_placeholder?: string;
  delivery_target_input_type?: string;
  delivery_target_suggestions?: DeliveryTargetSuggestion[];
}

export interface ChannelRuntimeStatus {
  running: boolean;
  inbound_queue: number;
  outbound_queue: number;
  session_count: number;
  channels: Record<string, ChannelAdapterStatus>;
}

export interface ChannelRuntimeActionResponse extends ChannelRuntimeStatus {
  status: string;
}

export interface ChannelFieldHint {
  key: string;
  type: "text" | "password" | "bool" | "list";
  secret: boolean;
  required: boolean;
  help_key?: string | null;
  /** Closed set of valid values; the panel renders a <select> when present. */
  choices?: string[];
}

export interface ChannelSecretStatus {
  set: boolean;
  masked: string;
}

export interface ChannelConfigEntry {
  display_name: string;
  available: boolean;
  loaded: boolean;
  install_hint: string;
  error: string;
  supports_test: boolean;
  sdk_available: boolean;
  fields: ChannelFieldHint[];
  values: Record<string, unknown>;
  secrets: Record<string, ChannelSecretStatus>;
  pdf_password_configured?: boolean;
}

export interface ChannelsConfigResponse {
  /** Display-only path (home-relative `~/...` or a bare basename), never absolute. */
  config_path: string;
  writable: boolean;
  runtime_running: boolean;
  channels: Record<string, ChannelConfigEntry>;
}

// Merge-patches one channel section: an absent secret field is kept as-is,
// `clear_<field>: true` removes a stored secret, and an enable transition
// auto-verifies credentials unless `skip_verify` is set.
export type ChannelPutBody = {
  config: Record<string, unknown>;
  skip_verify?: boolean;
} & {
  [clearFlag: `clear_${string}`]: boolean | undefined;
};

export interface ChannelPutResult {
  channel: ChannelConfigEntry;
  applied: "refreshed" | "hot_swapped" | "reset" | "deferred";
  reset_reason?: string;
}

export type ChannelTestBody = {
  smtp_only?: boolean;
  config?: Record<string, unknown>;
} & {
  [clearFlag: `clear_${string}`]: boolean | undefined;
};

export interface ChannelTestResult {
  ok: boolean;
  code: "ok" | "invalid_credentials" | "network" | "unsupported";
  detail?: string;
  sdk_available: boolean;
  tested_saved_config: boolean;
}

// --- Types matching backend API contracts ---

export interface RunListItem {
  report_sha256?: string | null;
  run_id: string;
  status: string;
  created_at: string;
  prompt?: string;
  total_return?: number;
  sharpe?: number;
  codes?: string[];
  start_date?: string;
  end_date?: string;
}

export type ReportSource = "review" | "research" | "backtest" | "desk" | "portfolio" | "agent";
export type ReportPart = "metrics" | "trades" | "equity" | "positions" | "targets" | "pdf" | "markdown" | "analysis";
export interface PublishedReport extends RunListItem {
  source: ReportSource;
  evaluation_start_date?: string;
  observed_period?: [string, string];
  project_id?: string;
  project_revision?: string;
  study_action?: LabAction;
  report_hash_origin?: "saved" | "read_time";
  variant: string;
  version: string;
  parts: ReportPart[];
}
export interface ReportPage {
  items: PublishedReport[];
  total: number;
  errors: ReportSource[];
  statuses: string[];
}

async function reportPart<T>(run: string, part: string, scope?: RunDetailParams, refresh = false) {
  const query = new URLSearchParams(reportQuery(scope));
  if (refresh) query.set("refresh", "1");
  const qs = query.size ? "?" + query : "";
  const path = part.split("/").map(encodeURIComponent).join("/"); // "positions/sectors" is two segments
  try {
    return await request<T>(`/runs/${encodeURIComponent(run)}/${path}${qs}`);
  } catch (error) {
    if (scope && error instanceof ApiError && error.status === 409) {
      throw new ApiError(i18n.t("projects.changedEvidence"), error.status, error.code);
    }
    throw error;
  }
}

function reportQuery(params?: RunDetailParams) {
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(params ?? {})) if (value != null) q.set(key, value);
  return q.size ? "?" + q : "";
}

export interface RunDetailParams {
  version?: string;
  variant?: string;
  report_sha256?: string;
  chart_payload?: "summary";
  chart_symbol?: string;
}

export interface ObservedBar {
  time: string;
  timestamp?: string;
  code?: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
}

export interface PriceBar extends ObservedBar {
  volume: number;
}

export interface TradeMarker {
  time: string;
  timestamp?: string;
  code?: string;
  side: "BUY" | "SELL";
  price: number;
  qty?: number;
  reason?: string;
  text?: string;
}

export interface EquitySample {
  time: string;
  equity: string | number | null;
  benchmark_equity?: string | number | null;
}

export interface EquityPoint extends EquitySample {
  equity: string | number;
  drawdown: string | number;
}

/** What a chat run card needs from `GET /runs/{id}/preview`. */
export interface RunPreview {
  metrics: BacktestMetrics | null;
  equity_curve: EquityPoint[];
  /** False for plain chat replies, which own a run directory but no report. */
  report_worthy: boolean;
}

/** Monte Carlo fan-chart payload: percentile envelope + sampled paths over trade order. */
export interface MonteCarloEquityPaths {
  steps: number[];
  initial_capital: number;
  actual: number[];
  band_p5: number[];
  band_p25: number[];
  band_p50: number[];
  band_p75: number[];
  band_p95: number[];
  samples: number[][];
}

export interface ValidationData {
  monte_carlo?: {
    actual_sharpe: number;
    actual_max_dd: number;
    p_value_sharpe: number;
    p_value_max_dd: number;
    simulated_sharpe_mean: number;
    simulated_sharpe_std: number;
    simulated_sharpe_p5: number;
    simulated_sharpe_p95: number;
    n_simulations: number;
    n_trades: number;
    sharpe_samples?: number[];
    equity_paths?: MonteCarloEquityPaths;
  } | { error: string };
  bootstrap?: {
    observed_sharpe: number;
    ci_lower: number;
    ci_upper: number;
    median_sharpe: number;
    prob_positive: number;
    confidence: number;
    n_bootstrap: number;
    sharpe_samples?: number[];
    error?: string;
  };
  walk_forward?: {
    n_windows: number;
    windows: Array<{
      window: number;
      start: string;
      end: string;
      return: number;
      sharpe: number;
      max_dd: number;
      trades: number;
      win_rate: number;
    }>;
    profitable_windows: number;
    consistency_rate: number;
    return_mean: number;
    return_std: number;
    sharpe_mean: number;
    sharpe_std: number;
    error?: string;
  };
}

export interface RiskDrawdownPeriod {
  peak: string | null;
  trough: string | null;
  recovery: string | null;
  depth: number;
  duration_bars: number;
}

export type RiskDrawdownEpisodes = {
  basis: "constant_weight_model";
  duration_unit: "bars";
  recovery_rtol: number;
  limit: number;
} & (
  | { available: true; reason: null; total: number; items: RiskDrawdownPeriod[]; current: RiskDrawdownPeriod | null }
  | { available: false; reason: "missing_return_observations" | "empty_path" | "non_finite_wealth" | "non_positive_wealth"; total: null; items: []; current: null }
);

export interface RiskXRayPayload {
  inputs?: {
    symbols?: string[];
    weights?: Record<string, number>;
    aligned_days?: number;
    return_observations?: number;
    first_date?: string;
    last_date?: string;
  };
  concentration?: { hhi?: number; effective_n?: number; top_weight?: number };
  volatility?: { annualized_vol?: number };
  drawdown?: { max_drawdown?: number; episodes?: RiskDrawdownEpisodes };
  tail_risk?: Record<string, unknown>;
  diversification?: Record<string, unknown>;
  correlation?: Record<string, unknown>;
  skipped?: string[];
  warnings?: string[];
}

export interface RebalanceNotesPayload {
  rebalances?: Array<{
    date: string;
    turnover: number;
    entries?: Array<{ code: string; to: number }>;
    exits?: Array<{ code: string; from: number }>;
    top_moves?: Array<{ code: string; from: number; to: number; delta: number }>;
  }>;
  summary?: {
    target_change_count: number;
    /** Legacy key on runs produced before the #1275 execution-evidence fix. */
    rebalance_count?: number;
    turnover_total: number;
    turnover_mean: number;
    turnover_max: number;
    largest_rebalance_date?: string | null;
    rebalance_executed_bars?: number;
    rebalance_executed_fills?: number;
    rebalance_realized_turnover?: number;
  };
}

export interface FactorIcStats {
  ic_mean?: number | null;
  ic_std?: number | null;
  ir?: number | null;
  ic_positive_ratio?: number | null;
  ic_count?: number | null;
  [key: string]: unknown;
}

export interface FactorResult {
  name: string;
  path: string;
  ic_series: Array<{ date: string; ic: number }>;
  ic_stats?: FactorIcStats;
  group_equity: Array<{ date: string } & Record<string, number | string>>;
  n_groups: number;
  long_short_spread: number | null;
  group_final_equity: Record<string, number>;
  truncated?: {
    ic_series?: boolean;
    ic_stats?: boolean;
    group_equity?: boolean;
  };
}

export interface FactorReportPayload {
  exists: boolean;
  factors: FactorResult[];
  ic_correlation: { labels: string[]; matrix: number[][] } | null;
}

// --- Attribution types (GET /runs/{runId}/attribution) ---

export interface AttributionBenchmarkInfo {
  ticker: string | null;
  mode: "auto_equal_weight" | "auto_market" | "explicit";
}

export interface AttributionRollingPoint {
  date: string;
  beta: number;
  alpha_annualized: number;
}

export interface AttributionCumulativePoint {
  date: string;
  portfolio: number;
  benchmark: number;
  /** Portfolio-minus-benchmark cumulative return; plotted as the active line. */
  active: number;
}

export interface AttributionFactor {
  beta: number;
  alpha_per_period: number;
  alpha_annualized: number;
  alpha_t_stat: number;
  r_squared: number;
  n_obs: number;
  rolling_window: number;
  rolling: AttributionRollingPoint[] | null;
  cumulative: AttributionCumulativePoint[];
}

export interface AttributionSectorEntry {
  sector: string;
  portfolio_weight: number;
  benchmark_weight: number;
  portfolio_return: number;
  benchmark_return: number;
  allocation: number;
  selection: number;
  interaction: number;
  total: number;
}

export interface AttributionBrinson {
  mode: "symbol" | "asset_class" | "invested_cash";
  portfolio_return: number;
  benchmark_return: number;
  active_return: number;
  allocation: number;
  selection: number;
  interaction: number;
  sectors: AttributionSectorEntry[];
}

export interface AttributionResponse {
  exists: boolean;
  benchmark: AttributionBenchmarkInfo | null;
  factor: AttributionFactor | null;
  brinson: AttributionBrinson | null;
  notes: string[];
}

/**
 * One provider-reported LLM usage event inside `llm_usage.per_iteration`.
 * Field names mirror the on-disk artifact written by `agent/src/agent/llm_usage.py`.
 * The two `cache_*` keys appear only once the provider reports a cache event for
 * that call, so they are optional — never fabricated.
 */
export interface LlmUsageCall {
  iter: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
}

/**
 * Run-scoped LLM usage summary returned by `GET /runs/{id}` (`RunResponse.llm_usage`,
 * optional on the backend and `null`/absent when the run recorded no usage events).
 */
export interface LlmUsage {
  provider: string;
  model: string;
  totals: {
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
    calls: number;
    /** Present only after a provider cache event, like the per-iteration keys. */
    cache_read_tokens?: number;
    cache_creation_tokens?: number;
  };
  per_iteration: LlmUsageCall[];
  updated_at: string;
}

export interface RunData {
  status: string;
  run_id: string;
  prompt?: string;
  elapsed_seconds?: number;
  run_directory?: string;
  run_stage?: string;
  run_context?: Record<string, unknown>;

  metrics?: BacktestMetrics;
  artifacts?: ArtifactInfo[];
  run_card?: RunCard;
  /** Provider-reported AgentLoop usage summary; null/absent when the run recorded no usage events. */
  llm_usage?: LlmUsage | null;
  risk_xray?: RiskXRayPayload;
  rebalance_notes?: RebalanceNotesPayload;
  validation?: ValidationData;
  has_factor_artifacts?: boolean;

  chart_symbols?: string[];
  price_series?: Record<string, PriceBar[]>;
  indicator_series?: Record<string, Record<string, IndicatorPoint[]>>;
  trade_markers?: TradeMarker[];
  equity_curve?: EquityPoint[];
  trade_log?: Array<Record<string, string>>;
  /** Full equity.csv rows (timestamp/equity/drawdown as strings); not capped like equity_curve. */
  artifacts_equity_csv?: Array<Record<string, string>>;
  artifacts_metrics_csv?: Array<Record<string, string>>;
  artifacts_trades_csv?: Array<Record<string, string>>;
  /** Filled portfolio weights per date (rows: {timestamp, <symbol>: weight-string}). */
  artifacts_positions_csv?: Array<Record<string, string>>;
  /** Requested target weights per date, same row shape as artifacts_positions_csv. */
  artifacts_target_positions_csv?: Array<Record<string, string>>;
  run_logs?: Array<{ source?: string; line_number?: number; message?: string }>;
}

// --- Positions sector-map types (GET /runs/{runId}/positions/sectors) ---

/** Asset classes reported by the backend sector-map endpoint. */
export type SectorAssetClass =
  | "a_share"
  | "us_equity"
  | "hk_equity"
  | "india_equity"
  | "kr_equity"
  | "jp_equity"
  | "ca_equity"
  | "ar_equity"
  | "br_equity"
  | "uk_equity"
  | "taiwan_equity"
  | "vietnam_equity"
  | "europe_equity"
  | "index"
  | "crypto"
  | "futures"
  | "forex";

export interface SectorInfo {
  asset_class: SectorAssetClass;
  /** Resolved industry name, or null when unresolved / not applicable. */
  industry: string | null;
  /** Provenance of `industry` (e.g. "eastmoney"), null when unresolved. */
  industry_source: string | null;
}

export interface SectorMapResponse {
  ok: boolean;
  run_id?: string;
  resolved_at?: string;
  cached?: boolean;
  symbols: Record<string, SectorInfo>;
  unresolved?: string[];
  /** Total symbol columns in positions.csv (may exceed `symbol_limit`). */
  total_symbols?: number;
  /** Max symbols that receive a network industry lookup per resolve. */
  symbol_limit?: number;
  /** Present when the run has no positions artifact. */
  note?: string;
}

/**
 * Fetch the resolved sector map for one run's positions artifact.
 * Uses the same auth-header + error-envelope conventions as every other
 * fetcher in this module (via the shared `request` helper).
 */
export function fetchRunSectorMap(runId: string, refresh?: boolean, scope?: RunDetailParams): Promise<SectorMapResponse> {
  return reportPart<SectorMapResponse>(runId, "positions/sectors", scope, refresh);
}

export interface RunCardToolTrace {
  tool: "backtest" | "load_data" | "generate_signals";
  started_at: string;
  ended_at: string;
  status: "ok" | "error" | "cancelled";
  args_hash: string;
  result_hash: string;
}

export interface RunCardCitation {
  metric: string;
  artifact_id: string;
  column: string;
  /** One-based data row, excluding the CSV header. */
  row: number;
  sha256: string;
}

export interface AlphaPortfolio {
  ids: string[];
  execution: {
    currency: string;
    fees: number;
    slippage: number;
    fill_ratio: number | null;
    policy: { max_participation: number };
  };
}

export interface RunCard {
  annualisation?: {bars_per_year: number | null};
  alpha_portfolio?: AlphaPortfolio;
  schema_version?: string;
  generated_at?: string;
  run_dir?: string;
  backtest?: Record<string, unknown>;
  reproducibility?: Record<string, unknown>;
  data_sources?: string[];
  metrics?: Record<string, unknown>;
  // Carried alongside `metrics`, which is scalar-only: dict/list-shaped metrics
  // (e.g. which sleeve a plan rejection dropped) reach the card here.
  structured_metrics?: Record<string, unknown>;
  validation?: unknown;
  warnings?: string[];
  artifacts?: RunCardArtifact[];
  tool_traces?: RunCardToolTrace[];
  citations?: RunCardCitation[];
  [key: string]: unknown;
}

export interface RunCardArtifact {
  path: string;
  size_bytes: number;
  sha256: string;
}

export interface BacktestMetrics {
  final_value: number;
  total_return: number;
  annual_return: number;
  max_drawdown: number;
  sharpe: number;
  win_rate: number;
  trade_count: number;
  [key: string]: number;
}


export interface IndicatorPoint {
  time: string;
  value: number;
}

export interface ArtifactInfo {
  name: string;
  path: string;
  type: string;
  size: number;
  exists: boolean;
}

export interface PineScriptResult {
  exists: boolean;
  content: string | null;
}

export interface SessionItem {
  session_id: string;
  title?: string;
  status?: string;
  created_at?: string;
  updated_at?: string;
  last_attempt_id?: string;
  forked_from_session_id?: string | null;
  forked_from_turn_id?: string | null;
}

export type ModelChoice = { provider: string; model: string; reasoning_effort: string };
export interface LLMReadiness {
  ready: boolean;
  provider: string;
  model: string;
  source: "saved_settings" | "process_environment" | "session" | "server_default";
  reason: "missing_provider" | "missing_model" | "missing_key" | "missing_login" | "unavailable" | null;
}

export interface SessionModelSelection {
  session_id: string;
  source: "session" | "inherited";
  provider: string | null;
  model: string | null;
  reasoning_effort: string | null;
  error: string | null;
  turn_running: boolean;
  applies_from: "next_turn";
}

// --- Goal types ---

export type GoalStatus =
  | "active"
  | "paused"
  | "waiting_user"
  | "needs_refresh"
  | "insufficient_evidence"
  | "compliance_blocked"
  | "blocked"
  | "budget_limited"
  | "usage_limited"
  | "complete"
  | "cancelled"
  | "superseded";

export type GoalRiskTier =
  | "research_general"
  | "market_specific_short_term"
  | "personalized_advice_or_position_sizing";

export interface GoalRecord {
  goal_id: string;
  session_id: string;
  status: GoalStatus;
  objective: string;
  ui_summary: string;
  source: string;
  protocol: string;
  risk_tier: GoalRiskTier;
  token_budget?: number | null;
  tokens_used: number;
  turn_budget?: number | null;
  turns_used: number;
  time_budget_seconds?: number | null;
  time_used_seconds: number;
  budget_wrapup_sent: boolean;
  created_at: string;
  updated_at: string;
  completed_at?: string | null;
  recap?: string | null;
}

export interface GoalClaim {
  claim_id: string;
  goal_id: string;
  session_id: string;
  claim_type: string;
  text: string;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface GoalCriterion {
  criterion_id: string;
  goal_id: string;
  session_id: string;
  text: string;
  required: boolean;
  status: string;
  freshness_requirement?: string | null;
  protocol_step?: string | null;
  created_at: string;
  updated_at: string;
}

export interface GoalEvidence {
  evidence_id: string;
  goal_id: string;
  session_id: string;
  text: string;
  criterion_id?: string | null;
  claim_id?: string | null;
  evidence_type: string;
  tool_call_id?: string | null;
  run_id?: string | null;
  source_provider?: string | null;
  source_type?: string | null;
  source_uri?: string | null;
  symbol_universe: string[];
  benchmark: string[];
  timeframe?: string | null;
  method?: string | null;
  assumptions: Record<string, unknown>;
  artifact_path?: string | null;
  artifact_hash?: string | null;
  retrieved_at: string;
  data_as_of?: string | null;
  freshness_status: string;
  verification_status: string;
  confidence?: string | null;
  caveat?: string | null;
  contradicts_claim_ids: string[];
  created_at: string;
}

export interface GoalSnapshot {
  goal: GoalRecord;
  claims: GoalClaim[];
  criteria: GoalCriterion[];
  evidence: GoalEvidence[];
  evidence_count: number;
}

export interface CreateGoalRequest {
  objective: string;
  criteria?: string[];
  ui_summary?: string;
  protocol?: string;
  risk_tier?: GoalRiskTier;
  token_budget?: number;
  turn_budget?: number;
  time_budget_seconds?: number;
}

export interface UpdateGoalRequest {
  goal_id: string;
  expected_goal_id: string;
  objective?: string;
  ui_summary?: string;
}

export interface UpdateGoalResponse {
  goal: GoalRecord;
  snapshot: GoalSnapshot;
}

export interface GoalAuditRowRequest {
  criterion_id: string;
  result: string;
  evidence_ids?: string[];
  notes?: string;
}

export interface UpdateGoalStatusRequest {
  goal_id: string;
  expected_goal_id: string;
  status: GoalStatus;
  audit?: GoalAuditRowRequest[];
  recap?: string | null;
}

export interface UpdateGoalStatusResponse {
  goal: GoalRecord;
  snapshot: GoalSnapshot;
}

// --- Alpha Zoo types ---

export interface AlphaListParams {
  zoo?: string;
  theme?: string;
  universe?: string;
  limit?: number;
}

export interface AlphaSummary {
  id: string;
  zoo: string;
  theme: string[];
  universe: string[];
  nickname?: string;
  decay_horizon?: number | null;
  min_warmup_bars?: number | null;
  requires_sector?: boolean;
}

export interface AlphaListResponse {
  status: string;
  alphas: AlphaSummary[];
  total: number;
  returned: number;
  truncated: boolean;
}

export interface AlphaDetail {
  id: string;
  zoo: string;
  module_path?: string;
  meta: Record<string, unknown>;
}

export interface AlphaDetailResponse {
  status: string;
  alpha: AlphaDetail;
  source_code: string;
}

export interface AlphaBenchRequest {
  costs?: { capital: number; borrow_rate: number };
  request_id?: string;
  zoo: string;
  universe: string;
  period: string;
  top?: number;
  alpha_id?: string;
}

export interface AlphaReadiness {
  universes: Record<string, { ready: boolean; reason: "public_data" | "tushare_ready" | "tushare_token_missing" | "tushare_dependency_missing" | "single_asset"; description?: string; metadata_tag: string }>;
  zoo_counts: Record<string, number>;
}

export interface AlphaProgress { n_done: number; n_total: number; current_alpha_id?: string; stage?: "loading_data" | "preparing_returns" | "computing" }
export interface AlphaJobSnapshot<T> { job_id: string; status: "queued" | "running" | "done" | "error"; progress: AlphaProgress; result: T | null; error: string | null }

export interface AlphaBenchTopRow {
  id: string;
  ic_mean: number;
  ir: number;
  theme: string[];
  formula_latex: string;
  category: "alive" | "reversed" | "dead";
}

export interface AlphaDataMeta {
  cost_replay?: {
    alpha_id: string;
    gross_return: number;
    net_return: number;
    capped_orders: number;
    locates?: Array<Record<string,string | number | boolean | null>>;
  };
  fetched_instruments?: number;
  requested_instruments?: number;
  missing_instruments?: string[];
  survivorship_bias?: boolean;
  degraded?: boolean;
}

export interface AlphaBenchResult {
  n_alphas_tested?: number;
  meta?: AlphaDataMeta;
  alive: number;
  reversed: number;
  dead: number;
  skipped?: number;
  top5_by_ir: AlphaBenchTopRow[];
  dead_examples: AlphaBenchTopRow[];
  by_theme: Record<string, { alive: number; reversed: number; dead: number }>;
}

export interface AlphaCompareRequest {
  request_id?: string;
  alpha_ids: string[];
  universe: string;
  period: string;
  /** One of: ir | ic_mean | ic_positive_ratio | ic_count (default ir). */
  sort?: string;
}

export interface AlphaCompareRow {
  rank: number;
  id: string;
  zoo: string;
  ic_mean: number;
  ic_std: number;
  ir: number;
  ic_positive_ratio: number;
  ic_count: number;
  /** `delta_<sort>_vs_best` — gap to the top-ranked alpha on the active metric. */
  [deltaKey: string]: number | string;
}

export interface AlphaCompareSkip {
  id: string;
  reason: string;
}

export interface AlphaCompareResult {
  meta?: AlphaDataMeta;
  universe: string;
  period: string;
  sort: string;
  n_compared: number;
  n_skipped: number;
  winner: string;
  ranking: AlphaCompareRow[];
  skipped: AlphaCompareSkip[];
}

// --- Trade plan widget (OpenAlgo / trade-stack) ---

export interface TradePlanScenario {
  name: string;
  probability?: number | string;
  trigger?: string;
  strategy_hint?: string;
}

export interface TradePlanRecommended {
  name?: string;
  tier?: string;
  score?: number;
  rationale?: string;
  legs?: TradePlanLeg[];
  target?: number;
  stop?: number;
  max_profit?: number;
  max_loss?: number;
  net_max_profit?: number;
  net_max_loss?: number;
  /** The side has no bound; the max figure is then only the P&L at the chart's edge. */
  unlimited_profit?: boolean;
  unlimited_loss?: boolean;
}

export interface RankedStrategy {
  name?: string;
  tier?: string;
  score?: number;
  rationale?: string;
  max_profit?: number;
  max_loss?: number;
  net_max_profit?: number;
  net_max_loss?: number;
}

export interface TradePlanStrategyVariant {
  recommended?: TradePlanRecommended;
  payoff?: TradePlanWidget["payoff"];
  charges?: TradePlanWidget["charges"];
  payoff_over_time?: { samples?: Array<{ days_to_expiry?: number; pnl: number; net_pnl?: number }> };
  implementation_steps?: TradePlanWidget["implementation_steps"];
}

export interface TradePlanLeg {
  side?: string;
  symbol?: string;
  quantity?: number;
  price?: number;
  strike?: number;
  option_type?: string;
  /** Set on a calendar's legs; absent means the plan's expiry. */
  expiry?: string;
}

export interface TradePlanStaleness {
  status: "fresh" | "stale" | "broken" | "monitor_off" | string;
  reasons?: string[];
  spot_drift_pct?: number | null;
}

export interface TradePlanLiveContext {
  spot?: number | null;
  plan_spot?: number | null;
  fetched_at?: string;
}

export interface PlanContextResponse {
  ticker?: string;
  monitor_enabled: boolean;
  staleness?: TradePlanStaleness;
  live_context?: TradePlanLiveContext;
  material_news_count?: number | null;
  open_position?: boolean;
}

export type WidgetPresentationMode =
  | "options_strategy"
  | "index_outlook"
  | "stock_trade";

export interface NewsScenarioDateRange {
  start?: string;
  end?: string;
}

export interface NewsScenarioPathPoint {
  day?: number;
  date?: string;
  spot?: number;
  return_pct?: number;
}

export interface NewsScenarioBaseline {
  spot?: number | null;
  expected_return_pct?: number | null;
  bottom_up_return_pct?: number | null;
  macro_delta_pct?: number | null;
  range?: { low?: number; high?: number };
  path?: NewsScenarioPathPoint[];
  equation_ref?: { bottom_up?: number; macro_delta?: number; overlay?: number | null };
}

export interface NewsScenarioOutcome {
  id?: string;
  label?: string;
  intensity?: string;
  probability_hint?: string;
  expected_return_pct?: number | null;
  macro_delta_pct?: number | null;
  bottom_up_return_pct?: number | null;
  range?: { low?: number; high?: number };
  path?: NewsScenarioPathPoint[];
  contributors?: Array<Record<string, unknown>>;
  factor_overrides_applied?: Record<string, unknown>;
}

export interface NewsScenarioFanBand {
  low?: number | null;
  high?: number | null;
  low_path?: NewsScenarioPathPoint[];
  high_path?: NewsScenarioPathPoint[];
}

export interface NewsFactorScenarioTimelineResponse {
  status: string;
  ticker?: string;
  factor_id?: string;
  shock_pct?: number;
  message?: string;
  baseline?: NewsScenarioBaseline;
  outcomes?: NewsScenarioOutcome[];
  fan_band?: NewsScenarioFanBand;
}

export interface NewsScenarioSessionRequest {
  ticker?: string;
  pipeline_as_of: string;
  horizon_days?: number;
  session_id?: string | null;
}

export interface NewsScenarioSessionPatchRequest {
  date_range?: NewsScenarioDateRange | null;
  selected_outcome_id?: string | null;
  active_draft_id?: string | null;
  active_scenario_id?: string | null;
}

export interface NewsScenarioSessionResponse {
  status: string;
  session_id: string;
  pipeline_as_of: string;
  ticker: string;
  message?: string;
}

export interface NewsEventScenarioResponse {
  status: string;
  ticker: string;
  scenario?: Record<string, unknown> | null;
  scenarios?: Array<Record<string, unknown>>;
  message?: string;
}

export interface ExternalPredictionTarget {
  low?: number | null;
  mid?: number | null;
  high?: number | null;
}

export interface ExternalPredictionProvenance {
  /** Placeholder of a source no refresh has reached yet. */
  never_fetched?: boolean;
  url?: string;
  title?: string;
  snippet?: string;
  summary?: string;
  horizon_days?: number;
  thumbnail_url?: string;
  thumbnail_path?: string;
  artifact_run_id?: string;
  page_kind?: string;
  fetch_method?: string;
  navigation_mode?: string;
  forecast_section?: string;
  forecast_heading?: string;
  horizon_window?: string;
  regex_style?: string;
  horizon_match?: {
    selected_days?: number;
    target_days_ahead?: number | null;
    in_window?: boolean | null;
    soft_mismatch?: boolean;
  };
  last_refresh_attempt?: {
    at?: string;
    fetch_status?: string;
    error_message?: string;
    search_trigger?: string;
    search_attempted?: boolean;
    urls_tried?: string[];
  };
  [key: string]: unknown;
}

export interface ExternalPredictionRecord {
  source_id: string;
  /** The server's one horizon verdict (D398): true = stated target date fits the snapshot's horizon window, false = outside it, null/absent = no date stated. */
  horizon_fit?: boolean | null;
  symbol?: string;
  horizon_days?: number;
  as_of?: string;
  published_at?: string;
  spot_at_fetch?: number | null;
  target?: ExternalPredictionTarget;
  target_date?: string;
  direction?: "bullish" | "bearish" | "neutral";
  expected_return_pct?: number | null;
  rationale_bullets?: string[];
  confidence?: "high" | "medium" | "low";
  provenance?: ExternalPredictionProvenance;
  extraction?: { model?: string; extracted_at?: string };
  fetch_status?: "ok" | "stale" | "not_found" | "error";
  error_message?: string;
}

export interface NavigationTrace {
  steps?: Array<{ action?: string; url?: string; text?: string }>;
  final_url?: string;
  approved_by?: string;
  stale?: boolean;
  created_at?: string;
  last_success_at?: string;
}

export interface ExternalPredictionSource {
  id: string;
  display_name: string;
  kind?: "media" | "broker" | "global_bank" | "derived";
  fetch_strategy?: "crawl_exploratory" | "api_derived" | "structured_scrape" | "search_syndicated";
  search_queries?: string[];
  domains?: string[];
  entry_urls?: string[];
  saved_paths?: Record<string, NavigationTrace>;
  approved_paths?: Record<string, NavigationTrace>;
  watchlisted?: boolean;
  discovered_at?: string | null;
  added_by?: "seed" | "user" | "discover";
  removable?: boolean;
}

export interface ExternalPredictionSourceHealth {
  source_id: string;
  display_name: string;
  kind?: string;
  fetch_strategy?: string;
  last_success_at?: string;
  status: "available" | "stale" | "error" | "unknown";
  last_error_code?: string;
}

export interface ExternalPredictionSnapshot {
  symbol?: string;
  horizon_days?: number;
  fetched_at?: string;
  refresh_completed_at?: string;
  cache_ttl_hours?: number;
  is_stale?: boolean;
  sources?: ExternalPredictionSource[];
  predictions?: ExternalPredictionRecord[];
  internal_forecast?: Record<string, unknown> | null;
  sources_ok?: number;
  sources_error?: number;
  sources_not_found?: number;
  had_errors?: boolean;
  refresh_attempt_failures?: number;
  source_health?: ExternalPredictionSourceHealth[];
}

export interface ExternalPredictionsResponse {
  status: string;
  ticker: string;
  snapshot?: ExternalPredictionSnapshot | null;
  message?: string;
}

export interface ExternalPredictionsRefreshStartResponse {
  status: string;
  job_id: string;
  job_status: string;
  reused?: boolean;
}

export interface ExternalPredictionsRefreshJobSnapshot {
  job_id: string;
  status: string;
  ticker?: string;
  horizon_days?: number;
  created_at?: string | null;
  error?: string | null;
  logs?: PipelineLogEntry[];
  snapshot?: ExternalPredictionSnapshot | null;
}

export interface ExternalPredictionsRefreshActiveResponse {
  status: string;
  job?: ExternalPredictionsRefreshJobSnapshot | null;
}

export interface ExternalPredictionsRefreshJobResponse {
  status: string;
  job?: ExternalPredictionsRefreshJobSnapshot | null;
}

export interface ExternalPredictionSourcesResponse {
  status: string;
  ticker: string;
  sources?: ExternalPredictionSource[];
  candidates?: Array<Record<string, unknown>>;
  message?: string;
}

export interface ExternalPredictionSourceRequest {
  id?: string;
  display_name: string;
  domains?: string[];
  entry_urls?: string[];
  search_queries?: string[];
  kind?: string;
}

export interface TradePlanWidget {
  type: "trade_plan.widget";
  widget_id: string;
  widget_kind?: string;
  presentation_mode?: WidgetPresentationMode;
  widget_intent?: string;
  asset_type?: "options" | "stock" | "index";
  underlying: string;
  instrument_type?: string;
  market?: string;
  spot?: number | null;
  expiry?: string;
  /** The strikes the plan's chain lists for `expiry`; absent or empty = not known. */
  listed_strikes?: number[];
  agent_recommended_strategy?: string;
  strategy_variants?: Record<string, TradePlanStrategyVariant>;
  prediction?: {
    view?: string;
    iv_regime?: string;
    confidence?: number;
    horizon_days?: number;
    expected_return_pct?: number;
    range?: { low?: number; high?: number };
    provenance?: {
      direction?: string;
      range?: string;
      targets?: string;
      debate_as_of?: string;
      quant_source?: string;
    };
    signals?: Record<string, unknown>;
  };
  scenarios?: TradePlanScenario[];
  ranked_strategies?: RankedStrategy[];
  recommended?: TradePlanRecommended;
  browse_summary?: { spot?: number };
  payoff?: {
    samples?: Array<{ spot: number; pnl: number; net_pnl?: number }>;
    gross_max_profit?: number;
    gross_max_loss?: number;
    net_max_profit?: number;
    net_max_loss?: number;
    breakevens?: unknown;
  };
  payoff_over_time?: { samples?: Array<{ days_to_expiry?: number; pnl: number; net_pnl?: number }> };
  charges?: {
    per_leg?: Array<Record<string, unknown>>;
    net_debit_credit?: number;
    round_trip_charges?: number;
    total?: Record<string, unknown>;
  };
  implementation_steps?: Array<{
    step?: number;
    action?: string;
    description?: string;
    mcp_tool?: string | null;
    payload?: Record<string, unknown>;
  }>;
  plan_status?: "ready" | "partial" | "incomplete" | string;
  data_warnings?: string[];
  /** Index plans: plain lines on how news moved this forecast. */
  news_influence?: string[];
  staleness?: TradePlanStaleness;
  live_context?: TradePlanLiveContext;
  error?: string;
  regime?: Record<string, unknown>;
  factor_explanation?: {
    method?: string;
    macro_delta_pct?: number;
    contributors?: Array<Record<string, unknown>>;
  };
  factor_sensitivity?: Array<Record<string, unknown>>;
  event_impact_curves?: Array<Record<string, unknown>>;
  constituent_signals?: Array<Record<string, unknown>>;
  accuracy?: Record<string, unknown>;
  meta?: {
    /** A news scenario run's own warnings and failed outcomes. */
    scenario_warnings?: string[];
    scenario_errors?: string[];
    strategy_builder_url?: string;
    strategy_builder_pnl_url?: string;
    strategy_builder_execute_url?: string;
    superseded?: boolean;
    revision_source?: "bootstrap" | "user_guidance" | "watcher" | string;
  };
  date_range?: NewsScenarioDateRange;
  event?: Record<string, unknown>;
  baseline?: NewsScenarioBaseline;
  outcomes?: NewsScenarioOutcome[];
  fan_band?: NewsScenarioFanBand;
  selected_outcome_id?: string | null;
  scenario_id?: string;
  pipeline_as_of?: string;
  agent_capabilities?: {
    widgets?: boolean;
    payoff?: boolean;
    charges?: boolean;
    execution?: boolean;
    index_outlook?: boolean;
  };
}

export interface ExecuteTradeBasketRequest {
  widget_id?: string;
  orders?: Array<Record<string, unknown>>;
  strategy?: string;
  /** The mode the confirm dialog showed; the server refuses (409) if it changed. */
  confirmed_mode: "paper" | "live";
}

export interface ExecuteTradeBasketResponse {
  status: string;
  results?: Array<Record<string, unknown>>;
  message?: string;
  execution_mode?: string;
}

export interface TradeChargesRequest {
  legs: Array<Record<string, unknown>> | TradePlanLeg[];
  spot?: number;
  broker_preset?: string;
  include_exit?: boolean;
}

export interface TradeChargesResponse {
  status: string;
  charges?: TradePlanWidget["charges"];
  message?: string;
}

export interface TradeExecutionMode {
  mode: "paper" | "live" | string;
  analyze_mode: boolean;
  paper_env: boolean;
  live_allowed?: boolean;
  switch_url?: string;
  /** A live strategy-module run is open and sends real orders. null = unreadable. */
  live_strategy?: boolean | null;
}

export interface PlanPrediction {
  view?: string | null;
  iv_regime?: string | null;
  confidence?: number | null;
  expected_move_pct?: number | null;
  expected_return_pct?: number | null;
  bottom_up_return_pct?: number | null;
  macro_delta_pct?: number | null;
  /** p10/p90 = expected ± `half_width_pct` (D401: the 80% split-conformal quantile of the walk-forward OOS error, or the
   * documented prior when fewer than 20 evaluations: `band_source` "walk_forward_oos" | "prior"). Both are absent on an
   * artifact written before D401. `confidence` is the ridge R² clamped to 0.35-0.95, NOT the band's coverage. */
  range?: { low?: number; high?: number; confidence?: number; half_width_pct?: number; band_source?: "walk_forward_oos" | "prior" | string } | null;
  /** Model features the live snapshot lacked, read at their training mean (D410); absent on an older artifact. */
  model_missing_features?: string[];
  /** Live inputs more than 8 training standard deviations off (a wrong unit or a broken feed), largest first. */
  model_out_of_distribution?: Array<{ feature: string; z: number }>;
  /** `direction` is "debate" only when the debate stated a return or a confidence (it moved the headline), else "quant". */
  provenance?: { direction?: "debate" | "quant" | string; debate_as_of?: string | null } & Record<string, unknown>;
  /** The agent debate's own parsed figures: null = the debate did not state one (the merge then uses the quant value). */
  debate?: { expected_return_pct?: number | null; direction_confidence?: number | null; view?: string | null } | null;
  /** Real day-by-day p10/p50/p90 NIFTY level band, GBM-calibrated from `range`'s own
   * ±half-width terminal endpoints — see `compute_daily_range_band` in predictor.py. One row
   * per trading day 0..horizon.days; absent on artifacts predating this field. */
  daily_range_band?: Array<{ days_ahead: number; p10: number; p50: number; p90: number }>;
  /** Real multi-horizon forecast fan (`nifty_forecast_fan.forecast_nifty_fan()`,
   * independently retrained per horizon — not `daily_range_band`'s GBM interpolation),
   * loaded from the most recently persisted `append_prediction_fan()` ledger rows. Sparser
   * (one point per fan horizon: 1/3/5/10/14/21 trading days by default, not one per day) but
   * real. Absent when no fan has ever been persisted for this ticker. See
   * .claude/backlog/items/2026-08-26-wire-nifty-forecast-fan-into-consumers.md. */
  forecast_fan?: {
    fan_id: string;
    predicted_at: string;
    /** True when this fan predates the headline (a light refresh does not rebuild it): the UI must not present it as current. */
    fan_stale?: boolean;
    fan_as_of?: string | null;
    band: Array<{ days_ahead: number; p10: number; p50: number; p90: number }>;
    /** The second-most-recently-persisted fan (same shape), or `null` when this is the only
     * fan ever persisted for this ticker. A genuine "how has the model's own uncertainty
     * band moved since the prior run" comparison — never a synthetic/fabricated lookup. See
     * `load_latest_fan_band()` in nifty_forecast_fan.py. */
    previous?: {
      fan_id: string;
      predicted_at: string;
      band: Array<{ days_ahead: number; p10: number; p50: number; p90: number }>;
    } | null;
  } | null;
  equation?: {
    form?: string;
    coefficients?: Record<string, number>;
    intercept?: number;
    r2_walk_forward?: number;
  } | null;
  top_drivers?: Array<Record<string, unknown>>;
  pcr?: number | null;
  source?: string | null;
  reconciled_with_scenarios?: boolean;
  /** "model" or "no_model_edge" (the macro head is unserved: the headline is overlays plus the scenario table, not a model forecast); absent = unknown. */
  headline_basis?: "model" | "no_model_edge" | null;
  model_view_available?: boolean;
  scenario_anchor_return_pct?: number | null;
  raw_expected_return_pct?: number | null;
  raw_macro_delta_pct?: number | null;
  reconciliation_blend?: { model_weight?: number; scenario_weight?: number };
  momentum_coverage?: { with_momentum?: number; total?: number; coverage_pct?: number };
  direction_hit_rate_oos?: number | null;
  direction_hit_rate_walk_forward?: number | null;
  direction_model_score?: number | null;
  direction_confidence?: number | null;
  direction_confidence_raw?: number | null;
  direction_view?: string | null;
  direction_eval_count?: number | null;
  sign_conflict?: boolean;
  debate_merged?: boolean;
  quant?: {
    expected_return_pct?: number | null;
    macro_delta_pct?: number | null;
    view?: string | null;
  } | null;
  data_quality_warning?: {
    gate?: string;
    min_pct?: number | null;
    threshold_pct?: number | null;
    message?: string;
    macro_trust_multiplier?: number | null;
  } | null;
  flow_coverage?: {
    passes_gate?: boolean;
    min_pct?: number | null;
  } | null;
  cause_stress_index?: number | null;
  cause_stress_label?: string | null;
  channel_attribution?: Record<string, number> | null;
}

export interface IndexGlobalFactor {
  factor?: string;
  label?: string;
  value?: number;
  z_score?: number | null;
  source?: string;
  /** The day the reading is of (not the day of the run). */
  effective_date?: string | null;
}

export interface IndexFactorContributor {
  factor?: string;
  label?: string;
  contribution_pct?: number;
  share_of_macro?: number;
  index_points?: number;
  marginal_impact_pct?: number;
  contribution_index_pts?: number;
  value?: number;
  share_of_total_equation?: number;
  correlation_caveat?: boolean;
}

export interface IndexScenario {
  event?: string;
  outcome?: string;
  label?: string;
  description?: string;
  index_range?: number[];
  probability?: number;
  midpoint_return_pct?: number;
}

export interface IndexUpcomingEvent {
  date?: string;
  days_from_now?: number;
  event_type?: string;
  label?: string;
  symbol?: string;
  weight?: number;
  sector?: string;
  impact?: string;
  category?: string;
}

export interface IndexUpcomingEventOutcome {
  reference_date?: string;
  reference_close?: number;
  outcome_date?: string;
  outcome_close?: number;
  return_pct?: number;
  session_lag?: number;
}

export interface HistoricalUpcomingEvent extends IndexUpcomingEvent {
  market_outcome?: IndexUpcomingEventOutcome | null;
}

export interface HistoricalUpcomingEventsResponse {
  status: string;
  events: HistoricalUpcomingEvent[];
  message?: string;
}

export interface IndexSimulationResult {
  expected_return_pct?: number;
  baseline_return_pct?: number;
  macro_delta_pct?: number;
  bottom_up_return_pct?: number;
  index_level?: number;
  baseline_index_level?: number;
  horizon_days?: number;
  range?: { low?: number; high?: number };
  view?: string;
  factor_explanation?: { contributors?: IndexFactorContributor[] };
  baseline_factor_explanation?: { contributors?: IndexFactorContributor[] };
  factor_sensitivity?: Array<Record<string, unknown>>;
  factor_overrides?: Record<string, number>;
  cascade_applied?: CascadeAppliedRow[];
  cascade_method?: "heuristic" | "data_calibrated";
  cascade_regime?: "calm" | "elevated" | "crisis";
  cascade_calibration_as_of?: string | null;
  forecast_path?: ForecastPathPoint[];
}

export interface CascadeAppliedRow {
  factor?: string;
  before?: number;
  after?: number;
  reason?: string;
  source?: "heuristic" | "var" | "blended";
  var_implied_after?: number;
  heuristic_after?: number;
}

export interface CascadeCalibrationSummary {
  status?: string;
  as_of?: string;
  method?: string;
  regime?: "calm" | "elevated" | "crisis";
  blend_alpha?: number;
}

export interface ForecastPathPoint {
  day?: number;
  baseline_level?: number;
  scenario_level?: number;
  baseline_return_pct?: number;
  scenario_return_pct?: number;
}

export interface IndexRegime {
  label?: string;
  regime?: string;
  india_vix?: number;
  trend_20d?: string;
  [key: string]: unknown;
}

export interface SectorBreadth {
  mean_sentiment?: number | null;
  by_sector?: Record<string, number>;
  sector_count?: number;
  [key: string]: unknown;
}

export interface IndexAccuracy {
  /** The headline's own walk-forward score (track `headline_legacy`, D764); absent or null without a current board. */
  headline_walk_forward?: {
    direction_hit_rate?: number | null;
    direction_calls?: number;
    eval_count: number;
    hybrid_eval_count?: number | null;
    horizon_days?: number | null;
    /** share of the same calls where the market rose */
    up_rate?: number | null;
    independent_calls?: number | null;
    direction_ci_low?: number | null;
    direction_ci_high?: number | null;
  } | null;
  outcome_up_rate_walk_forward?: number | null;
  walk_forward_independent_calls?: number | null;
  walk_forward_direction_ci_low?: number | null;
  walk_forward_direction_ci_high?: number | null;
  // every number but the walk-forward one: live headline forecasts settled, one per IST issue day and horizon
  sample_count?: number;
  mae_pct?: number | null;
  mae_14d_pct?: number | null;
  direction_hit_rate?: number | null;
  direction_hit_rate_walk_forward?: number | null;
  direction_sample_count?: number | null;
  direction_hit_rate_14d?: number | null;
  range_held_rate?: number | null;
  range_sample_count?: number;
  range_independent_count?: number | null;
  direction_independent_count?: number | null;
  direction_ci_low?: number | null;
  direction_ci_high?: number | null;
  direction_independent_count_14d?: number | null;
  direction_ci_low_14d?: number | null;
  direction_ci_high_14d?: number | null;
  overdue_ungraded_count?: number | null;
  direction_sample_count_14d?: number | null;
  outcome_up_rate?: number | null;
  outcome_up_rate_14d?: number | null;
  mae_zero_pct?: number | null;
  mae_zero_14d_pct?: number | null;
  /** The settled headline rows split by what stood behind the number: a model, or `no_model_edge` (D539). */
  by_headline_basis?: Record<
    string,
    { sample_count: number; mae_pct?: number | null; direction_hit_rate?: number | null; direction_sample_count?: number | null }
  >;
  window_days?: number;
  retrained?: boolean;
  [key: string]: unknown;
}

export interface ConstituentEvent {
  symbol?: string;
  company?: string;
  type?: string;
  purpose?: string;
  description?: string;
  date?: string;
  source?: string;
}

export interface ConstituentFactor {
  type?: string;
  factor?: string;
  macro_link?: string;
  score?: number;
  headline?: string;
  date?: string;
  impact?: string;
  event?: string;
  note?: string;
  source?: string;
}

export interface ConstituentSignal {
  symbol?: string;
  weight?: number;
  sector?: string;
  sentiment_score?: number | null;
  contribution_to_index_pct?: number | null;
  events?: ConstituentEvent[];
  factors?: ConstituentFactor[];
  [key: string]: unknown;
}

export interface IndexPredictionArtifact extends Omit<HubPlanArtifact, "regime" | "accuracy"> {
  asset_type?: "index";
  spot_source?: string | null;
  spot_error?: string | null;
  /** A full run or light refresh that failed AFTER `as_of`: this forecast is not the latest attempt. */
  newer_run_failed?: { at: string; error: string } | null;
  constituents_as_of?: string | null;
  news_influence?: string[];
  horizon?: { name?: string; days?: number };
  regime?: IndexRegime;
  global_factors?: IndexGlobalFactor[];
  sector_breadth?: SectorBreadth;
  factor_explanation?: {
    contributors?: IndexFactorContributor[];
    method?: string;
    macro_delta_pct?: number;
    ridge_macro_delta_pct?: number;
    attribution_rescaled?: boolean;
    attribution_disclaimer?: string;
    multicollinearity_warning?: boolean;
    channel_attribution?: Record<string, number> | null;
    correlated_pairs?: Array<{
      factor_a?: string;
      factor_b?: string;
      correlation?: number;
    }>;
  };
  factor_sensitivity?: Array<Record<string, unknown>>;
  event_impact_curves?: Array<Record<string, unknown>>;
  upcoming_events?: IndexUpcomingEvent[];
  constituent_signals?: ConstituentSignal[];
  top_factors?: IndexFactorContributor[];
  accuracy?: IndexAccuracy;
  cascade_calibration?: CascadeCalibrationSummary;
  event_overlay?: {
    return_pct?: number;
    future_events?: { return_pct?: number };
    scenario_expected_value?: { return_pct?: number };
    active_topics?: Array<{ topic?: string; contribution_pct?: number; sample_count?: number }>;
    method?: string;
    calibration_as_of?: string;
  };
  news_shock_calibration?: {
    news_event_features_status?: string;
    news_event_overlay_status?: string;
    reconciled_total?: number;
    topics?: Record<
      string,
      {
        sample_count?: number;
        median_calibration_error?: number;
        calibrated_shock_pct?: number;
        overlay_eligible?: boolean;
      }
    >;
  };
  stage_errors?: string[];
  pipeline_log?: PipelineLogEntry[];
  warnings?: string[];
}

export interface PipelineLogEntry {
  stage: string;
  message: string;
  level: string;
  detail?: Record<string, unknown>;
  at: string;
}

export interface IndexFactorCatalogEntry {
  key: string;
  label: string;
  category: string;
  source: string;
  role: string;
  data_quality?: string | null;
}

export interface IndexFactorCatalogResponse {
  status: string;
  macro_and_technical?: IndexFactorCatalogEntry[];
  bottom_up?: IndexFactorCatalogEntry[];
  constituent_research?: IndexFactorCatalogEntry[];
  constituent_market_data?: IndexFactorCatalogEntry[];
  news_and_sentiment?: IndexFactorCatalogEntry[];
  derivatives?: IndexFactorCatalogEntry[];
  pipeline_modules?: IndexFactorCatalogEntry[];
  model_layers?: IndexFactorCatalogEntry[];
  total_macro_keys?: number;
  message?: string;
}

export interface IndexPredictionResponse {
  status: string;
  ticker?: string;
  artifact?: IndexPredictionArtifact | null;
  message?: string;
}

export interface RunIndexPredictionRequest {
  ticker?: string;
  horizon_days?: number;
  refresh_constituents?: boolean;
  run_forecast_lab?: boolean;
}

export interface IndexForecastLabResponse {
  status: string;
  ticker?: string;
  result?: Record<string, unknown> | null;
  message?: string;
  artifact?: IndexPredictionArtifact | null;
}

export interface IndexPredictionRunStartResponse {
  status: string;
  job_id: string;
  job_status: string;
  reused?: boolean;
}

export interface IndexPredictionRunJobSnapshot {
  job_id: string;
  status: string;
  ticker?: string;
  horizon_days?: number | null;
  refresh_constituents?: boolean;
  run_forecast_lab?: boolean;
  created_at?: string | null;
  error?: string | null;
  warnings?: string[];
  logs?: PipelineLogEntry[];
  artifact?: IndexPredictionArtifact | null;
  current_stage?: string | null;
  last_log_at?: string | null;
  last_log_message?: string | null;
  stage_elapsed_ms?: number | null;
  current_track_id?: string | null;
}

export interface IndexPredictionRunActiveResponse {
  status: string;
  job?: IndexPredictionRunJobSnapshot | null;
}

export interface IndexPredictionRunJobResponse {
  status: string;
  job?: IndexPredictionRunJobSnapshot | null;
}

export interface StartRecordingRequest {
  underlyings?: string[];
  equities?: string[];
  /** @deprecated Kept for callers that haven't migrated yet. Ignored
   * when ``category_intervals`` is provided. */
  poll_interval_s?: number;
  category_intervals?: Record<string, number>;
  equity_intervals?: Record<string, number>;
  ws_throttle_hz?: number | null;
  historical_config?: { interval: string; lookback_days: number } | null;
  wait_for_open?: boolean;
}

export interface AutoRecordRequest {
  enabled: boolean;
  underlyings?: string[];
  equities?: string[];
  /** @deprecated Kept for callers that haven't migrated yet. Ignored
   * when ``category_intervals`` is provided. */
  poll_interval_s?: number;
  category_intervals?: Record<string, number>;
  equity_intervals?: Record<string, number>;
  ws_throttle_hz?: number | null;
  historical_config?: { interval: string; lookback_days: number } | null;
}

export interface AutoRecordStatusResponse {
  status: string;
  enabled: boolean;
  config: Record<string, unknown> | null;
  updated_at: string | null;
  active_job_id: string | null;
  active_job_status: string | null;
}

export interface RecordingRunStartResponse {
  status: string;
  job_id: string;
  job_status: string;
  reused?: boolean;
}

export interface RecordingResult {
  session_date: string;
  underlyings: string[];
  stopped_reason: string;
  cycles: number;
  errors: string[];
}

export interface RecordingJobSnapshot {
  job_id: string;
  status: string;
  underlyings?: string[];
  /** @deprecated Reflects whichever request created the job. Ignored
   * when ``category_intervals`` is set. */
  poll_interval_s?: number;
  category_intervals?: Record<string, number> | null;
  ws_throttle_hz?: number | null;
  wait_for_open?: boolean;
  // Phase C: ISO timestamp of the scheduled wake deadline when the
  // recorder is in ``waiting_for_open`` state. Surfaced by the API so
  // the Simulator can render "Next open at HH:MM IST" without
  // relying on the log-entry fallback.
  next_open_at?: string | null;
  created_at?: string | null;
  session_date?: string | null;
  error?: string | null;
  logs?: PipelineLogEntry[];
  result?: RecordingResult | null;
  last_log_at?: string | null;
  last_log_message?: string | null;
  session_pct_complete?: number | null;
}

export interface RecordingActiveResponse {
  status: string;
  job?: RecordingJobSnapshot | null;
}

export interface RecordingJobResponse {
  status: string;
  job?: RecordingJobSnapshot | null;
}

export interface RecordingSessionsResponse {
  status: string;
  sessions: string[];
}

export interface ConstituentInfo {
  symbol: string;
  name: string;
  sector: string;
  weight: number | null;
}

export interface RecordingConstituentsResponse {
  status: string;
  constituents: ConstituentInfo[];
}

export interface StartReplayRequest {
  speed?: number;
  loop?: boolean;
  end_date?: string;
}

export interface ReplayStatusResponse {
  status: string;
  message?: string | null;
  replay?: Record<string, unknown> | null;
}

export interface ReplayCalendarDay {
  date: string;
  has_nifty: boolean;
  has_banknifty: boolean;
  has_sensex: boolean;
  nifty_rows: number;
  banknifty_rows: number;
  sensex_rows: number;
}

export interface ReplayCalendarResponse {
  status: string;
  days: ReplayCalendarDay[];
  underlyings: string[];
  // false when OPENALGO_SIMULATOR_CONTROL_TOKEN isn't configured — a
  // distinct, expected "not set up yet" state, not a fetch failure. Absent
  // (undefined) on older backends; treat that as configured.
  configured?: boolean;
  message?: string;
}

// ============================================================
// /trade/hub/stock_history/* — market data, macro factors,
// index history, constituents. Added by Phase 8 of the
// stock_history refactor; mirrors the backend response models.
// ============================================================

/**
 * `hub_news_pipeline_status()` — carried as `HubStatus.news_pipeline` on every /trade/hub/status
 * call. Typed field by field so a backend rename breaks the build instead of silently emptying
 * a panel (2026-09-07-hub-news-pipeline-status-transported-unrendered).
 *
 * Rendered by: `factor_registry_gaps` → Pipeline-view tab badge (Hub.tsx); `llm_wiki`,
 * `distilled_event_count`, `relevance_gate_enabled` → `NewsPipelineStatusStrip`.
 * Deliberately NOT rendered from here: `pipeline_paused`/`pause_reason`/`migration`/`worker_last`
 * — the Hub page already shows those from `news_staging`/`gates`/`news_events_migration`; the
 * copies here exist for the ingest/verify-script callers of the same function.
 */
export interface HubNewsPipelineStatus {
  ticker?: string;
  ssot?: string;
  /** "summary" on the 30s poll (no network); "full" adds the LLM-Wiki probes. */
  detail?: "summary" | "full";
  omitted_blocks?: string[];
  entity_pipeline_enabled?: boolean;
  pipeline_paused?: boolean;
  pause_reason?: string;
  minimax_configured?: boolean;
  generative_adapter_configured?: boolean;
  staging?: Record<string, unknown>;
  discarded_count?: number;
  relevance_gate_enabled?: boolean;
  distilled_event_count?: number;
  worker_last?: Record<string, unknown>;
  /** Tickers whose last drains deferred every ref: the model is down. */
  drain_stalled?: string[];
  market_context?: Record<string, unknown>;
  migration?: { needed?: boolean; state?: Record<string, unknown> };
  factor_registry_gaps?: {
    pending_count?: number;
    accepted_count?: number;
    ignored_count?: number;
    error?: string;
  };
  llm_wiki?: {
    base_url?: string;
    project_dir?: string;
    project_id?: string;
    /** Summary mode: `{probed: false, reason}` — "not checked", not "down". */
    health?: { probed?: boolean; reason?: string; ok?: boolean; reachable?: boolean; error?: string };
    path_alignment?: {
      aligned?: boolean;
      expected_path?: string;
      registered_path?: string;
      project_name?: string;
      project_id?: string;
      current?: boolean;
    };
    embedding_available?: boolean;
    cluster_backend?: string | null;
    local_source_md_count?: number;
    raw_sources_dir?: string;
    wiki_page_count?: number;
    registered_source_count?: number;
    unresolved_reviews_count?: number;
    unresolved_reviews_count_capped?: boolean;
    search_probe?: { ok?: boolean; mode?: string; hits?: number; token_hits?: number; vector_hits?: number };
    setup_hint?: string;
  };
  error?: string;
}

export interface HubMarketDataSpot {
  symbol: string;
  exchange: string;
  ltp: number;
  prev_close?: number | null;
  bid?: number | null;
  ask?: number | null;
  volume?: number | null;
  source: string;
  as_of: string;
}

export interface HubMarketDataTicksResponse {
  status: string;
  symbol: string;
  exchange: string;
  source: string;
  ticks: Array<{
    ts: string;
    symbol: string;
    exchange: string;
    price: number;
    volume?: number | null;
    open?: number | null;
    high?: number | null;
    low?: number | null;
    oi?: number | null;
    source?: string;
  }>;
  error?: string | null;
}

export interface HubMarketDataSpotResponse {
  status: string;
  symbol: string;
  exchange: string;
  spot?: HubMarketDataSpot | null;
  // Whether the underlying's real trading session is open right now. `null`
  // when the backend's own check failed (don't claim either state then).
  // Always absent/null on replay responses — replay has its own clock.
  session_open?: boolean | null;
  error?: string | null;
}

export interface HubMarketDataOptionChainLeg {
  last_price?: number;
  oi?: number;
  volume?: number;
  top_bid_price?: number;
  top_ask_price?: number;
  iv?: number;
  delta?: number;
  gamma?: number;
  theta?: number;
  vega?: number;
  /** An old price: the last one recorded, not one from now. */
  stale?: boolean;
}

export interface HubMarketDataOptionChainStrike {
  strike: number;
  ce?: HubMarketDataOptionChainLeg | null;
  pe?: HubMarketDataOptionChainLeg | null;
}

export interface HubMarketDataOptionChainResponse {
  status: string;
  underlying: string;
  exchange: string;
  expiry_date?: string | null;
  underlying_ltp?: number | null;
  underlying_prev_close?: number | null;
  strikes?: HubMarketDataOptionChainStrike[];
  source?: string;
  error?: string | null;
  synthetic?: boolean;
  quality_flags?: string[];
}

export interface HubMarketDataOptionExpiriesResponse {
  status: string;
  underlying: string;
  exchange: string;
  expiries?: string[];
  error?: string | null;
}

export interface HubMacroFactorPanelResponse {
  status: string;
  start: string;
  end: string;
  rows: Array<Record<string, number | string | null>>;
  columns: string[];
  error?: string | null;
}

export interface HubMacroFactorLatestResponse {
  status: string;
  day?: string | null;
  factors?: Record<string, number | null> | null;
  error?: string | null;
}

export interface HubMacroFactorDatesResponse {
  status: string;
  dates: string[];
  error?: string | null;
}

export interface HubIndexHistoryDaysResponse {
  status: string;
  symbol: string;
  exchange: string;
  days: string[];
  error?: string | null;
}

export interface HubIndexHistoryExpiriesResponse {
  status: string;
  symbol: string;
  exchange: string;
  expiries: string[];
  error?: string | null;
}

export interface HubIndexHistoryBar {
  ts_ist: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  trading_day: string;
  symbol: string;
  exchange: string;
  prev_close: number | null;
  bar_minutes: number;
  source: string;
}

export interface HubIndexHistoryBarsResponse {
  status: string;
  symbol: string;
  exchange: string;
  bars: HubIndexHistoryBar[];
  error?: string | null;
}

export interface HubReplayDayOverviewEquity {
  symbol: string;
  rows: number;
}

export interface HubReplayDayOverviewResponse {
  status: string;
  date: string;
  equities: HubReplayDayOverviewEquity[];
  options: Record<string, string[]>;
  macro_factor_keys: string[];
  constituents_available: boolean;
  error?: string | null;
}

export interface HubConstituentsPanelResponse {
  status: string;
  rows: Array<Record<string, number | string | null>>;
  error?: string | null;
}

// ============================================================
// /trade/hub/stock-history/coverage — per-week bucket availability
// gate for the stock_simulator. White cells in the UI = missing;
// click through to see the fetch_command for each missing bucket.
// ============================================================

export interface HubStockHistoryCoverageBucketStatus {
  bucket: string;
  present: boolean;
  rows?: number | null;
  location?: string | null;
  primary_source: string;
  fetch_command: string;
  fallback?: string | null;
}

export interface HubStockHistoryCoverageDay {
  day: string;
  /** A settled NSE session; a holiday or unsettled day carries no buckets. */
  is_session: boolean;
  is_complete: boolean;
  present: string[];
  missing: string[];
  buckets: Record<string, HubStockHistoryCoverageBucketStatus>;
}

export interface HubStockHistoryCoverageFetchJob {
  bucket: string;
  days: string[];
  primary_source: string;
  fetch_command: string;
  rationale: string;
}

export interface HubStockHistoryCoverageResponse {
  status: string;
  week_start: string;
  week_end: string;
  symbol: string;
  is_complete: boolean;
  missing_days: string[];
  bucket_labels: string[];
  days: HubStockHistoryCoverageDay[];
  fetch_list: HubStockHistoryCoverageFetchJob[];
  error?: string | null;
}

export interface HubStockHistoryBackfillResult {
  bucket: string;
  days: string[];
  status: string;
  rows_written: number;
  message: string;
  error?: string | null;
  duration_ms: number;
  handler_type: string;
  had_errors: boolean;
}

export interface HubStockHistoryBackfillSummary {
  week_start: string;
  week_end: string;
  symbol: string;
  had_errors: boolean;
  ok_count: number;
  failed_count: number;
  skipped_count: number;
  duration_ms: number;
  results: HubStockHistoryBackfillResult[];
}

export interface HubStockHistoryBackfillRunRequest {
  day: string;
  buckets: string[];
  symbol?: string;
  include_optional?: boolean;
}

export interface HubStockHistoryBackfillRun {
  run_id: string;
  stream_key: string;
  // A panel run has `day` + `buckets`; the daily coverage-sweep job's run has `week_start`, no
  // bucket filter (null = every bucket) and a budget.
  day: string | null;
  week_start: string | null;
  buckets: string[] | null;
  budget_seconds: number | null;
  symbol: string;
  include_optional: boolean;
  status: "running" | "done" | "error" | "cancelled";
  started_at: number;
  finished_at: number | null;
  error: string | null;
  summary:
    | (HubStockHistoryBackfillSummary & {
        coverage_after?: HubStockHistoryCoverageResponse | null;
      })
    | null;
}

export interface HubStockHistoryBackfillRunResponse {
  status: string;
  run: HubStockHistoryBackfillRun | null;
}

// /trade/markets/* — global-markets vertical (multi-country index/factor/flow/live-spot
// reads), fronting stock_simulator's `/history/{country}/...` routes. `country` is a
// market_registry code, e.g. "IN", "US", "CN", "JP", "RU", "ME", "LATAM".
export interface MarketRegistryEntry {
  code: string;
  currency: string;
  timezone: string;
  indices: string[];
}

export interface MarketRegistryResponse {
  status: string;
  markets: MarketRegistryEntry[];
}

export interface MarketIndexOhlcRow {
  day: string;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  volume: number | null;
  stale?: boolean;
}

export interface MarketIndexHistoryResponse {
  status: string;
  data: MarketIndexOhlcRow[];
}

export interface MarketLiveSpotResponse {
  status: string;
  data: {
    series: string;
    value: number | null;
    source: string;
    fetched_at: string;
    stale: boolean;
  };
}

export interface GlobalMacroRow {
  day: string;
  series: string;
  field: string;
  value: number | null;
  source: string;
}

export interface GlobalMacroHistoryResponse {
  status: string;
  data: GlobalMacroRow[];
}

export interface GlobalMacroUiCard {
  key: string;
  name: string;
  field: string;
  live_spot_series: string | null;
}

export interface GlobalMacroUiCardsResponse {
  status: string;
  data: {
    global: GlobalMacroUiCard[];
    currency: GlobalMacroUiCard[];
  };
}

export interface MarketPolicyFactorsResponse {
  status: string;
  data: Record<string, unknown>;
}

export interface MarketFlowOfFundsResponse {
  status: string;
  data: Record<string, unknown>;
}

// Raw per-period rows straight from `market_factor_catalog`'s economy-factor sources: IMF
// DataMapper/World Bank annual rows are `{"year": "2006", "value": 8.1}`; FRED monthly rows are
// `{"date": "2026-07-01", "value": "12.3"}` (value comes back as a string, and `"."` means a
// missing observation) — `get_economy_factor()` passes these straight through unnormalized, so
// the frontend has to handle both shapes/cadences itself rather than assume one.
export interface EconomyFactorRow {
  year?: string | number;
  date?: string;
  value: number | string | null;
  /** Set on a row that is not a realised value ("projected"/"partial"). */
  period_status?: string;
  [key: string]: unknown;
}

export interface MarketEconomyFactorResponse {
  status: string;
  data: EconomyFactorRow[];
}

// `sector_indices()` — a listing of index names a market has wired via TradingView, headline
// and sector alike (`kind` distinguishes them). Not OHLCV itself — pair a `name` with
// `getMarketIndexHistory(country, name)` to chart it.
export interface SectorIndexEntry {
  name: string;
  label: string;
  kind: "headline" | "sector";
}

export interface MarketSectorIndicesResponse {
  status: string;
  data: SectorIndexEntry[];
}

// `get_market_bundle()` — headline + sector index histories for a market in one call, replacing
// the per-index `getMarketIndexHistory` fan-out (`GlobalMarketsPanel`/`SectorIndicesPanel` used
// to fire one request per headline/sector index — up to ~15 for a market like US). `error` is
// set (and `rows` empty) when that one index's fetch failed, without failing the whole bundle.
export interface MarketBundleEntry {
  name: string;
  label: string;
  rows: MarketIndexOhlcRow[];
  error: string | null;
  refreshing?: boolean;
  saved?: boolean;
}

export interface MarketBundleResponse {
  status: string;
  data: {
    headline: MarketBundleEntry[];
    sectors: MarketBundleEntry[];
  };
}

// `top_constituents()` — live TradingView screener ranking by market cap. Real for IN/JP/ME/
// LATAM only; CN/RU/US 404 as "not sourced" (see market_factor_catalog.py's own gap notes).
export interface TopConstituentRow {
  symbol: string;
  name: string;
  close: number;
  market_cap_basic: number;
  sector: string;
  [key: string]: unknown;
}

export interface MarketTopConstituentsResponse {
  status: string;
  data: TopConstituentRow[];
}

export interface MarketFactorCoverageResponse {
  status: string;
  data: MarketFactorCoverageReport;
}

export interface MarketFactorEntry {
  market: string;
  name: string;
  category: string;
  cadence: string;
  status: string;
  source_note: string;
  gap_note?: string;
}

export interface MarketFactorCoverageReport {
  recorded: MarketFactorEntry[];
  sourced: MarketFactorEntry[];
  not_sourced: MarketFactorEntry[];
}

// Per-day cells carry `has_<index>: boolean` / `<index>_rows: number` for every index the
// market has (see `history_data.py`'s `get_market_replay_calendar` — keys are dynamic per
// country, so this is intentionally an index signature rather than named fields).
export interface MarketReplayCalendarDay {
  date: string;
  [key: string]: string | number | boolean;
}

export interface MarketReplayCalendarResponse {
  status: string;
  days: MarketReplayCalendarDay[];
  indices: string[];
  through?: string;
  session_dates?: string[];
  settled_session_dates?: string[];
}

export interface TickRecordingJob {
  job_id: string;
  kind: "fx" | "index";
  country: string | null;
  symbols: string[];
  interval_seconds: number;
  started_at: string;
  polls: number;
  errors: number;
  last_error: string | null;
}

export interface StartMarketTickRecordingRequest {
  kind: "fx" | "index";
  country?: string;
  symbols?: string[];
  interval_seconds: number;
}

export interface MarketTickRecordingStartResponse {
  status: string;
  job: TickRecordingJob;
}

export interface MarketTickRecordingStopResponse {
  status: string;
  job_id: string;
}

export interface MarketTickRecordingActiveResponse {
  status: string;
  jobs: TickRecordingJob[];
}

export interface ArmMultiMarketRequest {
  markets: string[];
  start_utc?: string;
  end_utc?: string;
  speed?: number;
  loop?: boolean;
}

export interface MultiMarketClockStatus {
  start_utc: string;
  sim_now_utc: string;
  speed: number;
  paused: boolean;
  end_utc: string | null;
  loop: boolean;
  completed: boolean;
}

export interface MultiMarketMarketStatus {
  market: string;
  session_open: boolean;
  local_time: string;
  timezone: string;
}

export interface MultiMarketStatusResponse {
  status: string;
  markets: string[];
  clock: MultiMarketClockStatus;
  market_status: Record<string, MultiMarketMarketStatus>;
}

export interface MultiMarketQuote {
  market: string;
  symbol: string;
  exchange: string;
  price: number;
  ts: string;
  stale: boolean;
  synthetic: boolean;
  source: string;
}

export interface MultiMarketQuoteResponse {
  status: string;
  data: MultiMarketQuote;
}

export interface SimulateIndexPredictionRequest {
  ticker?: string;
  horizon_days?: number;
  factor_overrides?: Record<string, number>;
  primary_factor?: string;
  primary_shock_pct?: number;
  cascade?: boolean;
  event_preset_id?: string;
}

export interface SimulateIndexPredictionResponse {
  status: string;
  ticker?: string;
  simulation?: IndexSimulationResult;
  message?: string;
}

export interface PlaygroundTrigger {
  id?: string;
  title?: string;
  label?: string;
  source?: string;
  kind?: string;
  date?: string;
  days_from_now?: number;
  event_type?: string;
  primary_factor?: string;
  suggested_factors?: string[];
  suggested_topic_tags?: string[];
  suggested_shock_pct?: number | null;
  why?: string;
  probability?: number | null;
  event_preset_id?: string;
  factor_shocks?: Record<string, number>;
  keywords?: string[];
}

export interface PlaygroundRankedFactor {
  factor?: string;
  label?: string;
  contribution_pct?: number;
  value?: number;
  share_of_macro?: number;
}

export interface IndexPlaygroundContext {
  ticker?: string;
  as_of?: string;
  spot?: number;
  horizon_days?: number;
  headlines?: PlaygroundTrigger[];
  events?: PlaygroundTrigger[];
  factor_news?: Record<string, PlaygroundTrigger[]>;
  cascade_downstream?: Record<string, Array<{ factor: string; multiplier: number; mode: string }>>;
  ranked_factors?: PlaygroundRankedFactor[];
  event_impact_curves?: Array<Record<string, unknown>>;
  global_factors?: Record<string, number>;
  baseline_return_pct?: number;
  cascade_calibration?: CascadeCalibrationSummary;
}

export interface IndexPlaygroundContextResponse {
  status: string;
  ticker?: string;
  context?: IndexPlaygroundContext;
  message?: string;
}

export interface RefreshIndexPredictionRequest {
  ticker?: string;
  horizon_days?: number;
  force?: boolean;
}

export interface IndexPredictionRefreshResponse {
  status: string;
  ticker?: string;
  reason?: string;
  artifact?: IndexPredictionArtifact | null;
  message?: string;
}

export interface IndexPredictionHistoryRow {
  /** UTC instant of the run. Never shown as a date: the page shows `issue_day`. */
  predicted_at: string;
  /** The IST issue day the server buckets this run by (the replay's and the accuracy's one key). */
  issue_day?: string;
  horizon_days: number;
  spot_at_prediction: number;
  expected_return_pct: number;
  implied_level: number;
  /** `null` for a day that has only an index-research snapshot with no stored band (`refresh: "snapshot"`):
   * the chart draws no band for it, never an invented one. */
  range_low: number | null;
  range_high: number | null;
  actual_return_pct?: number | null;
  direction_correct?: boolean | null;
  bottom_up_return_pct?: number | null;
  macro_delta_pct?: number | null;
  refresh?: string;
}

export interface IndexPredictionHistoryMeta {
  unique_days?: number;
  intraday_revisions?: number;
  granularity?: string;
  needs_more_days?: boolean;
}

export interface IndexPredictionHistoryResponse {
  status: string;
  ticker?: string;
  daily?: IndexPredictionHistoryRow[];
  intraday?: IndexPredictionHistoryRow[];
  meta?: IndexPredictionHistoryMeta;
  message?: string;
}

export type ForecastReplayProvenance = "live" | "replay" | "backtest";

export interface ForecastReplayParams {
  ticker: string;
  sources: string[];
  start: string;
  end: string;
  horizon: number;
  /** One provenance or a comma list of them ("live,backtest"). */
  provenance: string;
}

export interface ForecastReplayPoint {
  horizon_days: number;
  target_date: string;
  p50_level: number;
  p10_level: number | null;
  p90_level: number | null;
  matured: boolean;
  actual_level: number | null;
  error_pts: number | null;
  error_pct: number | null;
  in_band: boolean | null;
  direction_hit: boolean | null;
  /** target_date is a weekday projection past the last realised close. */
  projected?: boolean;
}

export interface ForecastReplayInputReceipts {
  cutoff: string;
  members?: number;
  weight_snapshot_day?: string | null;
  weights_recorded_at?: string | null;
  momentum_signals?: number;
  sentiment_signals?: number;
  latest_momentum_bar_day?: string | null;
  price_snapshots?: { year: number; source: string; available_by: string }[];
  eligible_headlines: number;
  news_overlay?: string | null;
}

export interface ForecastReplayRecord {
  source_id: string;
  family: string;
  issued_at: string;
  issue_day: string;
  provenance: ForecastReplayProvenance;
  spot_at_issue: number;
  points: ForecastReplayPoint[];
  approximate_path: boolean;
  /** `spot_suspect`/`spot_close_gap_pct`: recorded spot differs from the issue-day close (set by the server when it can tell). */
  /** `return_implausible`/`return_pct`: the recorded p50 implies a move no real forecast makes (set by the server). */
  /** `revisions`: how many runs (distinct `issued_at`) this source had that issue day, whatever their horizons; the one run-count name. */
  /** `identical_to`: other SELECTED sources whose forecast coincides with this one (display only; records and stats never depend on the selection). */
  /** `long_horizon_source`: an external_consensus entry written before the track checked its sources' horizons (a year-out target graded as a short horizon). */
  meta: {
    spot_suspect?: boolean;
    spot_close_gap_pct?: number;
    return_implausible?: boolean;
    return_pct?: number;
    revisions?: number;
    identical_to?: string[];
    long_horizon_source?: boolean;
    replay_inputs?: ForecastReplayInputReceipts;
  } & Record<string, unknown>;
}

export interface ForecastReplaySource {
  source_id: string;
  family: string;
  label: string;
  provenance: ForecastReplayProvenance;
  status: "ok" | "empty" | "error";
  reason: string | null;
  first_day: string | null;
  last_day: string | null;
  n_stored: number; // records the store holds for the source (whole history, last run per day)
  n_returned: number | null; // records of the same response for the source; null when the call did not read it
}

export interface ForecastReplayActual {
  date: string;
  close: number;
}

export interface ForecastReplayResponse {
  status: string;
  ticker: string;
  actuals: ForecastReplayActual[];
  sources: ForecastReplaySource[];
  records: ForecastReplayRecord[];
  stats: Record<string, Record<string, number | string | null>>;
  message?: string;
}

export interface IndexFactorHistoryPoint {
  date: string;
  factor?: string;
  value?: number;
  [key: string]: string | number | undefined;
}

export interface IndexFactorHistoryResponse {
  status: string;
  ticker?: string;
  series?: IndexFactorHistoryPoint[];
  factors?: string[];
  coverage?: Record<string, number>;
  coverage_notes?: string[];
  message?: string;
}

export interface ForecastEngineArtifactResponse {
  /** The last refresh did not produce this part: why, and when it ran. */
  refresh_problem?: string;
  refresh_at?: string;
  status: string;
  available: boolean;
  ticker?: string;
  recipe_name?: string;
  recipe_version?: string;
  engine_checkpoint?: string;
  horizon_days?: number;
  as_of?: string;
  generated_at?: string;
  spot?: number;
  expected_return_pct?: number;
  // p10/p50/p90 pct-return quantiles, docs/add/forecast_engine.md's ForecastTrack convention.
  quantiles_pct?: Record<string, number>;
  /** Completed NSE sessions after `as_of`; `stale` once more than one is missing. */
  stale?: boolean;
  stale_sessions?: number;
  dataset?: IndexFactorHistoryPoint[];
  covariate_keys?: string[];
  message?: string;
}

export interface ForecastEngineRecipeInfo {
  name: string;
  version: string;
  covariate_keys?: string[];
  target?: string;
  description?: string;
}

export interface ForecastEngineRecipesResponse {
  status: string;
  recipes?: ForecastEngineRecipeInfo[];
  default_recipe?: string;
  message?: string;
}

export interface ForecastEngineEvaluationObservation {
  cutoff: string;
  target_date: string;
  actual: number;
  predicted_point: number;
  naive_point?: number;
  predicted_p10?: number;
  predicted_p50?: number;
  predicted_p90?: number;
}

export interface ForecastEngineEvaluationResponse {
  /** The last refresh did not produce this part: why, and when it ran. */
  refresh_problem?: string;
  refresh_at?: string;
  status: string;
  available: boolean;
  ticker?: string;
  recipe_name?: string;
  recipe_version?: string;
  engine_checkpoint?: string;
  horizon_days?: number;
  generated_at?: string;
  n_observations?: number;
  n_skipped_gaps?: number;
  mean_pinball_loss?: number;
  mean_naive_pinball_loss?: number;
  passes_gate?: boolean;
  gate_upper_bound?: number;
  /** The latest evaluation was computed more than a trading session ago. */
  stale?: boolean;
  observations?: ForecastEngineEvaluationObservation[];
  message?: string;
}

export interface ForecastEngineRunLogEntry {
  message: string;
  level: string;
  at: string;
}

export interface ForecastEngineRunStartResponse {
  status: string;
  job_id: string;
  run_id: string;
  job_status: string;
  reused: boolean;
}

export interface ForecastEngineRunResult {
  run_id: string;
  ticker: string;
  recipe: string;
  n_observations: number;
  n_skipped_gaps: number;
  mean_pinball_loss: number;
  passes_gate: boolean;
}

export interface ForecastEngineRunJobSnapshot {
  job_id: string;
  status: "queued" | "running" | "done" | "error" | string;
  created_at?: string | null;
  error?: string | null;
  logs?: ForecastEngineRunLogEntry[];
  extra?: {
    ticker?: string;
    recipe?: string;
    start?: string;
    end?: string;
    horizon?: number;
    run_id?: string;
  };
  result?: ForecastEngineRunResult | null;
}

export interface ForecastEngineRunJobResponse {
  status: string;
  job: ForecastEngineRunJobSnapshot;
}

export interface ForecastEngineRunSummary {
  run_id: string;
  run_start?: string | null;
  run_end?: string | null;
  generated_at?: string | null;
  n_observations?: number | null;
  passes_gate?: boolean | null;
  mean_pinball_loss?: number | null;
  error?: string | null;
}

export interface ForecastEngineRunListResponse {
  status: string;
  runs?: ForecastEngineRunSummary[];
  /** Why no runs are listed (an armed replay withholds them). */
  message?: string;
}

export interface ConstituentHistoryPoint {
  date: string;
  sentiment_score?: number | null;
  return_7d_pct?: number | null;
  close?: number | null;
  source?: string;
}

export interface ConstituentHistoryResponse {
  status: string;
  symbol?: string;
  days?: number;
  snapshot_count?: number;
  has_research_archive?: boolean;
  points?: ConstituentHistoryPoint[];
  message?: string;
}

export interface IndexPredictionSnapshot {
  as_of?: string;
  spot?: number;
  expected_return_pct?: number;
  bottom_up_return_pct?: number;
  macro_delta_pct?: number;
  view?: string;
  constituent_count?: number;
  path?: string;
  horizon_days?: number;
  range_low?: number;
  range_high?: number;
}

export interface IndexPredictionSnapshotsResponse {
  status: string;
  ticker?: string;
  snapshots?: IndexPredictionSnapshot[];
  message?: string;
}

export interface IndexBacktestFactorAudit {
  factor?: string;
  label?: string;
  rows_present?: number;
  rows_total?: number;
  coverage_pct?: number;
  is_static?: boolean;
  in_macro_keys?: boolean;
}

export interface IndexBacktestDailyEval {
  date?: string;
  spot?: number;
  realized_1d_pct?: number;
  predicted_return_pct?: number;
  actual_forward_return_pct?: number;
  error_pct?: number;
  direction_correct?: boolean;
  macro_delta_pct?: number;
  macro_raw_pct?: number;
  maturity_date?: string;
  miss_category?: string;
  learning_note?: string;
  factor_delta_horizon?: Array<{
    factor?: string;
    label?: string;
    t0?: number;
    t1?: number;
    delta?: number;
    change_pct?: number;
    change_label?: string | null;
  }>;
  factor_snapshot_t0?: Record<string, number>;
  factor_snapshot_t1?: Record<string, number>;
  headlines_at_maturity?: Array<{ title?: string; source?: string }>;
  causal_hypotheses?: CausalHypothesis[];
  factor_drivers?: Array<{
    factor?: string;
    label?: string;
    prev?: number;
    current?: number;
    change_pct?: number;
    change_label?: string | null;
  }>;
  calendar_events?: Array<{ type?: string; event?: string; description?: string }>;
  calendar_events_at_maturity?: Array<{ type?: string; event?: string; description?: string }>;
  implied_level?: number;
}

export interface IndexBacktestConstituentMover {
  symbol?: string;
  weight_pct?: number;
  return_1d_pct?: number;
  index_contribution_pct?: number;
  headlines?: Array<{ title?: string; source?: string }>;
}

export interface IndexBacktestDrawdown {
  date?: string;
  spot?: number;
  realized_1d_pct?: number;
  factor_drivers?: Array<{
    factor?: string;
    label?: string;
    prev?: number;
    current?: number;
    change_pct?: number;
    change_label?: string | null;
  }>;
  calendar_events?: Array<{ type?: string; event?: string; description?: string }>;
  worst_movers?: IndexBacktestConstituentMover[];
  worst_contributors?: IndexBacktestConstituentMover[];
  causal_hypotheses?: CausalHypothesis[];
  index_headlines?: Array<{ title?: string; source?: string }>;
}

export interface IndexBacktestReport {
  status?: string;
  scope?: "macro_only" | "hybrid" | string;
  as_of?: string;
  ticker?: string;
  horizon_days?: number;
  history_start?: string;
  history_end?: string;
  history_rows?: number;
  eval_count?: number;
  eval_protocol?: string;
  metrics?: {
    mae_pct?: number | null;
    direction_hit_rate?: number | null;
    macro_only_direction_hit_rate?: number | null;
    hybrid_direction_hit_rate?: number | null;
    paired_eval_count?: number | null;
    paired_macro_hit_rate?: number | null;
    paired_hybrid_hit_rate?: number | null;
    outcome_up_rate?: number | null;
    hybrid_eval_count?: number | null;
    in_sample_mae_pct?: number | null;
    in_sample_r2?: number | null;
    in_sample_direction_hit_rate?: number | null;
    direction_bootstrap_ci?: IndexDirectionBootstrapCI | null;
  };
  factor_audit?: IndexBacktestFactorAudit[];
  factor_correlations?: Array<{ factor?: string; label?: string; corr_forward_return?: number }>;
  major_drawdowns?: IndexBacktestDrawdown[];
  nifty_series?: Array<{ date: string; close: number; realized_1d_pct?: number | null }>;
  daily_evaluations?: IndexBacktestDailyEval[];
  limitations?: string[];
}

export interface IndexDirectionBootstrapCI {
  n?: number;
  direction_hit_rate?: number | null;
  ci_lower?: number | null;
  ci_upper?: number | null;
  insufficient_evidence?: boolean;
}

export interface CausalHypothesis {
  title?: string;
  explanation?: string;
  category?: string;
  confidence?: number;
  linked_factors?: string[];
  evidence?: string[];
  source?: string;
}

export interface IndexDayAttribution {
  status?: string;
  date?: string;
  close?: number;
  realized_1d_pct?: number | null;
  factor_drivers?: Array<{
    factor?: string;
    label?: string;
    prev?: number;
    current?: number;
    change_pct?: number;
    change_label?: string | null;
  }>;
  calendar_events?: Array<{ type?: string; event?: string; description?: string }>;
  narrative?: string[];
  causal_hypotheses?: CausalHypothesis[];
  index_headlines?: Array<{ title?: string; source?: string }>;
  constituent_headlines?: Array<{ title?: string; source?: string; symbol?: string }>;
}

export interface DayAttributionResponse {
  status: string;
  date?: string;
  attribution?: IndexDayAttribution;
  message?: string;
}

export interface IndexPredictionJob {
  id?: string;
  label?: string;
  description?: string;
  schedule?: string;
  timezone?: string | null;
  status?: string;
  paused?: boolean;
  auto_paused_reason?: string | null;
  stale_running?: boolean;
  enabled?: boolean;
  job_type?: string;
  next_run_at?: number;
  last_run_at?: number | null;
  last_error?: string | null;
  last_result_summary?: Record<string, unknown> | null;
  consecutive_failures?: number;
}

export interface IndexPredictionNewsPipelineHealth {
  queued?: number;
  oldest_pending_seconds?: number;
  pipeline_paused?: boolean;
  pause_reason?: string;
  user_message?: string;
  minimax_configured?: boolean;
  worker_last?: Record<string, unknown> | null;
  error?: string;
}

export interface IndexPredictionIndexQuoteHealth {
  healthy?: boolean;
  error?: string;
}

export interface IndexPredictionJobsResponse {
  status: string;
  env?: {
    vibe_trading_enable_scheduler?: boolean;
    index_research_enable_scheduler?: boolean;
    index_monitor_enable_scheduler?: boolean;
  };
  master_scheduler_env_enabled?: boolean;
  master_scheduler_running?: boolean;
  executor_is_running?: boolean;
  news_pipeline?: IndexPredictionNewsPipelineHealth;
  index_quote?: IndexPredictionIndexQuoteHealth;
  jobs?: IndexPredictionJob[];
  job?: IndexPredictionJob | null;
  message?: string;
}

export interface CaptureFactorTreeGroup {
  category: string;
  factors: Array<{
    key: string;
    label?: string;
    category?: string;
    source?: string;
    role?: string;
    tier: "capture" | "scalar" | "ephemeral";
  }>;
}

export interface CaptureRegistryEntity {
  id: string;
  kind?: string;
  capture_enabled?: boolean;
  factor_groups?: string[];
  retention_days?: Record<string, number>;
}

export interface CaptureRegistryResponse {
  status: string;
  registry?: {
    version?: number;
    entities?: CaptureRegistryEntity[];
    updated_at?: string;
  };
  factor_tree?: CaptureFactorTreeGroup[];
  stats?: {
    entity_id?: string;
    capture_enabled?: boolean;
    total_rows?: number;
    channel?: {
      date?: string;
      hub_hits?: number;
      vendor_fetches?: number;
      by_series?: Record<string, { hub_hits?: number; vendor_fetches?: number }>;
    };
    series?: Record<
      string,
      { path?: string; days?: number; rows?: number; last_capture_at?: string | null }
    >;
  };
  coverage?: {
    entity_id?: string;
    series?: Record<string, { days_captured?: number; fill_rate_pct?: number }>;
  };
  message?: string;
}

export interface CaptureRegistryUpdateRequest {
  entity_id?: string;
  patch: { capture_enabled: boolean };
}

export interface CaptureRegistryBackfillRequest {
  entity_id?: string;
  days?: number;
}

export interface HubNewsCauseIndicator {
  factor?: string;
  mechanism?: string;
  direction_hint?: string;
  confidence?: number;
  evidence_quote?: string;
}

export interface HubNewsFutureEvent {
  event?: string;
  expected_date?: string;
  timeline_phrase?: string;
  date_confidence?: string;
  index_impact_mechanism?: string;
}

export interface HubNewsCalendarEventFactCheck {
  status?: string;
  confirmed_date?: string;
  confidence?: string;
  reasoning?: string;
  checked_at?: number;
}

export interface HubNewsImpactFigures {
  // `return_pct`/`nifty_points` are nullable, not merely optional: since Decision 14 of
  // 2026-09-06-news-impact-constant the engine emits an explicit *null* forecast with a
  // machine-readable reason rather than a fabricated number when its calibration bucket has
  // nothing learned. Typing these as plain `number` was a lie the compiler then propagated
  // into `.toFixed()` call sites. `forecast_available === false` means "we ran and declined
  // to forecast" — a different, louder statement than the field simply being absent, and it
  // must be rendered as such rather than as a dash that reads like a zero.
  return_pct?: number | null;
  nifty_points?: number | null;
  forecast_available?: boolean;
  no_forecast_reason?: string | null;
  model?: string;
  reconciled_at?: string;
  [key: string]: unknown;
}

export interface HubNewsCalendarEventArticle {
  event_id?: string;
  title?: string;
  url?: string;
  publisher?: string;
  source?: string;
  verification_status?: string;
  cause_indicators?: HubNewsCauseIndicator[];
  predicted_impact?: HubNewsImpactFigures | null;
  actual_impact?: HubNewsImpactFigures | null;
}

export interface HubNewsCalendarEvent {
  /** Only a confirmed date; an unconfirmed event has `timeline_phrase` and `verification_status`. */
  date?: string;
  event?: string;
  type?: string;
  timeline_phrase?: string;
  date_confidence?: string;
  index_impact_mechanism?: string;
  verification_status?: string;
  fact_check?: HubNewsCalendarEventFactCheck | null;
  articles: HubNewsCalendarEventArticle[];
}

export interface HubNewsEventsCalendarResponse {
  status: string;
  events: HubNewsCalendarEvent[];
  message?: string;
}

export interface HubNewsArticleOpinion {
  kind?: string;
  text?: string;
  use_for_prediction?: boolean;
  reason_discarded?: string;
}

export interface HubNewsReference {
  ref_id?: string;
  title?: string;
  url?: string;
  source?: string;
  published_at?: string;
  vendor?: string;
  publisher?: string;
  enrichment_mode?: string;
  cause_indicators?: HubNewsCauseIndicator[];
  future_events?: HubNewsFutureEvent[];
  article_opinions?: HubNewsArticleOpinion[];
  hindsight_causes?: Array<Record<string, unknown>>;
}

export interface HubNewsItem {
  id?: string;
  ref_id?: string;
  event_id?: string;
  title?: string;
  summary?: string;
  url?: string;
  source?: string;
  published_at?: string;
  created_at?: string;
  ticker?: string;
  provenance?: "staging" | "distilled" | string;
  verification_status?: string;
  market_impact_status?: string;
  event_kind?: string;
  parent_event_id?: string | null;
  sources?: HubNewsReference[];
  references?: HubNewsReference[];
  ref_count?: number;
  timeline?: Array<{ at?: string; kind?: string; summary?: string }>;
  consensus?: { direction?: string; confidence?: number; ref_count?: number };
  predicted_impact?: Record<string, unknown>;
  actual_impact?: Record<string, unknown>;
  tags?: { topics?: string[]; themes?: string[]; factors?: string[] };
  cause_indicators?: HubNewsCauseIndicator[];
  future_events?: HubNewsFutureEvent[];
  article_opinions?: HubNewsArticleOpinion[];
  enrichment_modes?: string[];
  market_relevance_score?: number;
  market_relevance_basis?: HubNewsRelevanceBasis;
  market_relevance_provisional?: boolean;
  source_count?: number;
  group_ref_ids?: string[];
  group_members?: HubNewsGroupMember[];
}

export interface HubNewsRelevanceBasis {
  sub_scores?: Record<string, number>;
  weights?: Record<string, number>;
  rule_score?: number;
  llm_used?: boolean;
  llm?: { score?: number; reasoning?: string };
  ambiguous_band?: number[];
  tape_alignment?: string | null;
  details?: Record<string, unknown>;
}

export interface HubNewsGroupMember {
  ref_id?: string;
  title?: string;
  url?: string;
  source?: string;
  published_at?: string;
}

export interface HubDiscardedNewsItem {
  discard_id?: string;
  id?: string;
  ref_id?: string;
  event_id?: string;
  title?: string;
  url?: string;
  reason?: string;
  source_kind?: string;
  discarded_at?: string;
  expires_at?: string;
  provenance?: "discarded" | string;
  ticker?: string;
  relevance?: Record<string, unknown>;
}

export interface HubStatusPayload {
  generated_at?: string;
  entity_id?: string;
  hub_dir?: string;
  paths?: Record<string, string>;
  gates?: {
    hub_ready?: boolean;
    blocking?: Array<{
      id?: string;
      passes?: boolean;
      needed?: boolean;
      action?: string;
      user_message?: string;
    }>;
  };
  source_availability?: Array<{
    vendor?: string;
    capability?: string;
    status?: string;
    last_error_code?: string;
  }>;
  searxng_blocked_engines?: string[];
  data_warnings?: string[];
  news_events_migration?: {
    needed?: boolean;
    state?: Record<string, unknown>;
    error?: string;
  };
  news_maintainer?: {
    present?: boolean;
    had_errors?: boolean;
    mode?: string;
    /** When that maintenance run finished (absent on a manifest written before the field existed). */
    finished_at?: string;
    stages?: Array<Record<string, unknown>>;
  };
  /** `hub_news_pipeline_status()` output (summary mode on the 30s poll). */
  news_pipeline?: HubNewsPipelineStatus;
  news_staging?: {
    entity_pipeline_enabled?: boolean;
    pipeline_paused?: boolean;
    pause_reason?: string;
    user_message?: string;
    llm_wiki_ok?: boolean;
    llm_wiki_required?: boolean;
    /** D393: LLM-Wiki is down, so only its dependent steps wait; ingest/verify/stories keep running. */
    wiki_deferred?: boolean;
    minimax_configured?: boolean;
    queued?: number;
    by_ticker?: Array<{ ticker: string; queued: number }>;
    worker_last?: {
      processed?: number;
      errors?: number;
      created?: number;
      updated?: number;
      finished_at?: string;
      deferred?: number;
      error?: string;
      defer_error?: string;
    };
  };
  news_inventory?: {
    pending_count?: number;
    union_count?: number;
    staging_in_union?: number;
    distilled_in_union?: number;
    distilled_capped?: boolean;
    discarded_count?: number;
    items?: HubNewsItem[];
    staging_queue?: HubNewsItem[];
    discarded_items?: HubDiscardedNewsItem[];
    total_count?: number;
    page?: number;
    page_size?: number;
    has_more?: boolean;
  };
  verified_news?: Record<
    string,
    { total?: number; by_status?: Record<string, number> }
  >;
  index_research?: {
    present?: boolean;
    as_of?: string;
    horizon?: { name?: string; days?: number };
    last_pipeline_stage?: string;
    last_pipeline_message?: string;
  };
  constituent_cache?: {
    total?: number;
    fresh?: number;
    stale?: number;
    missing?: number;
  };
  capture?: {
    stats?: CaptureRegistryResponse["stats"];
    coverage?: CaptureRegistryResponse["coverage"];
  };
  factor_coverage?: {
    trading_days?: number;
    min_pct?: number;
    passes_gate?: boolean;
    start?: string;
    end?: string;
  };
}

export interface HubNewsPage {
  total_count?: number;
  page?: number;
  page_size?: number;
  has_more?: boolean;
  sort?: string;
  search?: string;
  window_hours?: number | null;
}

export interface HubStatusQuery {
  search?: string;
  sort?: "relevance" | "time";
  page?: number;
  pageSize?: number;
  windowHours?: number;
  provenance?: string;
}

export interface HubStatusResponse {
  status: string;
  hub?: HubStatusPayload;
  message?: string;
  news_page?: HubNewsPage;
}

export interface ObservabilitySummaryResponse {
  open_issue_count: number;
  recent_events: Record<string, unknown>[];
  events_path: string;
  issues_path: string;
}

export interface ObservabilityIssue {
  issue_id: string;
  severity: string;
  module: string;
  event: string;
  status: "open" | "resolved";
  first_seen: string;
  last_seen: string;
  count: number;
  summary: string;
  detail: Record<string, unknown>;
  suggested_action: string;
}

export interface ObservabilityIssuesResponse {
  issues: ObservabilityIssue[];
  open_count: number;
}

export interface HubStagingDrainResponse {
  status: string;
  summary?: Record<string, number | string | boolean | Record<string, unknown>>;
  message?: string;
}

export interface HubNewsPipelineConfig {
  ticker?: string;
  full_ingest_cron?: string;
  light_ingest_cron?: string;
  entity_drain_cron?: string;
  entity_maintenance_cron?: string;
  entity_drain_continuous_cron?: string;
  entity_backpressure_threshold?: number;
  full_ingest_sources?: string;
  light_ingest_sources?: string;
  full_lookback_days?: number;
  light_lookback_days?: number;
  entity_batch_size?: number;
  cluster_threshold?: number;
  relevance_gate_enabled?: boolean;
  relevance_min_confidence?: number;
  relevance_score_llm_ambiguous_low?: number;
  relevance_score_llm_ambiguous_high?: number;
  relevance_rule_first?: boolean;
  discard_retention_days?: number;
  wiki_search_enabled?: boolean;
  wiki_search_top_k?: number;
  wiki_search_max_per_pass?: number;
  wiki_search_min_score?: number;
  config_path?: string;
  ingest_modes?: {
    full?: { label?: string; sources?: string; lookback_days?: number; cron?: string };
    light?: {
      label?: string;
      sources?: string;
      lookback_days?: number;
      cron?: string;
    };
  };
  scheduler_sync?: Record<string, unknown>;
}

export interface HubNewsPipelineConfigResponse {
  status: string;
  config?: HubNewsPipelineConfig;
  message?: string;
}

export interface HubNewsPipelineConfigUpdate {
  full_ingest_cron?: string;
  light_ingest_cron?: string;
  entity_drain_cron?: string;
  entity_maintenance_cron?: string;
  entity_drain_continuous_cron?: string;
  entity_backpressure_threshold?: number;
  full_ingest_sources?: string;
  light_ingest_sources?: string;
  full_lookback_days?: number;
  light_lookback_days?: number;
  entity_batch_size?: number;
  cluster_threshold?: number;
  relevance_gate_enabled?: boolean;
  relevance_min_confidence?: number;
  relevance_score_llm_ambiguous_low?: number;
  relevance_score_llm_ambiguous_high?: number;
  relevance_rule_first?: boolean;
  discard_retention_days?: number;
  wiki_search_enabled?: boolean;
  wiki_search_top_k?: number;
  wiki_search_max_per_pass?: number;
  wiki_search_min_score?: number;
}

export interface ModelAdapterRateLimit {
  rpm: number;
  max_concurrent: number;
  max_attempts: number;
  base_delay_s: number;
  max_delay_s: number;
  jitter: boolean;
  honor_retry_after: boolean;
}

export interface ModelAdapter {
  adapter_id: string;
  kind: string;
  provider: string;
  model: string;
  enabled: boolean;
  priority: number;
  fallback_adapter_id: string | null;
  rate_limit: ModelAdapterRateLimit;
}

export interface ModelAdaptersResponse {
  status: string;
  adapters?: ModelAdapter[];
  message?: string;
}

export interface ModelAdapterUpdate {
  enabled?: boolean;
  priority?: number;
  fallback_adapter_id?: string | null;
  rate_limit?: Partial<ModelAdapterRateLimit>;
  retry?: {
    max_attempts?: number;
    base_delay_s?: number;
    max_delay_s?: number;
    jitter?: boolean;
    honor_retry_after?: boolean;
  };
}

export type FactorRegistryGapStatus = "pending" | "accepted" | "ignored";

export interface FactorRegistryGapCandidate {
  candidate: string;
  status: FactorRegistryGapStatus | string;
  distinct_ref_count?: number;
  occurrence_count?: number;
  first_seen?: string | null;
  last_seen?: string | null;
  sample_titles?: string[];
  note?: string;
  decided_at?: string | null;
}

export interface FactorRegistryGapReviewResponse {
  status: string;
  /** What "accepted" actually does. Rendered next to the Add action -- accepting queues a
   * hand-written FactorSpec, it does not modify the factor registry. */
  accepted_means?: string;
  counts?: Record<string, number>;
  candidates?: FactorRegistryGapCandidate[];
  message?: string;
}

export interface FactorRegistryGapDecisionRequest {
  candidate: string;
  decision: "accepted" | "ignored" | "reset" | string;
  note?: string;
}

export interface FactorRegistryGapDecisionResponse {
  status: string;
  candidate?: FactorRegistryGapCandidate;
  message?: string;
}

export interface HubNewsDiscardRequest {
  entity_id?: string;
  item_id: string;
  source_kind?: "staging" | "distilled" | string;
  reason?: string;
  discard_similar?: boolean;
}

export interface HubNewsDiscardUndoRequest {
  entity_id?: string;
  discard_id: string;
}

export interface HubNewsDiscardResponse {
  status: string;
  discarded_count?: number;
  discard_ids?: string[];
  discarded?: Record<string, unknown>[];
  similar_preview?: { similar_count?: number; items?: Array<{ id?: string; title?: string }> };
  message?: string;
}

export interface HubNewsDiscardedListResponse {
  status: string;
  items?: HubDiscardedNewsItem[];
  count?: number;
  message?: string;
}

export interface HubNewsIngestRequest {
  mode?: "full" | "light" | string;
  ticker?: string;
  sources?: string;
  lookback_days?: number;
}

export interface HubNewsPipelineTraceStep {
  step_id?: string;
  status?: "ok" | "skipped" | "failed" | "discarded" | string;
  duration_ms?: number;
  error?: string;
  detail?: Record<string, unknown>;
}

export interface HubNewsPipelineTraceItem {
  ref_id?: string;
  ticker?: string;
  source?: string;
  title?: string;
  url?: string;
  steps?: HubNewsPipelineTraceStep[];
  final_status?: string;
  discard_reason?: string;
  created_at?: string;
  expires_at?: string;
}

export interface HubNewsPipelineTraceSummary {
  total?: number;
  by_source?: Record<string, number>;
  by_stage?: Record<string, Record<string, number>>;
  by_final_status?: Record<string, number>;
}

export interface HubNewsPipelineTraceSummaryResponse {
  status: string;
  summary?: HubNewsPipelineTraceSummary;
  message?: string;
}

export interface HubNewsPipelineTraceItemsResponse {
  status: string;
  items?: HubNewsPipelineTraceItem[];
  count?: number;
  message?: string;
}

export interface IndexBacktestResponse {
  status: string;
  ticker?: string;
  report?: IndexBacktestReport | null;
  message?: string;
}

export interface IndexTrackChartActualPoint {
  date: string;
  actual_pct?: number | null;
  close?: number | null;
}

export interface IndexTrackChartTrackPoint {
  date: string;
  predicted_pct?: number;
  error_pct?: number;
  direction_hit?: boolean;
}

export interface IndexTrackChartSeries {
  track_id: string;
  label?: string;
  points?: IndexTrackChartTrackPoint[];
}

export interface IndexTrackChartLivePoint {
  date: string;
  spot?: number | null;
  tracks?: Record<string, number>;
  is_live?: boolean;
}

export interface IndexTrackChartPayload {
  horizon_days?: number;
  eval_dates?: string[];
  actual_series?: IndexTrackChartActualPoint[];
  track_series?: IndexTrackChartSeries[];
  nifty_close_series?: Array<{ date: string; close: number }>;
  live_point?: IndexTrackChartLivePoint | null;
  track_ids?: string[];
}

export interface IndexTrackMetrics {
  track_id?: string;
  eval_count?: number;
  mae_pct?: number | null;
  direction_hit_rate?: number | null;
  direction_hit_count?: number | null;
  direction_up_rate?: number | null;
  independent_calls?: number | null;
  direction_ci_low?: number | null;
  direction_ci_high?: number | null;
  direction_miss_count?: number | null;
  backtest_eligible?: boolean;
}

export interface IndexTrackPromotionVerdict {
  promoted?: boolean;
  direction_hit_rate?: number;
  delta_vs_quant_pp?: number;
  eval_count?: number;
  insufficient_evidence?: boolean;
  mae_passes?: boolean;
}

/** Bootstrap bar of one raw-promoted combiner (`promotion._bootstrap_margin_ci`, Bonferroni-corrected for the family). */
export interface IndexTrackBootstrapCi {
  passes?: boolean;
  reason?: string;
  lower_bound_pp?: number;
  margin_pp?: number;
  n_pairs?: number;
  min_pairs?: number;
  family_size?: number;
}

export interface IndexTrackPromotion {
  eval_count?: number;
  /** Combiners that passed this run's thresholds; `promoted_combiners` is the subset that also passed stability + the bootstrap bar. */
  raw_promoted_combiners?: string[];
  bootstrap_ci?: Record<string, IndexTrackBootstrapCi>;
  quant_direction_hit_rate?: number;
  quant_view_hit_rate?: number | null;
  quant_mae_pct?: number | null;
  headline_direction_bootstrap_ci?: IndexDirectionBootstrapCI | null;
  verdicts?: Record<string, IndexTrackPromotionVerdict>;
  promoted_combiners?: string[];
  auto_promote_allowed?: boolean;
  min_eval_count_required?: number;
}

export interface IndexTrackLiveSnapshot {
  as_of?: string;
  spot?: number | null;
  forecast_tracks?: Record<
    string,
    { expected_return_pct?: number; view?: string; available?: boolean; provenance?: { reason?: string } & Record<string, unknown> }
  >;
  /** Set when the live forecast lab failed: the snapshot's `forecast_tracks` is then empty. */
  forecast_lab_error?: string | null;
  cause_stress_index?: number | null;
  cause_stress_label?: string | null;
  active_combiner?: string | null;
  headline_source?: string | null;
  combiner_preview?: Record<string, unknown> | null;
}

export interface IndexTrackScoreboardReport {
  status?: string;
  message?: string;
  ticker?: string;
  horizon_days?: number;
  history_days?: number;
  history_start?: string;
  history_end?: string;
  history_rows?: number;
  eval_count?: number;
  hybrid_eval_count?: number;
  limitations?: string[];
  tracks?: Record<string, IndexTrackMetrics>;
  combiners?: Record<string, IndexTrackMetrics>;
  chart?: IndexTrackChartPayload | null;
  promotion?: IndexTrackPromotion | null;
  live?: IndexTrackLiveSnapshot | null;
  live_enrichment_error?: string | null;
  live_enrichment_note?: string | null;
  nifty_series?: Array<{ date: string; close: number; realized_1d_pct?: number | null }>;
  daily_evaluations?: Array<{
    date: string;
    track_id: string;
    predicted_pct?: number;
    actual_pct?: number;
    error_pct?: number;
    direction_hit?: boolean;
    close?: number;
    implied_level?: number | null;
  }>;
  track_catalog?: Record<
    string,
    {
      label?: string;
      implementation?: string;
      backtest_eligible?: boolean;
      /** Gated ML / fusion tracks; the scoreboard lists them apart from the live tracks. */
      experimental?: boolean;
      metrics?: IndexTrackMetrics;
    }
  >;
  schema_version?: number;
  needs_refresh?: boolean;
  stale?: boolean;
  refresh_job?: { job_id: string; state: string; error?: string | null } | null;
  as_of?: string;
}

export interface IndexTrackScoreboardResponse {
  status: string;
  ticker?: string;
  report?: IndexTrackScoreboardReport | null;
  message?: string;
}

export interface NewsImpactVerificationClaim {
  claim?: string;
  factor?: string;
  verdict?: string;
  evidence?: string;
  data_as_of?: string;
}

export interface NewsSourceAttribution {
  vendor?: string;
  publisher?: string;
  url?: string;
  fetched_at?: string;
}

export interface NewsArticleTags {
  publish_day?: string;
  symbols?: string[];
  topics?: string[];
  factors?: string[];
  themes?: string[];
  flat?: string[];
}

export interface NewsImpactItem {
  id?: string;
  published_at?: string;
  title?: string;
  raw_headline?: string;
  /** D518: backed by a single reference; the prediction counts it at half weight. */
  single_source?: boolean;
  url?: string;
  source?: string;
  content_summary?: string;
  structured_summary?: {
    facts?: string[];
    entities?: string[];
    implied_factors?: string[];
    event_meta?: NewsImpactItem["event_meta"];
  };
  verification?: {
    status?: string;
    verified_at?: string;
    claims?: NewsImpactVerificationClaim[];
    approval_note?: string;
  };
  status?: string;
  tagged_factors?: Array<{ factor?: string; confidence?: number; method?: string }>;
  tags?: NewsArticleTags;
  sources?: NewsSourceAttribution[];
  verification_status?: string;
  horizon_trading_days?: number;
  maturity_date?: string | null;
  // See HubNewsImpactFigures above for why these are `number | null` and what
  // `forecast_available: false` means (Decision 14, 2026-09-06-news-impact-constant).
  predicted?: {
    return_pct?: number | null;
    nifty_points?: number | null;
    forecast_available?: boolean;
    no_forecast_reason?: string | null;
    model?: string;
  };
  predicted_impact?: {
    return_pct?: number | null;
    nifty_points?: number | null;
    forecast_available?: boolean;
    no_forecast_reason?: string | null;
    model?: string;
  };
  actual?: {
    return_pct?: number;
    nifty_points?: number;
    attribution_share_pct?: number;
  } | null;
  actual_impact?: {
    return_pct?: number;
    nifty_points?: number;
    attribution_share_pct?: number;
  } | null;
  timeline?: Array<{ day?: number; label?: string; nifty_level?: number }>;
  event_meta?: {
    event_id?: string;
    distilled?: boolean;
    ref_count?: number;
    timeline?: Array<{
      at?: string;
      kind?: string;
      summary?: string;
      publisher?: string;
      raw_title?: string;
    }>;
    references?: Array<{
      ref_id?: string;
      publisher?: string;
      vendor?: string;
      url?: string;
      raw_title?: string;
      raw_summary?: string;
      published_at?: string;
    }>;
    consensus?: {
      direction?: string;
      confidence?: number;
      ref_count?: number;
      narrative?: string;
      topics?: string[];
      factors?: string[];
    };
  };
  consensus?: {
    direction?: string;
    confidence?: number;
    ref_count?: number;
    narrative?: string;
  };
  references?: Array<{
    ref_id?: string;
    publisher?: string;
    vendor?: string;
    url?: string;
    raw_title?: string;
    raw_summary?: string;
    published_at?: string;
  }>;
  confidence_note?: string;
}

export interface NewsFactorRollupArticle {
  canonical_story_id?: string;
  title?: string;
  url?: string;
  source?: string;
  published_at?: string;
  verification_status?: string;
  nifty_points?: number;
  weight?: number;
}

export interface NewsFactorRollupEntry {
  factor_id: string;
  category?: string | null;
  description?: string | null;
  direction?: string;
  net_weighted_nifty_points?: number;
  net_weighted_return_pct?: number;
  gross_weighted_nifty_points?: number;
  article_count?: number;
  calibration?: {
    calibrated_shock_pct?: number;
    overlay_eligible?: boolean;
    sample_count?: number;
    posterior_stderr?: number;
  };
  articles?: NewsFactorRollupArticle[];
}

export interface IndexNewsImpactReport {
  /** Set when the factor rollup read failed: `top_factors` is then unknown, not empty. */
  top_factors_error?: string;
  /** What an "Ingest new" did, or why it did nothing. */
  ingest_note?: string;
  status?: string;
  as_of?: string;
  ticker?: string;
  horizon_days?: number;
  spot?: number;
  ingest_blocked?: boolean;
  pipeline_paused?: boolean;
  pause_reason?: string;
  user_message?: string;
  debate_summary?: {
    view?: string;
    confidence?: number;
    excerpt?: string;
  } | null;
  items?: NewsImpactItem[];
  top_factors?: NewsFactorRollupEntry[];
  top_factors_lookback_count?: number;
  summary?: {
    live_count?: number;
    approved_count?: number;
    partial_count?: number;
    rejected_count?: number;
    rejected_skipped?: number;
    pending_count?: number;
    staging_union_error?: string | null;
    hint?: string;
    source?: string;
  };
}

export interface IndexNewsImpactResponse {
  status: string;
  ticker?: string;
  report?: IndexNewsImpactReport | null;
  message?: string;
}

export interface IndexMissAnalysisReport {
  status?: string;
  as_of?: string;
  ticker?: string;
  horizon_days?: number;
  eval_count?: number;
  summary?: {
    direction_hit_rate?: number | null;
    mae_pct?: number | null;
    miss_count?: number;
    hit_count?: number;
    outcome_up_rate?: number | null;
    mae_zero_pct?: number | null;
    miss_categories?: Record<string, number>;
    top_miss_patterns?: Array<{
      category?: string;
      count?: number;
      example_dates?: string[];
      action?: string;
    }>;
  };
  misses?: IndexMissAnalysisRow[];
  hits_sample?: IndexMissAnalysisRow[];
}

export interface IndexMissAnalysisRow {
  prediction_date?: string;
  /** Live-ledger rows only: one miss per (predicted_at, horizon). */
  predicted_at?: string;
  horizon_days?: number;
  maturity_date?: string;
  predicted_return_pct?: number;
  actual_return_pct?: number;
  direction_correct?: boolean;
  miss_category?: string;
  learning_note?: string;
  factor_delta_horizon?: Array<{
    factor?: string;
    label?: string;
    t0?: number;
    t1?: number;
    delta?: number;
    change_pct?: number;
    change_label?: string | null;
  }>;
  headlines_at_maturity?: Array<{ title?: string; source?: string }>;
  causal_hypotheses?: CausalHypothesis[];
}

export interface IndexMissAnalysisResponse {
  status: string;
  ticker?: string;
  report?: IndexMissAnalysisReport | null;
  message?: string;
}

export interface IndexQuantReviewReport {
  ticker?: string;
  as_of?: string;
  horizon_days?: number;
  horizon_name?: string;
  disclaimer?: string;
  review_confidence?: number;
  model_prediction_view?: string;
  model_expected_return_pct?: number;
  forecast_as_of?: string | null;
  forecast_horizon_days?: number | null;
  model_view_available?: boolean | null;
  active_strategy_profile?: string;
  technical_interpretation?: string;
  technical_readings?: Record<string, number>;
  ta_consensus?: {
    direction?: string;
    confidence?: number;
    key_levels_note?: string;
  };
  strategy_profile?: Record<string, unknown>;
  surprises?: Array<{ kind?: string; message?: string; category?: string }>;
  disagreements_with_forecast?: Array<{ type?: string; detail?: string }>;
  data_freshness?: Record<string, unknown>;
}

export interface IndexQuantReviewResponse {
  status: string;
  ticker?: string;
  review?: IndexQuantReviewReport | null;
  message?: string;
}

export interface IndexDataAuditResponse {
  status: string;
  ticker?: string;
  report?: Record<string, unknown> | null;
  message?: string;
}

export interface IndexCounterfactualRow {
  prediction_date?: string;
  /** Live-ledger rows only: one miss per (predicted_at, horizon). */
  predicted_at?: string;
  horizon_days?: number;
  maturity_date?: string;
  predicted_t0_pct?: number;
  actual_return_pct?: number;
  residual_pct?: number;
  explained_by_drift_pct?: number;
  unexplained_pct?: number;
  classification?: string | null;
  t0_contributions?: Array<{ term?: string; contribution_pct?: number }>;
  drift_contributions?: Array<{ term?: string; delta_contribution_pct?: number }>;
}

export interface IndexCounterfactualReport {
  status?: string;
  eval_count?: number;
  summary?: {
    direction_hit_rate?: number | null;
    miss_count?: number;
    mapping_error_count?: number;
    drift_dominant_count?: number;
    cap_artifact_count?: number;
    top_drift_factors?: Array<{ term?: string; abs_drift_sum?: number }>;
  };
  rows?: IndexCounterfactualRow[];
  misses?: IndexCounterfactualRow[];
}

export interface OptionsLedgerMiss {
  predicted_at: string;
  expiry_date: string;
  strategy_name: string;
  prediction_view: string;
  expected_move_pct: number | null;
  actual_return_pct: number;
  miss_category: string;
  surprise_flag: boolean;
}

export interface OptionsLedgerMissesResponse {
  status: string;
  report: {
    misses: OptionsLedgerMiss[];
    summary: { miss_count: number; surprise_count: number; miss_categories: Record<string, number> };
  } | null;
}

export interface IndexLedgerMissesResponse {
  status: string;
  ticker?: string;
  report?: (IndexMissAnalysisReport & { summary?: { surprise_count?: number } }) | null;
  counterfactual?: IndexCounterfactualRow[];
  message?: string;
}

export interface IndexReportResponse<T> {
  status: string;
  ticker?: string;
  report?: T | null;
  message?: string;
}

export interface FanDeltaReport {
  message?: string;
  fan_id: string;
  matured_count: number;
  pending_count: number;
  consecutive_deltas?: {
    horizon_from: number;
    horizon_to: number;
    expected_return_pct_from: number;
    expected_return_pct_to: number;
    band_half_width_delta: number;
    direction_flip: boolean;
  }[];
  correction_factor?: Record<string, { sample_count: number; mae_pct: number | null; bias_pct: number | null }>;
}

export interface ExecutionBacktestReport {
  message?: string;
  as_of?: string;
  eval_rows?: number;
  selection_rows?: number;
  best_threshold?: number;
  threshold_sweep?: unknown[];
  stale_reason?: string | null;
  holdout_result?: { gross_return_pct: number; net_return_pct: number; trades: number } | null;
}

export interface IndexCounterfactualResponse {
  status: string;
  ticker?: string;
  report?: IndexCounterfactualReport | null;
  message?: string;
}

export interface ProvenanceSource {
  ref_id: string;
  session_id: string;
  display_name: string;
  summary: string;
  category?: string;
  provider?: string;
  source_type?: string;
  attempt_id?: string | null;
  tool_name?: string | null;
  retrieved_at?: string;
  data_as_of?: string | null;
  freshness_status?: string;
  artifact_path?: string | null;
  source_uri?: string | null;
  raw_data?: string;
}

export interface ProvenanceListResponse {
  sources: ProvenanceSource[];
}

export interface PlanStaleness {
  status?: "fresh" | "stale" | "broken" | string;
  reasons?: string[];
  suggested_action?: string;
  plan_spot?: number | null;
  live_spot?: number | null;
  spot_drift_pct?: number | null;
  age_minutes?: number | null;
  as_of?: string | null;
}

export interface HubPlanArtifact {
  ticker?: string;
  underlying?: string;
  asset_type?: string;
  as_of?: string;
  expiry?: string | null;
  spot?: number | null;
  staleness?: PlanStaleness | null;
  plan_status?: "ready" | "partial" | "incomplete" | string;
  data_warnings?: string[];
  stage_errors?: string[];
  prediction?: PlanPrediction | null;
  events?: Array<Record<string, unknown>>;
  scenarios?: TradePlanScenario[];
  ranked_strategies?: Array<Record<string, unknown>>;
  recommended?: TradePlanWidget["recommended"];
  recommended_name?: string;
  recommended_rationale?: string;
  recommended_tier?: string;
  recommended_score?: number;
  recommended_legs?: TradePlanLeg[];
  max_profit?: number | null;
  max_loss?: number | null;
  horizon?: { name?: string; days?: number };
  regime?: Record<string, unknown>;
  global_factors?: IndexGlobalFactor[];
  sector_breadth?: Record<string, unknown>;
  factor_explanation?: { contributors?: IndexFactorContributor[] };
  factor_sensitivity?: Array<Record<string, unknown>>;
  event_impact_curves?: Array<Record<string, unknown>>;
  constituent_signals?: Array<Record<string, unknown>>;
  top_factors?: IndexFactorContributor[];
  accuracy?: Record<string, unknown>;
}

export interface HubPlanResponse {
  status: string;
  ticker?: string;
  asset_type?: string;
  artifact?: HubPlanArtifact | null;
  message?: string;
}

export interface AgentDebateArtifact {
  ticker?: string;
  rating?: string;
  trade_date?: string;
  as_of?: string;
  investment_debate?: {
    bull_summary?: string;
    bear_summary?: string;
    judge_decision?: string;
  };
  risk_debate?: {
    aggressive_summary?: string;
    conservative_summary?: string;
    neutral_summary?: string;
    judge_decision?: string;
  };
  final_trade_decision?: string;
}

export interface AgentDebateResponse {
  status: string;
  ticker?: string;
  running?: boolean;
  debate?: AgentDebateArtifact | null;
  message?: string;
}

export interface RunAgentDebateRequest {
  ticker: string;
  asset_type?: string;
  session_id?: string;
  refresh?: boolean;
}

// --- Connector runtime channel types ---

/** One mandate profile inside a `mandate.proposal` event (SPEC Consent §1). */
export interface MandateProfile {
  ordinal: number;
  label: string;
  /** Concrete ticker list, or a structural universe descriptor (e.g. "tech_sector"). */
  universe: string[] | string;
  max_order_usd: number;
  account_funding_usd?: number;
  max_total_exposure_usd?: number;
  daily_trade_cap: number;
  /** "none" for cash-only, otherwise a leverage descriptor/multiple. */
  leverage: string | number;
  instruments: string[];
  notes?: string;
}

/** Account block of a `mandate.proposal` event. */
export interface MandateProposalAccount {
  broker: string;
  type: string;
  funded_by: string;
}

/** Payload of the `mandate.proposal` SSE event (SPEC Consent §1). */
export interface MandateProposal {
  type?: string;
  proposal_id: string;
  session_id?: string;
  intent_normalized?: string;
  account?: MandateProposalAccount;
  ceilings_ref?: string;
  profiles: MandateProfile[];
  funding_note?: string;
  halt_note?: string;
  /** Present only when this proposal was triggered by a mandate breach (SPEC Consent §3). */
  reauth_for?: { breach_id?: string } | null;
}

/** Payload of the `mandate.committed` SSE event (SPEC Consent §1 COMMIT). */
export interface MandateCommitted {
  proposal_id?: string;
  mandate_id?: string;
  consent_record_id?: string;
  selected_ordinal?: number;
  broker?: string;
  /** Resolved limits, surfaced for the compact active-mandate badge. */
  max_order_usd?: number;
  daily_trade_cap?: number;
  expires_at?: string;
}

/** Payload of the `live.halted` SSE event (SPEC Consent §4). */
export interface LiveHalted {
  broker?: string | null;
  tripped_at?: string;
  by?: string;
  reason?: string;
}

/** Payload of the `live.action` SSE event (SPEC Consent §5 audit notify). */
export interface LiveAction {
  audit_id?: string;
  ts?: string;
  kind: string;
  intent_normalized?: string;
  outcome?: string;
  broker?: string;
  remote_tool?: string;
  error?: string | null;
}

/** Payload of the `agent.action` SSE event (autonomous agent audit notify). */
export interface AgentAudit {
  audit_id?: string;
  kind?: string;
  outcome?: string;
  at?: string;
  detail?: Record<string, unknown>;
}

export interface CommitMandateRequest {
  broker: string;
  proposal_id: string;
  selected_ordinal: number;
  /** Present only on the adjust path (SPEC Consent §3); null otherwise. */
  adjustments?: Record<string, unknown> | null;
  /** Explicit affirmative consent; the surface sets it on the user's click. */
  consent_ack: boolean;
  session_id?: string;
  account_ref?: string;
  lifetime_days?: number;
}

export interface CommitMandateResponse {
  mandate_id: string;
  consent_record_id: string;
  selected_ordinal?: number;
  broker?: string;
  max_order_usd?: number;
  daily_trade_cap?: number;
  expires_at?: string;
}

export interface AutonomousAgentConstraints {
  mode?: string;
  budget_inr?: number;
  max_daily_loss_inr?: number;
  confidence_threshold?: number;
  market_hours_only?: boolean;
  max_open_positions?: number;
  max_lots?: number;
  trailing_stop_inr?: number;
  max_hold_minutes?: number;
  max_losses?: number;
  max_losses_consecutive?: boolean;
  max_losses_per_day?: boolean;
  entry_from?: string;
  entry_until?: string;
}

export interface AutonomousAgentMandateSummary {
  holding_period?: string;
  flatten_policy?: string;
  product_type?: string;
  revision_policy?: string;
  confidence_threshold?: number;
  allowed_instruments?: string[];
}

export interface AutonomousAgentExecutionContext {
  broker?: string;
  venue?: string;
  market_region?: "IN" | "US";
  analyze_mode?: boolean;
  paper?: boolean;
  context_generation?: string;
  positions_authority?: string;
  simulator_active?: boolean;
  profile_id?: string;
}

export interface AutonomousAgentRuntime {
  /** [label, text] rows: what the agent is held to (the same rows its approval card showed). */
  enforced_terms?: [string, string][];
  /** Whether its stops are armed now, read from the handoff and the watcher. */
  stops?: { state: "flat" | "armed" | "not_armed"; headline: string; rows: [string, string][] };
  mandate_summary?: AutonomousAgentMandateSummary;
  alert_rules_summary?: Record<string, unknown>;
  bootstrap_status?: "pending" | "running" | "done" | "failed" | null;
  bootstrap_error?: string | null;
  scheduler_health?: "ok" | "stale" | "disabled" | "unknown" | "initializing" | "bootstrap_failed";
  market_open?: boolean;
  nautilus_watch_enabled?: boolean;
  nautilus_process_alive?: boolean;
  nautilus_state?: "node_on" | "poll_ok" | "expected" | "stale" | "off";
  nautilus_bound_agent_id?: string | null;
  nautilus_registry_agent_ids?: string[];
  nautilus_in_registry?: boolean;
  watch_path?: string;
  watch_configured?: boolean;
  position_tracked?: boolean;
  handoff_active?: boolean;
  paper_session_linked?: boolean;
  last_decision?: Record<string, unknown> | null;
  last_revision_at?: string | null;
  last_bridge_alert_at?: string | null;
  open_positions?: number | null;
  held_not_booked?: number;
  /** What the newest open problems say, at most three. */
  problems?: string[];
  /** `null`: unreadable, not zero. */
  unconfirmed_orders?: number | null;
  open_problems?: number | null;
  execution_context?: AutonomousAgentExecutionContext | null;
  analyze_mode?: boolean | null;
  watch_strategy?: string | null;
  watch_spec_updated_at?: string | null;
}

export interface AutonomousStackHealth {
  nautilus_watch_enabled?: boolean;
  nautilus_process_alive?: boolean;
  nautilus_state?: "node_on" | "poll_ok" | "expected" | "stale" | "off";
  nautilus_bound_agent_id?: string | null;
  nautilus_registry_agent_ids?: string[];
  scheduler_health?: string;
  market_open?: boolean;
  paper_session_enabled?: boolean;
  /** `null`: the halt state cannot be read, so it is neither on nor off. */
  agent_trading_enabled?: boolean | null;
  /** Whether the anchor agent could actually place a trade right now; `null` when there is no
   * running agent to check (see `cannot_trade_reason` for why, e.g. `"no_running_agent"`). */
  can_trade?: boolean | null;
  /** Whether alerts can reach the owner's phone; `ok: null` when OpenAlgo cannot say. */
  phone_alerts?: { ok: boolean | null; problem: string | null; unsent: number };
  /** Why `can_trade` isn't true, e.g. `"broker_session_dead"` or `"no_running_agent"`. */
  cannot_trade_reason?: string | null;
}

export interface AutonomousAgentSchedules {
  watch_ms?: number;
  research_ms?: number;
}

export interface WatchRecord {
  watch_id: string;
  owner_kind: string;
  owner_id: string;
  vibe_session_id?: string;
  label?: string | null;
  symbols?: string[];
  watch_spec?: Record<string, unknown>;
  status?: string;
  one_shot?: boolean;
  created_at?: string;
  updated_at?: string;
  last_fired_at?: string | null;
  last_alert_message?: string | null;
}

export interface WatchesListResponse {
  status: string;
  watches: WatchRecord[];
  count: number;
}

export interface WatchRuleTelemetry {
  symbol: string;
  metric: string;
  condition_text: string;
  threshold: number;
  direction?: string;
  current: {
    ltp?: number;
    baseline_ltp?: number;
    move_pct?: number;
    oi?: number;
    volume?: number;
  };
  distance: {
    fired: boolean;
    remaining?: number | null;
    unit: "pct" | "points";
  };
  quote_available: boolean;
}

export interface WatchLiveSnapshot {
  watch_id: string;
  label?: string | null;
  rules: WatchRuleTelemetry[];
  last_fired_at?: string | null;
}

export interface WatchesLiveResponse {
  status: string;
  fetched_at: string;
  market_open?: boolean | null;
  quotes_ok?: boolean;
  watches: WatchLiveSnapshot[];
  count?: number;
}

export interface AutonomousAgentThesis {
  direction?: string;
  strategy?: string;
  confidence?: number;
  rationale?: string;
  updated_at?: string;
}

export interface MemoryEntrySummary {
  id: string;
  title: string;
  description: string;
  memory_type: string;
  source: string;
  agent_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface MemoryEntryDetail extends MemoryEntrySummary {
  body: string;
}

export interface MemoryEntryListResponse {
  entries: MemoryEntrySummary[];
}

export interface MemoryCommitInfo {
  sha: string;
  date: string;
  message: string;
}

export interface MemoryHistoryResponse {
  entry_id: string;
  commits: MemoryCommitInfo[];
}

export interface MemoryDiffResponse {
  entry_id: string;
  from_sha: string;
  to_sha: string;
  diff: string;
}

export interface AutonomousAgentInstance {
  id: string;
  type?: string;
  name: string;
  status: string;
  // "restart" is the force-pause every process start applies to running agents
  // (proposals.py:pause_running_agents_on_boot) — it was missing here.
  pause_reason?: "user" | "infra" | "restart" | null;
  // Terminal-stop cause. "simulation_complete" means the replay pass ended; a stopped agent
  // is never resumable, which is what distinguishes it from a restart-paused one.
  stop_reason?: "user" | "simulation_complete" | string | null;
  // Set by the risk halt (nautilus_openalgo_bridge.risk_state); Resume lifts it.
  trading_halted?: boolean;
  trading_halt_reason?: string | null;
  infra_pending?: string[];
  vibe_session_id?: string;
  symbols: string[];
  mandate?: string;
  mandate_config?: Record<string, unknown>;
  constraints?: AutonomousAgentConstraints;
  schedules?: AutonomousAgentSchedules;
  alert_rules?: Record<string, unknown>;
  thesis?: AutonomousAgentThesis;
  last_watch_at?: string | null;
  // Host-clock stamp of the same watch: in a replay `last_watch_at` is a sim instant.
  last_watch_wall_at?: string | null;
  last_full_reasoning_at?: string | null;
  last_revision_at?: string | null;
  last_decision?: Record<string, unknown> | null;
  streaming?: boolean;
  bootstrap_status?: "pending" | "running" | "awaiting_plan_approval" | "done" | "failed" | "plan_rejected" | null;
  bootstrap_error?: string | null;
  plan_approved_at?: string | null;
  plan_approval_required?: boolean;
  active_trade_plan_widget_id?: string | null;
  approved_trade_plan_widget_id?: string | null;
  plan_revision_source?: "bootstrap" | "user_guidance" | "watcher" | string | null;
  watch_spec?: { rules?: Array<Record<string, unknown>>; strategy?: string };
  runtime?: AutonomousAgentRuntime;
  created_at?: string;
}

/** A replay pass is one simulation; when it ends the agent stops terminally and the human is
 * asked whether to run the next one. See docs/add/autonomous_agents.md § "Simulation runs". */
export type NextSimulationChoice = "same_configuration" | "new_configuration" | "decline";

export interface SimulationPromptState {
  agent_id: string;
  found: boolean;
  status?: string;
  stop_reason?: string | null;
  pause_reason?: string | null;
  simulation_complete: boolean;
  result?: {
    realized_net_pnl_inr: number | null;
    recorded_exits: number;
    missing_exit_pnl: number;
    estimated_exits: number;
    end_position_status: string | null;
  } | null;
  prompt_pending: boolean;
  resumable?: boolean;
  simulation_run_id?: string | null;
  completed_run_id?: string | null;
  next_run_id?: string | null;
  completed_at?: string | null;
  answered_at?: string | null;
  answer?: string | null;
  choices?: NextSimulationChoice[];
  config?: Record<string, unknown>;
  data_retained?: boolean;
}

export interface NextSimulationResponse {
  status: string;
  action: "started" | "prefill" | "declined";
  agent_id?: string;
  previous_agent_id?: string;
  agent?: AutonomousAgentInstance;
  vibe_session_id?: string;
  config?: Record<string, unknown>;
  message?: string;
  data_retained?: boolean;
}

export interface AutonomousAgentProposal {
  type: "autonomous_agent.proposal";
  /** [label, text] rows: what the system will do, built from the values that arm it. */
  enforced_terms?: [string, string][];
  proposal_id: string;
  status: string;
  missing_fields?: string[];
  clarifying_prompt?: string;
  symbols: string[];
  name: string;
  mandate?: string;
  constraints?: AutonomousAgentConstraints;
  schedules?: AutonomousAgentSchedules;
  alert_rules?: Record<string, unknown>;
  session_id?: string;
  orchestrator_session_id?: string;
  expires_at_ms?: number;
  execution_market?: "IN" | "US";
  execution_backend?: "openalgo" | "alpaca";
  routing_errors?: string[];
  routing_warnings?: string[];
  stack_health?: AutonomousStackHealth;
  mandate_config?: Record<string, unknown> & {
    agent_mode?: string;
    intent?: AgentIntentSnapshot;
  };
  committed_agent_id?: string;
  superseded?: boolean;
  superseded_by?: string;
}

export interface AgentIntentSnapshot {
  engagement?: "observe" | "trade";
  instruments?: Array<"equity" | "options" | "futures" | "index">;
  symbols?: string[];
  schedules?: { watch_ms?: number; research_ms?: number };
  watch_conditions?: Array<{
    kind?: string;
    symbol?: string;
    label?: string;
    params?: Record<string, unknown>;
  }>;
  capabilities?: {
    widgets?: boolean;
    payoff?: boolean;
    charges?: boolean;
    execution?: boolean;
    index_outlook?: boolean;
  };
  needs_clarification?: string[];
}

export interface AutonomousAgentsListResponse {
  agents: AutonomousAgentInstance[];
  stack_health?: AutonomousStackHealth;
}

/** A position still open on the broker book after clear-all. It belongs to no agent, so it was
 * reported and NOT closed (a human's manual trade is not an agent's). Raw OpenAlgo book row. */
export interface UnownedPosition {
  symbol?: string;
  tradingsymbol?: string;
  exchange?: string;
  product?: string;
  quantity?: number | string;
  netqty?: number | string;
}

/** "ok" only when every agent asked for was read back flat. `remaining_positions` null = unknown. */
export interface CloseAgentPositionsResponse {
  status: "ok" | "partial";
  agents: Record<string, { status: "ok" | "partial"; remaining_positions: number | null; error: string | null }>;
  unowned_positions?: UnownedPosition[];
  book_error?: string | null;
}

export interface ClearAllAutonomousAgentsResponse {
  /** "ok" only when nothing went wrong; "partial" for a failed stop/delete/flatten, a Nautilus
   * watch that errored, or an unreadable position book. */
  status: "ok" | "partial" | string;
  stopped: string[];
  deleted: string[];
  remaining_count: number;
  /** Per agent id: that agent's own delete-with-flatten outcome. */
  flatten?: Record<
    string,
    { status?: string; error?: string; remaining_positions?: number | null } | null
  >;
  unowned_positions?: UnownedPosition[];
  /** Why the book could not be read; `unowned_positions` is then empty because unknown, not flat. */
  book_error?: string | null;
  agents_stopped?: boolean;
  artifacts_cleared?: Record<string, number>;
  nautilus?: Record<string, unknown> & { error?: string };
  errors?: Array<{ agent_id: string; phase: string; error: string }>;
}

export interface CommitAutonomousAgentRequest {
  proposal_id: string;
  consent_ack: boolean;
  session_id?: string;
}

export interface CommitAutonomousAgentResponse {
  status: string;
  agent: AutonomousAgentInstance;
  vibe_session_id: string;
  paper_session_warnings?: string[];
  already_committed?: boolean;
  infra_paused?: boolean;
}

export interface DraftAutonomousAgentResponse {
  agent_id: string;
  session_id: string;
  agent: AutonomousAgentInstance;
}

export interface HaltLiveResponse {
  halted: boolean;
  broker?: string | null;
  reason: string;
  sentinel: string;
}

export interface LiveAuthorizeResponse {
  broker: string;
  connector_profile: string;
  oauth_token_present: boolean;
  instruction: string;
  note?: string;
}

/** Mandate limits surfaced inside a `GET /live/status` broker entry (SPEC §7.5). */
export interface LiveMandateLimits {
  max_order_notional_usd?: number;
  max_total_exposure_usd?: number;
  max_leverage?: number;
  max_trades_per_day?: number;
  allowed_instruments?: string[];
  allowed_symbols?: string[];
  account_funding_usd?: number;
  [key: string]: unknown;
}

/** Active mandate block of a `GET /live/status` broker entry. */
export interface LiveMandateStatus {
  broker?: string;
  mandate_id?: string;
  account_ref?: string;
  created_at?: string;
  limits?: LiveMandateLimits;
  /** ISO timestamp the mandate auto-expires (SPEC §7.5 #7 proactive expiry). */
  expires_at?: string;
  expires_in_seconds?: number | null;
  expired?: boolean;
}

/** Runner liveness block of a `GET /live/status` broker entry (SPEC §7.5 #3). */
export interface LiveRunnerLiveness {
  broker?: string;
  alive: boolean;
  /** Unix epoch seconds of the last heartbeat tick; null if the runner never started. */
  last_tick?: number | string | null;
  last_tick_age_seconds?: number | null;
}

interface BrokerConnectionStatus {
  profile_id?: string | null;
  transport?: string | null;
  connection_state?: string | null;
  configured?: boolean | null;
  credential_source?: string | null;
  sdk_installed?: boolean | null;
  last_checked_at?: string | null;
  environment_identity?: string | null;
  readonly?: boolean | null;
  capabilities?: string[] | null;
  error_code?: string | null;
  error?: string | null;
}

export interface LiveBrokerAuthStatus extends BrokerConnectionStatus {
  broker: string;
  oauth_token_present: boolean;
  is_live_broker: boolean;
}

export interface ConnectorVerifyResponse extends BrokerConnectionStatus {
  status?: string;
  [key: string]: unknown;
}

/** Built-in trading connector profile (`GET /trading/connectors`). */
export interface TradingConnectorProfile {
  id: string;
  connector: string;
  label: string;
  environment: string;
  transport: string;
  capabilities: string[];
  readonly: boolean;
  config: Record<string, unknown>;
  notes: string;
  selected: boolean;
}

export interface TradingConnectorsResponse {
  selected_profile: string;
  profiles: TradingConnectorProfile[];
}

export interface SelectTradingConnectorResponse {
  status: string;
  selected_profile: string;
}

export interface TradingConnectorCheckResponse {
  status: string;
  profile_id?: string;
  connector?: string;
  environment?: string;
  transport?: string;
  error?: string;
  analyze_mode?: boolean;
  broker?: string;
  broker_display?: string;
  host?: string;
  switch_url?: string;
  warning?: string;
  token_sync_warning?: string;
  token_sync_ok?: boolean;
  [key: string]: unknown;
}

/** Who/why/when a kill switch was tripped; every field null when the sentinel carries no attribution. */
export interface RestingEntry {
  orderid: string;
  symbol: string;
  action: string;
  quantity: number;
  pricetype: string;
  price: number;
}

export interface LiveHaltRecord {
  by: string | null;
  reason: string | null;
  tripped_at: string | null;
}

/** One broker entry in the `GET /live/status` response. */
export interface LiveBrokerStatus {
  auth: LiveBrokerAuthStatus;
  mandate?: LiveMandateStatus | null;
  runner: LiveRunnerLiveness;
  halted: boolean;
  halt?: LiveHaltRecord | null;
  decision_budget?: LiveDecisionBudget | null;
}

export interface LiveDecisionSettings {
  interval_seconds: number;
  daily_at: string | null;
  timezone: string;
  max_daily_turns: number;
  max_daily_tokens: number;
  max_daily_cost_usd: number | null;
  input_usd_per_million: number | null;
  output_usd_per_million: number | null;
}

export interface LiveDecisionBudget {
  settings?: LiveDecisionSettings;
  usage?: { day: string; turns: number; tokens: number; estimated_cost_usd: number | null; unaccounted_turns: number };
  projected_daily_cost_usd?: number | null;
  error?: string;
}

/** Response of `GET /live/status` (SPEC §7.5 runner status panel + C2). */
export interface LiveStatus {
  brokers: LiveBrokerStatus[];
  global_halted: boolean;
  /** Attribution of the global kill switch (absent on an older backend). */
  halt?: LiveHaltRecord | null;
}

/** Response of `POST /live/runner/start|stop`. */
export interface LiveRunnerResponse {
  broker: string;
  started?: boolean;
  already_running?: boolean;
  stopped?: boolean;
  was_running?: boolean;
}

/** A turn that started (HTTP 200). */
export interface SentMessage {
  /** The server had this client id already: nothing was started. */
  replayed?: boolean;
  message_id: string;
  attempt_id: string;
}

/** A message accepted while a turn runs; it joins that turn or starts the next (HTTP 202). */
export interface QueuedMessage {
  replayed?: boolean;
  status: "queued";
  input_id: string;
  attempt_id: string | null;
  position: number;
}

export type SendMessageResult = SentMessage | QueuedMessage;

export function isQueuedMessage(result: SendMessageResult): result is QueuedMessage {
  return (result as QueuedMessage).status === "queued";
}

/** A message waiting to join a session's conversation. */
export interface PendingInputView {
  input_id: string;
  content: string;
  queued_at?: number | string;
  queued_during?: string | null;
  status: "queued" | "delivering";
}

export interface CancelSessionResult {
  status: string;
  pending_inputs?: PendingInputView[];
}

/** Item types the thread endpoint and item events show a client. */
export type ThreadItemType =
  | "turn_start"
  | "user"
  | "assistant"
  | "tool_result"
  | "plan"
  | "question"
  | "compaction"
  | "turn_end";

/** Client view of one recorded thread item (`display_item` on the server). */
export interface BackgroundTask {
  task_id: string;
  tool: string;
  status: "running" | "cancelling";
  started_at: number;
}

export interface ThreadDisplayItem {
  observed_prices?: import("@/types/agent").ObservedPrices[];
  origin?: "background";
  seq: number;
  /** Epoch seconds. */
  ts: number;
  turn_id: string;
  type: ThreadItemType;
  /** turn_start */
  prompt?: unknown;
  model?: string | null;
  provider?: string | null;
  /** user / assistant / tool_result */
  content?: unknown;
  /** assistant */
  phase?: "commentary" | "final" | null;
  reasoning_content?: string | null;
  tool_calls?: Array<{ id?: string | null; name?: string | null; arguments?: Record<string, string> }>;
  /** tool_result */
  tool_call_id?: string;
  name?: string;
  status?: string | null;
  elapsed_ms?: number | null;
  artifact?: { filename?: string; download_url?: string } | null;
  written_output?: WrittenOutput;
  images?: Array<{ path: string; mime_type?: string; alt?: string; download_url?: string }>;
  plan_id?: string;
  steps?: Array<{ step: string; status: string }>;
  question_id?: string;
  options?: string[];
  allow_free_text?: boolean;
  /** compaction */
  summary?: string | null;
  replaces_through_seq?: number;
  /** Display-only facts retained by session migration. */
  display?: { run_id?: string; metrics?: Record<string, number>; started_at?: number; reasoning_effort?: string };
  /** tool_result of `project_write` that changed the session's project (#2518). */
  project_change?: {
    from?: string | null;
    to?: string | null;
    pinned?: boolean;
    reason?: string;
    name?: string | null;
    message?: string;
  } | null;
  /** turn_end */
  usage?: Record<string, unknown> | null;
  error?: string | null;
  run_dir?: string | null;
}

export interface ThreadPage {
  session_id: string;
  items: ThreadDisplayItem[];
  has_more: boolean;
  /** Highest seq in the thread; the event stream continues live from it. */
  cursor: number;
}

export interface PaperPosition { symbol: string; qty: number; avg_cost: number | string }
export interface PaperSummary {
  interval?: "1D" | "5m";
  shadow?:number;
  id: string; label: string; base_currency: string; mode: "manual" | "strategy";
  cursor_utc: string; hidden: number; legacy_market: string | null;
}
export interface DividendReceivable {
  total: number;
  rate_date: string | null;
  legs: { currency: string; amount: number; value: number; rate: number }[];
}
export interface PaperPoint {
  dividend_receivable?: DividendReceivable;
  date: string; nav_base: string | null; cash_base: string | null; provisional: number;
  gap?: "pending" | "invalid";
  hindsight: number; isolation_level: string | null;
}
export interface PaperAccount extends PaperSummary {
  binding_id?: string | null;
  daily?: {
    status: "waiting" | "settled" | "pending" | "catching_up" | "incident";
    checked: string;
    day: string | null;
    reason?: string | null;
    diagnosis?: string;
    agent_error?: boolean;
    last_success?: string | null;
  };
  comparison?:Comparison|null;
  fx_orders?:{id:string;from_ccy:string;to_ccy:string;from_amount:string;to_amount:string|null;status:string}[];
  cash: Record<string, string>; positions: PaperPosition[]; nav: PaperPoint[]; drawdowns?: Record<string, number>;
  report: {
    periods?: ReturnPeriod[];
    total_return: number | null;
    max_drawdown: number | null;
    gap?: { date: string; reason: "pending" | "invalid" | "excluded" | "nonpositive_base" };
  };
  orders: {id: string; symbol: string; side: string; qty: number; status: string; reason_code?: string}[];
  fills: {id: string; currency?: string | null; fill_instant?: string; session_date: string; symbol: string; side: string; qty: number; price: string; fee: string}[];
  events: {id: number; instant: string; code: string; detail: Record<string,unknown>}[];
  binding_terms?: {status:"pending" | "unverified"} | {
    status:"verified"; first_session:string; market:string; schedule:string; price_basis:string;
    slippage_bps:number; rates:Record<string,string>; report_sha256:string|null; execution_sha256:string;
  };
  versions: {binding_id: string; sha256: string; stored_at_utc: string}[];
}
export interface PaperPreview {
  version: string; symbols: string[];
  differences: {market: "us" | "hk" | "cn_a" | "in"; backtest_slippage: number; paper_slippage?: number; whole_shares: boolean};
}
export const paperApi = {
  list: async (hidden = false) => {
    const rows = new Map<string, PaperSummary>();
    const size = 500;
    for (let offset = 0; ; offset += size) {
      const page = requireList<PaperSummary>(await request<unknown>(
        `/api/paper-accounts?include_hidden=${hidden}&limit=${size}&offset=${offset}`,
      ), "accounts", "/api/paper-accounts");
      for (const row of page) {
        if (rows.has(row.id)) throw new Error(i18n.t("paper.accountUnavailable"));
        rows.set(row.id, row);
      }
      if (page.length < size) return Array.from(rows.values());
    }
  },
  get: (id: string) => request<PaperAccount>(`/api/paper-accounts/${encodeURIComponent(id)}`),
  preview: (id: string, pin?: string) => request<PaperPreview>(`/api/paper-strategy?run_id=${encodeURIComponent(id)}${pin ? "&report_sha256=" + encodeURIComponent(pin) : ""}`),
  write: (body: Record<string,unknown>) =>
    request<{id?: string; status?: string; reason?: string; market?: string; binding_id?: string | null; versions?: PaperAccount["versions"]}>("/api/paper-accounts",
      { method: "POST", body: JSON.stringify(body) }, 35000),
};

export interface PersonalVersion {
  error?: "journal_evidence_unavailable"
  opening?:{cash:string;nav:number;holdings:Record<string,number>;costs?:Record<string,string>}
  version: string; source_id: string; through: string; market: string; run_id: string | null
  quarters: {quarter:string; passed:boolean; reason?:string; matched?:number; actual?:number; p?:number; f1?:number}[]
  model: null | { hold:number; stop:number; weight:number; train_end:string; benchmark:string;
    leaves:{id:number; conditions:[string,boolean,number][]; positives:number;total:number}[] }
}
interface ShadowDividends {
  earned: number; journal: number; paid: number; outstanding: number
}
interface ShadowCoverage {
  real: { gross: number; matched: number; ratio: number | null }
  paper: { gross: number; matched: number; ratio: number | null }
  buy_effect: number | null
  sell_effect: number | null
}
export interface ShadowSessionGap {
  execution_coverage?: ShadowCoverage
  dividends?: ShadowDividends
  deviations: NonNullable<Comparison["deviations"]>
  executions: NonNullable<Comparison["executions"]>
  opening_gap: number; gap: number; change: number; position_change: number
  fees_saved: number; price_effect: number | null; matched_sides: number; unmatched_cash: number
  dividend_effect: number; fractional_cash: number; unexplained: number
}
export interface Comparison {
  first_divergence?: {date?:string;stage:string;candidates?:string[];constraints?:string[];decision?:string;version_sha256?:string;reason?:string};
  first_late_decision?: string;
  opening_basis?: "portfolio_snapshot" | "journal" | "unknown";
  activity_source?: "journal";
  journal_version?: string
  evidence_break?: { date: string; check: "transfer" | "decision" | "execution" | "close" };
  source_id:string;version:string;anchor:string; real_through:string; paper_through:string|null
  through:string|null; stopped:boolean; reason:string|null; difference_pp:number|null
  real_periods?: ReturnPeriod[]
  paper_periods?: ReturnPeriod[]
  curve:{date:string;real:number|null;paper:number|null;session_gap?:ShadowSessionGap}[]
  latest_gap?: ShadowSessionGap
  risk?:Record<"real"|"paper",{max_drawdown:number}>
  attribution?: {
    currency: string; gap: number; fees_saved: number; unexplained: number;
    matched_sides?: number; price_effect?: number | null;
    dividends?: ShadowDividends
    execution_coverage?: ShadowCoverage
    unmatched_cash?: number; closing_positions?: number; dividend_effect?: number; fractional_cash?: number;
  }
  activity?:{real:number;paper:number}
  exposure?:{real:number|null;paper:number|null}
  segments?: { version?: string; effective?: string; anchor?: string; opening_journal_version?: string; portfolio_captured_at?: string }[]
  executions?:Record<"real_only"|"paper_only"|"different_sides"|"different_units"|"same_units", number>
  deviations?:{real_only:number;paper_only:number;same_day:number}
}
export type ReturnPeriod = { start: string; end: string; sessions: number } & (
  | { funded: false }
  | { funded: true; twr: number; max_drawdown: number }
);

export interface PersonalResult {
  report_sha256?: string
  account_id?:string;version?:string;run_id?:string;start?:string;end?:string
  execution?:string; sessions?:number;benchmark?:string;metrics?:{below_minimum?:number;minimum_by_symbol?:Record<string,number>;total_return:number;max_drawdown:number;gross_turnover:number;fees:number;total_trades:number}
  variants?:{hold:number;metrics:{total_return:number}}[]
  periods?:{quarter:string;return:number;market_return:number}[]
  windows?: {
    test_start: string; test_end: string
    real_return: number | null; paper_return: number | null
    real_periods?: ReturnPeriod[]; paper_periods?: ReturnPeriod[]
  }[]
}
export const personalApi = {
  list: () => request<PersonalVersion[]>("/api/personal-strategies"),
  execute: (body: Record<string,unknown>) => request<PersonalResult>("/api/personal-strategies",
    {method:"POST",body:JSON.stringify(body)},310000)
}


type CombinedAmounts = {
  equity_gap?: Omit<NonNullable<Comparison["attribution"]>, "currency" | "closing_positions"> & {
    opening_gap: number;
    position_change: number;
    fx_effect: number;
  };
} & Record<"real" | "paper", {
  opening: number;
  transfers: number;
  local_pnl: number;
  fx_effect: number;
  closing: number;
}>;

export interface CombinedComparison {
  conflict?: { market: string; symbol: string; date: string };
  accounts?: {
    account_id: string;
    currency: string;
    anchor: string;
    through: string | null;
    stopped: boolean;
    reason: string | null;
    evidence_break?: Comparison["evidence_break"];
    opening_basis?: Comparison["opening_basis"];
    reporting?: CombinedAmounts;
    native?: CombinedAmounts;
  }[];
  attribution?: CombinedAmounts & {
    opening_fx_date: string | null;
    by_currency: Record<string, CombinedAmounts>;
  };
  currency: string;
  anchor: string | null;
  through: string | null;
  reason: string | null;
  difference_pp: number | null;
  real_nav?: number;
  paper_nav?: number;
  real_periods?: ReturnPeriod[];
  paper_periods?: ReturnPeriod[];
  curve: {date:string;real:number|null;paper:number|null;fx_date:string|null}[];
}
export const combineShadows = (account_ids: string[],base_currency:string) =>
  request<CombinedComparison>("/api/personal-strategies", {
    method: "POST",body:JSON.stringify({action:"combine",account_ids,base_currency})
  },310000);

// --- Decision-quality types — per-decision grading of the agent's judgement ---

export interface AgentDecisionQualityMetrics {
  horizon: string;
  decisions_total: number;
  decisions_scored: number;
  /** Share of decisions that could not be judged. A rise here invalidates apparent
   *  improvements in every metric below it, so it is always surfaced alongside them. */
  unscored_coverage: number | null;
  mean_regret_vs_candidates: number | null;
  mean_regret_vs_oracle: number | null;
  mean_divergence_vs_ledger_rec: number | null;
  mean_action_value: number | null;
  mean_realized_move_pct: number | null;
  regret_free_rate: number | null;
  win_rate: number | null;
  confidence_brier: number | null;
  confidence_sample_count: number | null;
  /** Brier score of always saying how often these decisions were good. */
  confidence_brier_constant?: number | null;
  /** Decisions behind the regret figures, and how many of the scored windows share no time. */
  regret_count?: number;
  independent_calls?: number | null;
  reliability_bins?: unknown[];
  by_decision_kind?: Record<string, number>;
  /** Market track (the calls scored against the market's own drift), one row per decision over all horizons. */
  market_decisions?: number;
  market_hit_rate?: number | null;
  /** Hit rate above the drift baseline, as a fraction. */
  market_alpha?: number | null;
  /** false until there are enough decisions and the market moved both ways: do not read as skill. */
  market_readable?: boolean;
  market_track?: {
    independent_calls?: number | null;
    direction_ci_low?: number | null;
    direction_ci_high?: number | null;
    baseline_hit_rate?: number | null;
  };
}

export interface AgentDecisionQualityResponse {
  agent_id: string;
  horizon: string;
  metrics: AgentDecisionQualityMetrics;
}

export interface AgentGradedDecision {
  decision_id: string;
  horizon: string;
  evaluated_at: string | null;
  ticker: string | null;
  decision: string | null;
  decision_at: string | null;
  confidence: number | null;
  spot_at_decision: number | null;
  spot_at_horizon: number | null;
  realized_move_pct: number | null;
  actual_pnl_inr: number | null;
  best_candidate_pnl_inr: number | null;
  best_candidate_rank: number | null;
  best_candidate_strategy: string | null;
  regret_vs_candidates: number | null;
  ledger_rec_pnl_inr: number | null;
  divergence_vs_ledger_rec: number | null;
  oracle_pnl_inr: number | null;
  oracle_strategy: string | null;
  regret_vs_oracle: number | null;
  do_nothing_pnl_inr: number | null;
  action_value: number | null;
  /** "good" / "bad" / "neutral", or an `unscored_*` code naming the missing input. */
  verdict: string | null;
  was_good: boolean | null;
  notes: string | null;
}

export interface AgentGradedDecisionsResponse {
  agent_id: string;
  horizon: string;
  decisions: AgentGradedDecision[];
}

// --- Board 2 (Agent) types — 2026-08-25-dual-board-advisory-agent-ui ---

export interface AgentBoardPnlSummary {
  trade_count: number;
  agent_actual_total_pnl_inr: number | null;
  shadow_total_pnl_inr: number | null;
  shadow_minus_actual_inr: number | null;
  /** Trades with both figures: the difference is over these only. */
  compared_trade_count?: number;
  pricing_method_breakdown?: Record<
    string,
    {
      trade_count: number;
      agent_actual_total_pnl_inr: number | null;
      shadow_total_pnl_inr: number | null;
      shadow_minus_actual_inr: number | null;
    }
  >;
}

export interface AgentBoardAlignment {
  total: number;
  aligned: number;
  diverged: number;
  alignment_rate: number | null;
  recent_divergences: Array<{
    compared_at: string;
    symbol: string;
    agent_strategy?: string | null;
    shadow_strategy?: string | null;
    shadow_tier?: string | null;
  }>;
  prediction_ledger: {
    total: number;
    aligned: number;
    diverged: number;
    alignment_rate: number | null;
  };
}

export interface AgentBoardTrackPerformance {
  /** The agent track only: before charges, the shadow mark's basis. Its other figures are after charges. */
  gross_pnl?: number | null;
  /** Largest fall of the running P&L from its peak over closed trades; null with no trades. */
  max_drawdown?: number | null;
  trade_count: number;
  win_rate: number | null;
  expectancy: number | null;
  net_pnl: number;
  /** The rate these average wins and losses need to make nothing; null until there is a win and a loss. */
  breakeven_win_rate?: number | null;
  /** Trade windows that share no day, and the 95% interval of the win rate on that many; null when unknown. */
  independent_calls?: number | null;
  win_rate_ci_low?: number | null;
  win_rate_ci_high?: number | null;
}

export interface AgentBoardStrategySnapshot {
  snapshot_at: string;
  ticker: string | null;
  decision: string | null;
  rationale: string | null;
  confidence: number | null;
  direction: string | null;
  strategy: string | null;
}

export interface AgentBoardSummary {
  agent_id: string;
  pnl_summary: AgentBoardPnlSummary;
  alignment: AgentBoardAlignment;
  performance?: { shadow: AgentBoardTrackPerformance; agent_actual: AgentBoardTrackPerformance };
  strategy_review_state?: { last_decision?: string; last_reviewed_at?: string; auto_tuned?: boolean };
  /** Oldest first, newest 100. */
  strategy_evolution?: AgentBoardStrategySnapshot[];
}

export interface AgentBoardWealthCurvePoint {
  exit_at: string;
  symbol?: string;
  cumulative_shadow_pnl_inr: number;
  cumulative_agent_actual_pnl_inr: number;
  /** false: the actual value is the previous cumulative carried forward (this trade's agent P&L is not reconciled yet). */
  agent_actual_reconciled?: boolean;
}

export interface AgentBoardWealthCurveResponse {
  agent_id: string;
  points: AgentBoardWealthCurvePoint[];
}

export interface AgentBoardHindsightCandidate {
  candidate_rank: number;
  trade_count: number;
  total_shadow_pnl_inr: number;
}

export interface AgentBoardAttributionFinding {
  factor: string;
  direction: "favored_winner" | "favored_choice" | "neutral";
  magnitude: number;
  confidence: number | null;
  source_mechanism: string;
  symbol?: string;
  entry_at?: string;
  winning_candidate_rank?: number;
  winning_strategy_name?: string | null;
  chosen_strategy_name?: string | null;
}

export interface AgentBoardAttributionRollupRow {
  factor: string;
  favored_winner_count: number;
  favored_choice_count: number;
  average_magnitude: number;
}

export interface AgentBoardHindsightSummary {
  trade_decision_points: number;
  candidates: AgentBoardHindsightCandidate[];
  best_candidate_rank: number | null;
  attribution_findings: AgentBoardAttributionFinding[];
  attribution_factor_rollup: AgentBoardAttributionRollupRow[];
}

export interface AgentBoardHindsightCurvePoint {
  exit_at: string;
  strategy_name?: string | null;
  cumulative_shadow_pnl_inr: number;
}

export interface AgentBoardHindsightCurve {
  candidate_rank: number;
  points: AgentBoardHindsightCurvePoint[];
}

export interface AgentBoardHindsightCurvesResponse {
  agent_id: string;
  curves: AgentBoardHindsightCurve[];
}

export interface ModelVersionTimelinePerformance {
  trade_count: number;
  win_count: number;
  loss_count: number;
  breakeven_count: number;
  win_rate: number | null;
  expectancy: number | null;
  average_win: number | null;
  average_loss: number | null;
  gross_profit: number;
  gross_loss: number;
  net_pnl: number;
  /** The rate these average wins and losses need to make nothing; null until there is a win and a loss. */
  breakeven_win_rate?: number | null;
  /** Trade windows that share no day, and the 95% interval of the win rate on that many; null when unknown. */
  independent_calls?: number | null;
  win_rate_ci_low?: number | null;
  win_rate_ci_high?: number | null;
}

export interface ModelVersionTimelineEntry {
  proposal_id: string;
  weight_id: string;
  applied_at: string;
  value_before: number | null;
  value_after: number | null;
  rationale: string;
  window_days: number;
  performance_before: ModelVersionTimelinePerformance;
  performance_after: ModelVersionTimelinePerformance;
}

export interface ModelVersionTimelineResponse {
  timeline: ModelVersionTimelineEntry[];
}

export interface PendingWeightProposal {
  id: string;
  /** "weight" (numeric nudge) or "agent_guidance" (a line added to one agent's guidance); "promotion" (serve a forecast-lab candidate); absent on legacy rows = weight. */
  kind?: "weight" | "agent_guidance" | "promotion";
  ticker?: string;
  candidate?: string;
  agent_id?: string;
  guidance?: string;
  weight_id: string;
  created_at: string;
  status: string;
  current_value: number | null;
  proposed_value: number | null;
  rationale: string;
  source_run_id: string | null;
  source_metrics: Record<string, number>;
  applied_at: string | null;
  rejected_at: string | null;
  reject_reason: string | null;
  reverted_at: string | null;
  revert_reason: string | null;
  /** Pending weight rows only: what moved with this weight before, and the causal graph's edges for its factor. */
  correlated_weights?: { weight_id: string; correlation: number; n_observations: number }[];
  factor_context?: {
    causal_factor_id: string;
    edges_where_factor_is_target: { source: string; target: string; coefficient: number }[];
    edges_where_factor_is_source: { source: string; target: string; coefficient: number }[];
  } | null;
}

export interface PendingWeightProposalsResponse {
  proposals: PendingWeightProposal[];
}

export interface ApplyWeightProposalResponse {
  status: string;
  proposal: PendingWeightProposal;
}

export interface RetrainDirectionEvidence {
  rate: number;
  /** How often the market rose on those calls (the one-side baseline). */
  up_rate: number | null;
  rows: number | null;
  independent_calls: number | null;
  ci_low: number | null;
  ci_high: number | null;
}

export interface RetrainProposalDiff {
  previous_mae: number | null;
  candidate_mae: number;
  previous_r2_walk_forward: number | null;
  candidate_r2_walk_forward: number | null;
  /** Each model's own walk-forward direction hits; null when the model did not record them. */
  previous_direction: RetrainDirectionEvidence | null;
  candidate_direction: RetrainDirectionEvidence | null;
  features_added: string[];
  features_removed: string[];
  horizon_name: string;
}

export interface RetrainProposal {
  id: string;
  created_at: string;
  status: string;
  reason: string;
  diff: RetrainProposalDiff;
  applied_at: string | null;
  rejected_at: string | null;
  reject_reason: string | null;
}

export interface RetrainProposalsResponse {
  proposals: RetrainProposal[];
}

export interface ApplyRetrainProposalResponse {
  status: string;
  proposal: RetrainProposal;
}

export interface LearningActivityEntry {
  track: "weight_model" | "index_calibrator";
  id: string;
  status: string;
  created_at: string;
  resolved_at: string | null;
  summary: string;
  reason: string | null;
}

export interface LearningActivityResponse {
  entries: LearningActivityEntry[];
}

// --- Board 1 (Advisory) — 2026-08-25-advisory-board-live-prediction-approve-reject-ui ---

export interface AdvisoryConfidence {
  ticker: string;
  confidence: number | null;
  direction: string | null;
  last_updated: string | null;
  is_stale: boolean;
}

/** One ranked candidate strategy from `score_ranked_strategies` —
 * a thinner shape than the options-selector `SelectorCandidate` (no legs/PoP/max-profit,
 * just the net expected-value figures the ranker itself scores candidates on). */
export interface AdvisoryCandidate {
  name: string;
  /** When the research behind these figures was built, and whether it is past the reuse window. */
  as_of?: string | null;
  stale?: boolean;
  base_score: number;
  /** Null when the candidate has no legs to price. */
  ev_inr: number | null;
  net_ev_inr: number | null;
  max_loss_inr: number | null;
  max_profit_inr: number | null;
  /** The side has no bound; its `max_*_inr` is then null. */
  unlimited_loss?: boolean;
  unlimited_profit?: boolean;
  /** Reward:risk = `max_profit_inr / abs(max_loss_inr)` — a different definition from
   * the India Options Selector's `risk_reward_ratio` (there: risk relative to a
   * user-supplied target profit; the advisory pipeline has no such target). `null`
   * when max_loss is 0/undefined. */
  risk_reward_ratio: number | null;
  /** Full payoff curve at the current spot, shaped for `MiniPayoffChart` directly
   * (`{spot, pnl}` — already renamed server-side from `compute_payoff`'s own
   * `underlying` key). Empty when the candidate has no legs to price. */
  payoff_samples: { spot: number; pnl: number }[];
  /** Day-by-day predicted PnL percentile band (GBM, same machinery as the Positions
   * board's `pnl_forecast_band`), shaped for `PnlForecastBandChart` directly. Empty when
   * there's no usable expiry date or forecast scenarios to calibrate from — the
   * candidate is still scored and returned either way. */
  trajectory_band: { days_ahead: number; pnl_p10_inr: number; pnl_p50_inr: number; pnl_p90_inr: number }[];
  /** Positive = net credit received, negative = net debit paid. `null` when the
   * candidate has no legs to price. */
  net_debit_credit: number | null;
  /** Pre-trade exit-timing intent: when to plan on leaving, not just what to enter.
   * `null` when there isn't enough data (no trajectory band, or no bounded max
   * profit) to say anything principled. See 2026-08-27-advisory-exit-plan-field. */
  exit_plan: {
    kind: "target_day" | "hold_to_expiry";
    target_day: number | null;
    target_fraction_of_max_profit: number | null;
    rationale: string;
  } | null;
}

export interface AdvisoryTickerCandidates {
  confidence: AdvisoryConfidence;
  candidates: AdvisoryCandidate[];
}

export type AdvisoryCandidatesResponse = Record<string, AdvisoryTickerCandidates>;

export interface AdvisoryPrepareResponse {
  widget_id: string;
  orders: Record<string, unknown>[];
  widget: Record<string, unknown>;
}

export interface AdvisoryDetailLeg {
  option_type?: string;
  strike?: number;
  side?: string;
  price?: number;
  quantity?: number;
  lots?: number;
  lot_size?: number;
  [key: string]: unknown;
}

/** Doc-level prediction explanation — same for every candidate on a ticker, not
 * per-strategy (module 3's forecast doesn't vary by which strategy the user is
 * previewing). `signals` shape comes straight from the pipeline and is rendered
 * generically. */
export interface AdvisoryPrediction {
  view: string | null;
  iv_regime: string | null;
  expected_move_pct: number | null;
  confidence: number | null;
  signals?: Record<string, unknown>;
  earnings_summary?: string;
  corp_events_summary?: string;
}

export interface AdvisoryCandidateDetailResponse {
  ok: boolean;
  error?: string;
  ticker: string;
  strategy_name: string;
  /** `false` when the named strategy has no matching `strategy_variants` entry on the
   * current widget (e.g. the candidate list and the doc briefly disagree) — `prediction`
   * is still returned in that case, only `legs`/`rationale` come back empty. */
  found: boolean;
  spot: number | null;
  expiry: string | null;
  as_of: string | null;
  prediction: AdvisoryPrediction;
  legs: AdvisoryDetailLeg[];
  rationale: string | null;
}

export interface SelectorPrepareWidgetResponse {
  ok: boolean;
  widget_id: string;
  orders: Record<string, unknown>[];
}

// --- Live positions forecast board — 2026-08-25-live-positions-forecast-band-board ---

export interface LivePositionLeg {
  symbol: string;
  exchange: string;
  option_type: string;
  strike: number;
  side: string;
  quantity: number;
  entry_premium: number;
  close_price: number;
}

export interface LivePositionForecastBandPoint {
  days_ahead: number;
  pnl_p10_inr: number;
  pnl_p50_inr: number;
  pnl_p90_inr: number;
}

export interface LivePositionGroup {
  underlying: string;
  expiry_days: number;
  legs_count: number;
  live_spot: number;
  legs: LivePositionLeg[];
  live_iv_pct: number;
  forecast_horizon_days: number;
  forecast_as_of: string | null;
  forecast_stale_days: number | null;
  probability_of_profit: number;
  /** [0] is today's real observed P&L; [1] is the terminal-day mean/p5 summary
   * (`expected_pnl_inr`/`pnl_p10_inr`/`worst_5pct_pnl_inr`) rotate_comparison.py reads. */
  trajectory: Array<Record<string, number>>;
  pnl_forecast_band: LivePositionForecastBandPoint[];
}

export interface LivePositionSkipped {
  underlying: string;
  reason: string;
}

export interface AgentLivePositionsResponse {
  agent_id?: string;
  groups: LivePositionGroup[];
  skipped: LivePositionSkipped[];
}
