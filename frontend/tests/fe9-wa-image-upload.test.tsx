// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react';
import * as api from '@/lib/api';
import { WaHeaderImage, WaImageUpload, waImageFileProblem, _resetWaUploadStatus } from '@/app/(dashboard)/journeys/WaImageUpload';
import WaCarouselCards, { type WaTemplateDetails } from '@/app/(dashboard)/journeys/WaCarouselCards';

vi.mock('@/lib/api');

const status = (enabled: boolean) => vi.mocked(api.getWhatsAppMediaStatus).mockResolvedValue({ success: true, data: { enabled, maxBytes: 5242880, types: ['image/jpeg', 'image/png'] } });
const jpeg = (name = 'a.jpg', size = 1000) => new File([new Uint8Array(size)], name, { type: 'image/jpeg' });

beforeEach(() => { _resetWaUploadStatus(); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('waImageFileProblem', () => {
  it('accepts JPEG/PNG up to 5 MB, names the problem otherwise', () => {
    expect(waImageFileProblem({ type: 'image/jpeg', size: 1000 })).toBeNull();
    expect(waImageFileProblem({ type: 'image/png', size: 5 * 1024 * 1024 })).toBeNull();
    expect(waImageFileProblem({ type: 'image/avif', size: 10, name: 'x.avif' })).toMatch(/x\.avif is not JPEG or PNG/);
    expect(waImageFileProblem({ type: 'image/jpeg', size: 6 * 1024 * 1024 })).toMatch(/6\.0 MB/);
  });
});

describe('WaImageUpload', () => {
  it('is hidden when upload is off', async () => {
    status(false);
    render(<WaImageUpload onUploaded={() => {}} />);
    await waitFor(() => expect(api.getWhatsAppMediaStatus).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Upload image' })).toBeNull();
  });

  it('uploads a picked JPEG and returns the link', async () => {
    status(true);
    vi.mocked(api.uploadWhatsAppImage).mockResolvedValue('https://cdn/wa-media/x.jpg');
    const onUploaded = vi.fn();
    render(<WaImageUpload onUploaded={onUploaded} />);
    await screen.findByRole('button', { name: 'Upload image' });
    fireEvent.change(screen.getByTestId('wa-image-file'), { target: { files: [jpeg()] } });
    await waitFor(() => expect(onUploaded).toHaveBeenCalledWith('https://cdn/wa-media/x.jpg'));
  });

  it('refuses a wrong format before uploading, and shows a server error', async () => {
    status(true);
    vi.mocked(api.uploadWhatsAppImage).mockRejectedValue(new Error('Uploaded, but the public link returns HTTP 403.'));
    const onUploaded = vi.fn();
    render(<WaImageUpload onUploaded={onUploaded} />);
    await screen.findByRole('button', { name: 'Upload image' });
    fireEvent.change(screen.getByTestId('wa-image-file'), { target: { files: [new File(['x'], 'p.avif', { type: 'image/avif' })] } });
    expect((await screen.findByRole('alert')).textContent).toMatch(/not JPEG or PNG/);
    expect(api.uploadWhatsAppImage).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId('wa-image-file'), { target: { files: [jpeg()] } });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/HTTP 403/));
    expect(onUploaded).not.toHaveBeenCalled();
  });
});

describe('WaHeaderImage', () => {
  it('pasting a link, uploading, and clearing all update the value', async () => {
    status(true);
    vi.mocked(api.uploadWhatsAppImage).mockResolvedValue('https://cdn/wa-media/up.png');
    const onChange = vi.fn();
    const { rerender } = render(<WaHeaderImage value={null} onChange={onChange} />);
    expect(screen.getByText('Template image')).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Header image/), { target: { value: 'https://x/y.jpg' } });
    expect(onChange).toHaveBeenLastCalledWith('https://x/y.jpg');
    await screen.findByRole('button', { name: 'Upload image' });
    fireEvent.change(screen.getByTestId('wa-image-file'), { target: { files: [jpeg('up.png')] } });
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith('https://cdn/wa-media/up.png'));
    rerender(<WaHeaderImage value="https://cdn/wa-media/up.png" onChange={onChange} />);
    expect(screen.getByAltText('Header image preview').getAttribute('src')).toBe('https://cdn/wa-media/up.png');
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it('flags a value that is not a link', () => {
    status(false);
    render(<WaHeaderImage value="cdn/y.jpg" onChange={() => {}} />);
    expect(screen.getByText('Enter a full https:// link.')).toBeTruthy();
  });
});

describe('carousel card upload', () => {
  it('an uploaded image becomes that card\'s override', async () => {
    status(true);
    const T: WaTemplateDetails = {
      id: 1503, name: 't', formate: 'carousel', vars: [],
      cards: [0, 1].map(i => ({ index: i, headerFormat: 'image', media: `https://cdn/${i}.jpg`, mediaIsUrl: true, body: `C${i}`, buttons: [] })),
    };
    vi.mocked(api.getWhatsAppTemplateDetails).mockResolvedValue({ success: true, data: T });
    vi.mocked(api.uploadWhatsAppImage).mockResolvedValue('https://cdn/wa-media/new.jpg');
    const onChange = vi.fn();
    render(<WaCarouselCards templateId={1503} value={null} onChange={onChange} />);
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Upload image' })).toHaveLength(2));
    fireEvent.change(screen.getAllByTestId('wa-image-file')[1], { target: { files: [jpeg()] } });
    await waitFor(() => expect(onChange).toHaveBeenCalledWith([null, { media: 'https://cdn/wa-media/new.jpg' }]));
  });
});
