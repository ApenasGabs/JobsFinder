import net from "node:net";
import { LoggerService } from "../services/logger.js";
import { ScraperHealthService } from "../services/scraper-health.js";
import { ResilientFetchOptions, resilientFetch } from "../utils/fetch.js";

export const DEFAULT_BROWSER_USE_TIMEOUT_MS = 20_000;
export const DEFAULT_BROWSER_USE_MAX_HTML_CHARS = 250_000;
export const DEFAULT_BROWSER_USE_MAX_TEXT_CHARS = 50_000;
export const DEFAULT_BROWSER_USE_MAX_LINKS = 100;

export interface BrowserUseLink {
  href: string;
  text: string;
}

export interface BrowserUseExtractRequest {
  url: string;
  timeout_ms: number;
  max_html_chars: number;
  max_text_chars: number;
  max_links: number;
}

export interface BrowserUseExtractResult {
  ok: boolean;
  url: string;
  final_url?: string;
  title?: string;
  html: string;
  text?: string;
  links?: BrowserUseLink[];
  blocked_hint: string | null;
  error?: string;
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface BrowserUseExtractOptions {
  timeoutMs?: number;
  maxHtmlChars?: number;
  maxTextChars?: number;
  maxLinks?: number;
  source?: string;
  fetchImpl?: FetchLike;
}

export interface Layer2FetchParams<T> {
  url: string;
  sourceId: string;
  sourceName: string;
  fetchOptions?: ResilientFetchOptions;
  parseHtml: (html: string) => T[];
  cooldownMs?: number;
  workerFetchImpl?: FetchLike;
}

export interface Layer2FetchResult<T> {
  items: T[];
  circuitBroken: boolean;
  httpError: boolean;
  usedFallback: boolean;
}

const ANTI_BOT_MARKERS = [
  "cf-browser-verification",
  "Just a moment...",
  "Attention Required! | Cloudflare",
];

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((part) => Number.parseInt(part, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }

  const [a, b, c] = parts;

  if (a === 0) return true; // 0.0.0.0/8 (this network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast

  return false;
}

function expandIpv6Hextets(ip: string): number[] | null {
  const zoneIndex = ip.indexOf("%");
  const cleanIp = zoneIndex >= 0 ? ip.slice(0, zoneIndex) : ip;

  const doubleColonParts = cleanIp.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSegment = (segment: string): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(":");
    const out: number[] = [];

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.includes(".")) {
        if (i !== tokens.length - 1 || !net.isIPv4(token)) return null;
        const octets = token.split(".").map((o) => Number.parseInt(o, 10));
        out.push((octets[0] << 8) | octets[1]);
        out.push((octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return null;
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const hextets = parseSegment(cleanIp);
    return hextets && hextets.length === 8 ? hextets : null;
  }

  const left = parseSegment(doubleColonParts[0]);
  const right = parseSegment(doubleColonParts[1]);
  if (!left || !right) return null;

  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;

  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function isPrivateOrReservedIpv6(ip: string): boolean {
  const hextets = expandIpv6Hextets(ip);
  if (!hextets) return true;

  const allZeroPrefix =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0;

  // :: (unspecified) and ::1 (loopback)
  if (allZeroPrefix && hextets[5] === 0 && hextets[6] === 0 && hextets[7] <= 1) {
    return true;
  }

  // IPv4-mapped (::ffff:0:0/96), IPv4-compatible (::/96), or NAT64 (64:ff9b::/96)
  const isIpv4Mapped = allZeroPrefix && hextets[5] === 0xffff;
  const isIpv4Compatible = allZeroPrefix && hextets[5] === 0;
  const isNat64 =
    hextets[0] === 0x0064 &&
    hextets[1] === 0xff9b &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0;

  if (isIpv4Mapped || isIpv4Compatible || isNat64) {
    const ipv4 = [
      (hextets[6] >> 8) & 0xff,
      hextets[6] & 0xff,
      (hextets[7] >> 8) & 0xff,
      hextets[7] & 0xff,
    ].join(".");
    return isPrivateOrReservedIpv4(ipv4);
  }

  // fc00::/7 (Unique Local Address)
  if ((hextets[0] & 0xfe00) === 0xfc00) return true;

  // fe80::/10 (Link-local)
  if ((hextets[0] & 0xffc0) === 0xfe80) return true;

  // ff00::/8 (Multicast)
  if ((hextets[0] & 0xff00) === 0xff00) return true;

  // 2001:db8::/32 (Documentation)
  if (hextets[0] === 0x2001 && hextets[1] === 0x0db8) return true;

  return false;
}

/**
 * Valida se a URL de destino é HTTP/HTTPS pública, bloqueando SSRF contra
 * localhost, RFC1918, link-local, `.local`, `.internal` e ranges reservados.
 */
export function isPublicHttpUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }

  if (parsed.username || parsed.password) {
    return false;
  }

  const hostname = parsed.hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();

  if (!hostname) return false;

  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".home.arpa") ||
    hostname === "0.0.0.0"
  ) {
    return false;
  }

  if (net.isIPv4(hostname)) {
    return !isPrivateOrReservedIpv4(hostname);
  }

  if (net.isIPv6(hostname)) {
    return !isPrivateOrReservedIpv6(hostname);
  }

  // Exige domínio com ao menos um ponto para evitar nomes internos single-label
  if (!hostname.includes(".")) {
    return false;
  }

  return true;
}

/**
 * Lê e valida `process.env.BROWSER_USE_WORKER_URL`.
 * Retorna `null` quando não configurado ou inválido (fallback desabilitado).
 */
export function getBrowserUseWorkerUrl(): string | null {
  const raw = process.env.BROWSER_USE_WORKER_URL?.trim() || "";
  if (!raw) return null;

  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      LoggerService.warn(
        "CRAWLER",
        "BROWSER_USE_INVALID_URL",
        "BROWSER_USE_WORKER_URL ignorada por usar protocolo não suportado.",
      );
      return null;
    }
    const normalizedPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${normalizedPath}`;
  } catch {
    LoggerService.warn(
      "CRAWLER",
      "BROWSER_USE_INVALID_URL",
      "BROWSER_USE_WORKER_URL inválida; fallback CDP desabilitado.",
    );
    return null;
  }
}

export function isBrowserUseFallbackEnabled(): boolean {
  return getBrowserUseWorkerUrl() !== null;
}

export function hasAntiBotChallenge(html: string): boolean {
  if (!html) return false;
  return ANTI_BOT_MARKERS.some((marker) => html.includes(marker));
}

function normalizeWorkerResponse(
  raw: unknown,
  targetUrl: string,
): BrowserUseExtractResult | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Record<string, unknown>;

  const blockedHint =
    typeof data.blocked_hint === "string" && data.blocked_hint.trim().length > 0
      ? data.blocked_hint.trim()
      : null;

  const links = Array.isArray(data.links)
    ? data.links
        .filter(
          (item): item is Record<string, unknown> =>
            Boolean(item) && typeof item === "object",
        )
        .map((item) => ({
          href: typeof item.href === "string" ? item.href : "",
          text: typeof item.text === "string" ? item.text : "",
        }))
    : undefined;

  return {
    ok: Boolean(data.ok),
    url: typeof data.url === "string" ? data.url : targetUrl,
    final_url:
      typeof data.final_url === "string" ? data.final_url : undefined,
    title: typeof data.title === "string" ? data.title : undefined,
    html: typeof data.html === "string" ? data.html : "",
    text: typeof data.text === "string" ? data.text : undefined,
    links,
    blocked_hint: blockedHint,
    error: typeof data.error === "string" ? data.error : undefined,
  };
}

/**
 * Solicita extração de página ao `browser-use-worker` (`POST /extract-page`).
 * Falha graciosamente retornando `null` se desabilitado, bloqueado por SSRF ou inacessível.
 */
export async function extractPageWithBrowserUse(
  targetUrl: string,
  options: BrowserUseExtractOptions = {},
): Promise<BrowserUseExtractResult | null> {
  const workerBaseUrl = getBrowserUseWorkerUrl();
  if (!workerBaseUrl) {
    return null;
  }

  const source = options.source || "BROWSER_USE_FALLBACK";

  if (!isPublicHttpUrl(targetUrl)) {
    LoggerService.warn(
      "CRAWLER",
      "BROWSER_USE_SSRF_BLOCKED",
      `URL rejeitada pela proteção SSRF antes de chamar fallback CDP: ${targetUrl}`,
      { source, targetUrl },
    );
    return null;
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_BROWSER_USE_TIMEOUT_MS;
  const payload: BrowserUseExtractRequest = {
    url: targetUrl,
    timeout_ms: timeoutMs,
    max_html_chars: options.maxHtmlChars ?? DEFAULT_BROWSER_USE_MAX_HTML_CHARS,
    max_text_chars: options.maxTextChars ?? DEFAULT_BROWSER_USE_MAX_TEXT_CHARS,
    max_links: options.maxLinks ?? DEFAULT_BROWSER_USE_MAX_LINKS,
  };

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  try {
    const response = await fetchImpl(`${workerBaseUrl}/extract-page`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      LoggerService.warn(
        "CRAWLER",
        "BROWSER_USE_WORKER_HTTP_ERROR",
        `Worker CDP retornou HTTP ${response.status} para ${source}.`,
        { source, status: response.status },
      );
      return null;
    }

    const json = (await response.json()) as unknown;
    return normalizeWorkerResponse(json, targetUrl);
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    LoggerService.warn(
      "CRAWLER",
      "BROWSER_USE_WORKER_UNAVAILABLE",
      `Fallback CDP indisponível para ${source}: ${reason}`,
      { source, error: reason },
    );
    return null;
  }
}

/**
 * Executa a Camada 1 (`resilientFetch`) e aciona a Camada 2 (`browser-use-worker`)
 * exclusivamente quando houver bloqueio HTTP (`403`/`429`) ou HTML sem vagas/anti-bot.
 */
export async function fetchAndParseWithBrowserFallback<T>(
  params: Layer2FetchParams<T>,
): Promise<Layer2FetchResult<T>> {
  const {
    url,
    sourceId,
    sourceName,
    fetchOptions = {},
    parseHtml,
    cooldownMs = 600_000,
    workerFetchImpl,
  } = params;

  const response = await resilientFetch(url, {
    timeoutMs: 10_000,
    maxRetries: 1,
    source: sourceId,
    ...fetchOptions,
  });

  if (response.status === 403 || response.status === 429) {
    const fallback = await extractPageWithBrowserUse(url, {
      source: sourceId,
      fetchImpl: workerFetchImpl,
    });

    if (
      fallback &&
      fallback.ok &&
      fallback.html.trim().length > 0 &&
      !fallback.blocked_hint &&
      !hasAntiBotChallenge(fallback.html)
    ) {
      return {
        items: parseHtml(fallback.html),
        circuitBroken: false,
        httpError: false,
        usedFallback: true,
      };
    }

    const reason = buildCircuitBreakReason(
      `${sourceName} bloqueou requisições (HTTP ${response.status})`,
      fallback,
    );
    ScraperHealthService.recordCircuitBreak(sourceId, reason, cooldownMs);

    return {
      items: [],
      circuitBroken: true,
      httpError: false,
      usedFallback: fallback !== null,
    };
  }

  if (!response.ok) {
    return {
      items: [],
      circuitBroken: false,
      httpError: true,
      usedFallback: false,
    };
  }

  const html = await response.text();

  if (hasAntiBotChallenge(html)) {
    const fallback = await extractPageWithBrowserUse(url, {
      source: sourceId,
      fetchImpl: workerFetchImpl,
    });

    if (
      fallback &&
      fallback.ok &&
      fallback.html.trim().length > 0 &&
      !fallback.blocked_hint &&
      !hasAntiBotChallenge(fallback.html)
    ) {
      return {
        items: parseHtml(fallback.html),
        circuitBroken: false,
        httpError: false,
        usedFallback: true,
      };
    }

    const reason = buildCircuitBreakReason(
      `${sourceName} retornou desafio Cloudflare`,
      fallback,
    );
    ScraperHealthService.recordCircuitBreak(sourceId, reason, cooldownMs);

    return {
      items: [],
      circuitBroken: true,
      httpError: false,
      usedFallback: fallback !== null,
    };
  }

  const primaryItems = parseHtml(html);
  if (primaryItems.length > 0) {
    return {
      items: primaryItems,
      circuitBroken: false,
      httpError: false,
      usedFallback: false,
    };
  }

  // HTML sem vagas: tenta Camada 2 antes de aceitar zero resultados ou bloqueio silencioso
  const fallback = await extractPageWithBrowserUse(url, {
    source: sourceId,
    fetchImpl: workerFetchImpl,
  });

  if (!fallback) {
    return {
      items: [],
      circuitBroken: false,
      httpError: false,
      usedFallback: false,
    };
  }

  if (fallback.blocked_hint || hasAntiBotChallenge(fallback.html)) {
    const hint = fallback.blocked_hint || "desafio anti-bot";
    ScraperHealthService.recordCircuitBreak(
      sourceId,
      `${sourceName} bloqueou fallback CDP (${hint})`,
      cooldownMs,
    );
    return {
      items: [],
      circuitBroken: true,
      httpError: false,
      usedFallback: true,
    };
  }

  if (fallback.ok && fallback.html.trim().length > 0) {
    return {
      items: parseHtml(fallback.html),
      circuitBroken: false,
      httpError: false,
      usedFallback: true,
    };
  }

  return {
    items: [],
    circuitBroken: false,
    httpError: false,
    usedFallback: true,
  };
}

function buildCircuitBreakReason(
  baseReason: string,
  fallback: BrowserUseExtractResult | null,
): string {
  if (!fallback) return baseReason;
  if (fallback.blocked_hint) {
    return `${baseReason} (fallback CDP bloqueado: ${fallback.blocked_hint})`;
  }
  if (hasAntiBotChallenge(fallback.html)) {
    return `${baseReason} (fallback CDP recebeu desafio anti-bot)`;
  }
  if (!fallback.ok) {
    return `${baseReason} (fallback CDP falhou: ${fallback.error || "sem conteúdo"})`;
  }
  return baseReason;
}
