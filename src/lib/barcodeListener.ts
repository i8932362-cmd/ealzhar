import { useEffect, useRef } from 'react';

// Global listener for USB / RFID / Bluetooth keyboard-wedge scanners.
// Automatically triggers without requiring any mouse click or Enter key.
export function useHardwareBarcodeScanner(
  onScan: (scannedCode: string) => void,
  enabled: boolean = true,
  options?: {
    matchDirectly?: (candidate: string) => boolean;
    shouldDeferImmediateMatch?: (candidate: string) => boolean;
    autoSubmitDelayMs?: number;
  }
) {
  const bufferRef = useRef<string>('');
  const lastKeyTimeRef = useRef<number>(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onScanRef = useRef(onScan);
  const optionsRef = useRef(options);
  onScanRef.current = onScan;
  optionsRef.current = options;

  useEffect(() => {
    if (!enabled) return;

    const flushBuffer = () => {
      const code = bufferRef.current.trim();
      if (code.length >= 3) {
        onScanRef.current(code);
      }
      bufferRef.current = '';
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      // Skip when focus is already inside an input/textarea/select/contentEditable
      // (#scanner-trap-input has its own dedicated onChange + Enter auto-submit handler)
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      const currentTime = Date.now();
      const timeDiff = currentTime - lastKeyTimeRef.current;
      lastKeyTimeRef.current = currentTime;

      // Reset buffer if idle for more than 850ms between unrelated keystrokes
      if (timeDiff > 850) {
        bufferRef.current = '';
        if (timerRef.current) {
          clearTimeout(timerRef.current);
          timerRef.current = null;
        }
      }

      if (e.key === 'Enter' || e.key === 'Tab') {
        const code = bufferRef.current.trim();
        if (code.length >= 3) {
          e.preventDefault();
          flushBuffer();
        }
        return;
      }

      if (e.key === 'Backspace') {
        if (bufferRef.current.length > 0) {
          bufferRef.current = bufferRef.current.slice(0, -1);
        }
        return;
      }

      // Collect single printable characters
      if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
        bufferRef.current += e.key;
        const currentOpts = optionsRef.current;
        const candidate = bufferRef.current.trim();

        const isDirect = Boolean(currentOpts?.matchDirectly && currentOpts.matchDirectly(candidate));
        const shouldDefer = Boolean(
          currentOpts?.shouldDeferImmediateMatch && currentOpts.shouldDeferImmediateMatch(candidate)
        );

        // Immediate auto-submit when matched cleanly without longer prefix collision
        if (isDirect && !shouldDefer) {
          e.preventDefault();
          flushBuffer();
          return;
        }

        if (timerRef.current) {
          clearTimeout(timerRef.current);
        }

        const autoSubmitDelay = isDirect ? 160 : (currentOpts?.autoSubmitDelayMs ?? 120);
        timerRef.current = setTimeout(() => {
          if (bufferRef.current.trim().length >= 3) {
            flushBuffer();
          }
        }, autoSubmitDelay);
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [enabled]);
}
