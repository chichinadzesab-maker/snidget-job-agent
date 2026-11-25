import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clientIp } from '../src/http.ts';

const req = (headers: Record<string, string>) => ({ headers, socket: { remoteAddress: '127.0.0.1' } }) as any;

test('Render: trusts True-Client-IP (set by the proxy), never the forgeable first X-Forwarded-For entry', () => {
  const r = req({ 'true-client-ip': '149.1.2.16', 'x-forwarded-for': '6.6.6.6,149.1.2.16, 10.0.0.27' });
  assert.equal(clientIp(r, { RENDER: 'true' }), '149.1.2.16');
});
test('Fly: Fly-Client-IP; elsewhere: the socket address unless CLIENT_IP_HEADER is set', () => {
  assert.equal(clientIp(req({ 'fly-client-ip': '1.2.3.4' }), { FLY_APP_NAME: 'x' }), '1.2.3.4');
  assert.equal(clientIp(req({ 'true-client-ip': '9.9.9.9' }), {}), '127.0.0.1');
  assert.equal(clientIp(req({ 'x-real-ip': '5.5.5.5' }), { CLIENT_IP_HEADER: 'X-Real-IP' }), '5.5.5.5');
  assert.equal(clientIp(req({}), { RENDER: 'true' }), '127.0.0.1');
});
