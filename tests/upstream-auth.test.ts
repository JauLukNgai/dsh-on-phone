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
  it('admits only requests carrying this activation\'s credential, as the owner peer', () => {
    type Provider = { authenticate(request: { headers: Record<string, string> }): unknown }
    let provider: Provider | undefined
    const peer = { signal: new AbortController().signal }
    const createPeer = vi.fn(() => peer)
    const ctx = {
      connection: {
        authentication: { register: (value: Provider) => { provider = value; return () => {} } },
        createPeer,
      },
    } as unknown as Context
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
    expect(() => installUpstreamAuthentication({ connection: {} } as unknown as Context, 'secret')).not.toThrow()
  })
})
