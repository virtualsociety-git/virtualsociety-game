import { useCallback, useEffect, useState } from 'react';

type FullscreenDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitFullscreenEnabled?: boolean;
  webkitExitFullscreen?: () => Promise<void> | void;
};

type FullscreenElement = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void> | void;
};

export function checkFullscreenSupported(): boolean {
  if (typeof document === 'undefined') return false;
  const doc = document as FullscreenDocument;
  const el = document.documentElement as FullscreenElement | null;
  if (!el) return false;

  const hasStandard =
    typeof el.requestFullscreen === 'function' &&
    doc.fullscreenEnabled !== false;
  const hasWebkit =
    typeof el.webkitRequestFullscreen === 'function' &&
    doc.webkitFullscreenEnabled !== false;

  return hasStandard || hasWebkit;
}

function readIsFullscreen(): boolean {
  if (typeof document === 'undefined') return false;
  const doc = document as FullscreenDocument;
  return Boolean(doc.fullscreenElement || doc.webkitFullscreenElement);
}

export function useFullscreen() {
  const [supported, setSupported] = useState<boolean>(() =>
    checkFullscreenSupported(),
  );
  const [isFullscreen, setIsFullscreen] = useState<boolean>(() =>
    readIsFullscreen(),
  );

  useEffect(() => {
    setSupported(checkFullscreenSupported());
    setIsFullscreen(readIsFullscreen());

    const sync = () => {
      setIsFullscreen(readIsFullscreen());
    };

    document.addEventListener('fullscreenchange', sync);
    document.addEventListener('webkitfullscreenchange', sync);
    return () => {
      document.removeEventListener('fullscreenchange', sync);
      document.removeEventListener('webkitfullscreenchange', sync);
    };
  }, []);

  const toggleFullscreen = useCallback(async () => {
    if (!checkFullscreenSupported()) return;
    const doc = document as FullscreenDocument;
    const el = document.documentElement as FullscreenElement;

    try {
      if (readIsFullscreen()) {
        if (typeof doc.exitFullscreen === 'function') {
          await doc.exitFullscreen();
        } else if (typeof doc.webkitExitFullscreen === 'function') {
          await doc.webkitExitFullscreen();
        }
      } else {
        if (typeof el.requestFullscreen === 'function') {
          await el.requestFullscreen();
        } else if (typeof el.webkitRequestFullscreen === 'function') {
          await el.webkitRequestFullscreen();
        }
      }
    } catch {
      // Ignore browser gesture/policy rejections
    }
  }, []);

  return {
    supported,
    isFullscreen,
    toggleFullscreen,
  };
}
