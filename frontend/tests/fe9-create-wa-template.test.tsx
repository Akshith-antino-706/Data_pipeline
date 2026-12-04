// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent, within } from '@testing-library/react';
import * as api from '@/lib/api';
import CreateWhatsAppTemplate from '@/app/(dashboard)/content/CreateWhatsAppTemplate';

vi.mock('@/lib/api');

beforeEach(() => {
  vi.mocked(api.getWhatsAppChannels).mockResolvedValue({ data: [{ id: 191, name: 'Rayna B2C' }] });
  vi.mocked(api.getWhatsAppMediaStatus).mockResolvedValue({ success: true, data: { enabled: false, maxBytes: 0, types: [] } });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const submitBtn = () => screen.getByRole('button', { name: /Submit for Meta review/ });
async function fillBasics() {
  await screen.findByRole('option', { name: 'Rayna B2C (#191)' });
  fireEvent.change(screen.getByLabelText(/^Channel/), { target: { value: '191' } });
  fireEvent.change(screen.getByLabelText(/^Template name/), { target: { value: 'Summer Deal' } });
}

describe('CreateWhatsAppTemplate (redesign)', () => {
  it('lists what is missing and keeps submit disabled until filled', async () => {
    render(<CreateWhatsAppTemplate />);
    expect(submitBtn()).toHaveProperty('disabled', true);
    expect(screen.getByText('Still needed:')).toBeTruthy();
    for (const m of ['Channel', 'Template name', 'Message body']) expect(screen.getAllByText(m).some(el => el.className.includes('missChip'))).toBe(true);
    await fillBasics();
    fireEvent.change(screen.getByLabelText(/Message body/), { target: { value: 'Hi {{customer_name}}!' } });
    await waitFor(() => expect(screen.getByText('Ready to submit')).toBeTruthy());
    expect(submitBtn()).toHaveProperty('disabled', false);
  });

  it('name is normalised to lowercase/underscores', async () => {
    render(<CreateWhatsAppTemplate />);
    await fillBasics();
    expect((screen.getByLabelText(/^Template name/) as HTMLInputElement).value).toBe('summer_deal');
  });

  it('preview shows body with example values, footer and buttons', async () => {
    render(<CreateWhatsAppTemplate />);
    fireEvent.change(screen.getByLabelText(/Message body/), { target: { value: 'Hi {{customer_name}}, enjoy' } });
    fireEvent.change(screen.getByLabelText('Example for customer_name'), { target: { value: 'Malik' } });
    fireEvent.change(screen.getByLabelText(/Footer/), { target: { value: 'See terms' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add button' }));
    fireEvent.change(screen.getByLabelText('Button 1 label'), { target: { value: 'View deals' } });
    const preview = within(screen.getByRole('complementary', { name: 'WhatsApp preview' }));
    expect(preview.getByText('Malik')).toBeTruthy();
    expect(preview.getByText('See terms')).toBeTruthy();
    expect(preview.getByText('View deals')).toBeTruthy();
  });

  it('carousel: requires card images, then submits the same payload shape', async () => {
    vi.mocked(api.createWhatsAppTemplate).mockResolvedValue({ success: true, data: { template_id: 1600, meta_id: 'm1', meta_status: 'PENDING' } });
    render(<CreateWhatsAppTemplate />);
    await fillBasics();
    fireEvent.click(screen.getByRole('radio', { name: 'Carousel' }));
    fireEvent.change(screen.getByLabelText(/Message above the cards/), { target: { value: 'Top picks' } });
    expect(screen.getByText('Card 1 image')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Card 1 image link'), { target: { value: 'https://cdn/1.jpg' } });
    fireEvent.change(screen.getByLabelText('Card 2 image link'), { target: { value: 'https://cdn/2.jpg' } });
    fireEvent.change(screen.getByLabelText('Card 2 text'), { target: { value: 'Safari' } });
    await waitFor(() => expect(submitBtn()).toHaveProperty('disabled', false));
    fireEvent.click(submitBtn());
    await screen.findByText('Template submitted to Meta');
    expect(api.createWhatsAppTemplate).toHaveBeenCalledWith({
      channel: '191', name: 'summer_deal', category: 'marketing', formate: 'carousel', body: 'Top picks',
      cards: [{ header_format: 'image', media_file: 'https://cdn/1.jpg' }, { header_format: 'image', media_file: 'https://cdn/2.jpg', body: 'Safari' }],
    });
    expect(screen.getByText('1600')).toBeTruthy();
  });

  it('authentication: no body needed, OTP preview, OTP payload', async () => {
    vi.mocked(api.createWhatsAppTemplate).mockResolvedValue({ success: false, error: 'name taken' });
    render(<CreateWhatsAppTemplate />);
    await fillBasics();
    fireEvent.click(screen.getByRole('radio', { name: /Authentication/ }));
    expect(within(screen.getByRole('complementary', { name: 'WhatsApp preview' })).getByText('Copy code')).toBeTruthy();
    fireEvent.click(submitBtn());
    await screen.findByText('name taken');
    expect(api.createWhatsAppTemplate).toHaveBeenCalledWith({
      channel: '191', name: 'summer_deal', category: 'authentication',
      add_security_recommendation: true, code_expiration_minutes: 10, buttons: [{ type: 'OTP', otp_type: 'COPY_CODE' }],
    });
  });
});
