import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  Camera,
  Upload,
  Trash2,
  Loader2,
  X,
  RefreshCw,
  AlertCircle,
  CheckCircle2,
  Image as ImageIcon,
} from 'lucide-react';
import { CameraPreviewStage } from './CameraPreviewStage.tsx';
import {
  acquireCameraStream,
  attachStreamToVideo,
  stopMediaStreamSafely,
  parseCameraError,
  isMobileCameraDevice,
  resolveNextDesktopCameraDeviceId,
  listVideoInputDevices,
  getStreamDeviceInfo,
} from '../../lib/faceDetection.ts';

interface PermitPhotoCaptureProps {
  value: string;
  onChange: (dataUrl: string) => void;
  required?: boolean;
  label?: string;
  helperText?: string;
  existingPhotoUrl?: string;
  disabled?: boolean;
  accent?: 'indigo' | 'blue';
}

async function compressPermitPhotoFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Gagal membaca file foto yang dipilih.'));
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const img = new Image();
      img.onerror = () => reject(new Error('File bukan gambar yang valid (JPG/PNG/WEBP).'));
      img.onload = () => {
        const maxDim = 960;
        let targetW = img.width || 640;
        let targetH = img.height || 480;
        if (targetW > maxDim || targetH > maxDim) {
          if (targetW >= targetH) {
            targetH = Math.round((targetH * maxDim) / targetW);
            targetW = maxDim;
          } else {
            targetW = Math.round((targetW * maxDim) / targetH);
            targetH = maxDim;
          }
        }

        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, targetW);
        canvas.height = Math.max(1, targetH);
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(dataUrl);
          return;
        }
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.8));
      };
      img.src = dataUrl;
    };
    reader.readAsDataURL(file);
  });
}

export const PermitPhotoCapture: React.FC<PermitPhotoCaptureProps> = ({
  value,
  onChange,
  required = true,
  label = 'Foto Bukti / Surat Izin',
  helperText = 'Wajib lampirkan foto surat izin, surat dokter, atau bukti pendukung lainnya.',
  existingPhotoUrl,
  disabled = false,
  accent = 'indigo',
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const cameraFallbackInputRef = useRef<HTMLInputElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const camExpectedRef = useRef<boolean>(false);

  const [photoLabel, setPhotoLabel] = useState<string>('');
  const [isProcessingFile, setIsProcessingFile] = useState<boolean>(false);
  const [fileError, setFileError] = useState<string | null>(null);

  const [showCameraModal, setShowCameraModal] = useState<boolean>(false);
  const [camStream, setCamStream] = useState<MediaStream | null>(null);
  const [camActive, setCamActive] = useState<boolean>(false);
  const [camRequesting, setCamRequesting] = useState<boolean>(false);
  const [camNeedsPlayTap, setCamNeedsPlayTap] = useState<boolean>(false);
  const [camFacingMode, setCamFacingMode] = useState<'user' | 'environment'>(() =>
    isMobileCameraDevice() ? 'environment' : 'user'
  );
  const [camError, setCamError] = useState<{
    title: string;
    message: string;
    needsTapToRequest?: boolean;
    isBlockedInIframe?: boolean;
  } | null>(null);
  const [videoDevices, setVideoDevices] = useState<MediaDeviceInfo[]>([]);
  const [activeDeviceId, setActiveDeviceId] = useState<string>('');

  const stopLiveCamera = useCallback(() => {
    camExpectedRef.current = false;
    if (streamRef.current) {
      stopMediaStreamSafely(streamRef.current);
      streamRef.current = null;
    }
    setCamStream(null);
    setCamActive(false);
    setCamRequesting(false);
    setCamNeedsPlayTap(false);
  }, []);

  useEffect(() => {
    return () => {
      stopLiveCamera();
    };
  }, [stopLiveCamera]);

  const startLiveCamera = async (
    modeOverride?: 'user' | 'environment',
    preferredDeviceId?: string
  ) => {
    const targetMode = modeOverride || camFacingMode;
    camExpectedRef.current = true;
    setShowCameraModal(true);
    setCamError(null);
    setCamNeedsPlayTap(false);
    setCamActive(true);
    setCamRequesting(true);

    try {
      if (streamRef.current) {
        stopMediaStreamSafely(streamRef.current);
        streamRef.current = null;
        setCamStream(null);
      }
      const stream = await acquireCameraStream(targetMode, {
        fromUserGesture: true,
        preferredDeviceId,
      });
      if (!camExpectedRef.current) {
        stopMediaStreamSafely(stream);
        return;
      }
      streamRef.current = stream;
      setCamStream(stream);
      setActiveDeviceId(getStreamDeviceInfo(stream).deviceId || '');
      void listVideoInputDevices().then((devs) => {
        if (camExpectedRef.current) setVideoDevices(devs);
      });
      if (videoRef.current) {
        const attachRes = await attachStreamToVideo(videoRef.current, stream);
        if (!camExpectedRef.current) {
          stopMediaStreamSafely(stream);
          return;
        }
        setCamNeedsPlayTap(attachRes.needsUserTapToPlay);
      }
      setCamRequesting(false);
    } catch (err: any) {
      if (err?.message === 'Camera request superseded') return;
      camExpectedRef.current = false;
      setCamRequesting(false);
      setCamActive(false);
      setCamStream(null);
      setCamNeedsPlayTap(false);
      setCamError(parseCameraError(err, { fromUserGesture: true }));
    }
  };

  const handleOpenCamera = () => {
    if (disabled || isProcessingFile) return;
    setFileError(null);
    const hasGetUserMedia =
      typeof navigator !== 'undefined' &&
      (Boolean(navigator.mediaDevices?.getUserMedia) ||
        Boolean((navigator as unknown as { webkitGetUserMedia?: unknown }).webkitGetUserMedia));
    if (!hasGetUserMedia) {
      cameraFallbackInputRef.current?.click();
      return;
    }
    void startLiveCamera(camFacingMode);
  };

  const handleSwitchCamera = () => {
    const nextMode = camFacingMode === 'user' ? 'environment' : 'user';
    setCamFacingMode(nextMode);
    if (!camActive) return;
    if (isMobileCameraDevice()) {
      void startLiveCamera(nextMode);
      return;
    }
    void resolveNextDesktopCameraDeviceId(streamRef.current).then((nextDeviceId) => {
      void startLiveCamera(nextMode, nextDeviceId);
    });
  };

  const handleCaptureFrame = () => {
    const video = videoRef.current;
    if (!video || video.readyState < 2 || video.videoWidth === 0) {
      setCamError({
        title: 'Kamera Belum Siap',
        message: 'Tunggu hingga gambar kamera tampil jelas lalu ketuk Ambil Foto.',
      });
      return;
    }
    const maxDim = 960;
    let targetW = video.videoWidth || 640;
    let targetH = video.videoHeight || 480;
    if (targetW > maxDim || targetH > maxDim) {
      if (targetW >= targetH) {
        targetH = Math.round((targetH * maxDim) / targetW);
        targetW = maxDim;
      } else {
        targetW = Math.round((targetW * maxDim) / targetH);
        targetH = maxDim;
      }
    }
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, targetW);
    canvas.height = Math.max(1, targetH);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const compressed = canvas.toDataURL('image/jpeg', 0.8);
    onChange(compressed);
    setPhotoLabel(`kamera-izin-${Date.now()}.jpg`);
    setFileError(null);
    stopLiveCamera();
    setShowCameraModal(false);
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setFileError('File yang dipilih harus berupa gambar (JPG/PNG/WEBP).');
      return;
    }
    setIsProcessingFile(true);
    setFileError(null);
    try {
      const compressed = await compressPermitPhotoFile(file);
      onChange(compressed);
      setPhotoLabel(file.name || 'foto-izin.jpg');
    } catch (err: any) {
      setFileError(err?.message || 'Gagal memproses foto.');
    } finally {
      setIsProcessingFile(false);
    }
  };

  const primaryBtnCls =
    accent === 'blue'
      ? 'bg-blue-600 hover:bg-blue-700 text-white'
      : 'bg-indigo-600 hover:bg-indigo-700 text-white';

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
          {label} {required && <span className="text-red-500">*</span>}
        </label>
        {value ? (
          <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-600 dark:text-emerald-400">
            <CheckCircle2 className="w-3.5 h-3.5" />
            <span>Foto Siap</span>
          </span>
        ) : existingPhotoUrl ? (
          <span className="text-[11px] font-semibold text-slate-500">Foto lama tersimpan</span>
        ) : required ? (
          <span className="text-[11px] font-bold text-amber-600 dark:text-amber-400">Wajib Dilengkapi</span>
        ) : null}
      </div>

      <p className="text-[11px] text-slate-500 dark:text-slate-400">{helperText}</p>

      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        onChange={handleFileChange}
        className="hidden"
        disabled={disabled}
      />
      <input
        ref={cameraFallbackInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        onChange={handleFileChange}
        className="hidden"
        disabled={disabled}
      />

      {value ? (
        <div className="p-3 rounded-2xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 flex items-center gap-3">
          <img
            src={value}
            alt="Preview foto pengajuan"
            className="w-20 h-20 object-cover rounded-xl border border-slate-200 dark:border-slate-700 bg-white shrink-0"
          />
          <div className="flex-1 min-w-0 space-y-2">
            <div className="text-xs font-semibold text-slate-800 dark:text-slate-200 truncate">
              {photoLabel || 'Foto pengajuan siap diunggah'}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleOpenCamera}
                disabled={disabled || isProcessingFile}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 cursor-pointer"
              >
                <Camera className="w-3.5 h-3.5" />
                <span>Foto Ulang</span>
              </button>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={disabled || isProcessingFile}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 cursor-pointer"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>Ganti File</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  onChange('');
                  setPhotoLabel('');
                }}
                disabled={disabled || isProcessingFile}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-red-50 hover:bg-red-100 dark:bg-red-950/40 text-red-600 dark:text-red-400 text-[11px] font-semibold cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Hapus</span>
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-2.5">
          <button
            type="button"
            onClick={handleOpenCamera}
            disabled={disabled || isProcessingFile}
            className={`flex items-center justify-center gap-2 py-2.5 px-3 min-h-[42px] rounded-xl text-xs font-bold shadow-xs transition cursor-pointer disabled:opacity-50 ${primaryBtnCls}`}
          >
            {isProcessingFile ? <Loader2 className="w-4 h-4 animate-spin" /> : <Camera className="w-4 h-4" />}
            <span>Ambil Kamera</span>
          </button>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={disabled || isProcessingFile}
            className="flex items-center justify-center gap-2 py-2.5 px-3 min-h-[42px] rounded-xl text-xs font-bold bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 transition cursor-pointer disabled:opacity-50"
          >
            <ImageIcon className="w-4 h-4" />
            <span>Upload Foto</span>
          </button>
        </div>
      )}

      {fileError && (
        <div className="flex items-center gap-1.5 text-xs text-red-600 dark:text-red-400">
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          <span>{fileError}</span>
        </div>
      )}

      {showCameraModal && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/75 backdrop-blur-xs p-3 sm:p-4">
          <div className="w-full max-w-md rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Camera className="w-4 h-4 text-indigo-600" />
                <span className="text-sm font-bold text-slate-900 dark:text-white">
                  Ambil Foto Pengajuan Izin
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  stopLiveCamera();
                  setShowCameraModal(false);
                }}
                className="p-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 cursor-pointer"
                aria-label="Tutup kamera"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 space-y-3">
              <div className="relative w-full overflow-hidden rounded-2xl bg-slate-950">
                <CameraPreviewStage
                  videoRef={videoRef}
                  stream={camStream}
                  isActive={camActive}
                  showGuideFrame={false}
                  mirrorPreview={camFacingMode === 'user'}
                  maxHeightClass="h-[280px] sm:h-[320px]"
                  needsPlayTap={camNeedsPlayTap}
                  onNeedsPlayTapChange={setCamNeedsPlayTap}
                  onTapToPlay={() => {
                    if (videoRef.current && streamRef.current) {
                      void attachStreamToVideo(videoRef.current, streamRef.current).then((res) => {
                        setCamNeedsPlayTap(res.needsUserTapToPlay);
                      });
                    }
                  }}
                >
                  {camRequesting && !camError && (
                    <div className="absolute inset-0 flex flex-col items-center justify-center bg-slate-950/75 text-white gap-2">
                      <Loader2 className="w-7 h-7 animate-spin text-indigo-400" />
                      <span className="text-xs font-semibold">Membuka kamera...</span>
                    </div>
                  )}
                </CameraPreviewStage>
                {camError && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center bg-slate-950/90 p-5 text-center text-white space-y-2">
                    <AlertCircle className="w-8 h-8 text-amber-400" />
                    <div className="text-sm font-bold">{camError.title}</div>
                    <div className="text-xs text-slate-300 max-w-xs">{camError.message}</div>
                    <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
                      {camError.isBlockedInIframe && typeof window !== 'undefined' && (
                        <a
                          href={window.location.href}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="px-3.5 py-2 rounded-xl bg-blue-600 text-xs font-bold text-white cursor-pointer"
                        >
                          Buka di Tab Baru
                        </a>
                      )}
                      <button
                        type="button"
                        onClick={() => void startLiveCamera(camFacingMode)}
                        className="px-3.5 py-2 rounded-xl bg-indigo-600 text-xs font-bold text-white cursor-pointer"
                      >
                        Coba Lagi
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          stopLiveCamera();
                          setShowCameraModal(false);
                          cameraFallbackInputRef.current?.click();
                        }}
                        className="px-3.5 py-2 rounded-xl bg-slate-800 text-xs font-bold text-slate-200 cursor-pointer"
                      >
                        Pilih File Foto
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {videoDevices.length > 1 && (
                <select
                  aria-label="Pilih kamera laptop/perangkat"
                  value={activeDeviceId}
                  onChange={(e) => {
                    const chosenId = e.target.value;
                    if (chosenId) {
                      void startLiveCamera(camFacingMode, chosenId);
                    }
                  }}
                  className="w-full px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200"
                >
                  {videoDevices.map((dev, idx) => (
                    <option key={dev.deviceId} value={dev.deviceId}>
                      {dev.label || `Kamera ${idx + 1}`}
                    </option>
                  ))}
                </select>
              )}

              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={handleSwitchCamera}
                  disabled={!camActive || camRequesting}
                  className="inline-flex items-center gap-1.5 px-3 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 text-xs font-bold text-slate-700 dark:text-slate-200 disabled:opacity-50 cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Ganti Kamera</span>
                </button>
                <button
                  type="button"
                  onClick={handleCaptureFrame}
                  disabled={!camActive || camRequesting || Boolean(camError)}
                  className={`inline-flex items-center gap-1.5 px-5 py-2.5 rounded-xl text-xs font-bold shadow cursor-pointer disabled:opacity-50 ${primaryBtnCls}`}
                >
                  <Camera className="w-4 h-4" />
                  <span>Ambil Foto</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
