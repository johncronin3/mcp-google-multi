import { describe, it, expect } from 'vitest';
import {
  buildGmailRawMessage,
  HeaderInjectionError,
  type GmailRawMessageInput,
} from '../src/tools/gmail-mime.js';
import { draftWithBcc, parseMessage } from '../src/tools/gmail.js';

const base: GmailRawMessageInput = {
  from: 'me@example.com',
  to: 'alice@example.com',
  subject: 'Hello',
  body: 'Please do not add a Bcc: line in the body',
};

function headerBlock(raw: string): string {
  const splitAt = raw.indexOf('\r\n\r\n');
  return splitAt === -1 ? raw : raw.slice(0, splitAt);
}

function bccLine(raw: string): string | undefined {
  return headerBlock(raw).split('\r\n').find((line) => line.startsWith('Bcc:'));
}

describe.each(['gmail_send', 'gmail_create_draft'] as const)('%s raw MIME', () => {
  it('emits a Bcc header for a single address', () => {
    const raw = buildGmailRawMessage({ ...base, bcc: 'hidden@example.com' });
    expect(bccLine(raw)).toBe('Bcc: hidden@example.com');
    expect(headerBlock(raw)).toContain('To: alice@example.com');
    expect(headerBlock(raw)).not.toMatch(/^Cc:/m);
  });

  it('emits one Bcc header for comma-separated addresses', () => {
    const raw = buildGmailRawMessage({
      ...base,
      bcc: 'hidden@example.com, other@example.com',
    });
    expect(bccLine(raw)).toBe('Bcc: hidden@example.com, other@example.com');
    expect(headerBlock(raw).split('\r\n').filter((line) => line.startsWith('Bcc:'))).toHaveLength(1);
  });

  it('trims each address the same way To and Cc are trimmed', () => {
    const raw = buildGmailRawMessage({
      ...base,
      to: '  alice@example.com , bob@example.com  ',
      cc: ' Carol <carol@example.com> , ',
      bcc: '  hidden@example.com ,  "Dana" <dana@example.com> , ',
    });
    const headers = headerBlock(raw);
    expect(headers).toContain('To: alice@example.com, bob@example.com');
    expect(headers).toContain('Cc: Carol <carol@example.com>');
    expect(bccLine(raw)).toBe('Bcc: hidden@example.com, Dana <dana@example.com>');
  });

  it('omits Bcc when bcc is omitted', () => {
    const raw = buildGmailRawMessage(base);
    expect(raw).toBe(
      'From: me@example.com\r\n'
      + 'To: alice@example.com\r\n'
      + 'Subject: Hello\r\n'
      + 'MIME-Version: 1.0\r\n'
      + 'Content-Type: text/plain; charset="UTF-8"\r\n'
      + 'Content-Transfer-Encoding: 8bit\r\n'
      + '\r\n'
      + 'Please do not add a Bcc: line in the body',
    );
  });

  it('omits Bcc when bcc is an empty string', () => {
    const raw = buildGmailRawMessage({ ...base, bcc: '' });
    expect(headerBlock(raw)).not.toMatch(/^Bcc:/m);
  });

  it('omits Bcc when bcc is whitespace or commas only', () => {
    for (const bcc of ['   ', '\t', ' , ', ',,']) {
      const raw = buildGmailRawMessage({ ...base, bcc });
      expect(headerBlock(raw)).not.toMatch(/^Bcc:/m);
    }
  });

  it('places Bcc after Cc and before reply headers', () => {
    const raw = buildGmailRawMessage({
      ...base,
      cc: 'cc@example.com',
      bcc: 'hidden@example.com',
      inReplyTo: '<parent@example.com>',
      references: '<root@example.com> <parent@example.com>',
    });
    const headers = headerBlock(raw);
    const ccAt = headers.indexOf('Cc: cc@example.com');
    const bccAt = headers.indexOf('Bcc: hidden@example.com');
    const replyAt = headers.indexOf('In-Reply-To: <parent@example.com>');
    expect(ccAt).toBeGreaterThan(-1);
    expect(bccAt).toBeGreaterThan(ccAt);
    expect(replyAt).toBeGreaterThan(bccAt);
    expect(headers).toContain('References: <root@example.com> <parent@example.com>');
  });

  it('keeps Bcc on the multipart message as well', () => {
    const raw = buildGmailRawMessage({
      ...base,
      htmlBody: '<p>Hi</p>',
      bcc: 'hidden@example.com',
    });
    expect(headerBlock(raw)).toMatch(/^Content-Type: multipart\/alternative/m);
    expect(bccLine(raw)).toBe('Bcc: hidden@example.com');
    expect(raw).toContain('<p>Hi</p>');
  });

  it.each(['\r\n', '\n', '\r'])('rejects header injection in bcc via %j', (brk) => {
    expect(() => buildGmailRawMessage({
      ...base,
      bcc: `hidden@example.com${brk}Bcc: evil@example.com`,
    })).toThrow(HeaderInjectionError);
  });

  it('rejects a CR/LF inside a bcc display name', () => {
    expect(() => buildGmailRawMessage({
      ...base,
      bcc: 'Evil\r\nBcc: injected@example.com <hidden@example.com>',
    })).toThrow(/Invalid bcc/);
  });

  it('does not auto-derive Bcc for replyToMessageId or reply-all', () => {
    // reply-all passes the parent's To and Cc through. Bcc is not one of those.
    const raw = buildGmailRawMessage({
      ...base,
      to: 'author@example.com, me@example.com',
      cc: 'thread@example.com',
      inReplyTo: '<parent@example.com>',
      references: '<parent@example.com>',
    });
    const headers = headerBlock(raw);
    expect(headers).not.toMatch(/^Bcc:/m);
    expect(headers).toContain('To: author@example.com, me@example.com');
    expect(headers).toContain('Cc: thread@example.com');
    expect(headers).toContain('In-Reply-To: <parent@example.com>');
  });

  it('emits only the explicit Bcc when a reply also passes bcc', () => {
    const raw = buildGmailRawMessage({
      ...base,
      to: 'author@example.com',
      cc: 'thread@example.com',
      bcc: 'hidden@example.com',
      inReplyTo: '<parent@example.com>',
      references: '<root@example.com> <parent@example.com>',
    });
    expect(bccLine(raw)).toBe('Bcc: hidden@example.com');
    expect(headerBlock(raw).split('\r\n').filter((line) => line.startsWith('Bcc:'))).toHaveLength(1);
  });
});

describe('address header injection shared with to and cc', () => {
  it('rejects CR/LF on to and cc with the same error as bcc', () => {
    expect(() => buildGmailRawMessage({
      ...base,
      to: 'alice@example.com\r\nBcc: evil@example.com',
    })).toThrow(/Invalid to/);
    expect(() => buildGmailRawMessage({
      ...base,
      cc: 'cc@example.com\nBcc: evil@example.com',
    })).toThrow(/Invalid cc/);
  });

  it('omits an empty Cc header the same way it omits an empty Bcc', () => {
    const raw = buildGmailRawMessage({ ...base, cc: '   ', bcc: ' , ' });
    const headers = headerBlock(raw);
    expect(headers).not.toMatch(/^Cc:/m);
    expect(headers).not.toMatch(/^Bcc:/m);
  });

  it('rejects CR/LF in subject, from, and reply headers so they cannot inject Bcc', () => {
    expect(() => buildGmailRawMessage({
      ...base,
      subject: 'Hello\r\nBcc: evil@example.com',
    })).toThrow(/Invalid subject/);
    expect(() => buildGmailRawMessage({
      ...base,
      from: 'me@example.com\r\nBcc: evil@example.com',
    })).toThrow(/Invalid from/);
    expect(() => buildGmailRawMessage({
      ...base,
      inReplyTo: '<parent@example.com>\nBcc: evil@example.com',
    })).toThrow(/Invalid inReplyTo/);
    expect(() => buildGmailRawMessage({
      ...base,
      references: '<root@example.com>\r\nBcc: evil@example.com',
    })).toThrow(/Invalid references/);
  });

  it('still encodes a non-ASCII bcc display name', () => {
    const raw = buildGmailRawMessage({ ...base, bcc: 'محمد <m@example.com>' });
    expect(headerBlock(raw)).toMatch(/^Bcc: =\?utf-8\?B\?[A-Za-z0-9+/=]+\?= <m@example.com>/m);
  });
});

const b64 = (s: string) => Buffer.from(s, 'utf-8').toString('base64url');

describe('gmail_read bcc', () => {
  it('surfaces bcc from the Bcc header', () => {
    const out = parseMessage({
      id: 'm1',
      threadId: 't1',
      payload: {
        headers: [
          { name: 'To', value: 'alice@example.com' },
          { name: 'Cc', value: 'carol@example.com' },
          { name: 'Bcc', value: 'hidden@example.com, other@example.com' },
        ],
        body: { data: b64('hi') },
      },
    });
    expect(out.to).toBe('alice@example.com');
    expect(out.cc).toBe('carol@example.com');
    expect(out.bcc).toBe('hidden@example.com, other@example.com');
  });

  it('returns an empty bcc when the header is absent', () => {
    const out = parseMessage({
      id: 'm1',
      threadId: 't1',
      payload: {
        headers: [{ name: 'To', value: 'alice@example.com' }],
        body: { data: b64('hi') },
      },
    });
    expect(out.bcc).toBe('');
    expect(out.cc).toBe('');
  });

  it('matches a lowercase bcc header name', () => {
    const out = parseMessage({
      id: 'm1',
      threadId: 't1',
      payload: {
        headers: [{ name: 'bcc', value: 'hidden@example.com' }],
        body: { data: b64('hi') },
      },
    });
    expect(out.bcc).toBe('hidden@example.com');
  });
});

describe('gmail_get_draft bcc', () => {
  it('adds bcc from the draft message headers and keeps the rest of the draft', () => {
    const draft = draftWithBcc({
      id: 'd1',
      message: {
        id: 'm1',
        threadId: 't1',
        payload: {
          headers: [
            { name: 'To', value: 'alice@example.com' },
            { name: 'Bcc', value: 'hidden@example.com, other@example.com' },
          ],
        },
      },
    });
    expect(draft.id).toBe('d1');
    expect(draft.message.id).toBe('m1');
    expect(draft.bcc).toBe('hidden@example.com, other@example.com');
  });

  it('returns an empty bcc when the draft has no Bcc header', () => {
    const draft = draftWithBcc({
      id: 'd1',
      message: { payload: { headers: [{ name: 'To', value: 'alice@example.com' }] } },
    });
    expect(draft.bcc).toBe('');
  });

  it('returns an empty bcc when the draft has no message payload', () => {
    expect(draftWithBcc({ id: 'd1' }).bcc).toBe('');
  });
});
