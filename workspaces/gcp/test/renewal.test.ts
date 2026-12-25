import { describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import type { OAuth2Client } from 'google-auth-library';
import { gcpCredentials } from '@leyyo/cloud-gcp';

// These run on the real google-auth-library: what it does with the options is what counts.

const USER = JSON.stringify({
  type: 'authorized_user',
  client_id: 'velo-app',
  client_secret: 'velo-secret',
  refresh_token: 'velo-refresh',
});

/** An answer of the transport of the library. */
type Answer = (url: string, authorization: string | null) => { status: number; data: unknown };

/** The auth of a user whose client asks `answer` instead of Google. */
const authWith = async (answer: Answer) => {
  const auth = await gcpCredentials.authOf({ credentialsJson: USER, projectId: 'velo' });
  const client = (await auth.getClient()) as OAuth2Client;
  client.transporter = {
    request: (config: { url: string | URL; headers?: Headers }) => {
      const given = answer(String(config.url), config.headers?.get('authorization') ?? null);
      const response = { ...given, config };
      return given.status === 200
        ? Promise.resolve(response)
        : Promise.reject(Object.assign(new Error('refused'), { response }));
    },
  } as unknown as OAuth2Client['transporter'];
  return { auth, client };
};

const isTokenUrl = (url: string): boolean => url.startsWith('https://oauth2.googleapis.com/');

describe('the auth given to a Google client', () => {
  test('[cloud-t81] uses a valid token until a minute before its end, and gets a new one when a service refuses it', async () => {
    const start = Date.now();
    vi.useFakeTimers({ now: start, toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    let tokens = 0;
    let isDown = false;
    let refused = '';
    const { auth, client } = await authWith((url, authorization) => {
      if (!isTokenUrl(url)) {
        return { status: authorization === `Bearer ${refused}` ? 401 : 200, data: authorization };
      }
      return isDown
        ? { status: 503, data: {} }
        : { status: 200, data: { access_token: `g${String(++tokens)}`, expires_in: 3600 } };
    });
    assert.equal(await auth.getAccessToken(), 'g1');
    // Google down four minutes before the end: nobody asks yet.
    isDown = true;
    vi.setSystemTime(start + 56 * 60_000);
    assert.equal(await auth.getAccessToken(), 'g1');
    isDown = false;
    vi.setSystemTime(start + 59 * 60_000 + 1000);
    assert.equal(await auth.getAccessToken(), 'g2');
    // The service refuses the token although its time is not over.
    refused = 'g2';
    const answer = await client.request({ url: 'https://storage.googleapis.com/velo' });
    assert.equal(answer.data, 'Bearer g3');
    assert.equal(tokens, 3);
  });

  test('[cloud-t82] bearerOf gives a refused token no more', async () => {
    let tokens = 0;
    const { auth } = await authWith(() => ({
      status: 200,
      data: { access_token: `g${String(++tokens)}`, expires_in: 3600 },
    }));
    const bearer = gcpCredentials.bearerOf(auth);
    assert.equal(await bearer(), 'g1');
    bearer.refuse?.('g0');
    assert.equal(await bearer(), 'g1');
    bearer.refuse?.('g1');
    assert.equal(await bearer(), 'g2');
  });
});
