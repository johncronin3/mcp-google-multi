import { describe, it, expect, beforeEach } from 'vitest';
import { registerGmailTools, parseMessage, draftWithBcc } from '../src/tools/gmail.js';
import { composeRaw, HeaderInjectionError } from '../src/tools/gmail-mime.js';
import { clearSendAsDisplayCache } from '../src/from-display.js';

const decode = (b64: string) => Buffer.from(b64, 'base64url').toString('utf-8');
const headerBlock = (mime: string) => mime.split(/\r\n\r\n/)[0];
const bccLines = (mime: string) => headerBlock(mime).split('\r\n').filter((l) => /^Bcc:/i.test(l));

const base = { from: 'John Cronin <me@example.com>', to: 'alice@example.com', subject: 'Hello', text: 'Body mentions Bcc: nobody' };

// Header-break characters that must be rejected (Cecil hardening): CR, LF, NUL, VT, FF, NEL, LS, PS.
const BREAKS: Array<[string, string]> = [
  ['CRLF', '\r\n'],
  ['LF', '\n'],
  ['CR', '\r'],
  ['NUL', '\x00'],
  ['VT', '\x0b'],
  ['FF', '\x0c'],
  ['NEL U+0085', '\u0085'],
  ['LS U+2028', '\u2028'],
  ['PS U+2029', '\u2029'],
];

describe('composeRaw Bcc header', () => {
  it('emits a Bcc header for a single address', async () => {
    const mime = decode(await composeRaw({ ...base, bcc: 'hidden@example.com' }));
    expect(bccLines(mime)).toEqual(['Bcc: hidden@example.com']);
    expect(headerBlock(mime)).toContain('To: alice@example.com');
    expect(headerBlock(mime)).toMatch(/^From: John Cronin <me@example\.com>/m);
  });

  it('emits one Bcc header for comma-separated addresses', async () => {
    const mime = decode(await composeRaw({ ...base, bcc: 'hidden@example.com, other@example.com' }));
    expect(bccLines(mime)).toEqual(['Bcc: hidden@example.com, other@example.com']);
  });

  it('trims each bcc address and drops empty entries', async () => {
    const mime = decode(await composeRaw({ ...base, bcc: '  hidden@example.com ,  "Dana Q" <dana@example.com> , ' }));
    expect(bccLines(mime)).toEqual(['Bcc: hidden@example.com, Dana Q <dana@example.com>']);
  });

  it('omits Bcc when bcc is omitted, and output is byte-identical to no bcc', async () => {
    const without = await composeRaw(base);
    const undef = await composeRaw({ ...base, bcc: undefined });
    // Message-ID is random per compose; everything else must be byte-identical.
    const stable = (raw: string) => decode(raw).replace(/^Message-ID: .*\r\n/m, '');
    expect(stable(undef)).toBe(stable(without));
    expect(bccLines(decode(without))).toEqual([]);
  });

  it('omits Bcc when bcc is empty, whitespace, or commas only', async () => {
    for (const bcc of ['', '   ', '\t', ' , ', ',,']) {
      const mime = decode(await composeRaw({ ...base, bcc }));
      expect(bccLines(mime), JSON.stringify(bcc)).toEqual([]);
      expect(headerBlock(mime)).not.toMatch(/^Bcc:\s*$/m);
    }
  });

  it('keeps Bcc on multipart/alternative (Markdown HTML part) messages', async () => {
    const mime = decode(await composeRaw({ ...base, html: '<p>Hi</p>', bcc: 'hidden@example.com' }));
    expect(mime).toContain('multipart/alternative');
    expect(bccLines(mime)).toEqual(['Bcc: hidden@example.com']);
  });

  it('keeps Bcc with attachments (multipart/mixed)', async () => {
    const mime = decode(await composeRaw({
      ...base,
      bcc: 'hidden@example.com',
      attachments: [{ filename: 'a.txt', content: Buffer.from('x'), contentType: 'text/plain' }],
    }));
    expect(mime).toContain('multipart/mixed');
    expect(bccLines(mime)).toEqual(['Bcc: hidden@example.com']);
  });

  it('RFC 2047 encodes a non-ASCII bcc display name', async () => {
    const mime = decode(await composeRaw({ ...base, bcc: 'José <jose@example.com>' }));
    expect(bccLines(mime)[0]).toMatch(/^Bcc: =\?UTF-8\?[BQ]\?/i);
    expect(bccLines(mime)[0]).toContain('<jose@example.com>');
  });

  it('does not add Bcc on a reply unless bcc is passed', async () => {
    const mime = decode(await composeRaw({
      ...base,
      cc: 'thread@example.com',
      inReplyTo: '<parent@example.com>',
      references: '<parent@example.com>',
    }));
    expect(bccLines(mime)).toEqual([]);
    expect(headerBlock(mime)).toMatch(/In-Reply-To:\s*<parent@example\.com>/i);
  });
});

describe('header-break rejection', () => {
  it.each(BREAKS)('rejects %s inside bcc', async (_name, brk) => {
    await expect(composeRaw({ ...base, bcc: 'hidden@example.com' + brk + 'Bcc: evil@example.com' }))
      .rejects.toBeInstanceOf(HeaderInjectionError);
  });

  it.each(BREAKS)('rejects %s inside to, cc, subject, from', async (_name, brk) => {
    await expect(composeRaw({ ...base, to: 'a@example.com' + brk + 'Bcc: evil@example.com' })).rejects.toBeInstanceOf(HeaderInjectionError);
    await expect(composeRaw({ ...base, cc: 'c@example.com' + brk + 'Bcc: evil@example.com' })).rejects.toBeInstanceOf(HeaderInjectionError);
    await expect(composeRaw({ ...base, subject: 'Hi' + brk + 'Bcc: evil@example.com' })).rejects.toBeInstanceOf(HeaderInjectionError);
    await expect(composeRaw({ ...base, from: 'me@example.com' + brk + 'Bcc: evil@example.com' })).rejects.toBeInstanceOf(HeaderInjectionError);
  });

  it.each(BREAKS)('rejects %s inside reply headers', async (_name, brk) => {
    await expect(composeRaw({ ...base, inReplyTo: '<p@x>' + brk + 'Bcc: evil@example.com' })).rejects.toBeInstanceOf(HeaderInjectionError);
    await expect(composeRaw({ ...base, references: '<p@x>' + brk + 'Bcc: evil@example.com' })).rejects.toBeInstanceOf(HeaderInjectionError);
  });

  it('still allows header-break characters inside the body', async () => {
    const mime = decode(await composeRaw({ ...base, text: 'a\u2028b\x0bc', bcc: 'hidden@example.com' }));
    expect(bccLines(mime)).toEqual(['Bcc: hidden@example.com']);
  });
});

type Req = { url?: string; data?: { raw?: string; message?: { raw?: string } } };
type ToolResult = { content: { text: string }[]; isError?: boolean };

function harness(draftGet?: unknown) {
  const calls: Req[] = [];
  const handlers: Record<string, (args: Record<string, unknown>) => Promise<ToolResult>> = {};
  const server = {
    accountAliases: () => ['stromback'],
    accountSet: () => ({ aliases: ['stromback'], configs: { stromback: { email: 'john@stromback.com' } } }),
    registerTool: (name: string, _c: unknown, h: (args: Record<string, unknown>) => Promise<ToolResult>) => {
      handlers[name] = h;
    },
  };
  registerGmailTools(server as never, {
    getClientFn: async () => ({
      request: async (req: Req) => {
        calls.push(req);
        const url = String(req.url ?? '');
        if (url.includes('/settings/sendAs')) {
          return { data: { sendAs: [{ sendAsEmail: 'john@stromback.com', displayName: 'Johnny From Gmail' }] }, headers: new Headers() };
        }
        if (/\/messages\/SRC/.test(url)) {
          return {
            data: {
              id: 'SRC',
              payload: {
                headers: [
                  { name: 'From', value: 'Pat Example <pat@example.com>' },
                  { name: 'To', value: 'john@stromback.com, other@example.com' },
                  { name: 'Cc', value: 'cc-person@example.com' },
                  { name: 'Bcc', value: 'parent-bcc@example.com' },
                  { name: 'Subject', value: 'Hello' },
                  { name: 'Message-ID', value: '<m@example.com>' },
                ],
              },
            },
            headers: new Headers(),
          };
        }
        if (url.includes('/messages/send') || /\/drafts$/.test(url) || url.includes('/drafts?')) {
          return { data: { id: 'M1', threadId: 'T1', message: { id: 'M1', threadId: 'T1' } }, headers: new Headers() };
        }
        if (/\/drafts\/[^/?]+/.test(url)) {
          return { data: draftGet ?? {}, headers: new Headers() };
        }
        throw new Error('unexpected ' + url);
      },
    }),
  });
  return { handlers, calls };
}

const mimeOf = (req: Req | undefined) => decode(req?.data?.message?.raw ?? req?.data?.raw ?? '');
const sent = (calls: Req[]) => calls.find((c) => String(c.url).includes('/messages/send'));
const drafted = (calls: Req[]) => calls.find((c) => /\/drafts(\?|$)/.test(String(c.url)) && c.data?.message?.raw);

describe.each(['gmail_send', 'gmail_create_draft'] as const)('%s bcc argument', (tool) => {
  beforeEach(() => clearSendAsDisplayCache());
  const pick = tool === 'gmail_send' ? sent : drafted;

  it('passes a comma-separated bcc into the raw MIME and keeps the display-name From', async () => {
    const { handlers, calls } = harness();
    const res = await handlers[tool]({
      account: 'stromback', to: 'pat@example.com', subject: 'Hi', body: 'hello',
      bcc: 'intro@example.com, second@example.com',
    });
    expect(res.isError, res.content[0].text).toBeFalsy();
    const mime = mimeOf(pick(calls));
    expect(bccLines(mime)).toEqual(['Bcc: intro@example.com, second@example.com']);
    expect(headerBlock(mime)).toMatch(/^From: Johnny From Gmail <john@stromback\.com>/m);
  });

  it('writes no Bcc header when bcc is omitted', async () => {
    const { handlers, calls } = harness();
    const res = await handlers[tool]({ account: 'stromback', to: 'pat@example.com', subject: 'Hi', body: 'hello' });
    expect(res.isError, res.content[0].text).toBeFalsy();
    expect(bccLines(mimeOf(pick(calls)))).toEqual([]);
  });

  it('reply-all does not copy the parent Bcc; explicit bcc is the only Bcc', async () => {
    const a = harness();
    const r1 = await a.handlers[tool]({ account: 'stromback', replyToMessageId: 'SRC', replyAll: true, body: 'reply' });
    expect(r1.isError, r1.content[0].text).toBeFalsy();
    const m1 = mimeOf(pick(a.calls));
    expect(m1).toContain('cc-person@example.com');
    expect(bccLines(m1)).toEqual([]);
    expect(m1).not.toContain('parent-bcc@example.com');

    clearSendAsDisplayCache();
    const b = harness();
    const r2 = await b.handlers[tool]({ account: 'stromback', replyToMessageId: 'SRC', replyAll: true, body: 'reply', bcc: 'mine@example.com' });
    expect(r2.isError, r2.content[0].text).toBeFalsy();
    expect(bccLines(mimeOf(pick(b.calls)))).toEqual(['Bcc: mine@example.com']);
  });

  it.each(BREAKS)('refuses %s in bcc with E_HEADER_INJECTION and sends nothing', async (_n, brk) => {
    const { handlers, calls } = harness();
    const res = await handlers[tool]({
      account: 'stromback', to: 'pat@example.com', subject: 'Hi', body: 'hello',
      bcc: 'x@example.com' + brk + 'Bcc: evil@example.com',
    });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('E_HEADER_INJECTION');
    expect(pick(calls)).toBeUndefined();
  });
});

const b64 = (s: string) => Buffer.from(s, 'utf-8').toString('base64url');

describe('gmail_read bcc', () => {
  it('surfaces bcc next to cc', () => {
    const out = parseMessage({
      id: 'm1', threadId: 't1',
      payload: {
        headers: [
          { name: 'To', value: 'alice@example.com' },
          { name: 'Cc', value: 'carol@example.com' },
          { name: 'Bcc', value: 'hidden@example.com, other@example.com' },
        ],
        body: { data: b64('hi') },
      },
    });
    expect(out.cc).toBe('carol@example.com');
    expect(out.bcc).toBe('hidden@example.com, other@example.com');
  });

  it('returns empty bcc when the header is absent (same as cc)', () => {
    const out = parseMessage({ id: 'm1', threadId: 't1', payload: { headers: [], body: { data: b64('hi') } } });
    expect(out.bcc).toBe('');
  });
});

describe('gmail_get_draft bcc', () => {
  const withBcc = {
    id: 'd1',
    message: { id: 'm1', threadId: 't1', payload: { headers: [{ name: 'To', value: 'a@example.com' }, { name: 'bcc', value: 'hidden@example.com' }] } },
  };
  const noBcc = { id: 'd2', message: { id: 'm2', payload: { headers: [{ name: 'To', value: 'a@example.com' }] } } };

  it('adds top-level bcc from the draft headers and keeps the draft resource', () => {
    const out = draftWithBcc(withBcc);
    expect(out.bcc).toBe('hidden@example.com');
    expect(out.id).toBe('d1');
    expect(out.message.id).toBe('m1');
  });

  it('does not add a bcc key when the draft has no Bcc header', () => {
    const out = draftWithBcc(noBcc);
    expect(Object.prototype.hasOwnProperty.call(out, 'bcc')).toBe(false);
    expect(out).toBe(noBcc);
    expect(Object.prototype.hasOwnProperty.call(draftWithBcc({ id: 'd3' }), 'bcc')).toBe(false);
  });

  it('handler returns bcc only when present', async () => {
    const a = harness(withBcc);
    const ra = await a.handlers.gmail_get_draft({ account: 'stromback', draftId: 'd1' });
    expect(JSON.parse(ra.content[0].text).bcc).toBe('hidden@example.com');

    const b = harness(noBcc);
    const rb = await b.handlers.gmail_get_draft({ account: 'stromback', draftId: 'd2' });
    const parsed = JSON.parse(rb.content[0].text);
    expect(Object.prototype.hasOwnProperty.call(parsed, 'bcc')).toBe(false);
    expect(parsed.id).toBe('d2');
  });
});
