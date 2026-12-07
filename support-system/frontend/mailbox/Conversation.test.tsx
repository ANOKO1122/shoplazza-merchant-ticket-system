import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ConversationPane, compactMailBody } from './Conversation';

const conversation: any = {
  id: 1, version: 2, subject: 'Claim update', customer_email: 'buyer@example.invalid', status: 'open',
  unread_count: 1, assignee_id: null, claim_id: 22, claim_no: 'CL-random', protection_order_id: 33,
  notification: { subject: 'Claim update', body_text: 'Please send photos', sent_at: '2026-11-13T10:00:00Z' },
  has_older_messages: false,
  candidate_notification: null, candidates: [],
  messages: [{ id: 5, direction: 'incoming', sender_email: 'buyer@example.invalid', recipient_email: 'customersupport@reply.us-seel.com',
    body_text: '<script>alert(1)</script>', sent_at: '2026-11-13T10:02:00Z', status: 'received', attachments: [] }],
  notes: [{ id: 1, body_text: 'Check tracking first', agent_name: 'Alice', created_at: '2026-11-13T10:03:00Z' }],
};

test('conversation shows original notice, escapes incoming content, and separates private notes from reply', () => {
  const html = renderToStaticMarkup(<ConversationPane conversation={conversation} agents={[]} busy={false} mailboxReady={true} loadingOlder={false} error="" onRefresh={() => {}} onLoadOlder={() => {}} onUpdate={async () => {}} onNote={async () => {}} onReply={async () => {}} onLink={async () => {}} onLinkOrder={async () => {}} onSearchClaims={async () => []} />);
  assert.ok(html.includes('Please send photos'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!html.includes('<script>alert'));
  assert.ok(html.includes('内部备注'));
  assert.ok(html.includes('标记为已处理'));
  assert.match(html, /<aside[\s\S]*id="mailbox-note"/);
  assert.doesNotMatch(html, /role="tab"/);
  assert.ok(html.includes('发送回复'));
  assert.ok(html.includes('buyer@example.invalid'));
  assert.ok(html.includes('CL-random'));
  assert.match(html, /<button[^>]*>CL-random<\/button>/);
  assert.doesNotMatch(html, /href="\/thinkpro-admin\/protection\?tab=claims/);
  assert.ok(html.includes('关联订单'));
  assert.ok(html.includes('标记已读'));
  assert.ok(html.includes('更改申请关联'));
  assert.ok(html.includes('输入给顾客的回复，或直接粘贴图片'));
});

test('only available small images request previews, while originals remain downloadable', () => {
  const image = { id: 1, filename: 'a.jpg', mime_type: 'image/jpeg', size_bytes: 5 * 1024 * 1024, available: true };
  const attachments = [image, { ...image, id: 2, filename: 'b.png', mime_type: 'image/png', size_bytes: '1234' },
    { ...image, id: 3, filename: 'c.webp', mime_type: 'image/webp' },
    { ...image, id: 4, filename: 'large.jpg', size_bytes: image.size_bytes + 1 },
    { ...image, id: 5, filename: 'report.pdf', mime_type: 'application/pdf' },
    { ...image, id: 6, filename: 'missing.jpg', available: false, omitted_reason: 'file_too_large' }];
  const html = renderToStaticMarkup(<ConversationPane conversation={{ ...conversation, messages: [{ ...conversation.messages[0], attachments }] }}
    agents={[]} busy={false} mailboxReady={true} loadingOlder={false} error="" onRefresh={() => {}} onLoadOlder={() => {}}
    onUpdate={async () => {}} onNote={async () => {}} onReply={async () => {}} onLink={async () => {}}
    onLinkOrder={async () => {}} onSearchClaims={async () => []} />);
  assert.equal(html.match(/<img [^>]*src="\/api\/admin\/mailbox\/attachments\/\d+\?preview=1"/g)?.length, 3);
  assert.doesNotMatch(html, /attachments\/[456]\?preview/);
  for (const id of [1, 2, 3, 4, 5]) assert.ok(html.includes(`href="/api/admin/mailbox/attachments/${id}" download=`));
  assert.doesNotMatch(html, /attachments\/6/);
  assert.match(html, /missing.jpg（未保存/);
});

test('forwarded notification is a manual candidate and its original recipient is visible', () => {
  const html = renderToStaticMarkup(<ConversationPane conversation={{ ...conversation, claim_id: null, claim_no: null,
    candidate_notification: { claim_id: 22, claim_no: 'CL-random', recipient_email: 'buyer@example.invalid', subject: 'Claim update' },
    messages: [{ ...conversation.messages[0], sender_email: 'friend@example.invalid' }] }} agents={[]} busy={false} mailboxReady={true} loadingOlder={false} error="" onRefresh={() => {}} onLoadOlder={() => {}} onUpdate={async () => {}} onNote={async () => {}} onReply={async () => {}} onLink={async () => {}} onLinkOrder={async () => {}} onSearchClaims={async () => []} />);
  assert.ok(html.includes('待人工核对'));
  assert.ok(html.includes('friend@example.invalid'));
  assert.ok(html.includes('buyer@example.invalid'));
});

test('disconnected mailbox keeps the recipient visible and disables sending', () => {
  const html = renderToStaticMarkup(<ConversationPane conversation={conversation} agents={[]} busy={false} mailboxReady={false} loadingOlder={false} error="" onRefresh={() => {}} onLoadOlder={() => {}} onUpdate={async () => {}} onNote={async () => {}} onReply={async () => {}} onLink={async () => {}} onLinkOrder={async () => {}} onSearchClaims={async () => []} />);
  assert.ok(html.includes('buyer@example.invalid'));
  assert.ok(html.includes('邮箱尚未连接，暂时无法发送回复。'));
  assert.match(html, /<button[^>]+type="submit"[^>]+disabled=""/);
});

test('order-only notification offers an explicit confirmation and claim-reference search', () => {
  const html = renderToStaticMarkup(<ConversationPane conversation={{ ...conversation, claim_id: null, claim_no: null,
    protection_order_id: null, candidate_notification: { claim_id: null, protection_order_id: 33,
      recipient_email: 'buyer@example.invalid', subject: 'Shipment update', order_number: 'ORDER-33' } }}
    agents={[]} busy={false} mailboxReady={true} loadingOlder={false} error="" onRefresh={() => {}} onLoadOlder={() => {}}
    onUpdate={async () => {}} onNote={async () => {}} onReply={async () => {}} onLink={async () => {}}
    onLinkOrder={async () => {}} onSearchClaims={async () => []} />);
  assert.ok(html.includes('关联 ORDER-33'));
  assert.ok(html.includes('按申请号或订单号查找'));
});

test('older mail has a visible load action', () => {
  const html = renderToStaticMarkup(<ConversationPane conversation={{ ...conversation, has_older_messages: true }}
    agents={[]} busy={false} mailboxReady={true} loadingOlder={false} error="" onRefresh={() => {}} onLoadOlder={() => {}}
    onUpdate={async () => {}} onNote={async () => {}} onReply={async () => {}} onLink={async () => {}}
    onLinkOrder={async () => {}} onSearchClaims={async () => []} />);
  assert.ok(html.includes('加载更早邮件'));
});

test('linked protection order opens in the mailbox instead of navigating away', () => {
  const html = renderToStaticMarkup(<ConversationPane conversation={{ ...conversation, protection_no: 'SP-EXAMPLE' }}
    agents={[]} busy={false} mailboxReady={true} loadingOlder={false} error="" onRefresh={() => {}} onLoadOlder={() => {}}
    onUpdate={async () => {}} onNote={async () => {}} onReply={async () => {}} onLink={async () => {}}
    onLinkOrder={async () => {}} onSearchClaims={async () => []} />);
  assert.match(html, /<button[^>]*>SP-EXAMPLE<\/button>/);
  assert.doesNotMatch(html, /href="\/thinkpro-admin\/protection\?tab=orders/);
});

test('mail display collapses excess empty lines without joining lines or interpreting markup', () => {
  assert.equal(compactMailBody('\r\nHello\r\n \r\n\r\n\r\nNext line\nAddress line 2\n'), 'Hello\n\nNext line\nAddress line 2');
  assert.equal(compactMailBody('<b>hello</b>'), '<b>hello</b>');
});
