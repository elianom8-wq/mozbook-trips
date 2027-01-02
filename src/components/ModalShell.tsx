import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

interface ModalShellProps {
  onClose: () => void;
  /** Blocks closing while something is in progress, e.g. connecting to the payment gateway */
  locked?: boolean;
  label: string;
  header: React.ReactNode;
  footer?: React.ReactNode;
  children: React.ReactNode;
}

/**
 * Modal whose header and footer stay on screen while the middle scrolls.
 * Rendered on <body> above the floating bottom bar (z-index 99999), which would
 * otherwise cover its buttons. Closes on empty space or Escape.
 */
export default function ModalShell({ onClose, locked = false, label, header, footer, children }: ModalShellProps) {
  const pressStartedOnBackdrop = useRef(false);

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !locked) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [locked, onClose]);

  return createPortal(
    <div
      className="fixed inset-0 z-[100000] flex items-center justify-center bg-black/60 backdrop-blur-xs p-3 sm:p-4 animate-fade-in"
      onPointerDown={(e) => {
        pressStartedOnBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        // Ignores drags that start inside the modal, such as selecting text
        if (e.target === e.currentTarget && pressStartedOnBackdrop.current && !locked) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={label}
        className="bg-white rounded-3xl shadow-2xl max-w-lg w-full max-h-[calc(100dvh-1.5rem)] sm:max-h-[calc(100dvh-2rem)] overflow-hidden border border-gray-100 flex flex-col"
      >
        <div className="shrink-0">{header}</div>
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">{children}</div>
        {footer && <div className="shrink-0 border-t border-gray-200 bg-white">{footer}</div>}
      </div>
    </div>,
    document.body
  );
}
