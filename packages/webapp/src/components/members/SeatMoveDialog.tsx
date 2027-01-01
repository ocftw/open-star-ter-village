'use client';

import React from 'react';
import Link from 'next/link';
import { Modal, StickerButton } from '@/components/design';

function DialogBody({ icon, title, en, children, actions }: {
  icon: string;
  title: string;
  en: string;
  children: React.ReactNode;
  actions: React.ReactNode;
}) {
  return (
    <div style={{ textAlign: 'center' }}>
      <div aria-hidden style={{ fontSize: 36, lineHeight: 1.2 }}>{icon}</div>
      <strong style={{ display: 'block', fontSize: 18, color: 'var(--ink)', marginTop: 4 }}>{title}</strong>
      <div className="en-cap" style={{ marginTop: 4 }}>{en}</div>
      <p style={{ fontSize: 13, color: 'var(--ink-soft)', lineHeight: 1.6, margin: '10px 0 18px' }}>{children}</p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>{actions}</div>
    </div>
  );
}

/**
 * `confirm`: the seat is connected on another device; moving it here
 * disconnects that one. `moved`: this device's seat went to another device;
 * it cannot be closed with Escape or a backdrop click.
 */
export default function SeatMoveDialog({
  kind, seat, busy = false, onConfirm, onCancel, onAcknowledge,
}: {
  kind: 'confirm' | 'moved' | null;
  /** The seat `confirm` asks about. */
  seat?: { playerID: string; playerName: string };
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
        ariaLabel="這個座位正在另一台裝置上使用"
        width="min(420px, 100%)"
        dataTestid="seat-move-confirm"
      >
        <DialogBody
          icon="📱"
          title="這個座位正在另一台裝置上使用"
          en="Your seat is open on another device"
          actions={(
            <>
              <StickerButton onClick={onConfirm} disabled={busy} data-testid="seat-move-confirm-button">
                {busy ? '移動中… · Moving' : '移到這台裝置 · Move it here'}
              </StickerButton>
              <StickerButton variant="ghost" size="sm" onClick={onCancel} disabled={busy} data-testid="seat-move-cancel">
                取消，只觀戰 · Cancel and watch
              </StickerButton>
            </>
          )}
        >
          {seat && <>座位 Seat {seat.playerID} · {seat.playerName}<br /></>}
          移到這台裝置後，另一台會停止操作。
          <br />
          The other device will stop controlling this seat.
        </DialogBody>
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
        <DialogBody
          icon="🪑"
          title="這個座位已移到另一台裝置"
          en="This seat moved to another device"
          actions={(
            <>
              <Link href="/lobby" className="btn-sticker">回大廳 · Back to lobby</Link>
              <StickerButton variant="ghost" size="sm" onClick={onAcknowledge} data-testid="seat-moved-ack">
                知道了 · Got it
              </StickerButton>
            </>
          )}
        >
          你的座位和分數都還在，請在新的裝置上繼續。
          <br />
          Your seat is safe. Continue on the other device.
        </DialogBody>
      </Modal>
    );
  }
  return null;
}
