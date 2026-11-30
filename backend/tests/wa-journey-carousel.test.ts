import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockQuery } = vi.hoisted(() => ({ mockQuery: vi.fn() }));
vi.mock('../src/config/database.js', () => ({ default: { query: mockQuery }, query: mockQuery }));

import { ChatHeadV1Service } from '../src/services/ChatHeadV1Service.js';
import { isSingleSend, planWaSend, planWaSingle, singleSendNumber, singleSendParams } from '../src/services/waSendPlan.js';
import { isHttpUrl, normalizeTemplateDetails, relativeUrl, resolveCarousel } from '../src/utils/waCarousel.js';

type Row = Record<string, string>;
const savedRows = (): Row[] => JSON.parse(String((mockQuery.mock.calls.at(-1)?.[1] as unknown[] | undefined)?.[2] ?? '[]')) as Row[];
const json = (body: unknown) => Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200 }));

// templates/get for 1503, as ChatHead returns it (2 cards, static buttons, no vars).
const T1503 = {
  id: 1503, type: 'whatsapp', category: 'marketing', formate: 'carousel', channel: 191,
  name: 'f1_and_suhani_event_broadcast_v2', template_code: 'f1_and_suhani_event_broadcast_v2',
  vars: [], media_link: '', button: [], meta_status: 'APPROVED',
  cards: [
    { header_format: 'image', media_link: 'https://cdn/f1.jpg', body: 'Formula 1',
      button: [{ type: 'call_to_action', sub_type: 'url', text: 'Book Now', value: 'https://www.raynatours.com/f1', title: 'Book Now' }] },
    { header_format: 'image', media_link: 'https://cdn/suhani.jpg', body: 'Suhani Shah',
      button: [{ type: 'call_to_action', sub_type: 'url', title: 'Book Now', value: 'https://www.raynatours.com/suhani' }] },
  ],
};
// A 1499-style card: Meta upload handle instead of a link, plus a dynamic button.
const HANDLE = '4:cGhwNzBCMy50bXA=:aW1hZ2UvcG5n:ARb5gVmz:e:1795523823:1194057439282822:61587135457337:ARZMp6';
const TDYN = {
  ...T1503, id: 1600, vars: ['destination', { name: 'tour_one' }],
  cards: [
    { header_format: 'image', media_link: HANDLE, body: 'A',
      button: [{ type: 'url_dynamic', sub_type: 'url', text: 'View', value: 'https://www.raynatours.com/{{1}}' }, { type: 'quick_reply', value: 'Stop' }] },
    { header_format: 'image', media_link: 'https://cdn/b.jpg', body: 'B',
      button: [{ type: 'url_dynamic', sub_type: 'url', text: 'View', value: 'https://www.raynatours.com/{{1}}' }, { type: 'quick_reply', value: 'Stop' }] },
  ],
};

const OLD_FLAG = process.env.WA_JOURNEY_CAROUSEL;
const OLD_SINGLE = process.env.WA_JOURNEY_SINGLE_SEND;
const OLD_NUMBERS = process.env.WA_SINGLE_SEND_NUMBERS;
beforeEach(() => {
  mockQuery.mockReset().mockResolvedValue({ rows: [{ id: 9, filename: 'f.data' }] });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  ChatHeadV1Service._clearTemplateCaches();
});
afterEach(() => {
  vi.unstubAllGlobals(); vi.restoreAllMocks();
  if (OLD_FLAG === undefined) delete process.env.WA_JOURNEY_CAROUSEL; else process.env.WA_JOURNEY_CAROUSEL = OLD_FLAG;
  if (OLD_SINGLE === undefined) delete process.env.WA_JOURNEY_SINGLE_SEND; else process.env.WA_JOURNEY_SINGLE_SEND = OLD_SINGLE;
  if (OLD_NUMBERS === undefined) delete process.env.WA_SINGLE_SEND_NUMBERS; else process.env.WA_SINGLE_SEND_NUMBERS = OLD_NUMBERS;
});

describe('waCarousel helpers', () => {
  it('isHttpUrl accepts links, rejects Meta handles and blanks', () => {
    expect(isHttpUrl('https://cdn/x.jpg')).toBe(true);
    expect(isHttpUrl(HANDLE)).toBe(false);
    expect(isHttpUrl('')).toBe(false);
    expect(isHttpUrl(null)).toBe(false);
  });

  it('relativeUrl strips scheme + host + leading slash', () => {
    expect(relativeUrl('https://www.raynatours.com/dubai/x?a=1')).toBe('dubai/x?a=1');
    expect(relativeUrl('dubai/x')).toBe('dubai/x');
  });

  it('normalizeTemplateDetails: 1503 → carousel, 2 cards with links, static buttons', () => {
    const d = normalizeTemplateDetails(T1503);
    expect(d).toMatchObject({ id: 1503, name: 'f1_and_suhani_event_broadcast_v2', channel: 191, formate: 'carousel', metaStatus: 'APPROVED', vars: [] });
    expect(d.cards).toHaveLength(2);
    expect(d.cards[0]).toMatchObject({ index: 0, headerFormat: 'image', media: 'https://cdn/f1.jpg', mediaIsUrl: true, body: 'Formula 1' });
    expect(d.cards[1].buttons[0]).toEqual({ index: 0, type: 'call_to_action', subType: 'url', text: 'Book Now', value: 'https://www.raynatours.com/suhani', dynamic: false });
  });

  it('normalizeTemplateDetails: handle media is flagged, vars accept names and { name }', () => {
    const d = normalizeTemplateDetails(TDYN);
    expect(d.vars).toEqual(['destination', 'tour_one']);
    expect(d.cards[0]).toMatchObject({ media: HANDLE, mediaIsUrl: false });
    expect(d.cards[0].buttons.map(b => b.dynamic)).toEqual([true, false]);
  });

  it('resolveCarousel: 1503 needs nothing from the node', () => {
    const r = resolveCarousel(normalizeTemplateDetails(T1503), null);
    expect(r).toEqual({ spec: { cards: [{ media: 'https://cdn/f1.jpg', urls: [null] }, { media: 'https://cdn/suhani.jpg', urls: [null] }], vars: [] } });
  });

  it('resolveCarousel: node override image wins; a handle with no override is blocked', () => {
    const d = normalizeTemplateDetails(TDYN);
    expect(resolveCarousel(d, null)).toEqual({ error: { reason: 'carousel_media_missing', card: 0 } });
    expect(resolveCarousel(d, [{ media: 'not a url', urls: { 0: 'x' } }])).toEqual({ error: { reason: 'carousel_media_missing', card: 0 } });
  });

  it('resolveCarousel: dynamic buttons need a suffix, stored as a path', () => {
    const d = normalizeTemplateDetails(TDYN);
    expect(resolveCarousel(d, [{ media: 'https://own/a.jpg', urls: { 0: 'https://www.raynatours.com/a?x=1' } }]))
      .toEqual({ error: { reason: 'carousel_url_missing', card: 1, button: 0 } });
    const ok = resolveCarousel(d, [{ media: 'https://own/a.jpg', urls: { 0: 'https://www.raynatours.com/a?x=1' } }, { urls: { 0: 'b' } }]);
    expect(ok).toEqual({ spec: {
      cards: [{ media: 'https://own/a.jpg', urls: ['a?x=1', null] }, { media: 'https://cdn/b.jpg', urls: ['b', null] }],
      vars: ['destination', 'tour_one'],
    } });
  });
});

describe('ChatHeadV1Service carousel rows', () => {
  it('1503: rows are exactly id, d, name, c0_media, c1_media', async () => {
    const r = resolveCarousel(normalizeTemplateDetails(T1503), null);
    if (r.error) throw new Error('unexpected');
    await ChatHeadV1Service.buildAndSaveDataFile(
      [{ phone: '971566962801', name: 'R', vars: { img: 'https://x/img.jpg', '0_url': 'dubai/x', item_name: 'Safari' } }],
      { filename: 'c.data', carousel: r.spec },
    );
    const [row] = savedRows();
    expect(row).toEqual({ id: '1', d: '971566962801', name: 'R', c0_media: 'https://cdn/f1.jpg', c1_media: 'https://cdn/suhani.jpg' });
  });

  it('dynamic buttons → c{i}_{j}_url; template vars copied; a row value wins', async () => {
    await ChatHeadV1Service.buildAndSaveDataFile(
      [
        { phone: '971500000001', vars: { destination: 'Dubai', tour_one: 'BBQ', other: 'drop me', c1_0_url: 'https://www.raynatours.com/own' } },
        { phone: '971500000002', vars: {} },
      ],
      { filename: 'd.data', carousel: { cards: [{ media: 'https://cdn/a.jpg', urls: ['a', null] }, { media: 'https://cdn/b.jpg', urls: ['b', null] }], vars: ['destination', 'tour_one'] } },
    );
    const rows = savedRows();
    expect(rows[0]).toEqual({ id: '1', d: '971500000001', name: '', c0_media: 'https://cdn/a.jpg', c0_0_url: 'a',
      c1_media: 'https://cdn/b.jpg', c1_0_url: 'own', destination: 'Dubai', tour_one: 'BBQ' });
    expect(rows[1]).toEqual({ id: '2', d: '971500000002', name: '', c0_media: 'https://cdn/a.jpg', c0_0_url: 'a', c1_media: 'https://cdn/b.jpg', c1_0_url: 'b' });
  });

  it('a card with no image throws before anything is saved', async () => {
    await expect(ChatHeadV1Service.buildAndSaveDataFile([{ phone: '971500000001' }],
      { carousel: { cards: [{ media: 'https://cdn/a.jpg', urls: [] }, { media: '', urls: [] }], vars: [] } }))
      .rejects.toThrow(/carousel card 1 has no image/);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('sendBroadcast with a carousel spec skips the header-image lookup', async () => {
    const fetchSpy = vi.fn(() => json({ status: 'error' }));
    vi.stubGlobal('fetch', fetchSpy);
    await ChatHeadV1Service.sendBroadcast({
      contacts: [{ phone: '971505671946' }], channelId: 191, templateId: 1503, name: 't', sendTime: '2026-11-30 10:00:00',
      carousel: { cards: [{ media: 'https://cdn/f1.jpg', urls: [null] }, { media: 'https://cdn/suhani.jpg', urls: [null] }], vars: [] },
    });
    expect(fetchSpy.mock.calls.some(c => String((c as unknown[])[0]).includes('template_content/show'))).toBe(false);
    const insert = mockQuery.mock.calls.find(c => String(c[0]).includes('INSERT INTO data_files'));
    const rows = JSON.parse(String((insert?.[1] as unknown[])[2])) as Row[];
    expect(rows[0]).toEqual({ id: '1', d: '971505671946', name: '', c0_media: 'https://cdn/f1.jpg', c1_media: 'https://cdn/suhani.jpg' });
  });
});

describe('ChatHeadV1Service.fetchTemplateDetails', () => {
  it('reads templates/get (PHP notice before the JSON is fine) and caches it', async () => {
    const fetchSpy = vi.fn(() => json('Deprecated: something on line 459\n' + JSON.stringify({ status: 'success', data: T1503 })));
    vi.stubGlobal('fetch', fetchSpy);
    const d = await ChatHeadV1Service.fetchTemplateDetails(1503);
    expect(d.formate).toBe('carousel');
    expect(String((fetchSpy.mock.calls[0] as unknown[])[0])).toContain('/account/templates/get/?c=rayna&template_id=1503');
    await ChatHeadV1Service.fetchTemplateDetails('1503');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('throws on an error reply and does not cache it', async () => {
    const fetchSpy = vi.fn()
      .mockImplementationOnce(() => json({ status: 'error', msg: 'Template not found' }))
      .mockImplementationOnce(() => json({ status: 'success', data: T1503 }));
    vi.stubGlobal('fetch', fetchSpy);
    await expect(ChatHeadV1Service.fetchTemplateDetails(1503)).rejects.toThrow(/Template not found/);
    await expect(ChatHeadV1Service.fetchTemplateDetails(1503)).resolves.toMatchObject({ id: 1503 });
  });
});

describe('planWaSend', () => {
  it('flag off → standard, no lookup', async () => {
    delete process.env.WA_JOURNEY_CAROUSEL;
    const fetchSpy = vi.fn(); vi.stubGlobal('fetch', fetchSpy);
    expect(await planWaSend({ templateId: 1503, savedFormat: 'carousel' })).toEqual({ kind: 'standard' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('flag on: carousel from templates/get, whatever the node saved', async () => {
    process.env.WA_JOURNEY_CAROUSEL = 'true';
    vi.stubGlobal('fetch', vi.fn(() => json({ status: 'success', data: T1503 })));
    const p = await planWaSend({ templateId: 1503, savedFormat: 'standard' });
    expect(p).toEqual({ kind: 'carousel', carousel: { cards: [{ media: 'https://cdn/f1.jpg', urls: [null] }, { media: 'https://cdn/suhani.jpg', urls: [null] }], vars: [] } });
  });

  it('flag on: a normal template is standard even if the node says carousel', async () => {
    process.env.WA_JOURNEY_CAROUSEL = 'true';
    vi.stubGlobal('fetch', vi.fn(() => json({ status: 'success', data: { ...T1503, formate: 'media_image', cards: [] } })));
    expect(await planWaSend({ templateId: 1500, savedFormat: 'carousel' })).toEqual({ kind: 'standard' });
  });

  it('flag on: carousel that cannot be sent → blocked', async () => {
    process.env.WA_JOURNEY_CAROUSEL = 'true';
    vi.stubGlobal('fetch', vi.fn(() => json({ status: 'success', data: TDYN })));
    expect(await planWaSend({ templateId: 1600 })).toEqual({ kind: 'blocked', reason: 'carousel_media_missing', card: 0 });
  });

  it('flag on: lookup failure → retry for a saved carousel, standard otherwise', async () => {
    process.env.WA_JOURNEY_CAROUSEL = 'true';
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('down'))));
    expect(await planWaSend({ templateId: 1503, savedFormat: 'carousel' })).toMatchObject({ kind: 'retry', reason: 'template_lookup_failed', error: 'down' });
    expect(await planWaSend({ templateId: 1500, savedFormat: null })).toEqual({ kind: 'standard' });
  });

  it('no template id → standard', async () => {
    process.env.WA_JOURNEY_CAROUSEL = 'true';
    expect(await planWaSend({ templateId: null })).toEqual({ kind: 'standard' });
  });
});

// A standard template with one body var and a url_dynamic button (templates/get shape).
const TSTD = {
  id: 1500, formate: 'media_image', channel: 191, name: 'Offer', template_code: 'offer_code', vars: ['name', 'item_price'],
  media_link: '', meta_status: 'APPROVED', cards: [],
  button: [{ type: 'url_dynamic', sub_type: 'url', text: 'Book', value: 'https://www.raynatours.com/{{1}}' }],
};

describe('single send helpers', () => {
  it('normalizeTemplateDetails reads top-level buttons', () => {
    expect(normalizeTemplateDetails(TSTD).buttons).toEqual([{ index: 0, type: 'url_dynamic', subType: 'url', text: 'Book', value: 'https://www.raynatours.com/{{1}}', dynamic: true }]);
  });

  it('isSingleSend: only with the flag and mode=single', () => {
    delete process.env.WA_JOURNEY_SINGLE_SEND;
    expect(isSingleSend('single')).toBe(false);
    process.env.WA_JOURNEY_SINGLE_SEND = 'true';
    expect(isSingleSend('single')).toBe(true);
    expect(isSingleSend('broadcast')).toBe(false);
    expect(isSingleSend(null)).toBe(false);
  });

  it('singleSendNumber: 191 built in, more via WA_SINGLE_SEND_NUMBERS', () => {
    delete process.env.WA_SINGLE_SEND_NUMBERS;
    expect(singleSendNumber(191)).toBe('97142087412');
    expect(singleSendNumber('40')).toBeNull();
    process.env.WA_SINGLE_SEND_NUMBERS = '40: +971 4 000 0000 , bad';
    expect(singleSendNumber('40')).toBe('97140000000');
  });

  it('planWaSingle: standard template → code, var order, dynamic button', async () => {
    vi.stubGlobal('fetch', vi.fn(() => json({ status: 'success', data: TSTD })));
    expect(await planWaSingle({ templateId: 1500, channelId: '191' }))
      .toEqual({ kind: 'single', number: '97142087412', templateCode: 'offer_code', varNames: ['name', 'item_price'], dynamicButton: true });
  });

  it('planWaSingle: 1503 carousel (static buttons) is allowed; unsupported channel / dynamic carousel blocked; lookup failure → retry', async () => {
    const fetchSpy = vi.fn()
      .mockImplementationOnce(() => json({ status: 'success', data: T1503 }))
      .mockImplementationOnce(() => json({ status: 'success', data: TDYN }))
      .mockImplementationOnce(() => Promise.reject(new Error('down')));
    vi.stubGlobal('fetch', fetchSpy);
    expect(await planWaSingle({ templateId: 1503, channelId: 191 })).toMatchObject({ kind: 'single', templateCode: 'f1_and_suhani_event_broadcast_v2', varNames: [], dynamicButton: false });
    expect(await planWaSingle({ templateId: 1600, channelId: 191 })).toEqual({ kind: 'blocked', reason: 'single_carousel_dynamic_button' });
    expect(await planWaSingle({ templateId: 1700, channelId: 191 })).toMatchObject({ kind: 'retry', error: 'down' });
    expect(await planWaSingle({ templateId: 1503, channelId: 40 })).toEqual({ kind: 'blocked', reason: 'single_send_unsupported_channel', channelId: '40' });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('singleSendParams: vars in template order, button path relative, missing values reported', () => {
    const plan = { kind: 'single' as const, number: 'n', templateCode: 'c', varNames: ['name', 'item_price'], dynamicButton: true };
    expect(singleSendParams(plan, { name: ' Rocky ', item_price: 'AED 99', '0_url': 'https://www.raynatours.com/dubai/x' }))
      .toEqual({ templateVars: ['Rocky', 'AED 99'], buttonVars: ['dubai/x'] });
    expect(singleSendParams(plan, { name: 'Rocky', '0_url': '' })).toEqual({ missing: ['item_price', '0_url'] });
  });
});

describe('ChatHeadV1Service.sendSingle', () => {
  const args = { number: '97142087412', phone: '+971 56 696 2801', templateCode: 'offer_code', templateVars: ['Rocky', 'AED 99'], buttonVars: ['dubai/x'] };

  it('GETs /apis/send/<number>/ with bracketed arrays and returns the wamid (BOM reply)', async () => {
    const fetchSpy = vi.fn((_url: string, _init?: unknown) => json('\uFEFF' + JSON.stringify({ status: 'success', data: { message_id: 'wamid.ABC' } })));
    vi.stubGlobal('fetch', fetchSpy);
    expect(await ChatHeadV1Service.sendSingle(args)).toEqual({ ok: true, wamid: 'wamid.ABC' });
    const url = new URL(String(fetchSpy.mock.calls[0][0]));
    expect(url.origin + url.pathname).toBe('https://www.chathead.io/apis/send/97142087412/');
    expect(url.searchParams.get('destination')).toBe('971566962801');
    expect(url.searchParams.get('type')).toBe('template');
    expect(url.searchParams.get('template_name')).toBe('offer_code');
    expect(url.searchParams.getAll('template_vars[]')).toEqual(['Rocky', 'AED 99']);
    expect(url.searchParams.getAll('template_button_vars[]')).toEqual(['dubai/x']);
    expect((fetchSpy.mock.calls[0][1] as { method?: string } | undefined)?.method ?? 'GET').toBe('GET');
  });

  it('empty 200, error status, network failure and a bad phone are failures', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockImplementationOnce(() => json(''))
      .mockImplementationOnce(() => json({ status: 'error', msg: 'Can not send Message at this time!' }))
      .mockImplementationOnce(() => Promise.reject(new Error('timeout'))));
    expect(await ChatHeadV1Service.sendSingle(args)).toEqual({ ok: false, error: 'empty_response' });
    expect(await ChatHeadV1Service.sendSingle(args)).toEqual({ ok: false, error: 'Can not send Message at this time!' });
    expect(await ChatHeadV1Service.sendSingle(args)).toEqual({ ok: false, error: 'fetch_failed:timeout' });
    expect(await ChatHeadV1Service.sendSingle({ ...args, phone: '123' })).toEqual({ ok: false, error: 'invalid_phone:3_digits' });
  });
});
