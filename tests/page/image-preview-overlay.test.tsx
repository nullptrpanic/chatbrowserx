import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ImagePreviewOverlay } from '../../src/page/image-preview/ImagePreviewOverlay';

describe('ImagePreviewOverlay', () => {
  it('uses explicit app language labels and toggles 1:1 zoom from toolbar or image click', async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();

    render(
      <ImagePreviewOverlay
        src="data:image/png;base64,cG5n"
        alt="long-shot.png"
        language="ja"
        view={window}
        onClose={onClose}
      />,
    );

    expect(screen.getByRole('dialog', { name: '画像プレビュー' })).toBeVisible();
    const zoomButton = screen.getByRole('button', { name: '原寸表示' });
    const img = screen.getByRole('img', { name: 'long-shot.png' });
    expect(zoomButton).toHaveAttribute('aria-pressed', 'false');
    expect(img).not.toHaveClass('is-zoomed');

    await user.click(zoomButton);
    expect(screen.getByRole('button', { name: '画面に合わせる' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(img).toHaveClass('is-zoomed');

    // Clicking the image toggles back to fit-to-view without closing the preview.
    await user.click(img);
    expect(img).not.toHaveClass('is-zoomed');
    expect(onClose).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: '閉じる' }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
