'use client';

import Link from 'next/link';
import { Modal, StickerButton } from '@/components/design';

/**
 * `confirm`: the seat is connected on another device; moving it here
 * disconnects that one. `moved`: this device's seat went to another device;
 * it cannot be closed with Escape or a backdrop click.
 */
export default function SeatMoveDialog({
  kind, busy = false, onConfirm, onCancel, onAcknowledge,
}: {
  kind: 'confirm' | 'moved' | null;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  onAcknowledge: () => void;
}) {
  if (kind === 'confirm') {
    return (
      <Modal
        open
        onClose={busy ? undefined : onCancel}
        ariaLabel="座位在另一台裝置連線中"
        width="min(440px, 100%)"
        dataTestid="seat-move-confirm"
      >
        <div style={{ textAlign: 'center' }}>
          <strong style={{ display: 'block', fontSize: 18, color: 'var(--ink)' }}>
            這個座位正在另一台裝置上使用
          </strong>
          <div className="en-cap" style={{ marginTop: 4 }}>This seat is in use on another device</div>
          <p style={{ fontSize: 13, color: 'var(--ink-soft)', lineHeight: 1.55, margin: '10px 0 18px' }}>
            移到這台裝置後，另一台裝置會失去這個座位。
            <br />
            <span className="en-cap">Moving it here takes the seat away from that device.</span>
          </p>
          <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
            <StickerButton variant="ghost" onClick={onCancel} disabled={busy} data-testid="seat-move-cancel">
              取消 · Cancel
            </StickerButton>
            <StickerButton onClick={onConfirm} disabled={busy} data-testid="seat-move-confirm-button">
              {busy ? '移動中… · Moving' : '移到這台裝置 · Move here'}
            </StickerButton>
          </div>
        </div>
      </Modal>
    );
  }
  if (kind === 'moved') {
    return (
      <Modal
        open
        ariaLabel="這個座位已移到另一台裝置"
        role="alertdialog"
        width="min(420px, 100%)"
        dataTestid="seat-moved-notice"
      >
        <div style={{ textAlign: 'center' }}>
          <strong style={{ display: 'block', fontSize: 18, color: 'var(--ink)' }}>
            這個座位已移到另一台裝置
          </strong>
          <div className="en-cap" style={{ marginTop: 4 }}>This seat moved to another device</div>
          <p style={{ fontSize: 13, color: 'var(--ink-soft)', lineHeight: 1.55, margin: '10px 0 18px' }}>
            這台裝置現在只能觀戰。想拿回座位時，按「回到座位」。
            <br />
            <span className="en-cap">This device can only watch now. Use Return to seat to take it back.</span>
          </p>
          <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
            <Link href="/lobby" className="btn-sticker" style={{ background: 'white', color: 'var(--ink)' }}>
              回大廳 · Back to lobby
            </Link>
            <StickerButton onClick={onAcknowledge} data-testid="seat-moved-ack">知道了 · Got it</StickerButton>
          </div>
        </div>
      </Modal>
    );
  }
  return null;
}
