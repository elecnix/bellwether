// The gateway a session's model requests go through (issue #813), as an adapter
// reports it: a subscription or a bare host name, so no URL, path, query or key
// ever crosses to the daemon. Each adapter loads this file, so it imports
// nothing; src/core/gateway-plugins.ts names what a report means.

export type GatewayReport = { kind: 'subscription'; vendor: string } | { kind: 'host'; host: string };

const HOST = /^(\[[0-9a-f:.]+\]|[a-z0-9_.-]{1,253})(:\d{1,5})?$/;
const VENDOR = /^[A-Za-z][A-Za-z ]{0,30}$/;

/** The host, with its port, that an http(s) URL names, and nothing else of it. */
export function endpointHost(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  const host = parsed.host.toLowerCase();
  return HOST.test(host) ? host : undefined;
}

/** A report from the wire or a record, rebuilt from its checked fields alone, or undefined. */
export function parseGatewayReport(value: unknown): GatewayReport | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { kind, vendor, host } = value as Record<string, unknown>;
  if (kind === 'subscription' && typeof vendor === 'string' && VENDOR.test(vendor)) return { kind, vendor };
  if (kind === 'host' && typeof host === 'string' && HOST.test(host)) return { kind, host };
  return undefined;
}
