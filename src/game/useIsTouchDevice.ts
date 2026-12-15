import { useEffect, useState } from 'react';

export function detectTouchDevice(): boolean {
  if (typeof window === 'undefined') return false;
  const hasCoarse =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches;
  const hasTouchPoints =
    typeof navigator !== 'undefined' && (navigator.maxTouchPoints ?? 0) > 0;
  return hasCoarse || hasTouchPoints;
}

export function useIsTouchDevice(): boolean {
  const [isTouch, setIsTouch] = useState<boolean>(() => detectTouchDevice());

  useEffect(() => {
    setIsTouch(detectTouchDevice());
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mql = window.matchMedia('(pointer: coarse)');
    const sync = () => {
      setIsTouch(detectTouchDevice());
    };
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', sync);
      return () => mql.removeEventListener('change', sync);
    }
    mql.addListener?.(sync);
    return () => mql.removeListener?.(sync);
  }, []);

  return isTouch;
}
