import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { update } from '../scripts/update-featured.ts';

const env = {
  GA4_PROPERTY_ID: '1234',
  GA4_OAUTH_CLIENT_ID: 'mock-client',
  GA4_OAUTH_CLIENT_SECRET: 'mock-secret',
  GA4_OAUTH_REFRESH_TOKEN: 'mock-refresh',
};
const tokenEndpoint = 'https://oauth2.googleapis.com/token';
const selection = 'src/featured-posts.json';

test('refreshes an OAuth token and requests the three GA4 date ranges', async () => {
  const dates = [];
  const before = await readFile(selection, 'utf8');
  await update(env, async (url, options) => {
    assert.equal(options?.method, 'POST');
    assert.equal(options?.redirect, 'error');
    if (url === tokenEndpoint) {
      assert.ok(options.body instanceof URLSearchParams);
      assert.deepEqual(Object.fromEntries(options.body), {
        client_id: 'mock-client',
        client_secret: 'mock-secret',
        refresh_token: 'mock-refresh',
        grant_type: 'refresh_token',
      });
      return Response.json({ access_token: 'mock-access' });
    }
    assert.equal(url, 'https://analyticsdata.googleapis.com/v1beta/properties/1234:runReport');
    assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer mock-access');
    dates.push(JSON.parse(String(options.body)).dateRanges[0].startDate);
    return Response.json({ rowCount: 0, metadata: { timeZone: 'Asia/Seoul' } });
  });
  assert.equal(new Set(dates).size, 3);
  assert.equal(await readFile(selection, 'utf8'), before);
});

test('rejected OAuth refresh keeps the selection and skips analytics requests', async () => {
  const before = await readFile(selection, 'utf8');
  const requests = [];
  await assert.rejects(update(env, async url => {
    requests.push(url);
    return Response.json({ error: 'invalid_grant' }, { status: 400 });
  }), /^Error: Analytics token refresh failed$/);
  assert.deepEqual(requests, [tokenEndpoint]);
  assert.equal(await readFile(selection, 'utf8'), before);
});
