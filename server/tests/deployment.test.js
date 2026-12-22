import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lanelens-audit-'));
process.env.DB_PATH = path.join(temp, 'nested', 'test.db');
process.env.LANELENS_STORAGE_DIR = path.join(temp, 'storage');
process.env.LANELENS_NO_LISTEN = 'true';
process.env.LANELENS_AUTH_DISABLED = 'false';
process.env.ADMIN_USERNAME = 'audit';
process.env.ADMIN_PASSWORD = 'only-a-test-password';
process.env.SMS_PROVIDER = 'none';
process.env.PII_ENCRYPTION_KEY = 'a'.repeat(64);
process.env.LANELENS_CHALLAN_AUTHORITY = 'Unverified test label';
process.env.LANELENS_ENABLE_NETWORK_CAMERAS = 'false';

const { default: app } = await import('../index.js');
const { default: db } = await import('../db.js');
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const url = p => `http://127.0.0.1:${server.address().port}${p}`;
const headers = { 'Content-Type': 'application/json' };
let session;
test.after(async () => {
  await new Promise(resolve => server.close(resolve));
  db.close();
  fs.rmSync(temp, { recursive: true, force: true });
});
test('real server protects API and can sign in', async () => {
  assert.equal((await fetch(url('/api/settings'))).status, 401);
  assert.equal((await fetch(url('/api/owner-registrations'))).status, 401);
  const response = await fetch(url('/api/auth/login'), {method:'POST',headers,body:JSON.stringify({username:'audit',password:'only-a-test-password'})});
  assert.equal(response.status,200);
  session = (await response.json()).token;
  assert.ok(session);
  const health = await (await fetch(url('/api/health'))).json();
  assert.equal(health.mode, 'Internal violation record workflow');
});
test('network cameras are disabled by default and unavailable SMS cannot reserve registrations', async () => {
  const auth = {...headers, Authorization: `Bearer ${session}`};
  const camera = await fetch(url('/api/cameras'), {method:'POST', headers:auth,body:JSON.stringify({cameraCode:'TEST-RTSP',name:'Synthetic camera',sourceType:'RTSP',sourceUri:'rtsp://example.invalid/test'})});
  assert.equal(camera.status,201);
  const {camera:created} = await camera.json();
  assert.equal((await fetch(url('/api/cameras/'+created.id+'/connect'), {method:'POST', headers:auth,body:'{}'})).status,503);
  const body = {registrationNumber:'TS09AB1234',vehicleType:'Car',ownerName:'Synthetic Owner',mobileNumber:'9876543210',consentConfirmed:true,consentText:'I am authorized to register the test vehicle.'};
  const response = await fetch(url('/api/owner-registrations'), {method:'POST',headers:auth,body:JSON.stringify(body)});
  assert.equal(response.status,503);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM owner_registrations').get().c,0);
});
test('login attempts are throttled', async () => {
  for (let i=0;i<10;i++) {
    assert.equal((await fetch(url('/api/auth/login'),{method:'POST',headers,body:JSON.stringify({username:'audit',password:'bad'})})).status,401);
  }
  assert.equal((await fetch(url('/api/auth/login'),{method:'POST',headers,body:JSON.stringify({username:'audit',password:'bad'})})).status,429);
});
