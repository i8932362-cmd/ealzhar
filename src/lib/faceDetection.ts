import * as faceapi from '@vladmandic/face-api';

let modelsLoaded = false;
let modelLoadingPromise: Promise<boolean> | null = null;

export function areFaceModelsLoaded(): boolean {
  return modelsLoaded;
}

export async function loadFaceDetectionModels(): Promise<boolean> {
  if (modelsLoaded) return true;
  if (modelLoadingPromise) return modelLoadingPromise;

  modelLoadingPromise = (async () => {
    try {
      const MODEL_URL = '/models';
      await Promise.all([
        faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL),
        faceapi.nets.faceLandmark68TinyNet.loadFromUri(MODEL_URL),
        faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL),
      ]);
      modelsLoaded = true;
      return true;
    } catch (err) {
      console.error('Failed to load tiny face detection models:', err);
      try {
        await Promise.all([
          faceapi.nets.ssdMobilenetv1.loadFromUri('/models'),
          faceapi.nets.faceLandmark68Net.loadFromUri('/models'),
          faceapi.nets.faceRecognitionNet.loadFromUri('/models'),
        ]);
        modelsLoaded = true;
        return true;
      } catch (fallbackErr) {
        console.error('Fallback face model loading failed:', fallbackErr);
        modelLoadingPromise = null;
        return false;
      }
    }
  })();

  return modelLoadingPromise;
}

export function preloadFaceModelsInBackground(): void {
  if (typeof window === 'undefined' || modelsLoaded || modelLoadingPromise) return;
  loadFaceDetectionModels().catch(() => {});
}

let currentActiveStream: MediaStream | null = null;
let inFlightAcquire: Promise<MediaStream> | null = null;
let lastStreamStoppedAt = 0;
let acquireSequence = 0;

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function queryCameraPermissionState(): Promise<'granted' | 'denied' | 'prompt' | 'unknown'> {
  if (typeof navigator === 'undefined' || !navigator.permissions?.query) {
    return 'unknown';
  }
  try {
    const status = await navigator.permissions.query({ name: 'camera' as PermissionName });
    if (status.state === 'granted' || status.state === 'denied' || status.state === 'prompt') {
      return status.state;
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

export function isStandalonePWA(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return (
      window.matchMedia?.('(display-mode: standalone)').matches ||
      window.matchMedia?.('(display-mode: fullscreen)').matches ||
      window.matchMedia?.('(display-mode: minimal-ui)').matches ||
      Boolean((window.navigator as unknown as { standalone?: boolean }).standalone)
    );
  } catch {
    return false;
  }
}

export function stopMediaStreamSafely(stream?: MediaStream | null): void {
  const targets = new Set<MediaStream>();
  if (stream) targets.add(stream);
  if (!stream && currentActiveStream) targets.add(currentActiveStream);

  let stoppedLiveTrack = false;
  targets.forEach((s) => {
    try {
      s.getTracks().forEach((track) => {
        if (track.readyState === 'live') {
          stoppedLiveTrack = true;
        }
        try {
          track.stop();
        } catch {
          // Ignore individual track stop errors
        }
      });
    } catch {
      // Ignore stream iteration errors
    }
    if (currentActiveStream === s) {
      currentActiveStream = null;
    }
  });

  if (stoppedLiveTrack) {
    lastStreamStoppedAt = Date.now();
  }
}

function requestLegacyOrModernUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream> {
  if (typeof navigator !== 'undefined' && navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') {
    return navigator.mediaDevices.getUserMedia(constraints);
  }
  const legacyNav = (typeof navigator !== 'undefined' ? navigator : {}) as {
    getUserMedia?: (c: MediaStreamConstraints, ok: (s: MediaStream) => void, err: (e: any) => void) => void;
    webkitGetUserMedia?: (c: MediaStreamConstraints, ok: (s: MediaStream) => void, err: (e: any) => void) => void;
    mozGetUserMedia?: (c: MediaStreamConstraints, ok: (s: MediaStream) => void, err: (e: any) => void) => void;
  };
  const legacyFn = legacyNav.getUserMedia || legacyNav.webkitGetUserMedia || legacyNav.mozGetUserMedia;
  if (legacyFn) {
    return new Promise((resolve, reject) => {
      legacyFn.call(navigator, constraints, resolve, reject);
    });
  }
  return Promise.reject(new Error('Browser atau aplikasi ini tidak mendukung akses kamera atau halaman tidak dibuka melalui HTTPS.'));
}

function pickPreferredVideoDeviceIds(
  devices: MediaDeviceInfo[],
  preferredFacingMode: 'user' | 'environment',
  excludeDeviceId?: string
): string[] {
  const videoInputs = devices.filter((d) => d.kind === 'videoinput' && d.deviceId);
  if (videoInputs.length === 0) return [];

  const isFrontLabel = (label: string) =>
    /front|depan|user|facetime|selfie|integrated|webcam|hd camera|usb camera/i.test(label);
  const isBackLabel = (label: string) =>
    /back|rear|belakang|environment|trid|wide|main/i.test(label);
  const isDeprioritizedLabel = (label: string) =>
    /(\bir\b|infrared|virtual|obs|snap|manycam|camtwist|droidcam|iriun|desk view)/i.test(label);

  const filtered = excludeDeviceId && videoInputs.length > 1
    ? videoInputs.filter((d) => d.deviceId !== excludeDeviceId)
    : videoInputs;
  const pool = filtered.length > 0 ? filtered : videoInputs;

  const scoreDevice = (d: MediaDeviceInfo): number => {
    const label = d.label || '';
    let score = 10;
    if (isDeprioritizedLabel(label)) score -= 8;
    if (preferredFacingMode === 'user') {
      if (isFrontLabel(label)) score += 5;
      if (isBackLabel(label)) score -= 3;
    } else {
      if (isBackLabel(label)) score += 5;
      if (isFrontLabel(label)) score -= 3;
    }
    return score;
  };

  return [...pool]
    .sort((a, b) => scoreDevice(b) - scoreDevice(a))
    .map((d) => d.deviceId);
}

export async function listVideoInputDevices(): Promise<MediaDeviceInfo[]> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
    return [];
  }
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === 'videoinput' && Boolean(d.deviceId));
  } catch {
    return [];
  }
}

export function isMobileCameraDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent.toLowerCase();
  const isTouchMac = ua.includes('macintosh') && (navigator.maxTouchPoints || 0) > 1;
  return /iphone|ipad|ipod|android/.test(ua) || isTouchMac;
}

export async function resolveNextDesktopCameraDeviceId(
  currentStream: MediaStream | null
): Promise<string | undefined> {
  const devices = await listVideoInputDevices();
  if (devices.length < 2) return undefined;
  const currentId = currentStream?.getVideoTracks?.()[0]?.getSettings?.().deviceId;
  const idx = devices.findIndex((d) => d.deviceId === currentId);
  const nextIdx = idx >= 0 ? (idx + 1) % devices.length : 1;
  return devices[nextIdx]?.deviceId;
}

/**
 * Universal, serialized cross-device & installed-PWA camera stream acquisition.
 * Invokes the first getUserMedia() synchronously in the caller's callstack when idle
 * or when triggered from a user gesture so Safari/iOS/Android immediately display the permission prompt.
 */
export function acquireCameraStream(
  preferredFacingMode: 'user' | 'environment' = 'user',
  options?: { fromUserGesture?: boolean; preferredDeviceId?: string }
): Promise<MediaStream> {
  const mySeq = ++acquireSequence;

  const runAcquireSync = (): Promise<MediaStream> => {
    // Stop any lingering previous camera stream synchronously before requesting a new one
    stopMediaStreamSafely();

    const attempts: MediaStreamConstraints[] = options?.preferredDeviceId
      ? [
          {
            video: {
              deviceId: { exact: options.preferredDeviceId },
              width: { ideal: 1280 },
              height: { ideal: 720 },
            },
            audio: false,
          },
          {
            video: {
              deviceId: { exact: options.preferredDeviceId },
            },
            audio: false,
          },
          {
            video: {
              facingMode: { ideal: preferredFacingMode },
            },
            audio: false,
          },
        ]
      : [
          // Attempt 1: Wide 16:9 HD stream with preferred facing mode
          {
            video: {
              facingMode: { ideal: preferredFacingMode },
              width: { ideal: 1280 },
              height: { ideal: 720 },
            },
            audio: false,
          },
          // Attempt 2: Ideal facing mode + light 480p resolution fallback
          {
            video: {
              facingMode: { ideal: preferredFacingMode },
              width: { ideal: 640 },
              height: { ideal: 480 },
            },
            audio: false,
          },
          // Attempt 3: Only ideal facingMode without resolution constraints (best for iOS Safari / older webcams)
          {
            video: {
              facingMode: { ideal: preferredFacingMode },
            },
            audio: false,
          },
        ];

    const isPermissionFatal = (err: any) => {
      const n = err?.name || '';
      return n === 'NotAllowedError' || n === 'PermissionDeniedError' || n === 'SecurityError';
    };

    const registerAndReturn = (stream: MediaStream): MediaStream => {
      if (mySeq !== acquireSequence) {
        stopMediaStreamSafely(stream);
        throw new DOMException('Camera request superseded', 'AbortError');
      }
      currentActiveStream = stream;
      stream.getVideoTracks().forEach((track) => {
        track.addEventListener('ended', () => {
          if (currentActiveStream === stream) {
            currentActiveStream = null;
            lastStreamStoppedAt = Date.now();
          }
        });
      });
      return stream;
    };

    // Kick off Attempt 1 IMMEDIATELY in this synchronous tick to preserve browser user activation!
    const firstAttemptPromise = requestLegacyOrModernUserMedia(attempts[0]);

    return (async () => {
      let lastError: any = null;
      try {
        const firstStream = await firstAttemptPromise;
        return registerAndReturn(firstStream);
      } catch (err: any) {
        lastError = err;
        if (mySeq !== acquireSequence || isPermissionFatal(err)) {
          throw err;
        }
      }

      for (const constraints of attempts.slice(1)) {
        if (mySeq !== acquireSequence) {
          throw new DOMException('Camera request superseded', 'AbortError');
        }
        try {
          const stream = await requestLegacyOrModernUserMedia(constraints);
          return registerAndReturn(stream);
        } catch (err: any) {
          lastError = err;
          if (mySeq !== acquireSequence || isPermissionFatal(err)) {
            throw err;
          }
        }
      }

      // Attempt 4: Explicit deviceId fallback (helps on iPad/Android WebAPK/Windows IR/USB webcams)
      const tryEnumerateFallback = async (): Promise<MediaStream | null> => {
        if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
          return null;
        }
        const devices = await navigator.mediaDevices.enumerateDevices();
        const candidateIds = pickPreferredVideoDeviceIds(devices, preferredFacingMode);
        for (const deviceId of candidateIds) {
          if (mySeq !== acquireSequence) {
            throw new DOMException('Camera request superseded', 'AbortError');
          }
          try {
            const stream = await requestLegacyOrModernUserMedia({
              video: { deviceId: { exact: deviceId } },
              audio: false,
            });
            return registerAndReturn(stream);
          } catch (err: any) {
            lastError = err;
            if (mySeq !== acquireSequence || isPermissionFatal(err)) {
              throw err;
            }
          }
        }
        return null;
      };

      try {
        const enumStream = await tryEnumerateFallback();
        if (enumStream) return enumStream;
      } catch (enumErr: any) {
        if (mySeq !== acquireSequence || isPermissionFatal(enumErr)) throw enumErr;
      }

      // Attempt 5: Universal basic video fallback (no facingMode, no resolution constraints)
      try {
        const stream = await requestLegacyOrModernUserMedia({ video: true, audio: false });
        return registerAndReturn(stream);
      } catch (err: any) {
        lastError = err;
        if (mySeq !== acquireSequence || isPermissionFatal(err)) {
          throw err;
        }
      }

      // Attempt 6: Transient hardware-release retry after brief cooldown (handles mobile/iOS camera daemon delay)
      const errName = lastError?.name || '';
      if (
        errName === 'NotReadableError' ||
        errName === 'TrackStartError' ||
        errName === 'AbortError' ||
        errName === 'OverconstrainedError' ||
        lastStreamStoppedAt > 0
      ) {
        await delayMs(450);
        if (mySeq !== acquireSequence) {
          throw new DOMException('Camera request superseded', 'AbortError');
        }
        for (const retryConstraints of [
          { video: { facingMode: { ideal: preferredFacingMode } }, audio: false },
          { video: true, audio: false },
        ] as MediaStreamConstraints[]) {
          try {
            const stream = await requestLegacyOrModernUserMedia(retryConstraints);
            return registerAndReturn(stream);
          } catch (retryErr: any) {
            lastError = retryErr;
            if (mySeq !== acquireSequence || isPermissionFatal(retryErr)) {
              throw retryErr;
            }
          }
        }
        try {
          const enumRetryStream = await tryEnumerateFallback();
          if (enumRetryStream) return enumRetryStream;
        } catch (enumRetryErr: any) {
          if (mySeq !== acquireSequence || isPermissionFatal(enumRetryErr)) throw enumRetryErr;
        }
      }

      throw lastError || new Error('Gagal membuka kamera pada perangkat ini.');
    })();
  };

  const nextAcquire =
    options?.fromUserGesture || !inFlightAcquire
      ? runAcquireSync()
      : inFlightAcquire.then(() => runAcquireSync(), () => runAcquireSync());

  const tracked = nextAcquire.finally(() => {
    if (inFlightAcquire === tracked) {
      inFlightAcquire = null;
    }
  });
  inFlightAcquire = tracked;
  return tracked;
}

/**
 * Safely attach a MediaStream to an HTMLVideoElement across iOS Safari/Chrome/PWA, Android, and Desktop.
 * Calls play() immediately after binding srcObject so iOS WebKit does not lose user activation or stall loadedmetadata.
 */
export async function attachStreamToVideo(
  video: HTMLVideoElement,
  stream: MediaStream
): Promise<{ needsUserTapToPlay: boolean }> {
  video.setAttribute('playsinline', 'true');
  video.setAttribute('webkit-playsinline', 'true');
  video.setAttribute('autoplay', 'true');
  video.setAttribute('muted', 'true');
  video.playsInline = true;
  video.muted = true;
  video.defaultMuted = true;
  video.autoplay = true;

  if (video.srcObject !== stream) {
    // Resetting null first when swapping streams prevents black frozen frames on iOS Safari
    if (video.srcObject) {
      try {
        video.srcObject = null;
      } catch {
        // Ignore cleanup errors
      }
    }
    video.srcObject = stream;
  }

  let needsUserTapToPlay = false;
  try {
    await video.play();
  } catch (err: any) {
    const errName = err?.name || '';
    if (errName === 'NotAllowedError') {
      needsUserTapToPlay = true;
    } else if (errName === 'AbortError') {
      await delayMs(80);
      try {
        await video.play();
      } catch (retryErr: any) {
        if (retryErr?.name === 'NotAllowedError') {
          needsUserTapToPlay = true;
        }
      }
    }
  }

  // Wait briefly for initial frame dimensions if stream is live and playback succeeded
  if (!needsUserTapToPlay && (video.readyState < 1 || video.videoWidth === 0)) {
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        video.removeEventListener('loadedmetadata', done);
        video.removeEventListener('canplay', done);
        video.removeEventListener('playing', done);
        resolve();
      };
      const timer = setTimeout(done, 800);
      video.addEventListener('loadedmetadata', done, { once: true });
      video.addEventListener('canplay', done, { once: true });
      video.addEventListener('playing', done, { once: true });
    });
  }

  return { needsUserTapToPlay };
}

/**
 * Monitors installed-PWA foreground resume (visibilitychange/pageshow) and OS track revocation
 * so camera streams automatically recover cleanly without staying black/frozen.
 */
export function attachCameraResumeListeners(opts: {
  getStream: () => MediaStream | null;
  getVideo: () => HTMLVideoElement | null;
  isCameraExpectedActive: () => boolean;
  onNeedRestart: () => void;
}): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => {};
  }

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleCheck = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      if (!opts.isCameraExpectedActive()) return;
      if (document.visibilityState === 'hidden') return;

      const stream = opts.getStream();
      const video = opts.getVideo();
      const hasLiveTrack = Boolean(
        stream && stream.getVideoTracks().some((t) => t.readyState === 'live')
      );

      if (!hasLiveTrack || (video && video.srcObject === stream && video.ended)) {
        opts.onNeedRestart();
        return;
      }

      if (video && stream && video.srcObject === stream && video.paused) {
        void video.play().catch(() => {});
      }
    }, 260);
  };

  document.addEventListener('visibilitychange', scheduleCheck);
  window.addEventListener('pageshow', scheduleCheck);
  const mediaDevices = navigator.mediaDevices;
  mediaDevices?.addEventListener?.('devicechange', scheduleCheck);

  return () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    document.removeEventListener('visibilitychange', scheduleCheck);
    window.removeEventListener('pageshow', scheduleCheck);
    mediaDevices?.removeEventListener?.('devicechange', scheduleCheck);
  };
}

export interface DetectedFaceResult {
  box: { x: number; y: number; width: number; height: number };
  descriptor: Float32Array;
  score: number;
}

// Multi-face detection in video frame
export async function detectFacesInVideo(
  video: HTMLVideoElement
): Promise<DetectedFaceResult[]> {
  if (!modelsLoaded || !video || video.readyState < 2 || video.videoWidth === 0) return [];

  try {
    const options = new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.5 });
    const detections = await faceapi
      .detectAllFaces(video, options)
      .withFaceLandmarks(true)
      .withFaceDescriptors();

    return detections.map(d => ({
      box: {
        x: d.detection.box.x,
        y: d.detection.box.y,
        width: d.detection.box.width,
        height: d.detection.box.height,
      },
      descriptor: d.descriptor,
      score: d.detection.score,
    }));
  } catch (err) {
    console.debug('Frame detection skip:', err);
    return [];
  }
}

// Single face extraction for registration / teacher attendance
export async function detectSingleFaceDescriptor(
  video: HTMLVideoElement
): Promise<number[] | null> {
  if (!modelsLoaded) {
    await loadFaceDetectionModels();
  }
  if (!modelsLoaded || !video || video.readyState < 2 || video.videoWidth === 0) return null;

  try {
    const options = new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.45 });
    const detection = await faceapi
      .detectSingleFace(video, options)
      .withFaceLandmarks(true)
      .withFaceDescriptor();

    if (!detection || !detection.descriptor) return null;
    return Array.from(detection.descriptor);
  } catch (err) {
    console.error('Single face detection error:', err);
    return null;
  }
}

// Extract face descriptor from an uploaded image or canvas element
export async function detectFaceDescriptorFromImage(
  image: HTMLImageElement | HTMLCanvasElement
): Promise<number[] | null> {
  if (!modelsLoaded) {
    await loadFaceDetectionModels();
  }
  if (!modelsLoaded) return null;

  try {
    const options = new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.35 });
    const detection = await faceapi
      .detectSingleFace(image, options)
      .withFaceLandmarks(true)
      .withFaceDescriptor();

    if (!detection || !detection.descriptor) return null;
    return Array.from(detection.descriptor);
  } catch (err) {
    console.error('Image face detection error:', err);
    return null;
  }
}

// Calculate Euclidean distance between two 128-d face descriptors
export function computeDescriptorDistance(desc1: number[] | Float32Array, desc2: number[] | Float32Array): number {
  if (desc1.length !== desc2.length) return 1.0;
  let sum = 0;
  for (let i = 0; i < desc1.length; i++) {
    const diff = desc1[i] - desc2[i];
    sum += diff * diff;
  }
  return Math.sqrt(sum);
}

// Threshold: usually 0.55 - 0.6 is standard for face-api
export const MATCH_THRESHOLD = 0.55;

export interface FaceMatch {
  personId: string;
  distance: number;
  isMatch: boolean;
}

export function findBestFaceMatch(
  queryDescriptor: Float32Array | number[],
  enrolledTemplates: Array<{ personId: string; descriptor: number[] }>
): FaceMatch | null {
  if (!enrolledTemplates || enrolledTemplates.length === 0) return null;

  let bestMatch: FaceMatch | null = null;
  let minDistance = Infinity;

  for (const t of enrolledTemplates) {
    if (!t.descriptor || t.descriptor.length === 0) continue;
    const dist = computeDescriptorDistance(queryDescriptor, t.descriptor);
    if (dist < minDistance) {
      minDistance = dist;
      bestMatch = {
        personId: t.personId,
        distance: dist,
        isMatch: dist <= MATCH_THRESHOLD,
      };
    }
  }

  return bestMatch;
}

// Camera error interpreter with device- & installed-PWA-specific guidance
export function parseCameraError(
  err: any,
  opts?: { fromUserGesture?: boolean }
): { title: string; message: string; needsTapToRequest?: boolean } {
  if (typeof window !== 'undefined' && !window.isSecureContext && window.location.hostname !== 'localhost') {
    return {
      title: 'Kamera Membutuhkan HTTPS',
      message: 'Browser membatasi akses kamera hanya pada koneksi aman HTTPS atau localhost.',
    };
  }

  const ua = typeof navigator !== 'undefined' ? navigator.userAgent.toLowerCase() : '';
  const isIOS = /iphone|ipad|ipod/.test(ua) || (ua.includes('macintosh') && typeof navigator !== 'undefined' && navigator.maxTouchPoints > 1);
  const isAndroid = /android/.test(ua);
  const isInAppBrowser = /whatsapp|instagram|fbav|fban|line\/|bytedance|tiktok|wv\)/.test(ua);
  const standalone = isStandalonePWA();
  const name = err?.name || '';

  if (isInAppBrowser && (name === 'NotAllowedError' || name === 'SecurityError' || String(err?.message || '').includes('tidak mendukung'))) {
    return {
      title: 'Buka di Safari / Chrome',
      message: isIOS
        ? 'Browser dalam aplikasi (WhatsApp/Instagram) membatasi kamera. Ketuk ikon kompas / menu "Buka di Safari" agar kamera berjalan.'
        : 'Browser dalam aplikasi membatasi kamera. Ketuk menu titik tiga (⋮) > "Buka di Chrome" / browser utama.',
    };
  }

  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    if (opts?.fromUserGesture === false && (isIOS || standalone)) {
      return {
        title: 'Ketuk untuk Mengizinkan Kamera',
        message: 'Perangkat iOS/PWA memerlukan ketukan langsung untuk membuka kamera. Ketuk tombol di bawah lalu pilih "Izinkan / Allow".',
        needsTapToRequest: true,
      };
    }
    if (standalone && isIOS) {
      return {
        title: 'Izin Kamera Aplikasi Terinstal iOS Ditolak',
        message:
          'Buka Pengaturan iPhone/iPad > Safari (atau Aplikasi) > Kamera > pilih "Tanya" atau "Izinkan", lalu buka kembali aplikasi dan ketuk Coba Lagi.',
      };
    }
    if (isIOS) {
      return {
        title: 'Izin Kamera iOS Belum Aktif',
        message:
          'Ketuk ikon "aA" / Pengaturan Situs di address bar Safari > Pengaturan Situs Web > Kamera > pilih "Izinkan", atau buka Pengaturan iPhone > Safari > Kamera.',
      };
    }
    if (standalone && isAndroid) {
      return {
        title: 'Izin Kamera Aplikasi Terinstal Ditolak',
        message:
          'Tekan & tahan ikon aplikasi ini > Info Aplikasi > Izin > Kamera > Izinkan (atau Pengaturan Chrome > Setelan Situs > Kamera), lalu ketuk Coba Lagi.',
      };
    }
    if (standalone) {
      return {
        title: 'Izin Kamera Aplikasi Ditolak',
        message:
          'Klik tombol menu (⋮) di pojok kanan atas jendela aplikasi terinstal > Info Situs / Izin > ubah Kamera ke "Izinkan", lalu klik Coba Lagi.',
      };
    }
    return {
      title: 'Izin Kamera Ditolak',
      message: 'Harap izinkan akses kamera pada ikon gembok/pengaturan browser lalu tekan Izinkan & Coba Lagi.',
    };
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return {
      title: 'Kamera Tidak Ditemukan',
      message: 'Tidak ada perangkat kamera yang terdeteksi atau terhubung pada perangkat ini.',
    };
  }
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
    return {
      title: 'Kamera Sedang Digunakan',
      message: 'Kamera sedang dipakai oleh aplikasi, tab, atau jendela lain. Tutup aplikasi tersebut lalu tekan Coba Lagi.',
    };
  }
  if (name === 'OverconstrainedError') {
    return {
      title: 'Resolusi Kamera Tidak Didukung',
      message: 'Coba ganti kamera depan/belakang atau tekan Coba Lagi.',
    };
  }

  return {
    title: 'Gagal Mengakses Kamera',
    message: err?.message || 'Terjadi kesalahan saat memulai video kamera. Silakan tekan Coba Lagi.',
  };
}
