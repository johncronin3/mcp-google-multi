import { describe, it, expect, beforeEach } from 'vitest';
import { registerGmailTools } from '../src/tools/gmail.js';
import { composeRaw } from '../src/tools/gmail-mime.js';
import {
  FROM_DISPLAY_FALLBACKS,
  chooseFromHeader,
  clearSendAsDisplayCache,
  fallbackFromDisplayName,
  fromHeaderHasDisplayName,
  resolveComposeFrom,
  type SendAsEntry,
  type SendAsListClient,
} from '../src/from-display.js';

function decodeWords(value: string): string {
  return value.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_all, _charset, enc: string, data: string) => {
    if (enc.toUpperCase() === 'B') return Buffer.from(data, 'base64').toString('utf8');
    const text = data.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_m, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    );
    return Buffer.from(text, 'latin1').toString('utf8');
  });
}

function fromLine(mime: string): string {
  const match = mime.match(/^From:.*(?:\r\n[ \t].*)*/m);
  if (!match) throw new Error(`no From header in:\n${mime}`);
  return decodeWords(match[0].replace(/\r\n[ \t]/g, ''));
}

function fakeList(opts: { sendAs?: SendAsEntry[]; throws?: boolean; onList?: () => void }): SendAsListClient {
  return {
    users: {
      settings: {
        sendAs: {
          list: async () => {
            opts.onList?.();
            if (opts.throws) throw new Error('insufficient_scope');
            return { data: { sendAs: opts.sendAs ?? [] } };
          },
        },
      },
    },
  };
}

beforeEach(() => {
  clearSendAsDisplayCache();
});

describe('FROM_DISPLAY_FALLBACKS', () => {
  it('maps John and Olga aliases to one display name each', () => {
    for (const alias of ['stromback', 'usa-house', 'personal', 'opcenter', 'buildcoin']) {
      expect(fallbackFromDisplayName(alias)).toBe('John Cronin');
    }
    for (const alias of ['olga', 'olga-usa-house']) {
      expect(fallbackFromDisplayName(alias)).toBe('Olga Voss');
    }
    expect(fallbackFromDisplayName('someone-else')).toBeUndefined();
    expect(Object.keys(FROM_DISPLAY_FALLBACKS)).toEqual([
      'stromback', 'usa-house', 'personal', 'opcenter', 'buildcoin', 'olga', 'olga-usa-house',
    ]);
  });
});

describe('chooseFromHeader', () => {
  it('keeps an explicit From that already has a display name', () => {
    expect(fromHeaderHasDisplayName('Ada Lovelace <ada@example.com>')).toBe(true);
    expect(fromHeaderHasDisplayName('"Ada Lovelace" <ada@example.com>')).toBe(true);
    expect(fromHeaderHasDisplayName('ada@example.com')).toBe(false);
    expect(fromHeaderHasDisplayName('<ada@example.com>')).toBe(false);
    expect(chooseFromHeader({
      explicitFrom: 'Ada Lovelace <ada@example.com>',
      address: 'john@stromback.com',
      sendAsDisplayName: 'Ignored',
      alias: 'stromback',
    })).toBe('Ada Lovelace <ada@example.com>');
  });

  it('prefers sendAs, then the alias fallback, then a bare address', () => {
    expect(chooseFromHeader({
      address: 'john@stromback.com',
      sendAsDisplayName: 'Johnny',
      alias: 'stromback',
    })).toBe('Johnny <john@stromback.com>');
    expect(chooseFromHeader({
      address: 'john@stromback.com',
      alias: 'stromback',
    })).toBe('John Cronin <john@stromback.com>');
    expect(chooseFromHeader({
      explicitFrom: 'desk@stromback.com',
      address: 'john@stromback.com',
      alias: 'stromback',
    })).toBe('John Cronin <desk@stromback.com>');
    expect(chooseFromHeader({
      address: 'other@example.com',
      alias: 'other',
    })).toBe('other@example.com');
  });
});

describe('resolveComposeFrom', () => {
  it('uses the sendAs displayName and caches the list', async () => {
    let calls = 0;
    const gmail = fakeList({
      sendAs: [{ sendAsEmail: 'John@Stromback.com', displayName: 'Johnny From Gmail' }],
      onList: () => { calls += 1; },
    });
    const first = await resolveComposeFrom({
      gmail, account: 'stromback', primaryEmail: 'john@stromback.com',
    });
    const second = await resolveComposeFrom({
      gmail, account: 'stromback', primaryEmail: 'john@stromback.com',
    });
    expect(first).toBe('Johnny From Gmail <john@stromback.com>');
    expect(second).toBe(first);
    expect(calls).toBe(1);
  });

  it('does not call sendAs when the caller already passed a display name', async () => {
    let calls = 0;
    const gmail = fakeList({ onList: () => { calls += 1; }, throws: true });
    const from = await resolveComposeFrom({
      gmail,
      account: 'stromback',
      primaryEmail: 'john@stromback.com',
      explicitFrom: 'José García <jose@stromback.com>',
    });
    expect(from).toBe('José García <jose@stromback.com>');
    expect(calls).toBe(0);
  });

  it('falls back when sendAs has no display name', async () => {
    const gmail = fakeList({
      sendAs: [{ sendAsEmail: 'olga@example.com', displayName: '   ' }],
    });
    expect(await resolveComposeFrom({
      gmail, account: 'olga', primaryEmail: 'olga@example.com',
    })).toBe('Olga Voss <olga@example.com>');
    expect(await resolveComposeFrom({
      gmail, account: 'olga-usa-house', primaryEmail: 'olga.voss@usa-house.org',
    })).toBe('Olga Voss <olga.voss@usa-house.org>');
  });

  it('falls back and does not throw or cache a failed lookup', async () => {
    let calls = 0;
    const gmail = fakeList({
      throws: true,
      onList: () => { calls += 1; },
    });
    const first = await resolveComposeFrom({
      gmail, account: 'usa-house', primaryEmail: 'john@usa-house.org',
    });
    expect(first).toBe('John Cronin <john@usa-house.org>');
    expect(calls).toBe(1);
    gmail.users.settings.sendAs.list = async () => {
      calls += 1;
      return { data: { sendAs: [{ sendAsEmail: 'john@usa-house.org', displayName: 'Later Name' }] } };
    };
    const second = await resolveComposeFrom({
      gmail, account: 'usa-house', primaryEmail: 'john@usa-house.org',
    });
    expect(second).toBe('Later Name <john@usa-house.org>');
    expect(calls).toBe(2);
  });
});

describe('RFC 2047 on the composed From header', () => {
  it('encodes a non-ASCII display name and leaves the addr-spec bare', async () => {
    const raw = Buffer.from(await composeRaw({
      from: 'José García <jose@stromback.com>',
      to: 'a@y.com',
      subject: 'Hi',
      text: 'body',
    }), 'base64url').toString('utf8');
    const from = fromLine(raw);
    expect(from).toContain('José García');
    expect(from).toContain('<jose@stromback.com>');
    expect(raw).toMatch(/From:[\s\S]*?=\?UTF-8\?[BQ]\?/i);
    const headerOnly = raw.split(/\r\n\r\n/)[0];
    expect(headerOnly).not.toContain('José');
  });
});

type Req = { url?: string; data?: { raw?: string; message?: { raw?: string } } };
type ToolResult = { content: { text: string }[]; isError?: boolean };

function harness(
  alias: string,
  email: string,
  requestImpl: (req: Req) => Promise<{ data: unknown; headers: Headers }>,
) {
  const calls: Req[] = [];
  const handlers: Record<string, (args: Record<string, unknown>) => Promise<ToolResult>> = {};
  const server = {
    accountAliases: () => [alias],
    accountSet: () => ({ aliases: [alias], configs: { [alias]: { email } } }),
    registerTool: (
      name: string,
      _config: unknown,
      handler: (args: Record<string, unknown>) => Promise<ToolResult>,
    ) => {
      handlers[name] = handler;
    },
  };
  registerGmailTools(server as never, {
    getClientFn: async () => ({
      request: async (req: Req) => {
        calls.push(req);
        return requestImpl(req);
      },
    }),
  });
  return { handlers, calls };
}

function mimeOf(req: Req | undefined): string {
  const raw = req?.data?.message?.raw ?? req?.data?.raw ?? '';
  return Buffer.from(raw, 'base64url').toString('utf8');
}

function route(opts: {
  sendAs?: SendAsEntry[];
  sendAsThrows?: boolean;
  source?: Array<{ name: string; value: string }>;
}) {
  return async (req: Req) => {
    const url = String(req.url ?? '');
    if (url.includes('/settings/sendAs')) {
      if (opts.sendAsThrows) throw new Error('backend unavailable');
      return { data: { sendAs: opts.sendAs ?? [] }, headers: new Headers() };
    }
    if (/\/messages\/[^/]+$/.test(url) && !url.includes('/send')) {
      return {
        data: { id: 'SRC', payload: { headers: opts.source ?? [] } },
        headers: new Headers(),
      };
    }
    if (url.includes('/messages/send') || url.includes('/drafts')) {
      return { data: { id: 'M1', threadId: 'T1', message: { id: 'M1', threadId: 'T1' } }, headers: new Headers() };
    }
    throw new Error(`unexpected ${url}`);
  };
}

const SOURCE = [
  { name: 'From', value: 'Pat Example <pat@example.com>' },
  { name: 'To', value: 'john@stromback.com' },
  { name: 'Subject', value: 'Hello' },
  { name: 'Message-ID', value: '<m@example.com>' },
  { name: 'References', value: '<older@example.com>' },
];

describe('composed MIME From on each send and draft path', () => {
  it('gmail_send uses the sendAs display name', async () => {
    const { handlers, calls } = harness('stromback', 'john@stromback.com', route({
      sendAs: [{ sendAsEmail: 'john@stromback.com', displayName: 'Johnny From Gmail' }],
    }));
    const res = await handlers.gmail_send({
      account: 'stromback', to: 'pat@example.com', subject: 'Hi', body: 'hello',
    });
    expect(res.isError, res.content[0].text).toBeFalsy();
    const hit = calls.find((c) => String(c.url).includes('/messages/send'));
    expect(fromLine(mimeOf(hit))).toContain('Johnny From Gmail <john@stromback.com>');
  });

  it('gmail_send reply keeps the display name and the threading headers', async () => {
    const { handlers, calls } = harness('personal', 'john@personal.example', route({
      sendAs: [{ sendAsEmail: 'john@personal.example', displayName: 'John Personal' }],
      source: SOURCE,
    }));
    const res = await handlers.gmail_send({
      account: 'personal', replyToMessageId: 'SRC', body: 'replying',
    });
    expect(res.isError, res.content[0].text).toBeFalsy();
    const mime = mimeOf(calls.find((c) => String(c.url).includes('/messages/send')));
    expect(fromLine(mime)).toContain('John Personal <john@personal.example>');
    expect(mime).toMatch(/In-Reply-To:\s*<m@example.com>/i);
    expect(mime).toContain('pat@example.com');
  });

  it('gmail_create_draft uses the alias fallback when sendAs cannot be read', async () => {
    const { handlers, calls } = harness('opcenter', 'john.cronin@opcenter.com', route({ sendAsThrows: true }));
    const res = await handlers.gmail_create_draft({
      account: 'opcenter', to: 'pat@example.com', subject: 'Draft', body: 'notes',
    });
    expect(res.isError, res.content[0].text).toBeFalsy();
    const hit = calls.find((c) => String(c.url).includes('/drafts'));
    expect(hit).toBeDefined();
    expect(fromLine(mimeOf(hit))).toContain('John Cronin <john.cronin@opcenter.com>');
  });

  it('gmail_create_draft reply uses the fallback and keeps a caller display name', async () => {
    const fallback = harness('buildcoin', 'john@buildcoin.example', route({
      sendAs: [{ sendAsEmail: 'john@buildcoin.example', displayName: '' }],
      source: SOURCE,
    }));
    const drafted = await fallback.handlers.gmail_create_draft({
      account: 'buildcoin', replyToMessageId: 'SRC', body: 'draft reply',
    });
    expect(drafted.isError, drafted.content[0].text).toBeFalsy();
    const draftMime = mimeOf(fallback.calls.find((c) => String(c.url).includes('/drafts')));
    expect(fromLine(draftMime)).toContain('John Cronin <john@buildcoin.example>');
    expect(draftMime).toMatch(/In-Reply-To:\s*<m@example.com>/i);

    clearSendAsDisplayCache();
    const kept = harness('olga', 'olga@example.com', route({
      sendAs: [{ sendAsEmail: 'olga@example.com', displayName: 'Should Not Replace' }],
      source: SOURCE,
    }));
    const res = await kept.handlers.gmail_create_draft({
      account: 'olga',
      from: 'Olga Voss <olga@example.com>',
      replyToMessageId: 'SRC',
      body: 'named',
    });
    expect(res.isError, res.content[0].text).toBeFalsy();
    const keptFrom = fromLine(mimeOf(kept.calls.find((c) => String(c.url).includes('/drafts'))));
    expect(keptFrom).toContain('Olga Voss <olga@example.com>');
    expect(keptFrom).not.toContain('Should Not Replace');
  });

  it('a forward sent through gmail_send still carries the fallback name', async () => {
    const { handlers, calls } = harness('usa-house', 'john@usa-house.org', route({ sendAsThrows: true }));
    const res = await handlers.gmail_send({
      account: 'usa-house',
      to: 'pat@example.com',
      subject: 'Fwd: Hello',
      body: 'forwarded below',
    });
    expect(res.isError, res.content[0].text).toBeFalsy();
    expect(fromLine(mimeOf(calls.find((c) => String(c.url).includes('/messages/send')))))
      .toContain('John Cronin <john@usa-house.org>');
  });
});
