/**
 * How this plugin's loopback proxies prove themselves to the DSH Host.
 *
 * Both channels — the paired LAN gateway and the Tailscale Serve passthrough —
 * forward browser traffic to the loopback-only web server, so the Host has to
 * be able to tell those forwards apart from requests that reached it directly.
 * Up to DSH 0.2.x this plugin minted a browser session through
 * `connection.authenticatedUrl()`; 0.3.0 removed that API and moved credential
 * verification into `connection.authentication`, a registry where each plugin
 * registers its own provider. This module owns the per-activation secret the
 * proxies stamp on the requests they forward and the provider compares.
 * @module dsh-on-phone/upstream-auth
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'

/** Header the plugin's loopback proxies stamp on requests they forward upstream. */
export const UPSTREAM_CREDENTIAL_HEADER = 'x-dsh-on-phone-upstream'

/** Request headers in either shape the Host hands a provider. */
export type RequestHeaderCarrier = Headers | Readonly<Record<string, string | readonly string[] | undefined>>

/**
 * Mint the secret one plugin activation stamps on its upstream requests.
 * @param random - Byte source, injectable for tests.
 * @returns A 256-bit URL-safe credential.
 */
export function createUpstreamCredential(random: (size: number) => Buffer = randomBytes): string {
  return random(32).toString('base64url')
}

/**
 * Read the credential from either header carrier the Host can pass a provider.
 * @param headers - Fetch `Headers` or a node:http header record.
 * @returns The presented credential, or undefined when the header is absent.
 */
export function readUpstreamCredential(headers: RequestHeaderCarrier): string | undefined {
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    return headers.get(UPSTREAM_CREDENTIAL_HEADER) ?? undefined
  }
  const record = headers as Readonly<Record<string, string | readonly string[] | undefined>>
  for (const [name, value] of Object.entries(record)) {
    if (name.toLowerCase() !== UPSTREAM_CREDENTIAL_HEADER) continue
    if (value === undefined) return undefined
    return typeof value === 'string' ? value : value[0]
  }
  return undefined
}

/**
 * Compare a presented credential with the expected one in constant time.
 * @param presented - Value the request carried, if any.
 * @param expected - The activation's secret.
 * @returns Whether the request may be admitted as this plugin's forward.
 */
export function matchesUpstreamCredential(presented: string | undefined, expected: string): boolean {
  if (presented === undefined || expected.length === 0) return false
  const left = Buffer.from(presented)
  const right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}
