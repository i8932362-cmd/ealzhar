// Web Audio API synthesized sounds + ultra-responsive Indonesian TTS without external audio files

let audioCtx: AudioContext | null = null;
let cachedIndoVoice: SpeechSynthesisVoice | null = null;
let pendingSpeakTimer: number | null = null;
let activeUtterance: SpeechSynthesisUtterance | null = null;
let isAudioPrimed = false;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  if (!audioCtx) {
    const AudioContextClass =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (AudioContextClass) {
      audioCtx = new AudioContextClass();
    }
  }
  if (audioCtx && audioCtx.state === 'suspended') {
    void audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

function resolveIndoVoice(): SpeechSynthesisVoice | null {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return null;
  if (cachedIndoVoice) return cachedIndoVoice;
  const voices = window.speechSynthesis.getVoices();
  if (!voices || voices.length === 0) return null;
  cachedIndoVoice =
    voices.find((v) => v.lang.toLowerCase() === 'id-id') ||
    voices.find((v) => v.lang.toLowerCase().startsWith('id')) ||
    voices.find((v) => v.name.toLowerCase().includes('indonesia')) ||
    null;
  return cachedIndoVoice;
}

if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
  resolveIndoVoice();
  try {
    window.speechSynthesis.addEventListener('voiceschanged', () => {
      cachedIndoVoice = null;
      resolveIndoVoice();
    });
  } catch {
    // Fallback for older browsers without addEventListener on speechSynthesis
    window.speechSynthesis.onvoiceschanged = () => {
      cachedIndoVoice = null;
      resolveIndoVoice();
    };
  }
}

/**
 * Pre-warms Web Audio & SpeechSynthesis voices on mount or first user interaction
 * so the very first scan chime & TTS speaks immediately with zero cold-start lag.
 */
export function primeAudioAndTts(): void {
  if (typeof window === 'undefined') return;
  try {
    const ctx = getAudioContext();
    if (ctx && !isAudioPrimed) {
      isAudioPrimed = true;
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }
    }
    if ('speechSynthesis' in window) {
      resolveIndoVoice();
      if (window.speechSynthesis.paused) {
        window.speechSynthesis.resume();
      }
    }
  } catch {
    // Ignore warmup failures
  }
}

// Pleasant double chime chord for successful check-in
export function playSuccessChime() {
  try {
    const ctx = getAudioContext();
    if (!ctx) return;

    const now = ctx.currentTime;

    // First note (G5: 783.99 Hz)
    const osc1 = ctx.createOscillator();
    const gain1 = ctx.createGain();
    osc1.type = 'sine';
    osc1.frequency.setValueAtTime(783.99, now);
    gain1.gain.setValueAtTime(0, now);
    gain1.gain.linearRampToValueAtTime(0.3, now + 0.02);
    gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.22);
    osc1.connect(gain1);
    gain1.connect(ctx.destination);
    osc1.start(now);
    osc1.stop(now + 0.22);

    // Second note higher (C6: 1046.50 Hz)
    const osc2 = ctx.createOscillator();
    const gain2 = ctx.createGain();
    osc2.type = 'sine';
    osc2.frequency.setValueAtTime(1046.5, now + 0.08);
    gain2.gain.setValueAtTime(0, now + 0.08);
    gain2.gain.linearRampToValueAtTime(0.35, now + 0.11);
    gain2.gain.exponentialRampToValueAtTime(0.001, now + 0.42);
    osc2.connect(gain2);
    gain2.connect(ctx.destination);
    osc2.start(now + 0.08);
    osc2.stop(now + 0.42);
  } catch (e) {
    console.debug('Sound chime error:', e);
  }
}

// Rejection / error buzz
export function playErrorBeep() {
  try {
    const ctx = getAudioContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(220, now);
    gain.gain.setValueAtTime(0.25, now);
    gain.gain.linearRampToValueAtTime(0.01, now + 0.3);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.3);
  } catch (e) {
    console.debug('Sound error beep:', e);
  }
}

// Warning tone (e.g. toilet duration alert)
export function playWarningTone() {
  try {
    const ctx = getAudioContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = 'triangle';
    osc.frequency.setValueAtTime(440, now);
    osc.frequency.linearRampToValueAtTime(330, now + 0.28);
    gain.gain.setValueAtTime(0.3, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.32);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.32);
  } catch (e) {
    console.debug('Sound warning tone:', e);
  }
}

// Quick click for card scan
export function playScanClick() {
  try {
    const ctx = getAudioContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = 'sine';
    osc.frequency.setValueAtTime(1200, now);
    gain.gain.setValueAtTime(0.2, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.06);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.06);
  } catch (e) {
    console.debug('Sound scan click:', e);
  }
}

// Instant Indonesian Text-to-Speech feedback for attendance kiosk
export function speakIndonesian(text: string): void {
  try {
    const cleanText = text.trim();
    if (typeof window === 'undefined' || !('speechSynthesis' in window) || !cleanText) {
      return;
    }

    const synth = window.speechSynthesis;
    if (pendingSpeakTimer !== null) {
      window.clearTimeout(pendingSpeakTimer);
      pendingSpeakTimer = null;
    }

    const dispatchSpeak = () => {
      try {
        if (synth.paused) {
          synth.resume();
        }
        const utterance = new SpeechSynthesisUtterance(cleanText);
        utterance.lang = 'id-ID';
        utterance.rate = 1.12;
        utterance.pitch = 1.0;

        const indoVoice = resolveIndoVoice();
        if (indoVoice) {
          utterance.voice = indoVoice;
        }

        activeUtterance = utterance;
        utterance.onend = () => {
          if (activeUtterance === utterance) activeUtterance = null;
        };
        utterance.onerror = () => {
          if (activeUtterance === utterance) activeUtterance = null;
        };

        synth.speak(utterance);
      } catch (innerErr) {
        console.debug('Speech dispatch error:', innerErr);
      }
    };

    // Only cancel when actually speaking/pending; defer 12ms so Chrome/Safari doesn't drop the new utterance
    if (synth.speaking || synth.pending) {
      synth.cancel();
      pendingSpeakTimer = window.setTimeout(() => {
        pendingSpeakTimer = null;
        dispatchSpeak();
      }, 12);
    } else {
      dispatchSpeak();
    }
  } catch (e) {
    console.debug('Speech synthesis error:', e);
  }
}
