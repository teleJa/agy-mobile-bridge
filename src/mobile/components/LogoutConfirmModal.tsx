import { useEffect, useState } from 'react';
import type { DeviceRecord } from '../../shared/types.js';
import { IconClose } from './Icons.js';

export interface LogoutConfirmModalProps {
  open: boolean;
  device: DeviceRecord;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}

export function LogoutConfirmModal({
  open,
  device,
  onConfirm,
  onClose,
}: LogoutConfirmModalProps) {
  const [loggingOut, setLoggingOut] = useState(false);

  useEffect(() => {
    if (!open) {
      setLoggingOut(false);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !loggingOut) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, loggingOut, onClose]);

  if (!open) return null;

  const handleConfirm = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await onConfirm();
    } finally {
      setLoggingOut(false);
      onClose();
    }
  };

  return (
    <div
      className="overlay-layer open"
      role="dialog"
      aria-modal="true"
      aria-labelledby="logout-dialog-title"
      data-overlay="logout"
    >
      <div
        className="overlay-backdrop"
        onClick={() => {
          if (!loggingOut) onClose();
        }}
      />
      <div className="bottom-sheet">
        <div className="sheet-handle" aria-hidden="true" />
        <div className="sheet-head">
          <div className="sheet-title-col">
            <h2 id="logout-dialog-title" className="sheet-title">
              退出并解绑设备
            </h2>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            disabled={loggingOut}
            aria-label="关闭"
          >
            <IconClose size={18} />
          </button>
        </div>

        <div className="sheet-body">
          <p className="sheet-body-text">
            退出后将立即注销本设备（<strong>{device.name}</strong>）的会话凭证。下次访问需要在桌面端重新扫描二维码。
          </p>
          <div className="sheet-actions">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={onClose}
              disabled={loggingOut}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn-danger btn-grow"
              onClick={() => void handleConfirm()}
              disabled={loggingOut}
            >
              {loggingOut ? '正在退出…' : '确认退出并解绑'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
