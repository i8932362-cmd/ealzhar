import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import * as XLSX from 'xlsx';
import {
  Camera,
  CheckCircle2,
  AlertCircle,
  Briefcase,
  History,
  FileText,
  Navigation,
  RefreshCw,
  RotateCcw,
  ArrowLeft,
  Calendar,
  ChevronLeft,
  ChevronRight,
  Download,
  ShieldCheck,
  UserCheck,
  Clock,
  Filter,
} from 'lucide-react';
import confetti from 'canvas-confetti';
import { useAuth } from '../../context/AuthContext.tsx';
import { useSync } from '../../context/SyncContext.tsx';
import { TeacherAttendance, SchoolLocation, Teacher } from '../../types/index.ts';
import { gasGet, gasPost, getWibTodayStr } from '../../lib/api.ts';
import {
  formatWibTime24,
  getNextUpcomingSessionForType,
  getTeacherTeladanCutoff,
  isCheckoutSession,
  isHhMmInSessionWindow,
  isOvertimeCheckoutSession,
  isSessionInCheckoutMode,
  normalizeHhMm24,
  resolveTeacherCheckoutStatus,
  sortSessions,
} from '../../lib/sessions.ts';
import { CameraPreviewStage } from '../common/CameraPreviewStage.tsx';
import { PermitPhotoCapture } from '../common/PermitPhotoCapture.tsx';
import { DriveImage } from '../common/DriveImage.tsx';
import {
  loadFaceDetectionModels,
  areFaceModelsLoaded,
  acquireCameraStream,
  attachStreamToVideo,
  stopMediaStreamSafely,
  attachCameraResumeListeners,
  detectFacesInVideo,
  detectSingleFaceDescriptor,
  findBestFaceMatch,
  parseCameraError,
  isMobileCameraDevice,
  resolveNextDesktopCameraDeviceId,
  listVideoInputDevices,
  getStreamDeviceInfo,
} from '../../lib/faceDetection.ts';
import {
  acquireAccurateLocation,
  evaluateGeofence,
  GpsReading,
  GPS_INACCURATE_MESSAGE,
  MAX_GPS_AGE_MS,
} from '../../lib/geolocation.ts';
import { playSuccessChime, playErrorBeep, speakIndonesian, primeAudioAndTts } from '../../lib/soundEffects.ts';

export interface TeacherAttendanceViewProps {
  onReturnToPortal?: () => void;
}

function shiftUtcDate(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return dateStr;
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().split('T')[0];
}

function shiftMonthDate(dateStr: string, deltaMonths: number): string {
  const [y, m] = dateStr.split('-').map(Number);
  if (!y || !m) return dateStr;
  const dt = new Date(Date.UTC(y, m - 1 + deltaMonths, 1));
  return dt.toISOString().split('T')[0];
}

function getWeekBounds(dateStr: string): { start: string; end: string } {
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return { start: dateStr, end: dateStr };
  const dt = new Date(Date.UTC(y, m - 1, d));
  const diffToMon = (dt.getUTCDay() + 6) % 7;
  const start = new Date(dt);
  start.setUTCDate(dt.getUTCDate() - diffToMon);
  const end = new Date(start);
  end.setUTCDate(start.getUTCDate() + 6);
  return {
    start: start.toISOString().split('T')[0],
    end: end.toISOString().split('T')[0],
  };
}

function formatIndoShort(dateStr: string): string {
  if (!dateStr) return '-';
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return dateStr;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toLocaleDateString('id-ID', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

export const TeacherAttendanceView: React.FC<TeacherAttendanceViewProps> = ({ onReturnToPortal }) => {
  const { user } = useAuth();
  const {
    settings,
    locations,
    teachers,
    faceTemplates,
    sessions,
    activeTeacherSession,
    wibNowHhMm,
    serverVersion,
    serverDate,
    notifyFaceDatabaseChanged,
  } = useSync();

  const teacherSessions = useMemo(
    () => sortSessions(sessions.filter((s) => s.targetType === 'teacher')),
    [sessions]
  );

  const nextTeacherSession = useMemo(
    () => (activeTeacherSession ? null : getNextUpcomingSessionForType(sessions, 'teacher', wibNowHhMm)),
    [sessions, activeTeacherSession, wibNowHhMm]
  );

  // Location state (multi-sample high-accuracy GPS, non-cached)
  const [gpsLoading, setGpsLoading] = useState<boolean>(true);
  const [gpsProgress, setGpsProgress] = useState<{ sampleCount: number; bestAccuracy: number } | null>(null);
  const [gpsReading, setGpsReading] = useState<GpsReading | null>(null);
  const [gpsError, setGpsError] = useState<string | null>(null);
  const gpsAbortRef = useRef<AbortController | null>(null);

  // Camera & Face state (instant open without loading screen)
  const [isCameraActive, setIsCameraActive] = useState<boolean>(false);
  const [isRequestingCamera, setIsRequestingCamera] = useState<boolean>(true);
  const [videoAspect, setVideoAspect] = useState<number>(4 / 3);
  const [modelStatus, setModelStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>(() =>
    areFaceModelsLoaded() ? 'ready' : 'idle'
  );
  const [facingMode, setFacingMode] = useState<'user' | 'environment'>('user');
  const [mirrorPreview, setMirrorPreview] = useState<boolean>(true);
  const [needsPlayTap, setNeedsPlayTap] = useState<boolean>(false);
  const [activeStream, setActiveStream] = useState<MediaStream | null>(null);
  const [videoDevices, setVideoDevices] = useState<MediaDeviceInfo[]>([]);
  const [activeDeviceId, setActiveDeviceId] = useState<string>('');
  const mirrorPreviewRef = useRef<boolean>(true);
  mirrorPreviewRef.current = mirrorPreview;
  const [cameraError, setCameraError] = useState<{
    title: string;
    message: string;
    needsTapToRequest?: boolean;
    isBlockedInIframe?: boolean;
  } | null>(null);
  const [matchedTeacherInFrame, setMatchedTeacherInFrame] = useState<{ name: string; nip: string } | null>(null);
  const [hasFaceInFrame, setHasFaceInFrame] = useState<boolean>(false);
  const [earlyCheckoutAutoEnabled, setEarlyCheckoutAutoEnabled] = useState<boolean>(false);
  const [liveClock24, setLiveClock24] = useState<string>(() => formatWibTime24(new Date(), true));

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const animFrameRef = useRef<number | null>(null);
  const isDetectingRef = useRef<boolean>(false);
  const lastDetectTimeRef = useRef<number>(0);
  const consecutiveMatchRef = useRef<{ personId: string; count: number }>({ personId: '', count: 0 });
  const isSubmittingRef = useRef<boolean>(false);
  const autoTriggeredSessionRef = useRef<string | null>(null);
  const mountedRef = useRef<boolean>(true);
  const cameraExpectedActiveRef = useRef<boolean>(true);
  const facingModeRef = useRef<'user' | 'environment'>('user');
  facingModeRef.current = facingMode;

  const todayStr = serverDate || getWibTodayStr();
  const [history, setHistory] = useState<TeacherAttendance[]>([]);
  const [teacherDisplayName, setTeacherDisplayName] = useState<string>('');
  const [teacherDisplayNip, setTeacherDisplayNip] = useState<string>('');
  const [selectedDate, setSelectedDate] = useState<string>(todayStr);
  const [recapMode, setRecapMode] = useState<'daily' | 'weekly' | 'monthly' | 'range' | 'all'>('daily');
  const [sessionFilter, setSessionFilter] = useState<string>(
    () => activeTeacherSession?.id || teacherSessions[0]?.id || 'TANPA_SESI'
  );

  useEffect(() => {
    const validIds = new Set(teacherSessions.map((s) => s.id));
    if (sessionFilter === 'TANPA_SESI' || validIds.has(sessionFilter)) return;
    setSessionFilter(activeTeacherSession?.id || teacherSessions[0]?.id || 'TANPA_SESI');
  }, [teacherSessions, activeTeacherSession?.id, sessionFilter]);
  const [rangeStartDate, setRangeStartDate] = useState<string>(() => shiftUtcDate(todayStr, -6));
  const [rangeEndDate, setRangeEndDate] = useState<string>(todayStr);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  // Resolve logged-in teacher profile from synced Teachers list
  const myTeacher = useMemo(() => {
    if (!user) return undefined;
    const userNip = String(user.nip || '').trim();
    const userEmail = String(user.email || '').trim().toLowerCase();
    const userName = String(user.name || '').trim().toLowerCase();
    return teachers.find(
      (t) =>
        t.isActive &&
        ((user.teacherId && t.id === user.teacherId) ||
          (userNip && String(t.nip || '').trim() === userNip) ||
          (userEmail && String(t.email || '').trim().toLowerCase() === userEmail) ||
          (userName && String(t.name || '').trim().toLowerCase() === userName))
    );
  }, [teachers, user]);

  const teacherFaceTemplates = useMemo(() => {
    return faceTemplates.filter(
      (f) => f.personType === 'teacher' && Array.isArray(f.descriptor) && f.descriptor.length > 0
    );
  }, [faceTemplates]);

  const myFaceTemplate = useMemo(() => {
    const candidateIds = new Set<string>();
    if (myTeacher?.id) candidateIds.add(myTeacher.id);
    if (user?.teacherId) candidateIds.add(user.teacherId);
    if (user?.id) candidateIds.add(user.id);
    if (candidateIds.size === 0) return undefined;
    return teacherFaceTemplates.find((f) => candidateIds.has(f.personId));
  }, [teacherFaceTemplates, myTeacher, user]);

  const [showPermitModal, setShowPermitModal] = useState<boolean>(false);
  const [permitType, setPermitType] = useState<'Izin' | 'Sakit'>('Izin');
  const [permitDate, setPermitDate] = useState<string>(todayStr);
  const [permitNotes, setPermitNotes] = useState<string>('');
  const [permitPhotoDataUrl, setPermitPhotoDataUrl] = useState<string>('');
  const [permitError, setPermitError] = useState<string | null>(null);
  const [previewPermitPhoto, setPreviewPermitPhoto] = useState<{ src: string; title: string } | null>(null);

  useEffect(() => {
    if (showPermitModal) {
      setPermitDate(todayStr);
      setPermitError(null);
    } else {
      setPermitPhotoDataUrl('');
      setPermitError(null);
    }
  }, [showPermitModal, todayStr]);

  const loadTeacherHistory = useCallback(async () => {
    if (!user) return;
    try {
      const res = await gasGet<TeacherAttendance[]>('teacherHistory', {
        userId: user.id,
        teacherId: user.teacherId || myTeacher?.id || '',
        userNip: user.nip || myTeacher?.nip || '',
        userEmail: user.email || myTeacher?.email || '',
        userName: user.name || myTeacher?.name || '',
      });
      if (res.success && Array.isArray(res.data)) {
        setHistory(res.data);
      }
      if (res.teacherName) setTeacherDisplayName(String(res.teacherName));
      if (res.teacherNip) setTeacherDisplayNip(String(res.teacherNip));
    } catch (err) {
      console.error('Error loading teacher history:', err);
    }
  }, [user, myTeacher]);

  useEffect(() => {
    void loadTeacherHistory();
  }, [loadTeacherHistory, serverVersion]);

  const requestLocation = useCallback(() => {
    if (gpsAbortRef.current) {
      gpsAbortRef.current.abort();
    }
    const controller = new AbortController();
    gpsAbortRef.current = controller;

    setGpsLoading(true);
    setGpsError(null);
    setGpsProgress(null);

    acquireAccurateLocation({
      stabilizeWindowMs: 6000,
      timeoutMs: 15000,
      targetAccuracyMeters: 20,
      signal: controller.signal,
      onProgress: (info) => {
        if (!controller.signal.aborted && mountedRef.current) {
          setGpsProgress(info);
        }
      },
    })
      .then((reading) => {
        if (controller.signal.aborted || !mountedRef.current) return;
        setGpsReading(reading);
        setGpsLoading(false);
      })
      .catch((err: any) => {
        if (controller.signal.aborted || !mountedRef.current) return;
        if (err?.message === 'Permintaan lokasi dibatalkan.') return;
        setGpsLoading(false);
        setGpsError(
          err?.message || 'Gagal mendapatkan lokasi GPS. Pastikan izin lokasi aktif dan coba di area terbuka.'
        );
      });
  }, []);

  useEffect(() => {
    requestLocation();
    return () => {
      if (gpsAbortRef.current) {
        gpsAbortRef.current.abort();
      }
    };
  }, [requestLocation]);

  const geofenceEval = useMemo(
    () => evaluateGeofence(gpsReading, locations),
    [gpsReading, locations]
  );
  const currentCoords = geofenceEval.userCoords;
  const nearestLocation = useMemo(() => {
    if (!geofenceEval.nearestLocation || geofenceEval.distanceMeters === null) return null;
    return {
      location: geofenceEval.nearestLocation,
      distanceMeters: geofenceEval.distanceMeters,
    };
  }, [geofenceEval]);

  // Keep strict 24-hour WIB clock updated every 1s
  useEffect(() => {
    const timer = window.setInterval(() => {
      setLiveClock24(formatWibTime24(new Date(), true));
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  // Sessionless Izin / Sakit for today applies independently of any session
  const todayPermitRecord = useMemo(
    () =>
      history.find(
        (h) =>
          h.date === todayStr &&
          (h.status === 'Izin' || h.status === 'Sakit') &&
          !h.sessionId
      ),
    [history, todayStr]
  );

  // Overtime fallback: if outside any scheduled teacher session, check if teacher has an open
  // check-in record today (timeIn without timeOut) so they can still check out ("Pulang", never "Terlambat").
  const overtimeOpenSession = useMemo(() => {
    if (activeTeacherSession || todayPermitRecord) return null;
    const openRec = history.find(
      (h) =>
        h.date === todayStr &&
        Boolean(h.timeIn) &&
        !h.timeOut &&
        h.status !== 'Izin' &&
        h.status !== 'Sakit' &&
        Boolean(h.sessionId)
    );
    if (!openRec) return null;
    return teacherSessions.find((s) => String(s.id) === String(openRec.sessionId) && s.isActive !== false) || null;
  }, [activeTeacherSession, todayPermitRecord, history, todayStr, teacherSessions]);

  const effectiveTeacherSession = activeTeacherSession || overtimeOpenSession;
  const isOvertimeTeacherCheckout = useMemo(() => {
    if (!effectiveTeacherSession) return false;
    if (overtimeOpenSession && !activeTeacherSession) return true;
    return isOvertimeCheckoutSession(effectiveTeacherSession, wibNowHhMm);
  }, [effectiveTeacherSession, overtimeOpenSession, activeTeacherSession, wibNowHhMm]);

  // Reset per-session automation state when active teacher session switches automatically
  useEffect(() => {
    autoTriggeredSessionRef.current = null;
    consecutiveMatchRef.current = { personId: '', count: 0 };
    setEarlyCheckoutAutoEnabled(false);
  }, [effectiveTeacherSession?.id]);

  // Strict per-session isolation for check-in/out; sessionless Izin/Sakit also counts for today
  const todayRecord = useMemo(() => {
    if (todayPermitRecord) return todayPermitRecord;
    if (!effectiveTeacherSession) return undefined;
    return history.find(
      (h) => h.date === todayStr && String(h.sessionId || '') === String(effectiveTeacherSession.id)
    );
  }, [history, todayStr, effectiveTeacherSession, todayPermitRecord]);

  const checkOutTime = useMemo(() => {
    if (!effectiveTeacherSession) return normalizeHhMm24(settings?.checkOutTime, '15:00');
    if (isCheckoutSession(effectiveTeacherSession)) {
      return effectiveTeacherSession.startTime;
    }
    const adminCo = normalizeHhMm24(settings?.checkOutTime, '');
    if (
      adminCo &&
      effectiveTeacherSession.sessionMode !== 'checkIn' &&
      isHhMmInSessionWindow(adminCo, effectiveTeacherSession.startTime, effectiveTeacherSession.endTime)
    ) {
      return adminCo;
    }
    return effectiveTeacherSession.endTime || adminCo || '15:00';
  }, [effectiveTeacherSession, settings?.checkOutTime]);

  const isCheckoutMode = useMemo(() => {
    if (!effectiveTeacherSession) return false;
    if (isOvertimeTeacherCheckout) return true;
    return isSessionInCheckoutMode(effectiveTeacherSession, settings?.checkOutTime, wibNowHhMm);
  }, [effectiveTeacherSession, isOvertimeTeacherCheckout, settings?.checkOutTime, wibNowHhMm]);

  const teladanCutoffLabel = useMemo(
    () => getTeacherTeladanCutoff(effectiveTeacherSession, settings?.checkOutTime),
    [effectiveTeacherSession, settings?.checkOutTime]
  );

  const predictedCheckoutStatus = useMemo(
    () =>
      resolveTeacherCheckoutStatus(
        effectiveTeacherSession,
        settings?.checkOutTime,
        wibNowHhMm,
        isOvertimeTeacherCheckout
      ),
    [effectiveTeacherSession, settings?.checkOutTime, wibNowHhMm, isOvertimeTeacherCheckout]
  );

  const activeAutoSession: 'outsideSession' | 'checkIn' | 'checkOut' | 'waitingCheckOut' | 'completed' =
    useMemo(() => {
      if (todayPermitRecord) return 'completed';
      if (!effectiveTeacherSession) return 'outsideSession';
      if (
        todayRecord &&
        (todayRecord.status === 'Izin' || todayRecord.status === 'Sakit' || todayRecord.timeOut)
      ) {
        return 'completed';
      }
      if (isCheckoutMode) {
        return 'checkOut';
      }
      if (!todayRecord) return 'checkIn';
      if (todayRecord.timeIn) {
        return wibNowHhMm >= checkOutTime || earlyCheckoutAutoEnabled ? 'checkOut' : 'waitingCheckOut';
      }
      return 'checkIn';
    }, [
      todayPermitRecord,
      effectiveTeacherSession,
      todayRecord,
      isCheckoutMode,
      wibNowHhMm,
      checkOutTime,
      earlyCheckoutAutoEnabled,
    ]);

  const activeLocationsCount = useMemo(() => locations.filter((l) => l.isActive).length, [locations]);
  const isInsideRadius =
    activeLocationsCount === 0 || (!gpsLoading && !gpsError && Boolean(gpsReading) && geofenceEval.isValid);

  // Refs synced for real-time face detection loop
  const stateRef = useRef({
    myTeacher,
    myFaceTemplate,
    teacherFaceTemplates,
    teachers,
    user,
    activeTeacherSession: effectiveTeacherSession,
    activeAutoSession,
    isInsideRadius,
    activeLocationsCount,
    gpsLoading,
    gpsError,
  });
  stateRef.current = {
    myTeacher,
    myFaceTemplate,
    teacherFaceTemplates,
    teachers,
    user,
    activeTeacherSession: effectiveTeacherSession,
    activeAutoSession,
    isInsideRadius,
    activeLocationsCount,
    gpsLoading,
    gpsError,
  };

  useEffect(() => {
    mountedRef.current = true;
    if (areFaceModelsLoaded()) {
      setModelStatus('ready');
    } else {
      setModelStatus('loading');
      loadFaceDetectionModels()
        .then((ok) => {
          if (mountedRef.current) setModelStatus(ok ? 'ready' : 'error');
        })
        .catch(() => {
          if (mountedRef.current) setModelStatus('error');
        });
    }

    void startCamera();
    primeAudioAndTts();
    const unlockAudio = () => primeAudioAndTts();
    window.addEventListener('pointerdown', unlockAudio, { passive: true });
    window.addEventListener('keydown', unlockAudio, { passive: true });

    const detachResumeListeners = attachCameraResumeListeners({
      getStream: () => streamRef.current,
      getVideo: () => videoRef.current,
      isCameraExpectedActive: () => mountedRef.current && cameraExpectedActiveRef.current,
      onNeedRestart: () => {
        if (mountedRef.current && cameraExpectedActiveRef.current) {
          void startCamera(facingModeRef.current);
        }
      },
    });

    return () => {
      mountedRef.current = false;
      window.removeEventListener('pointerdown', unlockAudio);
      window.removeEventListener('keydown', unlockAudio);
      detachResumeListeners();
      stopCamera();
    };
  }, []);

  // Submit Check-In or Check-Out (NO photo captured or saved — stores only nama & nip on server)
  const submitAttendanceDirect = useCallback(
    async (
      actionType: 'checkIn' | 'checkOut',
      options?: {
        skipSingleFrameVerify?: boolean;
        matchedTeacher?: Teacher;
      }
    ) => {
      if (isSubmittingRef.current) return;
      isSubmittingRef.current = true;
      setIsSubmitting(true);
      setFeedback(null);

      try {
        if (!effectiveTeacherSession) {
          playErrorBeep();
          speakIndonesian('Di luar jam sesi presensi guru yang aktif');
          setFeedback({
            type: 'error',
            message: nextTeacherSession
              ? `Di luar jam sesi guru (${wibNowHhMm} WIB). Sesi berikutnya "${nextTeacherSession.name}" otomatis dibuka pukul ${nextTeacherSession.startTime}–${nextTeacherSession.endTime} WIB.`
              : `Di luar jam sesi presensi guru (${wibNowHhMm} WIB). Belum ada sesi guru aktif saat ini.`,
          });
          return;
        }

        const effectiveAction: 'checkIn' | 'checkOut' = isCheckoutMode ? 'checkOut' : actionType;

        // 1. Verify GPS freshness, accuracy, and radius strictly
        if (activeLocationsCount > 0) {
          if (gpsLoading) {
            playErrorBeep();
            setFeedback({
              type: 'error',
              message: 'Sedang menstabilkan pembacaan GPS perangkat Anda. Mohon tunggu sebentar lalu coba kembali.',
            });
            return;
          }
          if (gpsError || !gpsReading) {
            playErrorBeep();
            setFeedback({
              type: 'error',
              message: gpsError || GPS_INACCURATE_MESSAGE,
            });
            return;
          }
          const latestEval = evaluateGeofence(gpsReading, locations);
          if (Date.now() - gpsReading.timestamp > MAX_GPS_AGE_MS) {
            playErrorBeep();
            setFeedback({
              type: 'error',
              message: 'Pembacaan GPS sudah terlalu lama. Tekan tombol PERBARUI LOKASI untuk mengambil GPS terbaru.',
            });
            return;
          }
          if (latestEval.status === 'TIDAK AKURAT') {
            playErrorBeep();
            setFeedback({
              type: 'error',
              message: latestEval.message || GPS_INACCURATE_MESSAGE,
            });
            return;
          }
          if (latestEval.status === 'DI LUAR AREA') {
            playErrorBeep();
            setFeedback({
              type: 'error',
              message: latestEval.message,
            });
            return;
          }
        }

        // 2. Strict biometric face matching against Teacher FaceTemplates
        const mustVerifyFace = Boolean(myFaceTemplate) || teacherFaceTemplates.length > 0;
        let faceVerified = Boolean(options?.skipSingleFrameVerify);

        if (!faceVerified) {
          if (mustVerifyFace && (!isCameraActive || !videoRef.current)) {
            playErrorBeep();
            setFeedback({
              type: 'error',
              message: 'Kamera wajib diaktifkan untuk mencocokkan wajah dengan database wajah guru.',
            });
            return;
          }

          if (isCameraActive && videoRef.current) {
            const descriptor = await detectSingleFaceDescriptor(videoRef.current);
            if (!descriptor) {
              playErrorBeep();
              setFeedback({
                type: 'error',
                message: 'Wajah tidak terdeteksi jelas pada kamera. Hadapkan wajah tegak ke kamera.',
              });
              return;
            }

            if (myFaceTemplate) {
              const match = findBestFaceMatch(descriptor, [myFaceTemplate]);
              if (!match || !match.isMatch) {
                playErrorBeep();
                setFeedback({
                  type: 'error',
                  message: `Wajah tidak cocok dengan data wajah biometrik milik ${myTeacher?.name || user?.name}. Presensi ditolak.`,
                });
                return;
              }
              faceVerified = true;
            } else if (teacherFaceTemplates.length > 0) {
              const match = findBestFaceMatch(descriptor, teacherFaceTemplates);
              if (!match || !match.isMatch) {
                playErrorBeep();
                setFeedback({
                  type: 'error',
                  message: 'Wajah tidak cocok dengan database biometrik guru yang terdaftar.',
                });
                return;
              }
              faceVerified = true;
            }
          }
        }

        const resolvedTeacher = options?.matchedTeacher || myTeacher;

        // 3. Submit attendance (nama & nip only, ZERO photoBase64, strict per-session isolation)
        const res = await gasPost<{
          attendance: TeacherAttendance;
          isCheckout?: boolean;
          isTeladan?: boolean;
        }>('teacherAttendance', {
          actionType: effectiveAction,
          sessionId: effectiveTeacherSession.id,
          teacherId: resolvedTeacher?.id || user?.id,
          teacherName: resolvedTeacher?.name || user?.name,
          teacherNip: resolvedTeacher?.nip || user?.nip || teacherDisplayNip || '',
          teacherEmail: resolvedTeacher?.email || user?.email || '',
          userId: user?.id,
          faceVerified,
          latitude: currentCoords?.lat,
          longitude: currentCoords?.lng,
          distanceMeters: geofenceEval.distanceMeters ?? undefined,
          accuracyMeters: geofenceEval.accuracyMeters ?? undefined,
          gpsTimestamp: gpsReading?.timestamp,
          gpsAgeMs: gpsReading ? Math.max(0, Date.now() - gpsReading.timestamp) : undefined,
        });

        if (res.success) {
          const confirmedTeladan =
            res.attendance?.status === 'Teladan' || Boolean((res as any).isTeladan);
          const confirmedCheckout =
            effectiveAction === 'checkOut' ||
            Boolean((res as any).isCheckout) ||
            res.attendance?.status === 'Pulang' ||
            confirmedTeladan;
          const resolvedName = resolvedTeacher?.name || user?.name || 'guru';
          playSuccessChime();
          speakIndonesian(
            confirmedTeladan
              ? `Presensi pulang ${effectiveTeacherSession.name} berhasil untuk ${resolvedName}, status guru teladan`
              : confirmedCheckout
                ? `Presensi pulang ${effectiveTeacherSession.name} berhasil untuk ${resolvedName}`
                : `Presensi masuk ${effectiveTeacherSession.name} berhasil untuk ${resolvedName}, ${
                    res.attendance?.status === 'Terlambat' ? 'terlambat' : 'tepat waktu'
                  }`
          );
          confetti({ particleCount: 70, spread: 60 });
          setFeedback({
            type: 'success',
            message:
              res.message ||
              (confirmedTeladan
                ? `Presensi pulang ${effectiveTeacherSession.name} dicatat sebagai Guru Teladan.`
                : confirmedCheckout
                  ? `Presensi pulang ${effectiveTeacherSession.name} berhasil dicatat.`
                  : `Presensi masuk ${effectiveTeacherSession.name} berhasil dicatat.`),
          });
          stopCamera();
          await notifyFaceDatabaseChanged();
          await loadTeacherHistory();
        } else {
          playErrorBeep();
          setFeedback({ type: 'error', message: res.error || 'Gagal memproses presensi.' });
        }
      } catch (err: any) {
        playErrorBeep();
        setFeedback({ type: 'error', message: err?.message || 'Terjadi kesalahan sistem.' });
      } finally {
        isSubmittingRef.current = false;
        setIsSubmitting(false);
      }
    },
    [
      effectiveTeacherSession,
      isCheckoutMode,
      nextTeacherSession,
      wibNowHhMm,
      activeLocationsCount,
      gpsLoading,
      gpsError,
      gpsReading,
      locations,
      geofenceEval,
      myFaceTemplate,
      teacherFaceTemplates,
      isCameraActive,
      myTeacher,
      user,
      teacherDisplayNip,
      currentCoords,
      notifyFaceDatabaseChanged,
      loadTeacherHistory,
    ]
  );

  const submitAttendanceRef = useRef(submitAttendanceDirect);
  submitAttendanceRef.current = submitAttendanceDirect;

  const startDetectionLoop = () => {
    if (animFrameRef.current) {
      cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = null;
    }

    const runFrame = () => {
      if (!videoRef.current || !canvasRef.current || videoRef.current.paused || videoRef.current.ended) {
        animFrameRef.current = requestAnimationFrame(runFrame);
        return;
      }

      const video = videoRef.current;
      const canvas = canvasRef.current;
      const now = performance.now();

      if (video.videoWidth > 0 && video.videoHeight > 0) {
        if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
        }

        if (areFaceModelsLoaded() && !isDetectingRef.current && now - lastDetectTimeRef.current >= 140) {
          isDetectingRef.current = true;
          lastDetectTimeRef.current = now;

          detectFacesInVideo(video)
            .then((detections) => {
              const ctx = canvas.getContext('2d');
              const snap = stateRef.current;
              const templatesToCheck = snap.myFaceTemplate
                ? [snap.myFaceTemplate]
                : snap.teacherFaceTemplates;

              if (ctx) {
                ctx.clearRect(0, 0, canvas.width, canvas.height);

                if (detections.length > 0) {
                  setHasFaceInFrame(true);
                  const primary = detections[0];
                  const match = findBestFaceMatch(primary.descriptor, templatesToCheck);

                  let label = 'Wajah Tidak Cocok';
                  let isMatched = false;
                  let matchedObj: Teacher | undefined = snap.myTeacher;

                  if (match && match.isMatch) {
                    const confPct = Math.round(Math.max(0, 1 - match.distance) * 100);
                    const foundT = snap.teachers.find((t) => t.id === match.personId && t.isActive);
                    if (foundT) {
                      matchedObj = foundT;
                      label = `✓ ${foundT.name} (${confPct}%)`;
                      isMatched = true;
                    } else if (snap.myTeacher) {
                      label = `✓ ${snap.myTeacher.name} (${confPct}%)`;
                      isMatched = true;
                    }
                  }

                  detections.forEach((det) => {
                    const { box } = det;
                    const drawX = mirrorPreviewRef.current
                      ? Math.max(0, canvas.width - (box.x + box.width))
                      : box.x;
                    const color = isMatched ? '#10b981' : '#f59e0b';
                    ctx.lineWidth = 3;
                    ctx.strokeStyle = color;
                    ctx.strokeRect(drawX, box.y, box.width, box.height);

                    // Corner accents matching biometric frame
                    const corner = Math.min(20, box.width * 0.22, box.height * 0.22);
                    ctx.lineWidth = 5;
                    ctx.beginPath();
                    ctx.moveTo(drawX, box.y + corner);
                    ctx.lineTo(drawX, box.y);
                    ctx.lineTo(drawX + corner, box.y);
                    ctx.moveTo(drawX + box.width - corner, box.y);
                    ctx.lineTo(drawX + box.width, box.y);
                    ctx.lineTo(drawX + box.width, box.y + corner);
                    ctx.moveTo(drawX, box.y + box.height - corner);
                    ctx.lineTo(drawX, box.y + box.height);
                    ctx.lineTo(drawX + corner, box.y + box.height);
                    ctx.moveTo(drawX + box.width - corner, box.y + box.height);
                    ctx.lineTo(drawX + box.width, box.y + box.height);
                    ctx.lineTo(drawX + box.width, box.y + box.height - corner);
                    ctx.stroke();

                    ctx.font = 'bold 14px Inter, sans-serif';
                    const textWidth = ctx.measureText(label).width;
                    const pillW = textWidth + 16;
                    const pillX = Math.max(4, Math.min(canvas.width - pillW - 4, drawX));
                    ctx.fillStyle = color;
                    ctx.fillRect(pillX, box.y > 30 ? box.y - 30 : box.y, pillW, 28);
                    ctx.fillStyle = '#ffffff';
                    ctx.fillText(label, pillX + 8, box.y > 30 ? box.y - 11 : box.y + 19);
                  });

                  if (isMatched && matchedObj) {
                    setMatchedTeacherInFrame({ name: matchedObj.name, nip: matchedObj.nip || '' });

                    // Track consecutive matching frames for instant & reliable session auto-attendance
                    if (consecutiveMatchRef.current.personId === matchedObj.id) {
                      consecutiveMatchRef.current.count += 1;
                    } else {
                      consecutiveMatchRef.current = { personId: matchedObj.id, count: 1 };
                    }

                    const session = snap.activeAutoSession;
                    const gpsOk = snap.activeLocationsCount === 0 || (!snap.gpsLoading && snap.isInsideRadius);
                    if (
                      snap.activeTeacherSession &&
                      consecutiveMatchRef.current.count >= 2 &&
                      (session === 'checkIn' || session === 'checkOut') &&
                      gpsOk &&
                      !isSubmittingRef.current &&
                      autoTriggeredSessionRef.current !== `${snap.activeTeacherSession.id}:${session}`
                    ) {
                      autoTriggeredSessionRef.current = `${snap.activeTeacherSession.id}:${session}`;
                      void submitAttendanceRef.current(session, {
                        skipSingleFrameVerify: true,
                        matchedTeacher: matchedObj,
                      });
                    }
                  } else {
                    setMatchedTeacherInFrame(null);
                    consecutiveMatchRef.current = { personId: '', count: 0 };
                  }
                } else {
                  setHasFaceInFrame(false);
                  setMatchedTeacherInFrame(null);
                  consecutiveMatchRef.current = { personId: '', count: 0 };
                }
              }
            })
            .catch((err) => {
              console.debug('Teacher face detection cycle error:', err);
            })
            .finally(() => {
              isDetectingRef.current = false;
            });
        }
      }

      animFrameRef.current = requestAnimationFrame(runFrame);
    };

    animFrameRef.current = requestAnimationFrame(runFrame);
  };

  const startCamera = async (
    modeOverride?: 'user' | 'environment',
    fromUserGesture = false,
    preferredDeviceId?: string
  ) => {
    const targetMode = modeOverride || facingMode;
    cameraExpectedActiveRef.current = true;
    setCameraError(null);
    setNeedsPlayTap(false);
    setIsCameraActive(true);
    setIsRequestingCamera(true);
    autoTriggeredSessionRef.current = null;
    consecutiveMatchRef.current = { personId: '', count: 0 };

    try {
      if (streamRef.current) {
        stopMediaStreamSafely(streamRef.current);
        streamRef.current = null;
        setActiveStream(null);
      }

      if (!areFaceModelsLoaded()) {
        setModelStatus('loading');
        loadFaceDetectionModels()
          .then((ok) => setModelStatus(ok ? 'ready' : 'error'))
          .catch(() => setModelStatus('error'));
      } else {
        setModelStatus('ready');
      }

      const stream = await acquireCameraStream(targetMode, { fromUserGesture, preferredDeviceId });
      if (!mountedRef.current || !cameraExpectedActiveRef.current) {
        stopMediaStreamSafely(stream);
        return;
      }
      streamRef.current = stream;
      setActiveStream(stream);
      setActiveDeviceId(getStreamDeviceInfo(stream).deviceId || '');
      void listVideoInputDevices().then((devs) => {
        if (mountedRef.current) setVideoDevices(devs);
      });
      if (videoRef.current) {
        const attachRes = await attachStreamToVideo(videoRef.current, stream);
        if (!mountedRef.current || !cameraExpectedActiveRef.current) {
          stopMediaStreamSafely(stream);
          return;
        }
        setNeedsPlayTap(attachRes.needsUserTapToPlay);
        if (videoRef.current.videoWidth > 0 && videoRef.current.videoHeight > 0) {
          setVideoAspect(videoRef.current.videoWidth / videoRef.current.videoHeight);
        }
      }
      if (!mountedRef.current) return;
      setIsCameraActive(true);
      setIsRequestingCamera(false);
      startDetectionLoop();
    } catch (err: any) {
      if (!mountedRef.current || err?.message === 'Camera request superseded') return;
      cameraExpectedActiveRef.current = false;
      setIsCameraActive(false);
      setIsRequestingCamera(false);
      setNeedsPlayTap(false);
      setActiveStream(null);
      setCameraError(parseCameraError(err, { fromUserGesture }));
    }
  };

  const stopCamera = () => {
    cameraExpectedActiveRef.current = false;
    if (streamRef.current) {
      stopMediaStreamSafely(streamRef.current);
      streamRef.current = null;
    }
    setActiveStream(null);
    if (animFrameRef.current) {
      cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = null;
    }
    setIsCameraActive(false);
    setIsRequestingCamera(false);
    setNeedsPlayTap(false);
    setMatchedTeacherInFrame(null);
    setHasFaceInFrame(false);
  };

  const switchCamera = () => {
    const nextMode = facingMode === 'user' ? 'environment' : 'user';
    setFacingMode(nextMode);
    setMirrorPreview(nextMode === 'user');
    if (!isCameraActive) return;
    if (isMobileCameraDevice()) {
      void startCamera(nextMode, true);
      return;
    }
    void resolveNextDesktopCameraDeviceId(streamRef.current).then((nextDeviceId) => {
      void startCamera(nextMode, true, nextDeviceId);
    });
  };

  const handleAttendanceSubmit = async (actionType: 'checkIn' | 'checkOut') => {
    await submitAttendanceDirect(actionType);
  };

  const handleSavePermit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!permitDate) {
      setPermitError(`Pilih tanggal pengajuan ${permitType} terlebih dahulu.`);
      playErrorBeep();
      return;
    }
    if (!permitPhotoDataUrl) {
      setPermitError(`Pengajuan ${permitType} wajib dilengkapi foto bukti/surat izin.`);
      playErrorBeep();
      return;
    }
    setPermitError(null);
    setIsSubmitting(true);
    try {
      const res = await gasPost('teacherAttendance', {
        actionType: 'permit',
        date: permitDate,
        teacherId: myTeacher?.id || user?.id,
        teacherName: myTeacher?.name || user?.name,
        teacherNip: myTeacher?.nip || user?.nip || teacherDisplayNip || '',
        teacherEmail: myTeacher?.email || user?.email || '',
        userId: user?.id,
        permitType,
        notes: permitNotes,
        photoBase64: permitPhotoDataUrl,
      });

      if (res.success) {
        playSuccessChime();
        setShowPermitModal(false);
        setPermitNotes('');
        setPermitPhotoDataUrl('');
        setFeedback({
          type: 'success',
          message: res.message || `Pengajuan ${permitType} tanggal ${permitDate} dan foto bukti berhasil disimpan.`,
        });
        await notifyFaceDatabaseChanged();
        await loadTeacherHistory();
      } else {
        playErrorBeep();
        setPermitError(res.error || 'Gagal mengajukan izin.');
      }
    } catch (err: any) {
      playErrorBeep();
      setPermitError(err?.message || 'Gagal mengajukan izin.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const sessionFilteredHistory = useMemo(() => {
    if (sessionFilter === 'TANPA_SESI') {
      return history.filter((h) => !String(h.sessionId || '').trim());
    }
    return history.filter((h) => String(h.sessionId || '').trim() === sessionFilter);
  }, [history, sessionFilter]);

  const prevDateStr = shiftUtcDate(selectedDate, -1);
  const nextDateStr = shiftUtcDate(selectedDate, 1);
  const prevDateRecord = sessionFilteredHistory.find((h) => h.date === prevDateStr);
  const selectedDateRecords = useMemo(
    () => sessionFilteredHistory.filter((h) => h.date === selectedDate),
    [sessionFilteredHistory, selectedDate]
  );
  const selectedDateRecord = selectedDateRecords[0];
  const nextDateRecord = sessionFilteredHistory.find((h) => h.date === nextDateStr);

  const weekBounds = getWeekBounds(selectedDate);
  const selectedMonthPrefix = selectedDate.slice(0, 7);

  const recapRecords = useMemo(() => {
    if (recapMode === 'daily') return sessionFilteredHistory.filter((h) => h.date === selectedDate);
    if (recapMode === 'weekly')
      return sessionFilteredHistory.filter((h) => h.date >= weekBounds.start && h.date <= weekBounds.end);
    if (recapMode === 'monthly')
      return sessionFilteredHistory.filter((h) => h.date.startsWith(selectedMonthPrefix));
    if (recapMode === 'range') {
      const start = rangeStartDate <= rangeEndDate ? rangeStartDate : rangeEndDate;
      const end = rangeStartDate <= rangeEndDate ? rangeEndDate : rangeStartDate;
      return sessionFilteredHistory.filter((h) => h.date >= start && h.date <= end);
    }
    return sessionFilteredHistory;
  }, [
    sessionFilteredHistory,
    recapMode,
    selectedDate,
    weekBounds.start,
    weekBounds.end,
    selectedMonthPrefix,
    rangeStartDate,
    rangeEndDate,
  ]);

  const recapStats = useMemo(() => {
    const tepatWaktu = recapRecords.filter((r) => r.status === 'Tepat Waktu' || r.status === 'Pulang').length;
    const teladan = recapRecords.filter((r) => r.status === 'Teladan').length;
    const terlambat = recapRecords.filter((r) => r.status === 'Terlambat').length;
    const hadirTotal = tepatWaktu + teladan + terlambat;
    const izin = recapRecords.filter((r) => r.status === 'Izin').length;
    const sakit = recapRecords.filter((r) => r.status === 'Sakit').length;
    return { tepatWaktu, teladan, terlambat, hadirTotal, izin, sakit, total: recapRecords.length };
  }, [recapRecords]);

  const handleStepRecap = (direction: -1 | 1) => {
    if (recapMode === 'weekly') {
      setSelectedDate((prev) => shiftUtcDate(prev, direction * 7));
    } else if (recapMode === 'monthly') {
      setSelectedDate((prev) => shiftMonthDate(prev, direction));
    } else {
      setSelectedDate((prev) => shiftUtcDate(prev, direction));
    }
  };

  const selectedSessionLabel = useMemo(() => {
    if (sessionFilter === 'TANPA_SESI') return 'Izin / Sakit (Tanpa Sesi)';
    return teacherSessions.find((s) => s.id === sessionFilter)?.name || 'Sesi Guru';
  }, [sessionFilter, teacherSessions]);

  const handleExportPersonalRecap = () => {
    const wb = XLSX.utils.book_new();
    const rows = recapRecords.map((r, idx) => ({
      No: idx + 1,
      Tanggal: r.date,
      Sesi: r.sessionName || (r.sessionId ? '-' : 'Tanpa Sesi'),
      Nama_Guru: (r as any).teacherName || teacherDisplayName || user?.name || 'Guru',
      NIP: r.nip || teacherDisplayNip || '-',
      Jam_Masuk: r.timeIn || '-',
      Jam_Pulang: r.timeOut || '-',
      Status: r.status,
      Metode: r.method,
      Catatan: r.notes || '-',
    }));
    const ws = XLSX.utils.json_to_sheet(
      rows.length > 0
        ? rows
        : [{ Info: `Tidak ada data presensi pada sesi ${selectedSessionLabel} (${selectedDate})` }]
    );
    XLSX.utils.book_append_sheet(wb, ws, 'Rekap_Presensi_Guru');
    const sesSlug = selectedSessionLabel.replace(/[^a-zA-Z0-9]+/g, '_');
    XLSX.writeFile(
      wb,
      `Rekap_Presensi_${(teacherDisplayName || user?.name || 'Guru').replace(/\s+/g, '_')}_${sesSlug}_${selectedDate}.xlsx`
    );
  };

  return (
    <div className="max-w-7xl mx-auto p-4 sm:p-6 lg:p-8 space-y-8">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-6 rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-sm">
        <div className="flex items-center gap-4">
          {onReturnToPortal && (
            <button
              onClick={onReturnToPortal}
              className="p-3 rounded-2xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 transition flex items-center gap-2 font-bold text-xs"
              title="Kembali ke Menu Pilihan Presensi"
            >
              <ArrowLeft className="w-4 h-4" />
              <span className="hidden sm:inline">Menu Pilihan</span>
            </button>
          )}
          <div className="w-12 h-12 rounded-2xl bg-indigo-600 text-white flex items-center justify-center font-bold text-xl shadow-md shadow-indigo-500/20">
            <Briefcase className="w-6 h-6" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl sm:text-2xl font-black text-slate-900 dark:text-white tracking-tight">
                Ruang Kerja Guru: {myTeacher?.name || teacherDisplayName || user?.name || 'Guru'}
              </h1>
              <span
                className={`px-2 py-0.5 rounded-md text-[10px] font-bold border ${
                  myFaceTemplate
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800'
                    : 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800'
                }`}
              >
                {myFaceTemplate ? 'Wajah Biometrik Terdaftar' : 'Wajah Belum Terdaftar di DB'}
              </span>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              NIP: <strong className="font-mono">{myTeacher?.nip || user?.nip || teacherDisplayNip || '-'}</strong>
              {(myTeacher?.subject || user?.subject) ? ` • ${myTeacher?.subject || user?.subject}` : ''} • Validasi Wajah & GPS
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="px-3.5 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 font-mono text-xs font-black text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
            <Clock className="w-3.5 h-3.5 text-indigo-500" />
            <span>{liveClock24} WIB</span>
          </div>
          <button
            onClick={() => setShowPermitModal(true)}
            className="flex items-center gap-2 px-4 py-2.5 rounded-xl text-xs font-semibold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 dark:bg-indigo-950/60 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800 transition"
          >
            <FileText className="w-4 h-4" />
            <span>Ajukan Izin / Sakit</span>
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-7 space-y-6">
          {/* GPS Card + Diagnostik Geofencing */}
          <div className="p-6 rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-sm space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Navigation className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                <div>
                  <h3 className="text-sm font-bold text-slate-900 dark:text-white">Lokasi &amp; Diagnostik GPS</h3>
                  <p className="text-[11px] text-slate-500">Pembacaan multi-sampel akurasi tinggi (tanpa cache)</p>
                </div>
              </div>
              <button
                type="button"
                onClick={requestLocation}
                disabled={gpsLoading}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold bg-blue-600 hover:bg-blue-700 text-white shadow-sm disabled:opacity-60 transition cursor-pointer"
                title="Ambil pembacaan GPS terbaru tanpa cache"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${gpsLoading ? 'animate-spin' : ''}`} />
                <span>{gpsLoading ? 'MEMPERBARUI...' : 'PERBARUI LOKASI'}</span>
              </button>
            </div>

            {gpsLoading ? (
              <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 text-xs text-slate-600 dark:text-slate-300 space-y-1.5">
                <div className="flex items-center gap-2.5 font-semibold">
                  <RefreshCw className="w-4 h-4 animate-spin text-blue-600 flex-shrink-0" />
                  <span>Menstabilkan sinyal GPS perangkat (pembacaan berulang untuk akurasi terbaik)...</span>
                </div>
                {gpsProgress && (
                  <div className="text-[11px] font-mono text-slate-500 pl-6">
                    Sampel terkumpul: {gpsProgress.sampleCount} • Akurasi terbaik sementara: ±{gpsProgress.bestAccuracy} meter
                  </div>
                )}
              </div>
            ) : gpsError ? (
              <div className="p-4 rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-xs text-amber-800 dark:text-amber-200 space-y-2">
                <div className="font-bold flex items-center gap-1.5">
                  <AlertCircle className="w-4 h-4 flex-shrink-0" />
                  <span>Status Lokasi: TIDAK AKURAT / BELUM TERDETEKSI</span>
                </div>
                <p>{gpsError}</p>
              </div>
            ) : (
              <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 space-y-3 text-xs">
                {/* Status Banner */}
                <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-slate-200 dark:border-slate-700">
                  <div>
                    <div className="text-[11px] text-slate-500">Titik Kantor / Sekolah Acuan</div>
                    <div className="font-bold text-slate-900 dark:text-white">
                      {geofenceEval.nearestLocation?.name || (activeLocationsCount === 0 ? 'Belum Ada Geofence Aktif' : 'Kampus Sekolah')}
                    </div>
                  </div>
                  <span
                    className={`font-black px-3 py-1 rounded-lg text-[11px] tracking-wide border ${
                      geofenceEval.status === 'VALID'
                        ? 'bg-emerald-100 text-emerald-800 border-emerald-300 dark:bg-emerald-950 dark:text-emerald-300 dark:border-emerald-800'
                        : geofenceEval.status === 'TIDAK AKURAT'
                          ? 'bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-950 dark:text-amber-300 dark:border-amber-800'
                          : 'bg-rose-100 text-rose-800 border-rose-300 dark:bg-rose-950 dark:text-rose-300 dark:border-rose-800'
                    }`}
                  >
                    STATUS: {geofenceEval.status}
                  </span>
                </div>

                {geofenceEval.message && (
                  <div
                    className={`p-3 rounded-xl border font-semibold ${
                      geofenceEval.status === 'VALID'
                        ? 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-200 dark:border-emerald-800'
                        : geofenceEval.status === 'TIDAK AKURAT'
                          ? 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/50 dark:text-amber-200 dark:border-amber-800'
                          : 'bg-rose-50 text-rose-800 border-rose-200 dark:bg-rose-950/50 dark:text-rose-200 dark:border-rose-800'
                    }`}
                  >
                    {geofenceEval.message}
                  </div>
                )}

                {/* 4 Metrik: Jarak Haversine, Akurasi GPS, Radius Admin, Toleransi Efektif */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <div className="p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
                    <div className="text-[10px] text-slate-500 uppercase font-semibold">Jarak Haversine</div>
                    <div className="font-mono font-black text-sm text-slate-900 dark:text-white mt-0.5">
                      {geofenceEval.distanceMeters !== null ? `${geofenceEval.distanceMeters} m` : '-'}
                    </div>
                  </div>
                  <div className="p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
                    <div className="text-[10px] text-slate-500 uppercase font-semibold">Akurasi GPS</div>
                    <div
                      className={`font-mono font-black text-sm mt-0.5 ${
                        geofenceEval.accuracyMeters !== null && geofenceEval.accuracyMeters > 500
                          ? 'text-amber-600 dark:text-amber-400'
                          : 'text-slate-900 dark:text-white'
                      }`}
                    >
                      {geofenceEval.accuracyMeters !== null ? `±${geofenceEval.accuracyMeters} m` : '-'}
                    </div>
                  </div>
                  <div className="p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
                    <div className="text-[10px] text-slate-500 uppercase font-semibold">Radius Kantor</div>
                    <div className="font-mono font-black text-sm text-slate-900 dark:text-white mt-0.5">
                      {geofenceEval.allowedRadiusMeters !== null ? `${geofenceEval.allowedRadiusMeters} m` : 'Bebas'}
                    </div>
                  </div>
                  <div className="p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
                    <div className="text-[10px] text-slate-500 uppercase font-semibold">Batas + Toleransi</div>
                    <div className="font-mono font-black text-sm text-blue-700 dark:text-blue-300 mt-0.5">
                      {geofenceEval.effectiveRadiusMeters !== null ? `${geofenceEval.effectiveRadiusMeters} m` : 'Bebas'}
                    </div>
                  </div>
                </div>

                {/* Panel Debug Validasi Lokasi Lengkap */}
                <div className="p-3 rounded-xl bg-slate-900 text-slate-100 dark:bg-slate-950 border border-slate-700/80 font-mono text-[11px] space-y-1.5">
                  <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-slate-400 font-bold border-b border-slate-800 pb-1">
                    <span>Debug Validasi Lokasi GPS</span>
                    <span>{gpsReading?.sampleCount || 1} sampel • Haversine (m)</span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1">
                    <div>
                      <span className="text-slate-400">Lokasi Pengguna: </span>
                      <span className="text-emerald-300 select-all">
                        {geofenceEval.userCoords
                          ? `${geofenceEval.userCoords.lat.toFixed(6)}, ${geofenceEval.userCoords.lng.toFixed(6)}`
                          : '-'}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-400">Lokasi Kantor: </span>
                      <span className="text-sky-300 select-all">
                        {geofenceEval.officeCoords
                          ? `${geofenceEval.officeCoords.lat.toFixed(6)}, ${geofenceEval.officeCoords.lng.toFixed(6)}`
                          : '-'}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-400">Akurasi GPS: </span>
                      <span className="text-white font-bold">
                        {geofenceEval.accuracyMeters !== null ? `±${geofenceEval.accuracyMeters} meter` : '-'}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-400">Jarak Hitung: </span>
                      <span className="text-white font-bold">
                        {geofenceEval.distanceMeters !== null ? `${geofenceEval.distanceMeters} meter` : '-'}
                      </span>
                    </div>
                    <div className="sm:col-span-2">
                      <span className="text-slate-400">Radius &amp; Toleransi: </span>
                      <span className="text-amber-300 font-bold">
                        {geofenceEval.allowedRadiusMeters !== null
                          ? `Radius ${geofenceEval.allowedRadiusMeters}m + Toleransi Akurasi ${geofenceEval.toleranceMeters ?? 0}m = ${geofenceEval.effectiveRadiusMeters}m`
                          : 'Belum ada radius geofence aktif'}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Camera Card (Instant Open + Auto-Presensi Sesuai Sesi saat Wajah Cocok) */}
          <div className="relative rounded-3xl overflow-hidden bg-slate-900 border border-slate-800 shadow-xl min-h-[340px] flex flex-col items-center justify-center p-4 sm:p-5 text-center space-y-3">
            {/* Session Indicator (Automatic 24h Switch & Strict Per-Session Sheet Isolation) */}
            <div className="w-full flex flex-wrap items-center justify-between gap-2 text-xs">
              <div
                className={`inline-flex flex-wrap items-center gap-1.5 px-3 py-1.5 rounded-xl font-bold border text-left ${
                  isCheckoutMode && predictedCheckoutStatus === 'Teladan'
                    ? 'bg-teal-950/90 text-teal-100 border-teal-600'
                    : isCheckoutMode
                      ? 'bg-sky-950/90 text-sky-100 border-sky-700'
                      : 'bg-slate-800 text-slate-100 border-slate-700'
                }`}
              >
                <Clock
                  className={`w-3.5 h-3.5 flex-shrink-0 ${
                    isCheckoutMode && predictedCheckoutStatus === 'Teladan'
                      ? 'text-teal-400'
                      : isCheckoutMode
                        ? 'text-sky-400'
                        : 'text-indigo-400'
                  }`}
                />
                <span>
                  {todayPermitRecord
                    ? `Tercatat ${todayPermitRecord.status} Hari Ini (${todayStr}) • Tanpa Sesi`
                    : !effectiveTeacherSession
                      ? nextTeacherSession
                        ? `Di Luar Jam Sesi • Berikutnya: ${nextTeacherSession.name} (${nextTeacherSession.startTime}–${nextTeacherSession.endTime} WIB)`
                        : `Di Luar Jadwal Sesi Guru (${wibNowHhMm} WIB)`
                      : activeAutoSession === 'checkOut'
                        ? predictedCheckoutStatus === 'Teladan'
                          ? `Sesi Pulang ${effectiveTeacherSession.name} • Status Otomatis: Teladan (Melebihi ${teladanCutoffLabel || effectiveTeacherSession.endTime} WIB)`
                          : isOvertimeTeacherCheckout
                            ? `Mode Pulang Perpanjangan (${effectiveTeacherSession.name}) • Masih di Sekolah (Tidak Dihitung Terlambat)`
                            : `Sesi Pulang ${effectiveTeacherSession.name} (${effectiveTeacherSession.startTime}–${effectiveTeacherSession.endTime} WIB) • Auto Pulang Aktif`
                        : activeAutoSession === 'checkIn'
                          ? `Sesi ${effectiveTeacherSession.name} (${effectiveTeacherSession.startTime}–${effectiveTeacherSession.endTime} WIB • Batas ${effectiveTeacherSession.lateCutoffTime} WIB) • Auto Masuk`
                          : activeAutoSession === 'waitingCheckOut'
                            ? `${effectiveTeacherSession.name}: Sudah Masuk (${todayRecord?.timeIn} WIB) • Pulang ${checkOutTime} WIB`
                            : `Sesi ${effectiveTeacherSession.name}: Presensi Selesai`}
                </span>
              </div>

              {effectiveTeacherSession && !todayPermitRecord && (
                <span className="px-2.5 py-1 rounded-lg bg-slate-800/90 text-emerald-300 border border-slate-700 font-mono text-[10px] font-bold">
                  Sheet: {effectiveTeacherSession.sheetName}
                </span>
              )}

              {activeAutoSession === 'waitingCheckOut' && (
                <button
                  type="button"
                  onClick={() => setEarlyCheckoutAutoEnabled(true)}
                  className="px-3 py-1.5 rounded-xl bg-blue-600/20 hover:bg-blue-600/30 text-blue-300 border border-blue-500/30 text-[11px] font-bold transition"
                >
                  Aktifkan Auto-Pulang Sekarang
                </button>
              )}
            </div>

            {isCameraActive && (
              <div className="relative w-full mx-auto rounded-2xl overflow-hidden bg-slate-950 border border-slate-800">
                <CameraPreviewStage
                  videoRef={videoRef}
                  canvasRef={canvasRef}
                  stream={activeStream}
                  isActive={isCameraActive}
                  showGuideFrame
                  mirrorPreview={mirrorPreview}
                  needsPlayTap={needsPlayTap}
                  onNeedsPlayTapChange={setNeedsPlayTap}
                  onTapToPlay={() => {
                    const vid = videoRef.current;
                    const live = Boolean(streamRef.current?.getVideoTracks().some((t) => t.readyState === 'live'));
                    if (!vid || !live) {
                      void startCamera(facingModeRef.current, true);
                      return;
                    }
                    vid.muted = true;
                    vid.playsInline = true;
                    void vid
                      .play()
                      .then(() => setNeedsPlayTap(false))
                      .catch(() => void startCamera(facingModeRef.current, true));
                  }}
                  maxHeightClass="h-[52dvh] min-h-[340px] max-h-[580px] sm:h-[460px] lg:h-[520px]"
                  onVideoDimensions={(w, h) => setVideoAspect(w / h)}
                >
                  {matchedTeacherInFrame && (
                    <div
                      className={`absolute bottom-3 left-3 right-3 p-2.5 rounded-xl backdrop-blur-md text-white text-left flex items-center justify-between gap-2 shadow-lg border ${
                        isInsideRadius
                          ? 'bg-emerald-600/95 border-emerald-300/50'
                          : 'bg-amber-600/95 border-amber-300/50'
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <UserCheck className="w-4 h-4 flex-shrink-0" />
                        <div className="min-w-0">
                          <div className="text-[10px] font-bold uppercase opacity-90">
                            {isInsideRadius ? 'Wajah Cocok' : `Wajah Cocok • GPS ${geofenceEval.status}`}
                          </div>
                          <div className="text-xs font-black truncate">{matchedTeacherInFrame.name}</div>
                        </div>
                      </div>
                      <span className="text-[10px] font-bold px-2 py-1 rounded-lg bg-white/20 flex-shrink-0">
                        {isSubmitting
                          ? 'Menyimpan...'
                          : !isInsideRadius
                            ? geofenceEval.status
                            : activeAutoSession === 'checkIn'
                              ? 'Auto Masuk'
                              : activeAutoSession === 'checkOut'
                                ? 'Auto Pulang'
                                : 'Terverifikasi'}
                      </span>
                    </div>
                  )}

                  {hasFaceInFrame && !matchedTeacherInFrame && (
                    <div className="absolute bottom-3 left-3 right-3 px-3 py-1.5 rounded-xl bg-amber-500/90 text-white text-[11px] font-bold">
                      Wajah terdeteksi — tidak cocok dengan database wajah guru
                    </div>
                  )}

                  {isRequestingCamera && (
                    <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-slate-950/75 backdrop-blur-xs p-5 text-center space-y-3">
                      <Camera className="w-9 h-9 text-indigo-400 animate-pulse" />
                      <div className="space-y-1 max-w-xs">
                        <div className="text-xs font-bold text-white">Meminta Izin Pengaktifan Kamera</div>
                        <p className="text-[11px] text-slate-300">
                          Klik &ldquo;Izinkan / Allow&rdquo; pada dialog perangkat atau ketuk tombol di bawah untuk memunculkan izin kamera.
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => void startCamera(undefined, true)}
                        className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold shadow cursor-pointer transition"
                      >
                        Izinkan &amp; Aktifkan Kamera
                      </button>
                    </div>
                  )}
                </CameraPreviewStage>
              </div>
            )}

            {!isCameraActive && (
              <div className="space-y-4 max-w-sm py-4">
                <div className="w-16 h-16 mx-auto rounded-2xl bg-indigo-600/20 text-indigo-400 border border-indigo-500/30 flex items-center justify-center">
                  <Camera className={`w-8 h-8 ${isRequestingCamera ? 'animate-pulse' : ''}`} />
                </div>
                <div className="space-y-1">
                  <h4 className="text-base font-bold text-white">
                    {isRequestingCamera ? 'Meminta Izin Pengaktifan Kamera...' : 'Kamera Verifikasi Wajah'}
                  </h4>
                  <p className="text-xs text-slate-400">
                    {isRequestingCamera
                      ? 'Silakan klik "Izinkan / Allow" pada dialog browser untuk menyalakan kamera.'
                      : 'Kamera mencocokkan wajah dengan database wajah guru (kanan di kanan, kiri di kiri) dan langsung memproses presensi sesuai sesi.'}
                  </p>
                </div>

                {cameraError && (
                  <div
                    className={`p-3 rounded-xl border text-xs text-left space-y-2 ${
                      cameraError.needsTapToRequest
                        ? 'bg-indigo-950/80 border-indigo-700 text-indigo-200'
                        : 'bg-red-950 border-red-800 text-red-300'
                    }`}
                  >
                    <div className={`font-bold ${cameraError.needsTapToRequest ? 'text-indigo-100' : 'text-red-200'}`}>
                      {cameraError.title}
                    </div>
                    <div>{cameraError.message}</div>
                    {cameraError.isBlockedInIframe && typeof window !== 'undefined' && (
                      <a
                        href={window.location.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/15 hover:bg-white/25 text-white font-bold text-[11px] transition"
                      >
                        Buka di Tab Browser Baru
                      </a>
                    )}
                  </div>
                )}

                <button
                  onClick={() => void startCamera(undefined, true)}
                  className="px-6 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold transition shadow flex items-center gap-2 mx-auto cursor-pointer"
                >
                  <Camera className="w-4 h-4" />
                  <span>{cameraError ? 'Izinkan & Coba Lagi' : isRequestingCamera ? 'Minta Ulang Izin Kamera' : 'Aktifkan Kamera'}</span>
                </button>
              </div>
            )}

            {isCameraActive && (
              <div className="flex flex-wrap items-center justify-center gap-2">
                <span className="px-3 py-1.5 rounded-xl bg-slate-800 text-slate-200 text-[11px] font-medium flex items-center gap-1.5 border border-slate-700">
                  <span
                    className={`w-2 h-2 rounded-full ${
                      modelStatus === 'ready' ? 'bg-emerald-400' : 'bg-amber-400 animate-pulse'
                    }`}
                  />
                  {modelStatus === 'ready' ? 'AI Wajah Siap • Auto Presensi Aktif' : 'Menyiapkan AI...'}
                </span>
                {videoDevices.length > 1 && (
                  <select
                    aria-label="Pilih kamera laptop/perangkat"
                    value={activeDeviceId}
                    onChange={(e) => {
                      const chosenId = e.target.value;
                      if (chosenId) {
                        void startCamera(facingModeRef.current, true, chosenId);
                      }
                    }}
                    className="max-w-[190px] px-2.5 py-1.5 rounded-xl bg-slate-800 text-white text-xs font-semibold border border-slate-700 focus:outline-none"
                    title="Pilih kamera aktif (Berguna jika laptop punya lebih dari 1 kamera)"
                  >
                    {videoDevices.map((dev, idx) => (
                      <option key={dev.deviceId} value={dev.deviceId}>
                        {dev.label || `Kamera ${idx + 1}`}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  onClick={() => setMirrorPreview((v) => !v)}
                  className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-xs font-semibold transition border border-slate-700"
                  title="Sesuaikan orientasi tampilan preview (AI tetap memakai gambar asli)"
                >
                  {mirrorPreview ? 'Orientasi: Kanan=Kanan' : 'Orientasi: Sensor Asli'}
                </button>
                <button
                  type="button"
                  onClick={switchCamera}
                  className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-xs font-semibold transition flex items-center gap-1.5 border border-slate-700"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Ganti Kamera</span>
                </button>
                <button
                  type="button"
                  onClick={stopCamera}
                  className="px-4 py-1.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold transition"
                >
                  Tutup Kamera
                </button>
              </div>
            )}

            <div className="text-[11px] text-emerald-400 flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5" />
              <span>Privasi terjaga: tidak ada foto yang disimpan ke server.</span>
            </div>
          </div>

          {feedback && (
            <div
              className={`p-4 rounded-2xl border text-xs flex items-center gap-3 ${
                feedback.type === 'success'
                  ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-900 dark:text-emerald-100'
                  : 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-900 dark:text-rose-100'
              }`}
            >
              {feedback.type === 'success' ? (
                <CheckCircle2 className="w-5 h-5 text-emerald-500 flex-shrink-0" />
              ) : (
                <AlertCircle className="w-5 h-5 text-rose-500 flex-shrink-0" />
              )}
              <span>{feedback.message}</span>
            </div>
          )}

          {/* Action Buttons */}
          <div className="grid grid-cols-2 gap-4">
            <button
              onClick={() => void handleAttendanceSubmit('checkIn')}
              disabled={
                !effectiveTeacherSession ||
                isCheckoutMode ||
                isSubmitting ||
                Boolean(todayPermitRecord) ||
                Boolean(todayRecord && todayRecord.timeIn)
              }
              className="py-4 px-6 rounded-2xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-sm shadow-lg shadow-emerald-600/20 disabled:opacity-50 transition text-center"
            >
              <div className="text-base">Presensi Masuk</div>
              <div className="text-[11px] font-normal opacity-80 mt-0.5">
                {todayPermitRecord
                  ? `Tercatat ${todayPermitRecord.status} Hari Ini`
                  : !effectiveTeacherSession
                    ? 'Di luar jam sesi guru'
                    : isCheckoutMode
                      ? 'Sedang Sesi Pulang'
                      : todayRecord?.timeIn
                        ? `Sudah Masuk (${todayRecord.timeIn} WIB)`
                        : `Sesi ${effectiveTeacherSession.name}`}
              </div>
            </button>

            <button
              onClick={() => void handleAttendanceSubmit('checkOut')}
              disabled={
                !effectiveTeacherSession ||
                isSubmitting ||
                Boolean(todayPermitRecord) ||
                (!isCheckoutMode && !todayRecord?.timeIn) ||
                todayRecord?.status === 'Izin' ||
                todayRecord?.status === 'Sakit' ||
                Boolean(todayRecord?.timeOut)
              }
              className={`py-4 px-6 rounded-2xl text-white font-bold text-sm shadow-lg disabled:opacity-50 transition text-center ${
                isCheckoutMode && predictedCheckoutStatus === 'Teladan'
                  ? 'bg-teal-600 hover:bg-teal-700 shadow-teal-600/20'
                  : 'bg-blue-600 hover:bg-blue-700 shadow-blue-600/20'
              }`}
            >
              <div className="text-base">
                {isCheckoutMode && predictedCheckoutStatus === 'Teladan'
                  ? 'Presensi Pulang (Teladan)'
                  : 'Presensi Pulang'}
              </div>
              <div className="text-[11px] font-normal opacity-80 mt-0.5">
                {todayPermitRecord
                  ? `Tercatat ${todayPermitRecord.status} Hari Ini`
                  : !effectiveTeacherSession
                    ? 'Di luar jam sesi guru'
                    : todayRecord?.timeOut
                      ? `Sudah Pulang (${todayRecord.timeOut} WIB • ${todayRecord.status})`
                      : isCheckoutMode
                        ? predictedCheckoutStatus === 'Teladan'
                          ? `Status Teladan (${effectiveTeacherSession.name})`
                          : isOvertimeTeacherCheckout
                            ? `Pulang Sekarang (${effectiveTeacherSession.name})`
                            : `Sesi Pulang (${effectiveTeacherSession.name})`
                        : todayRecord?.timeIn
                          ? 'Klik saat jam pulang'
                          : 'Presensi masuk terlebih dahulu'}
              </div>
            </button>
          </div>
        </div>

        {/* Right Column: Recap & History */}
        <div className="lg:col-span-5 p-5 sm:p-6 rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-sm space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <History className="w-4 h-4 text-indigo-500" />
              <div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-white">Cek Tanggal & Rekap Presensi</h3>
                {teacherDisplayName && <p className="text-[11px] text-slate-400">Guru: {teacherDisplayName}</p>}
              </div>
            </div>
            <div className="flex items-center gap-1.5">
              <select
                value={sessionFilter}
                onChange={(e) => setSessionFilter(e.target.value)}
                className="px-2.5 py-1.5 rounded-xl text-[11px] font-bold bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200"
              >
                {teacherSessions.map((ses) => (
                  <option key={ses.id} value={ses.id}>
                    {ses.name}
                  </option>
                ))}
                <option value="TANPA_SESI">Izin / Sakit (Tanpa Sesi)</option>
              </select>
              <button
                type="button"
                onClick={handleExportPersonalRecap}
                className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-[11px] font-bold bg-emerald-50 hover:bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 transition"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Ekspor</span>
              </button>
            </div>
          </div>

          <div className="p-3 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700 space-y-2.5">
            <div className="flex items-center justify-between gap-1.5">
              <button
                type="button"
                onClick={() => setSelectedDate((prev) => shiftUtcDate(prev, -1))}
                className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-[11px] font-bold bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 transition"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
                <span>Sebelum</span>
              </button>

              <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
                <Calendar className="w-3.5 h-3.5 text-indigo-500" />
                <input
                  type="date"
                  value={selectedDate}
                  onChange={(e) => e.target.value && setSelectedDate(e.target.value)}
                  className="text-xs font-bold bg-transparent text-slate-900 dark:text-white focus:outline-none"
                />
              </div>

              <button
                type="button"
                onClick={() => setSelectedDate((prev) => shiftUtcDate(prev, 1))}
                className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-[11px] font-bold bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 transition"
              >
                <span>Sesudah</span>
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>

            {selectedDate !== todayStr && (
              <div className="flex justify-center">
                <button
                  type="button"
                  onClick={() => setSelectedDate(todayStr)}
                  className="text-[11px] font-bold text-indigo-600 dark:text-indigo-400 hover:underline"
                >
                  Kembali ke Hari Ini ({todayStr})
                </button>
              </div>
            )}

            <div className="grid grid-cols-3 gap-2 pt-1">
              {[
                { label: 'Sebelum', date: prevDateStr, record: prevDateRecord, isCenter: false },
                { label: 'Dipilih', date: selectedDate, record: selectedDateRecord, isCenter: true },
                { label: 'Sesudah', date: nextDateStr, record: nextDateRecord, isCenter: false },
              ].map((slot) => (
                <button
                  key={slot.label}
                  type="button"
                  onClick={() => setSelectedDate(slot.date)}
                  className={`p-2.5 rounded-xl text-left border transition ${
                    slot.isCenter
                      ? 'bg-indigo-600 text-white border-indigo-600 shadow-sm'
                      : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 hover:border-indigo-400 text-slate-800 dark:text-slate-200'
                  }`}
                >
                  <div className={`text-[10px] font-bold uppercase ${slot.isCenter ? 'text-indigo-100' : 'text-slate-400'}`}>
                    {slot.label}
                  </div>
                  <div className="text-[11px] font-bold truncate mt-0.5">{slot.date.slice(5)}</div>
                    <div
                      className={`mt-1.5 text-[10px] font-bold px-1.5 py-0.5 rounded inline-block truncate max-w-full ${
                        slot.record
                          ? slot.isCenter
                            ? 'bg-white/20 text-white'
                            : slot.record.status === 'Tepat Waktu'
                            ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300'
                            : slot.record.status === 'Teladan'
                            ? 'bg-teal-100 text-teal-800 dark:bg-teal-950 dark:text-teal-300'
                            : slot.record.status === 'Pulang'
                            ? 'bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-300'
                            : slot.record.status === 'Terlambat'
                            ? 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300'
                            : 'bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-300'
                          : slot.isCenter
                          ? 'bg-white/10 text-indigo-100'
                          : 'bg-slate-100 text-slate-400 dark:bg-slate-800'
                      }`}
                    >
                      {slot.record ? slot.record.status : 'Kosong'}
                    </div>
                    <div className={`text-[10px] mt-1 font-mono ${slot.isCenter ? 'text-indigo-100' : 'text-slate-400'}`}>
                      {slot.record ? `${slot.record.timeIn || '-'} / ${slot.record.timeOut || '-'}` : '-'}
                    </div>
                  </button>
                ))}
              </div>

              <div className="p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-[11px] space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-slate-800 dark:text-slate-100">
                    Detail {formatIndoShort(selectedDate)}
                  </span>
                  <span className="text-[10px] font-semibold text-slate-400">
                    {selectedDateRecords.length} Sesi Tercatat
                  </span>
                </div>
                {selectedDateRecords.length > 0 ? (
                  <div className="space-y-1.5">
                    {selectedDateRecords.map((rec) => (
                      <div
                        key={rec.id}
                        className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-100 dark:border-slate-800 space-y-1"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold text-indigo-600 dark:text-indigo-400">
                            {rec.sessionName || 'Sesi Guru'}
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded-md font-bold text-[10px] ${
                              rec.status === 'Tepat Waktu'
                                ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300'
                                : rec.status === 'Teladan'
                                  ? 'bg-teal-100 text-teal-800 dark:bg-teal-950 dark:text-teal-300'
                                  : rec.status === 'Pulang'
                                    ? 'bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-300'
                                    : rec.status === 'Terlambat'
                                      ? 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300'
                                      : 'bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-300'
                            }`}
                          >
                            {rec.status}
                          </span>
                      </div>
                      <div className="flex items-center justify-between text-slate-500">
                        <span>
                          Masuk: <strong className="font-mono text-slate-800 dark:text-slate-200">{rec.timeIn || '-'}</strong>
                        </span>
                        <span>
                          Pulang: <strong className="font-mono text-slate-800 dark:text-slate-200">{rec.timeOut || '-'}</strong>
                        </span>
                      </div>
                      {rec.notes && <div className="text-slate-400 italic">Catatan: {rec.notes}</div>}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="text-slate-400">Belum ada catatan masuk/izin pada tanggal ini.</div>
              )}
            </div>
          </div>

          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex flex-wrap p-1 rounded-xl bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700">
                {[
                  { id: 'daily', label: 'Harian' },
                  { id: 'weekly', label: 'Pekan' },
                  { id: 'monthly', label: 'Bulanan' },
                  { id: 'range', label: 'Rentang' },
                  { id: 'all', label: 'Semua' },
                ].map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setRecapMode(tab.id as any)}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition ${
                      recapMode === tab.id
                        ? 'bg-indigo-600 text-white shadow-xs'
                        : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              {recapMode !== 'all' && recapMode !== 'range' && (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => handleStepRecap(-1)}
                    className="p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-300"
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => handleStepRecap(1)}
                    className="p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-300"
                  >
                    <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
            </div>

            {recapMode === 'range' && (
              <div className="grid grid-cols-2 gap-2 p-2.5 rounded-xl bg-indigo-50/70 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-800">
                <div>
                  <label className="text-[10px] font-bold text-indigo-700 dark:text-indigo-300 flex items-center gap-1 mb-1">
                    <Filter className="w-3 h-3" /> Dari Tanggal
                  </label>
                  <input
                    type="date"
                    value={rangeStartDate}
                    onChange={(e) => e.target.value && setRangeStartDate(e.target.value)}
                    className="w-full px-2 py-1 text-xs font-semibold rounded-lg bg-white dark:bg-slate-900 border border-indigo-200 dark:border-indigo-700 text-slate-900 dark:text-white"
                  />
                </div>
                <div>
                  <label className="text-[10px] font-bold text-indigo-700 dark:text-indigo-300 block mb-1">
                    Sampai Tanggal
                  </label>
                  <input
                    type="date"
                    value={rangeEndDate}
                    onChange={(e) => e.target.value && setRangeEndDate(e.target.value)}
                    className="w-full px-2 py-1 text-xs font-semibold rounded-lg bg-white dark:bg-slate-900 border border-indigo-200 dark:border-indigo-700 text-slate-900 dark:text-white"
                  />
                </div>
              </div>
            )}

            <div className="text-[11px] text-slate-500 flex items-center justify-between">
              <span>
                {recapMode === 'daily'
                  ? `Tanggal ${formatIndoShort(selectedDate)}`
                  : recapMode === 'weekly'
                  ? `Pekan: ${weekBounds.start} s/d ${weekBounds.end}`
                  : recapMode === 'monthly'
                  ? `Bulan: ${selectedMonthPrefix}`
                  : recapMode === 'range'
                  ? `Rentang: ${rangeStartDate} s/d ${rangeEndDate}`
                  : 'Seluruh Riwayat Tersimpan'}
              </span>
              <span className="font-semibold text-slate-500" title="Terlambat tetap dihitung hadir">
                Hadir: <strong className="text-emerald-600 dark:text-emerald-400">{recapStats.hadirTotal}</strong> • {recapStats.total} Catatan
              </span>
            </div>

            <div className="grid grid-cols-3 sm:grid-cols-5 gap-2 text-center">
              <div className="p-2 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200/70 dark:border-emerald-900">
                <div className="text-sm font-black text-emerald-700 dark:text-emerald-300">{recapStats.tepatWaktu}</div>
                <div className="text-[10px] font-semibold text-emerald-600 dark:text-emerald-400">Tepat</div>
              </div>
              <div className="p-2 rounded-xl bg-teal-50 dark:bg-teal-950/40 border border-teal-200/70 dark:border-teal-900">
                <div className="text-sm font-black text-teal-700 dark:text-teal-300">{recapStats.teladan}</div>
                <div className="text-[10px] font-semibold text-teal-600 dark:text-teal-400">Teladan</div>
              </div>
              <div className="p-2 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200/70 dark:border-amber-900">
                <div className="text-sm font-black text-amber-700 dark:text-amber-300">{recapStats.terlambat}</div>
                <div className="text-[10px] font-semibold text-amber-600 dark:text-amber-400">Telat</div>
              </div>
              <div className="p-2 rounded-xl bg-blue-50 dark:bg-blue-950/40 border border-blue-200/70 dark:border-blue-900">
                <div className="text-sm font-black text-blue-700 dark:text-blue-300">{recapStats.izin}</div>
                <div className="text-[10px] font-semibold text-blue-600 dark:text-blue-400">Izin</div>
              </div>
              <div className="p-2 rounded-xl bg-purple-50 dark:bg-purple-950/40 border border-purple-200/70 dark:border-purple-900 col-span-2 sm:col-span-1">
                <div className="text-sm font-black text-purple-700 dark:text-purple-300">{recapStats.sakit}</div>
                <div className="text-[10px] font-semibold text-purple-600 dark:text-purple-400">Sakit</div>
              </div>
            </div>
          </div>

          <div className="space-y-2 max-h-[290px] overflow-y-auto pr-1">
            {recapRecords.length === 0 ? (
              <div className="py-8 text-center text-slate-400 text-xs">
                Belum ada catatan presensi pada rentang yang dipilih.
              </div>
            ) : (
              recapRecords.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setSelectedDate(item.date)}
                  className={`w-full text-left p-3 rounded-2xl border space-y-1 text-xs transition ${
                    item.date === selectedDate
                      ? 'bg-indigo-50/70 dark:bg-indigo-950/40 border-indigo-300 dark:border-indigo-700'
                      : 'bg-slate-50 dark:bg-slate-800/60 border-slate-100 dark:border-slate-800 hover:border-slate-300'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-bold text-slate-900 dark:text-white">{formatIndoShort(item.date)}</span>
                      {item.sessionName && (
                        <span className="px-1.5 py-0.5 rounded bg-indigo-100 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300 text-[10px] font-bold">
                          {item.sessionName}
                        </span>
                      )}
                    </div>
                    <span
                      className={`px-2 py-0.5 rounded-md font-bold text-[10px] ${
                        item.status === 'Tepat Waktu'
                          ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300'
                          : item.status === 'Teladan'
                          ? 'bg-teal-100 text-teal-800 dark:bg-teal-950 dark:text-teal-300'
                          : item.status === 'Pulang'
                          ? 'bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-300'
                          : item.status === 'Terlambat'
                          ? 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300'
                          : 'bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-300'
                      }`}
                    >
                      {item.status}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-slate-500 text-[11px]">
                    <span>Masuk: {item.timeIn || '-'}</span>
                    <span>Pulang: {item.timeOut || '-'}</span>
                  </div>
                  {item.notes && (
                    <div className="text-[11px] text-slate-400 italic pt-1 border-t border-slate-200/50 dark:border-slate-700/50">
                      {item.notes}
                    </div>
                  )}
                  {(item.photoUrl || item.photoFileId) && (
                    <div className="pt-1">
                      <span
                        role="button"
                        tabIndex={0}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          setPreviewPermitPhoto({
                            src: item.photoUrl || `gas-photo://${item.photoFileId}`,
                            title: `${item.status} • ${formatIndoShort(item.date)}`,
                          });
                        }}
                        onKeyDown={(ev) => {
                          if (ev.key === 'Enter' || ev.key === ' ') {
                            ev.preventDefault();
                            ev.stopPropagation();
                            setPreviewPermitPhoto({
                              src: item.photoUrl || `gas-photo://${item.photoFileId}`,
                              title: `${item.status} • ${formatIndoShort(item.date)}`,
                            });
                          }
                        }}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 text-[10px] font-bold hover:underline cursor-pointer"
                      >
                        <Camera className="w-3 h-3" />
                        <span>Lihat Foto Bukti</span>
                      </span>
                    </div>
                  )}
                </button>
              ))
            )}
          </div>
        </div>
      </div>

      {showPermitModal && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-xs p-2 sm:p-4 animate-in fade-in duration-150">
          <div className="w-full max-w-md max-h-[92dvh] overflow-y-auto rounded-3xl bg-white dark:bg-slate-900 p-5 sm:p-8 shadow-2xl border border-slate-200 dark:border-slate-800 animate-in zoom-in-95">
            <h3 className="text-base font-bold text-slate-900 dark:text-white">Pengajuan Izin / Sakit Guru</h3>
            <p className="text-xs text-slate-500 mb-4">
              Tidak terikat dengan sesi — cukup pilih tanggal izin atau sakit dan lengkapi foto bukti untuk diperiksa Kepala Sekolah.
            </p>

            {permitError && (
              <div className="mb-4 p-3 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 text-xs text-red-700 dark:text-red-300">
                {permitError}
              </div>
            )}

            <form onSubmit={handleSavePermit} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Tanggal Izin / Sakit
                </label>
                <input
                  type="date"
                  value={permitDate}
                  onChange={(e) => setPermitDate(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-semibold bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl"
                  required
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Jenis Pengajuan
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => setPermitType('Izin')}
                    className={`py-2 text-xs font-bold rounded-xl border transition ${
                      permitType === 'Izin'
                        ? 'bg-indigo-600 text-white border-indigo-600'
                        : 'bg-slate-50 dark:bg-slate-800 border-slate-200 text-slate-700 dark:text-slate-300'
                    }`}
                  >
                    Izin Keperluan
                  </button>
                  <button
                    type="button"
                    onClick={() => setPermitType('Sakit')}
                    className={`py-2 text-xs font-bold rounded-xl border transition ${
                      permitType === 'Sakit'
                        ? 'bg-purple-600 text-white border-purple-600'
                        : 'bg-slate-50 dark:bg-slate-800 border-slate-200 text-slate-700 dark:text-slate-300'
                    }`}
                  >
                    Sakit
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Keterangan / Alasan
                </label>
                <textarea
                  value={permitNotes}
                  onChange={(e) => setPermitNotes(e.target.value)}
                  placeholder="Keterangan pengajuan..."
                  rows={3}
                  className="w-full p-3 text-xs bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl"
                  required
                />
              </div>

              <PermitPhotoCapture
                value={permitPhotoDataUrl}
                onChange={(val) => {
                  setPermitPhotoDataUrl(val);
                  if (val) setPermitError(null);
                }}
                required
                label={permitType === 'Sakit' ? 'Foto Surat Dokter / Bukti Sakit' : 'Foto Surat Izin / Bukti Pendukung'}
                helperText="Wajib ambil kamera atau unggah foto bukti agar pengajuan dapat dilihat Kepala Sekolah."
                disabled={isSubmitting}
                accent="indigo"
              />

              <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setShowPermitModal(false)}
                  className="px-4 py-2 text-xs font-semibold rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting || !permitPhotoDataUrl}
                  className="px-5 py-2 text-xs font-semibold rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white shadow disabled:opacity-50"
                >
                  {isSubmitting ? 'Mengirim...' : 'Kirim Pengajuan'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {previewPermitPhoto && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-xs p-4"
          onClick={() => setPreviewPermitPhoto(null)}
        >
          <div
            className="w-full max-w-lg rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-4 shadow-2xl space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <div className="text-sm font-bold text-slate-900 dark:text-white">{previewPermitPhoto.title}</div>
              <button
                type="button"
                onClick={() => setPreviewPermitPhoto(null)}
                className="px-3 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 text-xs font-bold text-slate-700 dark:text-slate-200 cursor-pointer"
              >
                Tutup
              </button>
            </div>
            <DriveImage
              src={previewPermitPhoto.src}
              alt={previewPermitPhoto.title}
              className="w-full max-h-[70vh] object-contain rounded-2xl bg-slate-100 dark:bg-slate-800"
            />
          </div>
        </div>
      )}
    </div>
  );
};
