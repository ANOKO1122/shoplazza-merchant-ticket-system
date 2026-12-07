import assert from 'node:assert/strict';
import test, { TestContext } from 'node:test';
import { ImapFlow } from 'imapflow';
import { Pool } from 'pg';
import { completedBackfillCursor, cursorForValidity, importSearchPlan, MailboxSyncError, parseIncomingRaw,
  selectImportUids, sourceComplete, SUPPORT_MAILBOX_ADDRESS, syncMailboxOnce } from './mailbox-imap';

const raw = Buffer.from(`From: Buyer <Buyer@Example.invalid>\r
To: Customer Support <customersupport@reply.us-seel.com>\r
Subject: Re: Claim update\r
Message-ID: <incoming@example.invalid>\r
In-Reply-To: <notice@example.invalid>\r
References: <older@example.invalid> <notice@example.invalid>\r
Date: Fri, 13 Nov 2026 10:00:00 +0000\r
MIME-Version: 1.0\r
Content-Type: multipart/mixed; boundary="x"\r
\r
--x\r
Content-Type: text/plain; charset=utf-8\r
\r
My photos are attached.\r
--x\r
Content-Type: image/jpeg; name="photo.jpg"\r
Content-Disposition: attachment; filename="photo.jpg"\r
Content-Transfer-Encoding: base64\r
\r
/9j/AA==\r
--x--\r
`);

test('parses plain text, sender, thread references and verified attachment bytes', async () => {
  const parsed = await parseIncomingRaw(raw, '7', 9);
  assert.equal(parsed.sender, 'buyer@example.invalid');
  assert.equal(parsed.body.trim(), 'My photos are attached.');
  assert.deepEqual(parsed.references, ['<older@example.invalid>', '<notice@example.invalid>']);
  assert.equal(parsed.attachments.length, 1);
  assert.equal(parsed.attachments[0].mimeType, 'image/jpeg');
  assert.equal(parsed.attachments[0].bytes?.toString('hex'), 'ffd8ff00');
});

test('rejects attachment spoofing and keeps a visible metadata stub', async () => {
  const unsafe = Buffer.from(`From: buyer@example.invalid\r
To: customersupport@reply.us-seel.com\r
Content-Type: application/pdf; name="report.pdf"\r
Content-Disposition: attachment; filename="report.pdf"\r
\r
<script>bad</script>`);
  const parsed = await parseIncomingRaw(unsafe, '7', 10);
  assert.equal(parsed.attachments[0].bytes, undefined);
  assert.equal(parsed.attachments[0].omittedReason, 'unsupported_type');
});

test('UID selection resumes after cursor and restarts safely on UIDVALIDITY change', () => {
  assert.deepEqual(selectImportUids({ uidValidity: '7', lastUid: 20 }, '7', [19, 20, 21, 22]), [21, 22]);
  assert.deepEqual(selectImportUids({ uidValidity: '7', lastUid: 20 }, '8', [4, 5]), [4, 5]);
});

test('a capped or shorter-than-advertised raw fetch is not parsed as a complete email', () => {
  assert.equal(sourceComplete(undefined, 36 * 1024 * 1024), false);
  assert.equal(sourceComplete(100, 99), false);
  assert.equal(sourceComplete(100, 100), true);
});

test('an empty initial window retains its date boundary until its UID cursor is established', () => {
  const now = new Date('2026-11-13T10:00:00Z');
  const first = importSearchPlan({ uidValidity: null, lastUid: 0, initialSince: null }, '7', now);
  assert.deepEqual(first.query, { since: new Date('2026-10-14T10:00:00Z') });
  const retry = importSearchPlan({ uidValidity: '7', lastUid: 0, initialSince: first.initialSince }, '7', new Date('2026-11-14T10:00:00Z'));
  assert.deepEqual(retry.query, first.query);
  assert.equal(completedBackfillCursor([], 209, 0), 209);
  assert.equal(completedBackfillCursor([], 9, cursorForValidity({ uidValidity: '7', lastUid: 209 }, '8')), 9);
  assert.equal(completedBackfillCursor(Array.from({ length: 50 }, (_, index) => index + 1), 209, 0), null);
  const incremental = importSearchPlan({ uidValidity: '7', lastUid: 209, initialSince: null }, '7', now);
  assert.deepEqual(incremental.query, { uid: '210:*' });
});

function mockSync(t: TestContext, options: { connectErrors?: readonly Error[]; search?: readonly number[] | false; fail?: 'open' | 'store' }) {
  const config = { SUPPORT_MAILBOX_ENABLED: 'true', SUPPORT_MAILBOX_USER: SUPPORT_MAILBOX_ADDRESS, SUPPORT_MAILBOX_CLIENT_PASSWORD: 'test-only' };
  for (const [key, value] of Object.entries(config)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const clients: ImapFlow[] = [];
  const writes: { sql: string; value: unknown }[] = [];
  t.mock.method(ImapFlow.prototype, 'connect', async function(this: ImapFlow) {
    clients.push(this);
    const error = options.connectErrors?.[clients.length - 1];
    if (error) throw error;
  });
  t.mock.method(ImapFlow.prototype, 'getMailboxLock', async function(this: ImapFlow) {
    if (options.fail === 'open') throw new Error('private folder details');
    Object.assign(this, { mailbox: { uidValidity: 7n, uidNext: 30 } });
    return { release() {} };
  });
  t.mock.method(ImapFlow.prototype, 'search', async () => options.search ?? []);
  t.mock.method(ImapFlow.prototype, 'fetchOne', async () => { throw new Error('private message details'); });
  t.mock.method(ImapFlow.prototype, 'logout', async () => true);
  t.mock.method(Pool.prototype, 'connect', () => { throw new Error('Real database access forbidden'); });
  t.mock.method(Pool.prototype, 'query', async (sql: string, values: unknown[]) => {
    if (sql.startsWith('SELECT')) {
      if (options.fail === 'store') throw new Error('private database details');
    } else writes.push({ sql, value: values[1] });
    return { rows: [] };
  });
  return { clients, writes };
}

for (const [code, options] of [
  ['imap_auth_failed', { connectErrors: [Object.assign(new Error('private auth details'), { authenticationFailed: true, code: 'ECONNRESET' })] }],
  ['imap_connect_failed', { connectErrors: [Object.assign(new Error('private TLS details'), { code: 'CERT_HAS_EXPIRED' })] }],
  ['imap_open_failed', { fail: 'open' }],
  ['imap_search_failed', { search: false }],
  ['imap_fetch_failed', { search: [29] }],
  ['mailbox_store_failed', { fail: 'store' }],
] as const) {
  test(`reports only ${code} without retrying or advancing the cursor`, async t => {
    const { clients, writes } = mockSync(t, options);
    await assert.rejects(syncMailboxOnce(), error => error instanceof MailboxSyncError && error.code === code && error.message === code);
    assert.equal(clients.length, 1);
    assert.equal(writes.at(-1)?.value, code);
    assert.ok(!writes.some(write => /last_success_at|SET last_uid/.test(write.sql)));
  });
}

for (const [code, failures] of [['ECONNRESET', 1], ['ClosedAfterConnectTLS', 1], ['ClosedAfterConnectTLS', 2]] as const) {
  test(`retries ${code} once with a fresh client (${failures} failed attempts)`, async t => {
    const reset = Object.assign(new Error('unexpected close'), { code });
    const { clients, writes } = mockSync(t, { connectErrors: Array(failures).fill(reset) });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const result = syncMailboxOnce();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(clients.length, 1);
    assert.equal(writes.length, 0);
    t.mock.timers.tick(3000);
    if (failures === 1) {
      assert.deepEqual(await result, { configured: true, imported: 0 });
      assert.equal(writes.find(write => write.sql.includes('SET last_uid'))?.value, 29);
      assert.match(writes.at(-1)!.sql, /last_success_at=now\(\),last_error=NULL/);
    } else {
      await assert.rejects(result, { message: 'imap_connect_failed' });
      assert.equal(writes.length, 1);
      assert.equal(writes[0].value, 'imap_connect_failed');
    }
    assert.equal(clients.length, 2);
    assert.notEqual(clients[0], clients[1]);
  });
}
