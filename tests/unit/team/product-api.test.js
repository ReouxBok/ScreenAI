import { describe, it, expect } from 'vitest';
import { apiUrl, pairRequestBody, readOwnerAnswer, readPairAnswer, readPayload, socketUrl } from '../../../src/team/product-api.js';
import { TEAM_BUILD } from '../../../src/team/build-config.js';
import { getEnvironment, isProductInBuild, PRODUCTS } from '../../../src/team/products.js';

// DEL-2348: how the Limova api is spoken, and what each build ships.

const LIMOVA = PRODUCTS.limova;
const LIMOVA_ENV = LIMOVA.environments.production;
const LOCAL_ENV = LIMOVA.environments.local;

describe('the Limova api', () => {
  it('routes at the root of the api', () => {
    expect(apiUrl(LIMOVA_ENV, '/devices/pair')).toBe('https://api.new.limova.ai/devices/pair');
    expect(apiUrl(LOCAL_ENV, '/devices/me')).toBe('http://localhost:3033/devices/me');
    expect(apiUrl(LIMOVA.environments.staging, '/devices/pair')).toBe('https://api.staging.new.limova.ai/devices/pair');
  });

  it('socket: wss for https, ws for a local http api', () => {
    expect(socketUrl(LIMOVA_ENV)).toBe('wss://api.new.limova.ai/devices/me/socket');
    expect(socketUrl(LOCAL_ENV)).toBe('ws://localhost:3033/devices/me/socket');
    expect(socketUrl(LIMOVA.environments.staging)).toBe('wss://api.staging.new.limova.ai/devices/me/socket');
  });

  it('pairing body: camelCase, without a name or a platform (they come from the approved code)', () => {
    const input = { code: 'pc_1', verifier: 'v'.repeat(43), machineId: '5d2c9a10-1111-4111-8111-111111111111', appVersion: '2.2.67' };
    expect(pairRequestBody(input)).toEqual({ code: 'pc_1', codeVerifier: input.verifier, appVersion: '2.2.67', machineId: input.machineId });
    expect(pairRequestBody({ ...input, appVersion: null })).toEqual({ code: 'pc_1', codeVerifier: input.verifier, machineId: input.machineId });
  });

  it('answers: read from the `data` envelope only', () => {
    const limova = { statusCode: 201, message: 'Created', data: { deviceToken: 'lmd_limova_token_0001', device: { id: 'd-limova-0001' } } };
    expect(readPairAnswer(limova)).toEqual({ device_id: 'd-limova-0001', device_token: 'lmd_limova_token_0001' });
    // A plain body without the envelope is not accepted.
    expect(readPairAnswer({ device_id: 'd-0001', device_token: 'lmd_token_0001' })).toEqual({ device_id: '', device_token: undefined });
    expect(readPayload({ data: 'text' })).toBeNull();
    expect(readPayload(null)).toBeNull();
  });

  it('owner: first and last name, bounded', () => {
    expect(readOwnerAnswer({ data: { user: { firstName: 'Léa', lastName: 'Martin', email: 'lea.martin@acme.fr' } } }))
      .toEqual({ email: 'lea.martin@acme.fr', name: 'Léa Martin' });
    expect(readOwnerAnswer({ data: { user: { firstName: ' ', email: 'x@acme.fr' } } })).toEqual({ email: 'x@acme.fr', name: null });
    expect(readOwnerAnswer({ data: { user: { email: 'a'.repeat(300) } } }).email).toHaveLength(200);
  });
});

describe('environments and products a build ships', () => {
  const LOCAL_BUILD = { ...TEAM_BUILD, allowLocal: true, limovaProduct: true };

  it('the local Limova exists only in a local build; staging and production in every build', () => {
    expect(TEAM_BUILD.allowLocal).toBe(false);
    expect(getEnvironment('limova', 'local')).toBeNull();
    expect(getEnvironment('limova', 'local', LOCAL_BUILD)).toBe(LOCAL_ENV);
    expect(getEnvironment('limova', 'production')).toBe(LIMOVA_ENV);
    expect(getEnvironment('limova_team', 'production')).toBeNull();
    expect(getEnvironment('limova', 'staging')).toEqual(expect.objectContaining({ api: 'https://api.staging.new.limova.ai', dashboard: 'https://staging.new.limova.ai' }));
  });

  it('« Limova » ships only in a build that switches it on', () => {
    expect(TEAM_BUILD.limovaProduct).toBe(false);
    expect(isProductInBuild(LIMOVA)).toBe(false);
    expect(isProductInBuild(LIMOVA, LOCAL_BUILD)).toBe(true);
    expect(isProductInBuild(null, LOCAL_BUILD)).toBe(false);
  });
});
