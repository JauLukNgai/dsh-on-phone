import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { installUpstreamAuthentication } from '../src/plugin.js'
import {
  createUpstreamCredential,
  matchesUpstreamCredential,
  readUpstreamCredential,
  UPSTREAM_CREDENTIAL_HEADER,
} from '../src/upstream-auth.js'

describe('upstream credential', () => {
  it('mints one URL-safe secret per activation', () => {
    const first = createUpstreamCredential(() => Buffer.alloc(32, 7))
    const second = createUpstreamCredential(() => Buffer.alloc(32, 8))
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/u)
    expect(first).not.toBe(second)
  })

  it('reads the credential from a node header record in any casing', () => {
    expect(readUpstreamCredential({ [UPSTREAM_CREDENTIAL_HEADER]: 'secret' })).toBe('secret')
    expect(readUpstreamCredential({ 'X-Other': 'no' })).toBeUndefined()
    expect(readUpstreamCredential({})).toBeUndefined()
    // node:http lowercases, but a carrier may hand over the mixed-case form.
    expect(readUpstreamCredential({ 'X-Dsh-On-Phone-Upstream': ['secret'] })).toBe('secret')
  })

  it('reads the credential from Fetch Headers', () => {
    const headers = new Headers()
    headers.set(UPSTREAM_CREDENTIAL_HEADER, 'secret')
    expect(readUpstreamCredential(headers)).toBe('secret')
    expect(readUpstreamCredential(new Headers())).toBeUndefined()
  })

  it('accepts only the exact credential and never an absent or empty one', () => {
    expect(matchesUpstreamCredential('secret', 'secret')).toBe(true)
    expect(matchesUpstreamCredential('secret', 'secrex')).toBe(false)
    expect(matchesUpstreamCredential('secret', 'sec')).toBe(false)
    expect(matchesUpstreamCredential(undefined, 'secret')).toBe(false)
    expect(matchesUpstreamCredential('', '')).toBe(false)
  })
})

describe('host authentication provider', () => {
  type Provider = { authenticate(request: { headers: Record<string, string> }): unknown }

  /** Minimal Context around Connection: `ctx.inject` runs only when the dep exists. */
  function fakeCtx(service: { authentication?: unknown; createPeer?: unknown } | undefined) {
    const connection: Record<string, unknown> = service === undefined ? {} : { ...service }
    const scope = { connection }
    return {
      connection,
      inject(deps: readonly string[], callback: (scope: unknown) => void) {
        // Like cordis: the callback runs only when every requested service is
        // present, and simply never fires on a Host without the registry.
        if (deps.includes('connection.authentication') && 'authentication' in connection) callback(scope)
        return { dispose: () => {} }
      },
    } as unknown as Context
  }

  it('admits only requests carrying this activation\'s credential, as the owner peer', () => {
    let provider: Provider | undefined
    const peer = { signal: new AbortController().signal }
    const createPeer = vi.fn(() => peer)
    const ctx = fakeCtx({
      authentication: { register: (value: Provider) => { provider = value; return () => {} } },
      createPeer,
    })
    const dispose = installUpstreamAuthentication(ctx, 'secret')
    expect(provider).toBeDefined()
    expect(provider?.authenticate({ headers: {} })).toBeUndefined()
    expect(provider?.authenticate({ headers: { [UPSTREAM_CREDENTIAL_HEADER]: 'other' } })).toBeUndefined()
    expect(provider?.authenticate({ headers: { [UPSTREAM_CREDENTIAL_HEADER]: 'secret' } })).toBe(peer)
    // One owner peer is reused instead of one per request.
    expect(provider?.authenticate({ headers: { [UPSTREAM_CREDENTIAL_HEADER]: 'secret' } })).toBe(peer)
    expect(createPeer).toHaveBeenCalledTimes(1)
    expect(createPeer).toHaveBeenCalledWith({ principal: { kind: 'owner' } })
    dispose()
  })

  it('is a no-op on Hosts without the authentication registry', () => {
    const dispose = installUpstreamAuthentication(fakeCtx({ createPeer: vi.fn() }), 'secret')
    expect(dispose).not.toThrow()
    expect(dispose()).toBeUndefined()
  })

  it('prefers the 0.4.0 colon service key when the Host provides it', () => {
    const seen: string[] = []
    const connection = {
      authentication: { register: () => () => {} },
      createPeer: () => ({ signal: new AbortController().signal }),
    }
    const ctx = {
      connection,
      get: (name: string) => name === 'connection:authentication' ? connection.authentication : undefined,
      inject: (deps: readonly string[], callback: (scope: unknown) => void) => {
        seen.push(...deps)
        callback({ connection })
        return { dispose: () => {} }
      },
    } as unknown as Context
    installUpstreamAuthentication(ctx, 'secret')
    expect(seen).toEqual(['connection:authentication'])
  })

  it('degrades to "not mine" when peer creation fails instead of throwing', () => {
    let provider: Provider | undefined
    const createPeer = vi.fn(() => { throw new Error('boom') })
    const ctx = fakeCtx({
      authentication: { register: (value: Provider) => { provider = value; return () => {} } },
      createPeer,
    })
    installUpstreamAuthentication(ctx, 'secret')
    expect(() => provider?.authenticate({ headers: { [UPSTREAM_CREDENTIAL_HEADER]: 'secret' } })).not.toThrow()
    expect(provider?.authenticate({ headers: { [UPSTREAM_CREDENTIAL_HEADER]: 'secret' } })).toBeUndefined()
  })

  it('is a no-op on Hosts without createPeer', () => {
    expect(() => installUpstreamAuthentication(fakeCtx({ authentication: { register: vi.fn() } }), 'secret')).not.toThrow()
  })
})
