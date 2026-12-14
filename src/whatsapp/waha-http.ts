/**
 * Minimal HTTP client for the local WAHA server (WhatsApp HTTP API, GOWS engine).
 *
 * Config (env):
 *   WAHA_URL      default http://127.0.0.1:3100
 *   WAHA_SESSION  default "logan"
 *   WAHA_API_KEY  falls back to the key in waha/.env next to the project
 */
import * as fs from 'fs';
import * as path from 'path';

export interface WahaConfig {
  url: string;
  session: string;
  apiKey: string;
}

let cachedConfig: WahaConfig | null = null;

function readKeyFromWahaEnv(): string {
  for (const candidate of [path.resolve(process.cwd(), 'waha/.env'), path.resolve(__dirname, '../../waha/.env')]) {
    try {
      const line = fs
        .readFileSync(candidate, 'utf8')
        .split(/\r?\n/)
        .find(l => l.startsWith('WAHA_API_KEY='));
      if (line) return line.slice('WAHA_API_KEY='.length).trim();
    } catch {
      // try next location
    }
  }
  return '';
}

export function getWahaConfig(): WahaConfig {
  if (cachedConfig) return cachedConfig;
  cachedConfig = {
    url: (process.env.WAHA_URL || 'http://127.0.0.1:3100').replace(/\/$/, ''),
    session: process.env.WAHA_SESSION || 'logan',
    apiKey: process.env.WAHA_API_KEY || readKeyFromWahaEnv(),
  };
  if (!cachedConfig.apiKey) {
    console.error(`[${new Date().toISOString()}] [WAHA] No API key found (set WAHA_API_KEY or keep waha/.env next to the project)`);
  }
  return cachedConfig;
}

export class WahaError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body: unknown,
  ) {
    super(message);
    this.name = 'WahaError';
  }
}

export interface WahaRequestOptions {
  timeoutMs?: number;
  query?: Record<string, string | number | boolean | undefined | null>;
}

function buildUrl(pathname: string, query?: WahaRequestOptions['query']): string {
  const { url } = getWahaConfig();
  const qs = Object.entries(query || {})
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');
  return `${url}${pathname}${qs ? `?${qs}` : ''}`;
}

/** Call the WAHA REST API. Throws WahaError on a non-2xx response or a network failure. */
export async function wahaRequest<T = any>(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  pathname: string,
  body?: unknown,
  options: WahaRequestOptions = {},
): Promise<T> {
  const { apiKey } = getWahaConfig();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 60_000);
  let res: Response;
  try {
    res = await fetch(buildUrl(pathname, options.query), {
      method,
      headers: { 'X-Api-Key': apiKey, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (err) {
    const reason = (err as Error)?.name === 'AbortError' ? 'timed out' : (err as Error)?.message || String(err);
    throw new WahaError(`WAHA ${method} ${pathname} failed: ${reason}`, 0, null);
  } finally {
    clearTimeout(timer);
  }

  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // keep raw text
  }
  if (!res.ok) {
    const detail = typeof parsed === 'object' && parsed ? (parsed as any).error || (parsed as any).message || JSON.stringify(parsed).slice(0, 300) : String(parsed).slice(0, 300);
    throw new WahaError(`WAHA ${method} ${pathname} -> HTTP ${res.status}: ${detail}`, res.status, parsed);
  }
  return parsed as T;
}

/** Download a file WAHA is serving (media of an incoming message). */
export async function wahaDownload(fileUrl: string, timeoutMs = 60_000): Promise<Buffer> {
  const { apiKey, url } = getWahaConfig();
  // WAHA builds media links from its own base URL; always fetch through the configured address.
  let target = fileUrl;
  try {
    const parsed = new URL(fileUrl);
    target = `${url}${parsed.pathname}${parsed.search}`;
  } catch {
    // not an absolute URL - use as is
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(target, { headers: { 'X-Api-Key': apiKey }, signal: controller.signal });
    if (!res.ok) throw new WahaError(`WAHA media download -> HTTP ${res.status}`, res.status, null);
    return Buffer.from(await res.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

export function wahaWebsocketUrl(events: string[]): string {
  const { url, session, apiKey } = getWahaConfig();
  const wsBase = url.replace(/^http/, 'ws');
  return `${wsBase}/ws?session=${encodeURIComponent(session)}&events=${events.map(encodeURIComponent).join(',')}&x-api-key=${encodeURIComponent(apiKey)}`;
}
