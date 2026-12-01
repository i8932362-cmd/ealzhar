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

const videoAttachQueue = new WeakMap<HTMLVideoElement, Promise<{ needsUserTapToPlay: boolean }>>();
const videoAttachTargetStream = new WeakMap<HTMLVideoElement, MediaStream>();

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isEmbeddedIframe(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

export function isDeprioritizedCameraLabel(label: string): boolean {
  if (!label) return false;
  return /(\bir\b|infrared|depth|virtual|obs\b|snap\s?camera|manycam|camtwist|droidcam|iriun|desk\s?view|epoccam|\bndi\b|xsplit|splitcam|youcam|nvidia broadcast|windows hello)/i.test(
    label
  );
}

export function getStreamDeviceInfo(stream: MediaStream | null | undefined): {
  deviceId?: string;
  label?: string;
} {
  if (!stream) return {};
  const track = stream.getVideoTracks?.()[0];
  if (!track) return {};
  const settings = track.getSettings?.() || {};
  return {
    deviceId: settings.deviceId || undefined,
    label: track.label || undefined,
  };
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

function requestUserMediaWithTimeout(
  constraints: MediaStreamConstraints,
  timeoutMs: number,
  isStale: () => boolean
): Promise<MediaStream> {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const rawPromise = requestLegacyOrModernUserMedia(constraints);

  // If the driver resolves AFTER a timeout or superseding request, stop the orphaned stream immediately
  // so laptop webcam indicator LEDs do not stay locked on.
  rawPromise.then(
    (stream) => {
      if (settled || isStale()) {
        stopMediaStreamSafely(stream);
      }
    },
    () => {}
  );

  return new Promise<MediaStream>((resolve, reject) => {
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const err = new Error('Kamera terlalu lama merespons permintaan akses.');
      err.name = 'TimeoutError';
      reject(err);
    }, timeoutMs);

    rawPromise.then(
      (stream) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (isStale()) {
          stopMediaStreamSafely(stream);
          reject(new DOMException('Camera request superseded', 'AbortError'));
          return;
        }
        resolve(stream);
      },
      (err) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function pickPreferredVideoDeviceIds(
  devices: MediaDeviceInfo[],
  preferredFacingMode: 'user' | 'environment',
  excludeDeviceId?: string
): string[] {
  const videoInputs = devices.filter((d) => d.kind === 'videoinput' && d.deviceId);
  if (videoInputs.length === 0) return [];

  const isFrontLabel = (label: string) =>
    /front|depan|user|facetime|selfie|integrated|webcam|hd camera|usb camera|easycamera|truevision|wide vision|chicony|bison|realtek|uvc/i.test(
      label
    );
  const isBackLabel = (label: string) =>
    /back|rear|belakang|environment|trid|wide|main/i.test(label);

  const filtered =
    excludeDeviceId && videoInputs.length > 1
      ? videoInputs.filter((d) => d.deviceId !== excludeDeviceId)
      : videoInputs;
  const pool = filtered.length > 0 ? filtered : videoInputs;

  const scoreDevice = (d: MediaDeviceInfo): number => {
    const label = d.label || '';
    let score = 20;
    if (isDeprioritizedCameraLabel(label)) score -= 80;
    if (preferredFacingMode === 'user') {
      if (isFrontLabel(label)) score += 10;
      if (isBackLabel(label)) score -= 4;
    } else {
      if (isBackLabel(label)) score += 10;
      if (isFrontLabel(label)) score -= 4;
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

function isStreamTrackLive(stream: MediaStream | null | undefined): boolean {
  if (!stream) return false;
  const tracks = stream.getVideoTracks?.() || [];
  return tracks.some((t) => t.readyState === 'live');
}

/**
 * Universal, serialized cross-device, laptop & installed-PWA camera stream acquisition.
 * - On mobile (iOS/Android), invokes the first getUserMedia() synchronously in the caller's callstack
 *   so browser/PWA user activation is preserved.
 * - On laptops/desktops, gives OS webcam drivers a short hardware-release cooldown after track.stop(),
 *   avoids IR/virtual camera traps, avoids restrictive facingMode constraints when unnecessary, and applies
 *   timeouts so getUserMedia() never stalls UI indefinitely.
 */
export function acquireCameraStream(
  preferredFacingMode: 'user' | 'environment' = 'user',
  options?: { fromUserGesture?: boolean; preferredDeviceId?: string }
): Promise<MediaStream> {
  const mySeq = ++acquireSequence;
  const isStale = () => mySeq !== acquireSequence;
  const mobile = isMobileCameraDevice();

  const isPermissionFatal = (err: any) => {
    const n = err?.name || '';
    return n === 'NotAllowedError' || n === 'PermissionDeniedError' || n === 'SecurityError';
  };

  const registerAndReturn = (stream: MediaStream): MediaStream => {
    if (isStale()) {
      stopMediaStreamSafely(stream);
      throw new DOMException('Camera request superseded', 'AbortError');
    }
    if (!isStreamTrackLive(stream)) {
      stopMediaStreamSafely(stream);
      const err = new Error('Track video kamera tidak aktif.');
      err.name = 'AbortError';
      throw err;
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

  const tryEnumerateFallback = async (
    lastErrorRef: { current: any },
    excludeDeviceId?: string
  ): Promise<MediaStream | null> => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
      return null;
    }
    const devices = await navigator.mediaDevices.enumerateDevices();
    const candidateIds = pickPreferredVideoDeviceIds(devices, preferredFacingMode, excludeDeviceId);
    for (const deviceId of candidateIds) {
      if (isStale()) {
        throw new DOMException('Camera request superseded', 'AbortError');
      }
      try {
        const stream = await requestUserMediaWithTimeout(
          {
            video: { deviceId: { exact: deviceId } },
            audio: false,
          },
          7000,
          isStale
        );
        return registerAndReturn(stream);
      } catch (err: any) {
        lastErrorRef.current = err;
        if (isStale() || isPermissionFatal(err)) {
          throw err;
        }
      }
    }
    return null;
  };

  const runAcquireDesktop = async (): Promise<MediaStream> => {
    stopMediaStreamSafely();

    // Give Windows DirectShow/MediaFoundation & macOS AVCapture time to finish closing prior track handle
    const sinceStop = Date.now() - lastStreamStoppedAt;
    if (lastStreamStoppedAt > 0 && sinceStop < 260) {
      await delayMs(260 - sinceStop);
      if (isStale()) throw new DOMException('Camera request superseded', 'AbortError');
    }

    const permState = await queryCameraPermissionState();
    if (isStale()) throw new DOMException('Camera request superseded', 'AbortError');

    const firstTimeoutMs = permState === 'granted' ? 8000 : 18000;
    const devices = await listVideoInputDevices();
    if (isStale()) throw new DOMException('Camera request superseded', 'AbortError');

    const hasLabels = devices.some((d) => Boolean(d.label));
    if (hasLabels && devices.length === 0) {
      const notFoundErr = new Error('Tidak ada kamera yang terdeteksi pada laptop/perangkat ini.');
      notFoundErr.name = 'NotFoundError';
      throw notFoundErr;
    }

    const desktopAttempts: MediaStreamConstraints[] = [];

    if (options?.preferredDeviceId) {
      desktopAttempts.push(
        {
          video: {
            deviceId: { exact: options.preferredDeviceId },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
          audio: false,
        },
        {
          video: { deviceId: { exact: options.preferredDeviceId } },
          audio: false,
        }
      );
    } else {
      // If permission is already granted and we see an IR/Virtual camera alongside a real webcam, try the real webcam first
      const rankedIds = hasLabels ? pickPreferredVideoDeviceIds(devices, preferredFacingMode) : [];
      const hasDeprioritized = devices.some((d) => isDeprioritizedCameraLabel(d.label));
      const bestNonDeprioritized = rankedIds.find((id) => {
        const info = devices.find((d) => d.deviceId === id);
        return info && !isDeprioritizedCameraLabel(info.label);
      });

      if (hasLabels && hasDeprioritized && bestNonDeprioritized) {
        desktopAttempts.push(
          {
            video: {
              deviceId: { exact: bestNonDeprioritized },
              width: { ideal: 1280 },
              height: { ideal: 720 },
            },
            audio: false,
          },
          {
            video: { deviceId: { exact: bestNonDeprioritized } },
            audio: false,
          }
        );
      }

      // Standard laptop/desktop constraints WITHOUT restrictive facingMode that confuses many USB/integrated webcams
      desktopAttempts.push(
        {
          video: { width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false,
        },
        {
          video: { width: { ideal: 640 }, height: { ideal: 480 } },
          audio: false,
        },
        {
          video: true,
          audio: false,
        }
      );
    }

    const lastErrorRef = { current: null as any };

    for (let idx = 0; idx < desktopAttempts.length; idx++) {
      if (isStale()) throw new DOMException('Camera request superseded', 'AbortError');
      const timeoutMs = idx === 0 ? firstTimeoutMs : 6500;
      try {
        const candidate = await requestUserMediaWithTimeout(desktopAttempts[idx], timeoutMs, isStale);

        // If desktop opened an IR / Virtual camera when user didn't pick it explicitly, try switching to real RGB camera now that labels are unlocked
        const trackLabel = candidate.getVideoTracks?.()[0]?.label || '';
        const candidateDeviceId = candidate.getVideoTracks?.()[0]?.getSettings?.().deviceId;
        if (!options?.preferredDeviceId && isDeprioritizedCameraLabel(trackLabel)) {
          const allNow = await listVideoInputDevices();
          const realWebcam = allNow.find(
            (d) => d.deviceId !== candidateDeviceId && d.label && !isDeprioritizedCameraLabel(d.label)
          );
          if (realWebcam) {
            stopMediaStreamSafely(candidate);
            await delayMs(180);
            try {
              const realStream = await requestUserMediaWithTimeout(
                { video: { deviceId: { exact: realWebcam.deviceId } }, audio: false },
                7000,
                isStale
              );
              return registerAndReturn(realStream);
            } catch (realErr: any) {
              if (isStale() || isPermissionFatal(realErr)) throw realErr;
              // If real webcam failed, continue trying remaining candidates/fallbacks below
              lastErrorRef.current = realErr;
            }
          }
        }

        return registerAndReturn(candidate);
      } catch (err: any) {
        lastErrorRef.current = err;
        if (isStale() || isPermissionFatal(err)) {
          throw err;
        }
      }
    }

    try {
      const enumStream = await tryEnumerateFallback(lastErrorRef);
      if (enumStream) return enumStream;
    } catch (enumErr: any) {
      if (isStale() || isPermissionFatal(enumErr)) throw enumErr;
    }

    // Brief driver cooldown & clean final retry for NotReadableError / TrackStartError / AbortError / TimeoutError
    const errName = lastErrorRef.current?.name || '';
    if (
      errName === 'NotReadableError' ||
      errName === 'TrackStartError' ||
      errName === 'AbortError' ||
      errName === 'TimeoutError' ||
      errName === 'OverconstrainedError'
    ) {
      await delayMs(500);
      if (isStale()) throw new DOMException('Camera request superseded', 'AbortError');
      try {
        const retryStream = await requestUserMediaWithTimeout(
          { video: true, audio: false },
          7000,
          isStale
        );
        return registerAndReturn(retryStream);
      } catch (retryErr: any) {
        lastErrorRef.current = retryErr;
        if (isStale() || isPermissionFatal(retryErr)) throw retryErr;
      }
    }

    throw lastErrorRef.current || new Error('Gagal membuka kamera pada perangkat ini.');
  };

  const runAcquireMobileSync = (): Promise<MediaStream> => {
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
          {
            video: {
              facingMode: { ideal: preferredFacingMode },
              width: { ideal: 1280 },
              height: { ideal: 720 },
            },
            audio: false,
          },
          {
            video: {
              facingMode: { ideal: preferredFacingMode },
              width: { ideal: 640 },
              height: { ideal: 480 },
            },
            audio: false,
          },
          {
            video: {
              facingMode: { ideal: preferredFacingMode },
            },
            audio: false,
          },
        ];

    // Kick off Attempt 1 IMMEDIATELY in this synchronous tick to preserve iOS/Android user activation!
    const firstAttemptPromise = requestUserMediaWithTimeout(attempts[0], 16000, isStale);

    return (async () => {
      const lastErrorRef = { current: null as any };
      try {
        const firstStream = await firstAttemptPromise;
        return registerAndReturn(firstStream);
      } catch (err: any) {
        lastErrorRef.current = err;
        if (isStale() || isPermissionFatal(err)) {
          throw err;
        }
      }

      for (const constraints of attempts.slice(1)) {
        if (isStale()) {
          throw new DOMException('Camera request superseded', 'AbortError');
        }
        try {
          const stream = await requestUserMediaWithTimeout(constraints, 7000, isStale);
          return registerAndReturn(stream);
        } catch (err: any) {
          lastErrorRef.current = err;
          if (isStale() || isPermissionFatal(err)) {
            throw err;
          }
        }
      }

      try {
        const enumStream = await tryEnumerateFallback(lastErrorRef);
        if (enumStream) return enumStream;
      } catch (enumErr: any) {
        if (isStale() || isPermissionFatal(enumErr)) throw enumErr;
      }

      try {
        const stream = await requestUserMediaWithTimeout({ video: true, audio: false }, 7000, isStale);
        return registerAndReturn(stream);
      } catch (err: any) {
        lastErrorRef.current = err;
        if (isStale() || isPermissionFatal(err)) {
          throw err;
        }
      }

      const errName = lastErrorRef.current?.name || '';
      if (
        errName === 'NotReadableError' ||
        errName === 'TrackStartError' ||
        errName === 'AbortError' ||
        errName === 'TimeoutError' ||
        errName === 'OverconstrainedError' ||
        lastStreamStoppedAt > 0
      ) {
        await delayMs(450);
        if (isStale()) {
          throw new DOMException('Camera request superseded', 'AbortError');
        }
        for (const retryConstraints of [
          { video: { facingMode: { ideal: preferredFacingMode } }, audio: false },
          { video: true, audio: false },
        ] as MediaStreamConstraints[]) {
          try {
            const stream = await requestUserMediaWithTimeout(retryConstraints, 7000, isStale);
            return registerAndReturn(stream);
          } catch (retryErr: any) {
            lastErrorRef.current = retryErr;
            if (isStale() || isPermissionFatal(retryErr)) {
              throw retryErr;
            }
          }
        }
        try {
          const enumRetryStream = await tryEnumerateFallback(lastErrorRef);
          if (enumRetryStream) return enumRetryStream;
        } catch (enumRetryErr: any) {
          if (isStale() || isPermissionFatal(enumRetryErr)) throw enumRetryErr;
        }
      }

      throw lastErrorRef.current || new Error('Gagal membuka kamera pada perangkat ini.');
    })();
  };

  const nextAcquire = !mobile
    ? inFlightAcquire
      ? Promise.race([inFlightAcquire.catch(() => undefined), delayMs(1200)]).then(() => runAcquireDesktop())
      : runAcquireDesktop()
    : options?.fromUserGesture || !inFlightAcquire
      ? runAcquireMobileSync()
      : inFlightAcquire.then(() => runAcquireMobileSync(), () => runAcquireMobileSync());

  const tracked = nextAcquire.finally(() => {
    if (inFlightAcquire === tracked) {
      inFlightAcquire = null;
    }
  });
  inFlightAcquire = tracked;
  return tracked;
}

/**
 * Safely attach a MediaStream to an HTMLVideoElement across Laptops, iOS Safari/Chrome/PWA, and Android.
 * Serializes concurrent attachments on the same <video> element via WeakMap so duplicate React hooks
 * never cause AbortError ("play() request was interrupted by a new load request").
 */
export async function attachStreamToVideo(
  video: HTMLVideoElement,
  stream: MediaStream
): Promise<{ needsUserTapToPlay: boolean }> {
  // Already attached, live, and playing smoothly
  if (
    video.srcObject === stream &&
    !video.paused &&
    !video.ended &&
    video.readyState >= 2 &&
    video.videoWidth > 0
  ) {
    return { needsUserTapToPlay: false };
  }

  // Dedupe concurrent requests for the exact same (video, stream)
  const existingQueue = videoAttachQueue.get(video);
  const existingTarget = videoAttachTargetStream.get(video);
  if (existingQueue && existingTarget === stream) {
    return existingQueue;
  }

  const runAttach = async (): Promise<{ needsUserTapToPlay: boolean }> => {
    video.setAttribute('playsinline', 'true');
    video.setAttribute('webkit-playsinline', 'true');
    video.setAttribute('autoplay', 'true');
    video.setAttribute('muted', 'true');
    video.playsInline = true;
    video.muted = true;
    video.defaultMuted = true;
    video.autoplay = true;

    if (video.srcObject !== stream) {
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
        await delayMs(90);
        if (video.srcObject === stream) {
          try {
            await video.play();
          } catch (retryErr: any) {
            if (retryErr?.name === 'NotAllowedError') {
              needsUserTapToPlay = true;
            }
          }
        }
      }
    }

    // Wait briefly for initial frame dimensions so canvas/UI aspect syncs reliably on laptop webcams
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
        const timer = setTimeout(done, 1100);
        video.addEventListener('loadedmetadata', done, { once: true });
        video.addEventListener('canplay', done, { once: true });
        video.addEventListener('playing', done, { once: true });
      });
    }

    return { needsUserTapToPlay };
  };

  const chained = (existingQueue ? existingQueue.catch(() => ({ needsUserTapToPlay: false })) : Promise.resolve())
    .then(() => runAttach())
    .finally(() => {
      if (videoAttachQueue.get(video) === chained) {
        videoAttachQueue.delete(video);
      }
      if (videoAttachTargetStream.get(video) === stream) {
        videoAttachTargetStream.delete(video);
      }
    });

  videoAttachTargetStream.set(video, stream);
  videoAttachQueue.set(video, chained);
  return chained;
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

// Camera error interpreter with laptop-, mobile-, iframe-, & installed-PWA-specific guidance
export function parseCameraError(
  err: any,
  opts?: { fromUserGesture?: boolean }
): { title: string; message: string; needsTapToRequest?: boolean; isBlockedInIframe?: boolean } {
  if (typeof window !== 'undefined' && !window.isSecureContext && window.location.hostname !== 'localhost') {
    return {
      title: 'Kamera Membutuhkan HTTPS',
      message: 'Browser membatasi akses kamera hanya pada koneksi aman HTTPS atau localhost.',
    };
  }

  const ua = typeof navigator !== 'undefined' ? navigator.userAgent.toLowerCase() : '';
  const isIOS = /iphone|ipad|ipod/.test(ua) || (ua.includes('macintosh') && typeof navigator !== 'undefined' && navigator.maxTouchPoints > 1);
  const isAndroid = /android/.test(ua);
  const isMobile = isIOS || isAndroid;
  const isInAppBrowser = /whatsapp|instagram|fbav|fban|line\/|bytedance|tiktok|wv\)/.test(ua);
  const standalone = isStandalonePWA();
  const inIframe = isEmbeddedIframe();
  const name = err?.name || '';
  const rawMessage = String(err?.message || '');

  if (isInAppBrowser && (name === 'NotAllowedError' || name === 'SecurityError' || rawMessage.includes('tidak mendukung'))) {
    return {
      title: 'Buka di Safari / Chrome',
      message: isIOS
        ? 'Browser dalam aplikasi (WhatsApp/Instagram) membatasi kamera. Ketuk ikon kompas / menu "Buka di Safari" agar kamera berjalan.'
        : 'Browser dalam aplikasi membatasi kamera. Ketuk menu titik tiga (⋮) > "Buka di Chrome" / browser utama.',
    };
  }

  if (
    inIframe &&
    (name === 'NotAllowedError' ||
      name === 'PermissionDeniedError' ||
      name === 'SecurityError' ||
      /permissions policy|feature policy|disallowed/i.test(rawMessage))
  ) {
    return {
      title: 'Kamera Dibatasi Frame Preview',
      message:
        'Halaman sedang dibuka di dalam frame/preview tersemat yang memblokir izin kamera. Klik tombol "Buka di Tab Baru" agar browser laptop/HP dapat mengaktifkan webcam.',
      isBlockedInIframe: true,
    };
  }

  if (name === 'TimeoutError') {
    return {
      title: 'Kamera Terlalu Lama Merespons',
      message: isMobile
        ? 'Kamera perangkat tidak merespons tepat waktu. Tutup aplikasi kamera lain lalu ketuk Coba Lagi.'
        : 'Driver webcam laptop tidak merespons tepat waktu. Pastikan tidak ada Zoom/Google Meet/Teams/OBS yang memakai kamera, lalu klik Coba Lagi atau pilih kamera lain.',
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
    if (!isMobile) {
      return {
        title: 'Izin Kamera Laptop Ditolak / Terblokir',
        message:
          'Klik ikon kamera/gembok di sebelah kiri address bar browser laptop Anda dan ubah Kamera ke "Izinkan (Allow)". Pastikan juga Privasi Kamera Windows (Settings > Privacy & security > Camera) atau macOS (System Settings > Privacy & Security > Camera) aktif untuk browser.',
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
      message: isMobile
        ? 'Tidak ada perangkat kamera yang terdeteksi pada perangkat ini.'
        : 'Webcam laptop/PC tidak terdeteksi. Pastikan tombol/switch privasi webcam di keyboard/bezel laptop tidak mati dan kabel webcam USB terpasang.',
    };
  }
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
    return {
      title: 'Kamera Sedang Digunakan',
      message: isMobile
        ? 'Kamera sedang dipakai oleh aplikasi atau tab lain. Tutup aplikasi tersebut lalu ketuk Coba Lagi.'
        : 'Webcam laptop sedang dipakai oleh aplikasi lain (Zoom, Google Meet, Microsoft Teams, OBS, atau tab browser lain) atau terblokir Privasi Kamera OS. Tutup aplikasi tersebut lalu klik Coba Lagi.',
    };
  }
  if (name === 'OverconstrainedError') {
    return {
      title: 'Kamera / Resolusi Tidak Cocok',
      message: 'Driver webcam tidak cocok dengan resolusi default. Klik Coba Lagi atau ganti pilihan kamera.',
    };
  }

  return {
    title: 'Gagal Mengakses Kamera',
    message: rawMessage || 'Terjadi kesalahan saat memulai video kamera. Silakan tekan Coba Lagi.',
  };
}
