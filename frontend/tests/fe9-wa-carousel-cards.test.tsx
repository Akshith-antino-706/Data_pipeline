// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react';
import * as api from '@/lib/api';
import WaCarouselCards, { carouselProblems, sampleRow, type WaTemplateDetails } from '@/app/(dashboard)/journeys/WaCarouselCards';
import WhatsAppTemplatePicker from '@/app/(dashboard)/journeys/WhatsAppTemplatePicker';
import { WaSendModePicker } from '@/app/(dashboard)/journeys/NodeEditor';

vi.mock('@/lib/api');

// /templates/1503/details — 2 cards with public images and static buttons.
const T1503: WaTemplateDetails = {
  id: 1503, name: 'f1_and_suhani_event_broadcast_v2', formate: 'carousel', vars: [],
  cards: [
    { index: 0, headerFormat: 'image', media: 'https://cdn/f1.jpg', mediaIsUrl: true, body: 'Formula 1',
      buttons: [{ index: 0, type: 'call_to_action', subType: 'url', text: 'Book Now', value: 'https://www.raynatours.com/f1', dynamic: false }] },
    { index: 1, headerFormat: 'image', media: 'https://cdn/suhani.jpg', mediaIsUrl: true, body: 'Suhani Shah',
      buttons: [{ index: 0, type: 'call_to_action', subType: 'url', text: 'Book Now', value: 'https://www.raynatours.com/suhani', dynamic: false }] },
  ],
};
// A 1499-style template: card 0 has a Meta handle; both cards have a dynamic button.
const TDYN: WaTemplateDetails = {
  ...T1503, id: 1600, vars: ['destination'],
  cards: T1503.cards.map((c, i) => ({
    ...c, media: i === 0 ? '4:cGhw:handle' : c.media, mediaIsUrl: i !== 0,
    buttons: [{ index: 0, type: 'url_dynamic', subType: 'url', text: 'View', value: 'https://www.raynatours.com/{{1}}', dynamic: true }],
  })),
};

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('carousel helpers', () => {
  it('sampleRow for 1503 matches the sender: id, d, name, c0_media, c1_media', () => {
    expect(sampleRow(T1503, null)).toEqual({ id: '1', d: '9715XXXXXXXX', name: '<contact name>', c0_media: 'https://cdn/f1.jpg', c1_media: 'https://cdn/suhani.jpg' });
  });
  it('sampleRow with overrides: own image, dynamic link as a path, vars listed', () => {
    const row = sampleRow(TDYN, [{ media: 'https://own/a.jpg', urls: { 0: 'https://www.raynatours.com/a' } }, { urls: { 0: 'b' } }]);
    expect(row).toEqual({ id: '1', d: '9715XXXXXXXX', name: '<contact name>', c0_media: 'https://own/a.jpg', c0_0_url: 'a',
      c1_media: 'https://cdn/suhani.jpg', c1_0_url: 'b', destination: '<destination>' });
  });
  it('carouselProblems: none for 1503; handle image and missing links are listed', () => {
    expect(carouselProblems(T1503, null)).toEqual([]);
    expect(carouselProblems(TDYN, null)).toEqual(['Card 1 needs an image URL', 'Card 1 button "View" needs a link', 'Card 2 button "View" needs a link']);
  });
});

describe('<WaCarouselCards>', () => {
  it('1503: shows both cards from the API, no problems, reports carousel', async () => {
    vi.mocked(api.getWhatsAppTemplateDetails).mockResolvedValue({ success: true, data: T1503 });
    const onFormat = vi.fn();
    render(<WaCarouselCards templateId="1503" value={null} onChange={vi.fn()} onFormat={onFormat} />);
    expect(await screen.findByText('Carousel cards (2)')).toBeTruthy();
    expect(api.getWhatsAppTemplateDetails).toHaveBeenCalledWith('1503');
    expect(onFormat).toHaveBeenCalledWith('carousel');
    expect(screen.getByAltText('Card 1 image').getAttribute('src')).toBe('https://cdn/f1.jpg');
    expect(screen.getByAltText('Card 2 image').getAttribute('src')).toBe('https://cdn/suhani.jpg');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('wa-carousel-sample').textContent).toContain('"c1_media":"https://cdn/suhani.jpg"');
  });

  it('standard template: renders nothing and reports standard', async () => {
    vi.mocked(api.getWhatsAppTemplateDetails).mockResolvedValue({ success: true, data: { ...T1503, formate: 'media_image', cards: [] } });
    const onFormat = vi.fn();
    const { container } = render(<WaCarouselCards templateId="1500" value={null} onChange={vi.fn()} onFormat={onFormat} />);
    await waitFor(() => expect(onFormat).toHaveBeenCalledWith('standard'));
    expect(container.textContent).toBe('');
  });

  it('handle image + dynamic buttons: shows what is missing; typing an image saves an override', async () => {
    vi.mocked(api.getWhatsAppTemplateDetails).mockResolvedValue({ success: true, data: TDYN });
    const onChange = vi.fn();
    render(<WaCarouselCards templateId="1600" value={null} onChange={onChange} />);
    expect((await screen.findByRole('alert')).textContent).toContain('Card 1 needs an image URL');
    fireEvent.change(screen.getByLabelText(/Image URL \(required/), { target: { value: 'https://own/a.jpg' } });
    expect(onChange).toHaveBeenLastCalledWith([{ media: 'https://own/a.jpg' }, null]);
    fireEvent.change(screen.getAllByLabelText(/link path/)[1], { target: { value: 'dubai/x' } });
    expect(onChange).toHaveBeenLastCalledWith([null, { urls: { 0: 'dubai/x' } }]);
  });

  it('clearing the only override sends null', async () => {
    vi.mocked(api.getWhatsAppTemplateDetails).mockResolvedValue({ success: true, data: T1503 });
    const onChange = vi.fn();
    render(<WaCarouselCards templateId="1503" value={[{ media: 'https://own/x.jpg' }, null]} onChange={onChange} />);
    const input = (await screen.findAllByLabelText(/Image URL \(optional/))[0];
    fireEvent.change(input, { target: { value: '' } });
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it('ChatHead failure: a note, no crash', async () => {
    vi.mocked(api.getWhatsAppTemplateDetails).mockResolvedValue({ success: false, error: 'templates/get 9: down' });
    render(<WaCarouselCards templateId="9" value={null} onChange={vi.fn()} />);
    expect(await screen.findByText(/Couldn.t read this template.s cards from ChatHead \(templates\/get 9: down\)/)).toBeTruthy();
  });

  it('no template → nothing, no request', () => {
    const { container } = render(<WaCarouselCards templateId={null} value={null} onChange={vi.fn()} />);
    expect(container.textContent).toBe('');
    expect(api.getWhatsAppTemplateDetails).not.toHaveBeenCalled();
  });
});

describe('<WhatsAppTemplatePicker> format', () => {
  it('labels carousels and passes the format on pick', async () => {
    vi.mocked(api.getWhatsAppChannels).mockResolvedValue({ data: [{ id: '191', name: 'Rayna' }] });
    vi.mocked(api.getWhatsAppTemplates).mockResolvedValue({ data: [{ id: 1503, name: 'f1', formate: 'carousel' }, { id: 1500, name: 'offer', formate: 'media_image' }] });
    const onChange = vi.fn();
    render(<WhatsAppTemplatePicker value={{ waChannelId: '191', waTemplateId: null }} onChange={onChange} />);
    expect(await screen.findByRole('option', { name: 'f1 (carousel)' })).toBeTruthy();
    const [, tplSelect] = screen.getAllByRole('combobox');
    fireEvent.change(tplSelect, { target: { value: '1503' } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ waTemplateId: '1503', waTemplateFormat: 'carousel' }));
    fireEvent.change(tplSelect, { target: { value: '1500' } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ waTemplateId: '1500', waTemplateFormat: 'standard' }));
  });
});

describe('<WaSendModePicker>', () => {
  it('channel 191: Broadcast by default (also for old nodes), Single selectable', () => {
    const onChange = vi.fn();
    render(<WaSendModePicker value={null} channelId="191" onChange={onChange} />);
    expect(screen.getByRole('radio', { name: 'Broadcast' }).getAttribute('aria-checked')).toBe('true');
    const single = screen.getByRole('radio', { name: 'Single send' }) as HTMLButtonElement;
    expect(single.disabled).toBe(false);
    fireEvent.click(single);
    expect(onChange).toHaveBeenCalledWith('single');
  });

  it('single shows its own hint', () => {
    render(<WaSendModePicker value="single" channelId={191} onChange={vi.fn()} />);
    expect(screen.getByRole('radio', { name: 'Single send' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/One ChatHead single-send per contact/)).toBeTruthy();
  });

  it('other channels: Single is disabled and a saved single reads as Broadcast', () => {
    render(<WaSendModePicker value="single" channelId="40" onChange={vi.fn()} />);
    expect((screen.getByRole('radio', { name: 'Single send' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('radio', { name: 'Broadcast' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/only available on channel 191/)).toBeTruthy();
  });
});
