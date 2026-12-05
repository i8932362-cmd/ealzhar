import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import { PermitRecord, TeacherAttendance } from '../types/index.ts';
import {
  fetchDrivePhotoDataUrl,
  fetchExternalImageAsDataUrl,
  gasGet,
  getWibTodayStr,
} from './api.ts';
import { formatIndoDate, formatIndoDateShort, formatIndoMonth } from './homeroomRecap.ts';

export interface TeacherRecapSummaryRow {
  teacherId: string;
  teacherName: string;
  nip: string;
  subject: string;
  email?: string;
  tepatWaktu: number;
  terlambat: number;
  pulang?: number;
  teladan?: number;
  izin: number;
  sakit: number;
  totalHadir: number;
  totalRecorded: number;
  belumPresensi: number;
  attendanceRate: number;
  latestDate: string | null;
  latestTimeIn: string | null;
  latestTimeOut: string | null;
  latestStatus: string;
  latestMethod: string | null;
  latestSessionName?: string | null;
  notes: string | null;
  latestPhotoFileId?: string;
  latestPhotoUrl?: string;
}

export interface TeacherRecapRecord {
  id: string;
  sessionId?: string;
  sessionName?: string;
  teacherId: string;
  teacherName?: string;
  nip?: string;
  subject?: string;
  date: string;
  timeIn: string;
  timeOut?: string;
  status: string;
  method: string;
  latitude?: number;
  longitude?: number;
  distanceMeters?: number;
  accuracyMeters?: number;
  gpsStatus?: string;
  notes?: string;
  photoFileId?: string;
  photoUrl?: string;
}

export interface TeacherRecapDailyBreakdown {
  date: string;
  tepatWaktu: number;
  terlambat: number;
  pulang?: number;
  teladan?: number;
  izin: number;
  sakit: number;
  total: number;
}

export interface TeacherRecapTotals {
  totalTeachers: number;
  totalRecords: number;
  tepatWaktu: number;
  terlambat: number;
  pulang?: number;
  teladan?: number;
  izin: number;
  sakit: number;
  hadirTotal: number;
  belumPresensi: number;
  attendanceRate: number;
}

export interface TeacherRecapPayload {
  period: 'daily' | 'weekly' | 'monthly';
  targetDate: string;
  month: string;
  rangeStart: string;
  rangeEnd: string;
  totals: TeacherRecapTotals;
  teacherSummaries: TeacherRecapSummaryRow[];
  records: TeacherRecapRecord[];
  dailyBreakdown: TeacherRecapDailyBreakdown[];
}

export interface TeacherPdfSchoolMeta {
  schoolName: string;
  schoolAddress?: string;
  schoolPhone?: string;
  academicYear?: string;
  schoolLogo?: string;
  principalName?: string;
  principalNip?: string;
}

interface NormalizedPdfImage {
  dataUrl: string;
  width: number;
  height: number;
}

interface PdfPermitEvidenceItem {
  key: string;
  teacherId: string;
  teacherName: string;
  nip: string;
  subject: string;
  date: string;
  timeIn: string;
  status: string;
  sessionName: string;
  method: string;
  notes: string;
  photoRef: string;
  photoFileId: string;
}

function sanitizeFilePart(str: string): string {
  return String(str || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function getLastTableY(doc: jsPDF, fallbackY: number): number {
  const anyDoc = doc as unknown as { lastAutoTable?: { finalY?: number } };
  return typeof anyDoc.lastAutoTable?.finalY === 'number' ? anyDoc.lastAutoTable.finalY : fallbackY;
}

function buildPhotoRef(photoUrl?: string, photoFileId?: string): string {
  const url = String(photoUrl || '').trim();
  if (url) return url;
  const fid = String(photoFileId || '').trim();
  return fid ? `gas-photo://${fid}` : '';
}

async function convertDataUrlToJpeg(rawDataUrl: string): Promise<NormalizedPdfImage | null> {
  if (!rawDataUrl || !rawDataUrl.startsWith('data:')) return null;
  return new Promise((resolve) => {
    const img = new Image();
    const timer = setTimeout(() => resolve(null), 6000);
    img.onload = () => {
      clearTimeout(timer);
      try {
        const natW = img.naturalWidth || img.width || 640;
        const natH = img.naturalHeight || img.height || 480;
        const maxDim = 760;
        const scale = Math.min(1, maxDim / Math.max(natW, natH));
        const targetW = Math.max(1, Math.round(natW * scale));
        const targetH = Math.max(1, Math.round(natH * scale));
        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, targetW, targetH);
        ctx.drawImage(img, 0, 0, targetW, targetH);
        const jpegDataUrl = canvas.toDataURL('image/jpeg', 0.84);
        resolve({ dataUrl: jpegDataUrl, width: targetW, height: targetH });
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => {
      clearTimeout(timer);
      resolve(null);
    };
    img.src = rawDataUrl;
  });
}

async function resolveAndNormalizeImage(photoRef: string, photoFileId?: string): Promise<NormalizedPdfImage | null> {
  const cleanRef = String(photoRef || '').trim();
  const cleanFileId = String(photoFileId || '').trim();
  if (!cleanRef && !cleanFileId) return null;

  let rawDataUrl: string | null = null;
  if (cleanRef.startsWith('data:')) {
    rawDataUrl = cleanRef;
  } else if (cleanRef) {
    rawDataUrl = await fetchExternalImageAsDataUrl(cleanRef);
  }
  if (!rawDataUrl && cleanFileId) {
    rawDataUrl = await fetchDrivePhotoDataUrl(cleanFileId);
  }
  if (!rawDataUrl) return null;
  return convertDataUrlToJpeg(rawDataUrl);
}

async function preloadPhotoMap(
  refs: Array<{ ref: string; fileId?: string }>,
  onProgress?: (label: string) => void
): Promise<Map<string, NormalizedPdfImage | null>> {
  const map = new Map<string, NormalizedPdfImage | null>();
  const uniqueTasks: Array<{ key: string; ref: string; fileId?: string }> = [];
  const seen = new Set<string>();

  for (const item of refs) {
    const key = String(item.ref || (item.fileId ? `gas-photo://${item.fileId}` : '')).trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    uniqueTasks.push({ key, ref: item.ref || key, fileId: item.fileId });
  }

  if (uniqueTasks.length === 0) return map;

  let completed = 0;
  const concurrency = 4;
  let cursor = 0;

  const worker = async () => {
    while (cursor < uniqueTasks.length) {
      const idx = cursor++;
      const task = uniqueTasks[idx];
      try {
        const normalized = await resolveAndNormalizeImage(task.ref, task.fileId);
        map.set(task.key, normalized);
      } catch {
        map.set(task.key, null);
      } finally {
        completed++;
        onProgress?.(`Memuat bukti foto (${completed}/${uniqueTasks.length})...`);
      }
    }
  };

  onProgress?.(`Memuat bukti foto (0/${uniqueTasks.length})...`);
  const workers = Array.from({ length: Math.min(concurrency, uniqueTasks.length) }, () => worker());
  await Promise.all(workers);
  return map;
}

async function fetchTeacherPermitsInRange(params: {
  startDate?: string;
  endDate?: string;
}): Promise<PermitRecord[]> {
  try {
    const query: Record<string, string> = {
      personType: 'teacher',
      status: 'ALL',
    };
    if (params.startDate) query.startDate = params.startDate;
    if (params.endDate) query.endDate = params.endDate;
    const res = await gasGet<PermitRecord[]>('permitsList', query);
    if (res.success && Array.isArray(res.data)) {
      return res.data;
    }
  } catch (err) {
    console.warn('Failed to fetch teacher permits for PDF export:', err);
  }
  return [];
}

function drawSchoolReportHeader(
  doc: jsPDF,
  meta: TeacherPdfSchoolMeta,
  titleText: string,
  subtitleLines: string[],
  logoImg?: NormalizedPdfImage | null
): number {
  const pageW = doc.internal.pageSize.getWidth();
  const marginX = 14;

  // Top accent bar
  doc.setFillColor(30, 58, 138);
  doc.rect(marginX, 10, pageW - marginX * 2, 1.8, 'F');

  let textStartX = marginX;
  if (logoImg) {
    try {
      const maxLogo = 13;
      const ratio = Math.min(maxLogo / logoImg.width, maxLogo / logoImg.height);
      const lw = logoImg.width * ratio;
      const lh = logoImg.height * ratio;
      doc.addImage(logoImg.dataUrl, 'JPEG', marginX, 14, lw, lh);
      textStartX = marginX + lw + 3.5;
    } catch {
      textStartX = marginX;
    }
  }

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.setTextColor(15, 23, 42);
  doc.text((meta.schoolName || 'YAYASAN MAMBAUL ULUM').toUpperCase(), textStartX, 18.5);

  const infoParts = [meta.schoolAddress, meta.schoolPhone ? `Telp. ${meta.schoolPhone}` : ''].filter(Boolean);
  if (infoParts.length > 0) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.8);
    doc.setTextColor(100, 116, 139);
    const wrapped = doc.splitTextToSize(infoParts.join(' • '), pageW - textStartX - marginX);
    doc.text(wrapped.slice(0, 2), textStartX, 23);
  }

  const dividerY = 30;
  doc.setDrawColor(203, 213, 225);
  doc.setLineWidth(0.4);
  doc.line(marginX, dividerY, pageW - marginX, dividerY);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(30, 64, 175);
  doc.text(titleText, marginX, dividerY + 6.5);

  let curY = dividerY + 11.5;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.3);
  doc.setTextColor(51, 65, 85);
  for (const line of subtitleLines) {
    const wrappedLine = doc.splitTextToSize(line, pageW - marginX * 2);
    doc.text(wrappedLine, marginX, curY);
    curY += wrappedLine.length * 4.2;
  }

  return curY + 2;
}

function drawPrincipalSignatureFooter(doc: jsPDF, meta: TeacherPdfSchoolMeta, startY: number): void {
  const pageH = doc.internal.pageSize.getHeight();
  const pageW = doc.internal.pageSize.getWidth();
  const marginX = 14;

  let sigY = startY + 8;
  if (sigY + 34 > pageH - 14) {
    doc.addPage();
    sigY = 20;
  }

  const rightCenterX = pageW - marginX - 34;
  const todayIndo = formatIndoDate(getWibTodayStr());

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.3);
  doc.setTextColor(71, 85, 105);
  doc.text(`Dicetak pada: ${todayIndo}`, marginX, sigY + 6);
  if (meta.academicYear) {
    doc.text(`Tahun Ajaran: ${meta.academicYear}`, marginX, sigY + 10.5);
  }

  doc.setTextColor(15, 23, 42);
  doc.text('Mengetahui,', rightCenterX, sigY, { align: 'center' });
  doc.text('Kepala Sekolah', rightCenterX, sigY + 4.5, { align: 'center' });

  doc.setFont('helvetica', 'bold');
  doc.text(meta.principalName || 'Kepala Sekolah', rightCenterX, sigY + 22, { align: 'center' });
  if (meta.principalNip) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.8);
    doc.setTextColor(100, 116, 139);
    doc.text(`NIP. ${meta.principalNip}`, rightCenterX, sigY + 26.5, { align: 'center' });
  }
}

function applyPageNumbers(doc: jsPDF): void {
  const totalPages = doc.getNumberOfPages();
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const marginX = 14;

  for (let i = 1; i <= totalPages; i++) {
    doc.setPage(i);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(148, 163, 184);
    doc.text(`Dokumen Resmi Rekap Presensi Guru`, marginX, pageH - 7);
    doc.text(`Halaman ${i} dari ${totalPages}`, pageW - marginX, pageH - 7, { align: 'right' });
  }
}

function applyStatusCellStyle(statusText: string, cell: { styles: { textColor?: unknown; fillColor?: unknown } }): void {
  if (statusText === 'Tepat Waktu') {
    cell.styles.textColor = [4, 120, 87];
    cell.styles.fillColor = [236, 253, 245];
  } else if (statusText === 'Teladan') {
    cell.styles.textColor = [15, 118, 110];
    cell.styles.fillColor = [204, 251, 241];
  } else if (statusText === 'Pulang') {
    cell.styles.textColor = [3, 105, 161];
    cell.styles.fillColor = [240, 249, 255];
  } else if (statusText === 'Terlambat') {
    cell.styles.textColor = [180, 83, 9];
    cell.styles.fillColor = [255, 251, 235];
  } else if (statusText === 'Izin') {
    cell.styles.textColor = [29, 78, 216];
    cell.styles.fillColor = [239, 246, 255];
  } else if (statusText === 'Sakit') {
    cell.styles.textColor = [126, 34, 206];
    cell.styles.fillColor = [250, 245, 255];
  } else if (statusText === 'Belum Presensi') {
    cell.styles.textColor = [100, 116, 139];
  }
}

function renderEvidenceGalleryCards(
  doc: jsPDF,
  startY: number,
  title: string,
  items: PdfPermitEvidenceItem[],
  photoMap: Map<string, NormalizedPdfImage | null>
): number {
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const marginX = 14;
  const usableW = pageW - marginX * 2;
  const gapX = 6;
  const cardW = (usableW - gapX) / 2;
  const cardH = 76;

  let curY = startY;
  if (curY + 26 > pageH - 16) {
    doc.addPage();
    curY = 18;
  }

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.5);
  doc.setTextColor(15, 23, 42);
  doc.text(title, marginX, curY);
  curY += 4;

  if (items.length === 0) {
    doc.setFillColor(248, 250, 252);
    doc.setDrawColor(226, 232, 240);
    doc.roundedRect(marginX, curY, usableW, 12, 2, 2, 'FD');
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.2);
    doc.setTextColor(100, 116, 139);
    doc.text('Tidak ada lampiran bukti foto pada periode atau filter yang dipilih.', marginX + 4, curY + 7.5);
    return curY + 16;
  }

  for (let i = 0; i < items.length; i += 2) {
    if (curY + cardH > pageH - 16) {
      doc.addPage();
      curY = 18;
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(9);
      doc.setTextColor(71, 85, 105);
      doc.text(`${title} (Lanjutan)`, marginX, curY);
      curY += 4;
    }

    const pair = items.slice(i, i + 2);
    pair.forEach((item, colIdx) => {
      const cardX = marginX + colIdx * (cardW + gapX);
      const isSakit = item.status === 'Sakit';
      const isIzin = item.status === 'Izin';

      // Outer Card
      doc.setFillColor(255, 255, 255);
      doc.setDrawColor(203, 213, 225);
      doc.setLineWidth(0.35);
      doc.roundedRect(cardX, curY, cardW, cardH, 2.2, 2.2, 'FD');

      // Header strip inside card
      if (isSakit) {
        doc.setFillColor(243, 232, 255);
      } else if (isIzin) {
        doc.setFillColor(219, 234, 254);
      } else {
        doc.setFillColor(241, 245, 249);
      }
      doc.roundedRect(cardX, curY, cardW, 8.5, 2.2, 2.2, 'F');
      // Square off bottom corners of header strip
      doc.rect(cardX, curY + 4, cardW, 4.5, 'F');

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.6);
      if (isSakit) {
        doc.setTextColor(107, 33, 168);
      } else if (isIzin) {
        doc.setTextColor(29, 78, 216);
      } else {
        doc.setTextColor(30, 41, 59);
      }
      doc.text(`#${i + colIdx + 1} • ${item.status.toUpperCase()}`, cardX + 3, curY + 5.6);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.3);
      doc.setTextColor(71, 85, 105);
      const dateLabel = `${formatIndoDateShort(item.date)}${item.timeIn ? ` (${item.timeIn})` : ''}`;
      doc.text(dateLabel, cardX + cardW - 3, curY + 5.6, { align: 'right' });

      // Photo frame box
      const frameX = cardX + 3;
      const frameY = curY + 10.5;
      const frameW = cardW - 6;
      const frameH = 42;
      doc.setFillColor(248, 250, 252);
      doc.setDrawColor(226, 232, 240);
      doc.roundedRect(frameX, frameY, frameW, frameH, 1.5, 1.5, 'FD');

      const img = item.photoRef ? photoMap.get(item.photoRef) : null;
      if (img) {
        try {
          const pad = 1.2;
          const availW = frameW - pad * 2;
          const availH = frameH - pad * 2;
          const scale = Math.min(availW / img.width, availH / img.height);
          const drawW = img.width * scale;
          const drawH = img.height * scale;
          const drawX = frameX + (frameW - drawW) / 2;
          const drawY = frameY + (frameH - drawH) / 2;
          doc.addImage(img.dataUrl, 'JPEG', drawX, drawY, drawW, drawH);
        } catch {
          doc.setFont('helvetica', 'italic');
          doc.setFontSize(7.5);
          doc.setTextColor(148, 163, 184);
          doc.text('Gagal merender gambar bukti', frameX + frameW / 2, frameY + frameH / 2, { align: 'center' });
        }
      } else {
        doc.setFont('helvetica', 'italic');
        doc.setFontSize(7.5);
        doc.setTextColor(148, 163, 184);
        const emptyText = item.photoRef
          ? 'Bukti foto tidak dapat dimuat dari Drive'
          : 'Tidak ada foto bukti terlampir';
        doc.text(emptyText, frameX + frameW / 2, frameY + frameH / 2, { align: 'center' });
      }

      // Details below photo
      const metaY = frameY + frameH + 4.2;
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8.2);
      doc.setTextColor(15, 23, 42);
      const nameTrunc = doc.splitTextToSize(item.teacherName || 'Guru', frameW)[0] || 'Guru';
      doc.text(nameTrunc, frameX, metaY);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.2);
      doc.setTextColor(71, 85, 105);
      const subText = `NIP: ${item.nip || '-'} • ${item.sessionName || 'Tanpa Sesi'}`;
      const subTrunc = doc.splitTextToSize(subText, frameW)[0] || subText;
      doc.text(subTrunc, frameX, metaY + 3.8);

      const noteRaw = item.notes ? `Ket: ${item.notes}` : 'Ket: -';
      const noteLines = doc.splitTextToSize(noteRaw, frameW).slice(0, 2);
      doc.setTextColor(51, 65, 85);
      doc.text(noteLines, frameX, metaY + 7.8);
    });

    curY += cardH + 5;
  }

  return curY;
}

export async function exportTeacherRecapPdf(params: {
  recap: TeacherRecapPayload;
  period: 'daily' | 'weekly' | 'monthly';
  sessionFilter: string;
  sessionLabel: string;
  searchQuery: string;
  statusFilter: string;
  activeTeacherIds?: Set<string>;
  meta: TeacherPdfSchoolMeta;
  onProgress?: (label: string) => void;
}): Promise<void> {
  const {
    recap,
    period,
    sessionFilter,
    sessionLabel,
    searchQuery,
    statusFilter,
    activeTeacherIds,
    meta,
    onProgress,
  } = params;

  onProgress?.('Mengambil data izin & bukti foto guru...');

  // Always fetch teacher permit submissions in the active date range so that
  // Izin / Sakit (Tanpa Sesi) and their Drive photos are NEVER missing even when viewing a specific session.
  const fetchedPermits = await fetchTeacherPermitsInRange({
    startDate: recap.rangeStart,
    endDate: recap.rangeEnd,
  });

  // Deduplicate & merge extra permits (Tanpa Sesi) into records for complete PDF reporting
  const existingRecordIds = new Set(recap.records.map((r) => String(r.id || '').trim()).filter(Boolean));
  const existingRecordKeys = new Set(
    recap.records.map((r) => `${r.teacherId}__${r.date}__${r.status}__${r.timeIn || ''}`)
  );

  const extraPermitRecords: TeacherRecapRecord[] = [];
  for (const p of fetchedPermits) {
    if (p.personType !== 'teacher') continue;
    if (p.date < recap.rangeStart || p.date > recap.rangeEnd) continue;
    if (activeTeacherIds && activeTeacherIds.size > 0 && p.personId && !activeTeacherIds.has(p.personId)) {
      continue;
    }
    const pKey = `${p.personId}__${p.date}__${p.status}__${p.timeIn || ''}`;
    if ((p.id && existingRecordIds.has(p.id)) || existingRecordKeys.has(pKey)) continue;

    extraPermitRecords.push({
      id: p.id,
      sessionId: p.sessionId || '',
      sessionName: p.sessionName || 'Tanpa Sesi',
      teacherId: p.personId,
      teacherName: p.personName,
      nip: p.identifier || '-',
      subject: p.subLabel || 'Guru',
      date: p.date,
      timeIn: p.timeIn || '-',
      timeOut: '',
      status: p.status,
      method: p.method || 'MANUAL',
      notes: p.notes || '',
      photoFileId: p.photoFileId || '',
      photoUrl: buildPhotoRef(p.photoUrl, p.photoFileId),
    });
  }

  const allMergedRecords = [...recap.records, ...extraPermitRecords].sort((a, b) => {
    const dCmp = String(b.date || '').localeCompare(String(a.date || ''));
    if (dCmp !== 0) return dCmp;
    return String(b.timeOut || b.timeIn || '').localeCompare(String(a.timeOut || a.timeIn || ''));
  });

  // Clone & enrich teacherSummaries with any extra Tanpa Sesi Izin/Sakit records
  const extraByTeacher = new Map<string, TeacherRecapRecord[]>();
  for (const er of extraPermitRecords) {
    const list = extraByTeacher.get(er.teacherId) || [];
    list.push(er);
    extraByTeacher.set(er.teacherId, list);
  }

  const enrichedSummaries: TeacherRecapSummaryRow[] = recap.teacherSummaries
    .filter((row) => !activeTeacherIds || activeTeacherIds.size === 0 || activeTeacherIds.has(row.teacherId))
    .map((row) => {
      const extras = extraByTeacher.get(row.teacherId) || [];
      if (extras.length === 0) return { ...row };

      const cloned: TeacherRecapSummaryRow = { ...row };
      let addedIzin = 0;
      let addedSakit = 0;
      for (const ex of extras) {
        if (ex.status === 'Izin') addedIzin++;
        else if (ex.status === 'Sakit') addedSakit++;
      }
      cloned.izin += addedIzin;
      cloned.sakit += addedSakit;
      cloned.totalRecorded += extras.length;
      if (cloned.belumPresensi > 0) cloned.belumPresensi = 0;
      cloned.attendanceRate =
        cloned.totalRecorded > 0 ? Math.round((cloned.totalHadir / cloned.totalRecorded) * 100) : 0;

      // In daily view, if session record was Belum Presensi, display the Izin/Sakit details & photo!
      if (cloned.latestStatus === 'Belum Presensi' || !cloned.latestDate) {
        const primaryExtra = extras[0];
        cloned.latestDate = primaryExtra.date;
        cloned.latestTimeIn = primaryExtra.timeIn || '-';
        cloned.latestStatus = primaryExtra.status;
        cloned.latestMethod = primaryExtra.method || 'PENGAJUAN IZIN';
        cloned.latestSessionName = primaryExtra.sessionName || 'Tanpa Sesi';
        cloned.notes = primaryExtra.notes || null;
        cloned.latestPhotoFileId = primaryExtra.photoFileId || '';
        cloned.latestPhotoUrl = buildPhotoRef(primaryExtra.photoUrl, primaryExtra.photoFileId);
      } else if (!cloned.latestPhotoUrl && !cloned.latestPhotoFileId) {
        const withPhoto = extras.find((e) => e.photoUrl || e.photoFileId);
        if (withPhoto) {
          cloned.latestPhotoFileId = withPhoto.photoFileId || '';
          cloned.latestPhotoUrl = buildPhotoRef(withPhoto.photoUrl, withPhoto.photoFileId);
        }
      }
      return cloned;
    });

  // Apply search & status filter consistently
  const q = searchQuery.trim().toLowerCase();
  const matchesQuery = (name?: string, nip?: string, subject?: string) =>
    !q ||
    String(name || '').toLowerCase().includes(q) ||
    String(nip || '').toLowerCase().includes(q) ||
    String(subject || '').toLowerCase().includes(q);

  const filteredSummaries = enrichedSummaries.filter((item) => {
    if (!matchesQuery(item.teacherName, item.nip, item.subject)) return false;
    if (statusFilter === 'ALL') return true;
    if (period === 'daily') return item.latestStatus === statusFilter;
    if (statusFilter === 'Tepat Waktu') return item.tepatWaktu > 0;
    if (statusFilter === 'Terlambat') return item.terlambat > 0;
    if (statusFilter === 'Pulang') return (item.pulang || 0) > 0;
    if (statusFilter === 'Teladan') return (item.teladan || 0) > 0;
    if (statusFilter === 'Izin') return item.izin > 0;
    if (statusFilter === 'Sakit') return item.sakit > 0;
    if (statusFilter === 'Belum Presensi') return item.totalRecorded === 0;
    return true;
  });

  const filteredRecords = allMergedRecords.filter((rec) => {
    if (!matchesQuery(rec.teacherName, rec.nip, rec.subject)) return false;
    if (statusFilter !== 'ALL' && statusFilter !== 'Belum Presensi') {
      return rec.status === statusFilter;
    }
    return true;
  });

  // Collect all Permit / Evidence items for the dedicated Izin & Sakit + Bukti Foto section
  const permitItemsMap = new Map<string, PdfPermitEvidenceItem>();
  const addPermitItem = (rec: TeacherRecapRecord) => {
    if (!matchesQuery(rec.teacherName, rec.nip, rec.subject)) return;
    const isPermit = rec.status === 'Izin' || rec.status === 'Sakit';
    const photoRef = buildPhotoRef(rec.photoUrl, rec.photoFileId);
    if (!isPermit && !photoRef) return;
    if ((statusFilter === 'Izin' || statusFilter === 'Sakit') && rec.status !== statusFilter) return;

    const dedupeKey = rec.id || `${rec.teacherId}__${rec.date}__${rec.status}__${rec.timeIn}`;
    if (permitItemsMap.has(dedupeKey)) return;
    permitItemsMap.set(dedupeKey, {
      key: dedupeKey,
      teacherId: rec.teacherId,
      teacherName: rec.teacherName || 'Guru',
      nip: rec.nip || '-',
      subject: rec.subject || 'Guru',
      date: rec.date,
      timeIn: rec.timeIn || '-',
      status: rec.status,
      sessionName: rec.sessionName || (isPermit ? 'Tanpa Sesi' : '-'),
      method: rec.method || '-',
      notes: rec.notes || '-',
      photoRef,
      photoFileId: rec.photoFileId || '',
    });
  };

  allMergedRecords.forEach(addPermitItem);

  const evidenceItems = Array.from(permitItemsMap.values()).sort((a, b) => {
    const dCmp = String(b.date || '').localeCompare(String(a.date || ''));
    if (dCmp !== 0) return dCmp;
    return String(a.teacherName || '').localeCompare(String(b.teacherName || ''));
  });

  // Recompute KPI totals cleanly across enriched summaries / merged records
  const mergedTotals = {
    totalTeachers: enrichedSummaries.length,
    totalRecords: allMergedRecords.length,
    tepatWaktu: 0,
    terlambat: 0,
    pulang: 0,
    teladan: 0,
    izin: 0,
    sakit: 0,
    hadirTotal: 0,
    belumPresensi: 0,
    attendanceRate: recap.totals.attendanceRate,
  };
  for (const r of allMergedRecords) {
    if (r.status === 'Tepat Waktu') mergedTotals.tepatWaktu++;
    else if (r.status === 'Terlambat') mergedTotals.terlambat++;
    else if (r.status === 'Pulang') mergedTotals.pulang++;
    else if (r.status === 'Teladan') mergedTotals.teladan++;
    else if (r.status === 'Izin') mergedTotals.izin++;
    else if (r.status === 'Sakit') mergedTotals.sakit++;
  }
  mergedTotals.hadirTotal =
    mergedTotals.tepatWaktu + mergedTotals.terlambat + mergedTotals.pulang + mergedTotals.teladan;
  if (period === 'daily') {
    mergedTotals.belumPresensi = enrichedSummaries.filter((s) => s.latestStatus === 'Belum Presensi').length;
    mergedTotals.attendanceRate =
      mergedTotals.totalTeachers > 0
        ? Math.round((mergedTotals.hadirTotal / mergedTotals.totalTeachers) * 100)
        : 0;
  } else {
    mergedTotals.belumPresensi = enrichedSummaries.filter((s) => s.totalRecorded === 0).length;
    mergedTotals.attendanceRate =
      mergedTotals.totalRecords > 0
        ? Math.round((mergedTotals.hadirTotal / mergedTotals.totalRecords) * 100)
        : 0;
  }

  // Preload photos (school logo + all permit / record evidence images)
  const photoRefsToLoad: Array<{ ref: string; fileId?: string }> = [];
  if (meta.schoolLogo) {
    photoRefsToLoad.push({ ref: meta.schoolLogo });
  }
  for (const item of evidenceItems) {
    if (item.photoRef || item.photoFileId) {
      photoRefsToLoad.push({ ref: item.photoRef, fileId: item.photoFileId });
    }
  }
  const photoMap = await preloadPhotoMap(photoRefsToLoad, onProgress);

  onProgress?.('Menyusun dokumen PDF...');

  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const marginX = 14;
  const logoImg = meta.schoolLogo ? photoMap.get(meta.schoolLogo) || null : null;

  const periodTitle =
    period === 'daily'
      ? `Harian (${formatIndoDate(recap.rangeStart)})`
      : period === 'weekly'
      ? `Mingguan (${formatIndoDate(recap.rangeStart)} s.d. ${formatIndoDate(recap.rangeEnd)})`
      : `Bulanan (${formatIndoMonth(recap.month)} • ${formatIndoDateShort(recap.rangeStart)}–${formatIndoDateShort(recap.rangeEnd)})`;

  const subtitleLines = [
    `Periode: ${periodTitle}   |   Sesi Aktif: ${sessionLabel}`,
    `Filter Status: ${statusFilter === 'ALL' ? 'Semua Status' : statusFilter}${
      q ? `   |   Pencarian: "${searchQuery}"` : ''
    }${extraPermitRecords.length > 0 && sessionFilter !== 'ALL' && sessionFilter !== 'TANPA_SESI' ? '   |   Termasuk Pengajuan Izin/Sakit Tanpa Sesi' : ''}`,
  ];

  let curY = drawSchoolReportHeader(doc, meta, 'LAPORAN REKAPITULASI PRESENSI GURU', subtitleLines, logoImg);

  // KPI Summary Table
  autoTable(doc, {
    startY: curY,
    margin: { left: marginX, right: marginX },
    theme: 'grid',
    head: [
      [
        'Guru Aktif',
        'Tepat Waktu',
        'Terlambat',
        'Pulang',
        'Teladan',
        'Izin',
        'Sakit',
        'Total Hadir',
        period === 'daily' ? 'Belum Presensi' : 'Tingkat Hadir',
      ],
    ],
    body: [
      [
        `${mergedTotals.totalTeachers}`,
        `${mergedTotals.tepatWaktu}`,
        `${mergedTotals.terlambat}`,
        `${mergedTotals.pulang}`,
        `${mergedTotals.teladan}`,
        `${mergedTotals.izin}`,
        `${mergedTotals.sakit}`,
        `${mergedTotals.hadirTotal}`,
        period === 'daily' ? `${mergedTotals.belumPresensi}` : `${mergedTotals.attendanceRate}%`,
      ],
    ],
    headStyles: {
      fillColor: [30, 58, 138],
      textColor: 255,
      fontSize: 7.5,
      fontStyle: 'bold',
      halign: 'center',
    },
    bodyStyles: {
      fontSize: 8.8,
      fontStyle: 'bold',
      halign: 'center',
      textColor: [15, 23, 42],
    },
  });

  curY = getLastTableY(doc, curY + 16) + 6;

  // Section 1: Main Teacher Recap Table
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.5);
  doc.setTextColor(15, 23, 42);
  doc.text(
    period === 'daily'
      ? `1. Daftar Kehadiran Guru (${filteredSummaries.length} Guru)`
      : `1. Rekapitulasi Kehadiran Per Guru (${filteredSummaries.length} Guru)`,
    marginX,
    curY
  );
  curY += 2.5;

  if (period === 'daily') {
    const dailyRows =
      filteredSummaries.length === 0
        ? [['-', '-', 'Tidak ada data guru yang sesuai filter', '-', '-', '-', '-', '-', '-']]
        : filteredSummaries.map((row, idx) => {
            const hasPhoto = Boolean(row.latestPhotoUrl || row.latestPhotoFileId);
            return [
              `${idx + 1}`,
              row.nip || '-',
              row.teacherName,
              row.subject || '-',
              row.latestTimeIn || '-',
              row.latestTimeOut || '-',
              row.latestStatus,
              `${row.latestMethod || '-'}${row.notes ? ` • ${row.notes}` : ''}`,
              hasPhoto ? 'Ada Foto' : '-',
            ];
          });

    autoTable(doc, {
      startY: curY,
      margin: { left: marginX, right: marginX },
      theme: 'striped',
      head: [['No', 'NIP', 'Nama Guru', 'Mapel/Jabatan', 'Masuk', 'Pulang', 'Status', 'Metode & Catatan', 'Bukti']],
      body: dailyRows,
      styles: { fontSize: 7.3, cellPadding: 1.7, textColor: [30, 41, 59] },
      headStyles: { fillColor: [30, 64, 175], textColor: 255, fontStyle: 'bold' },
      columnStyles: {
        0: { halign: 'center', cellWidth: 8 },
        1: { cellWidth: 21 },
        2: { cellWidth: 33, fontStyle: 'bold' },
        3: { cellWidth: 23 },
        4: { halign: 'center', cellWidth: 14 },
        5: { halign: 'center', cellWidth: 14 },
        6: { halign: 'center', cellWidth: 21, fontStyle: 'bold' },
        7: { cellWidth: 'auto' },
        8: { halign: 'center', cellWidth: 14 },
      },
      didParseCell: (data) => {
        if (data.section === 'body' && data.column.index === 6) {
          applyStatusCellStyle(String(data.cell.raw || ''), data.cell);
        }
      },
    });
  } else {
    const periodRows =
      filteredSummaries.length === 0
        ? [['-', '-', 'Tidak ada data guru yang sesuai filter', '-', '0', '0', '0', '0', '0', '0', '0', '0', '0%']]
        : filteredSummaries.map((row, idx) => [
            `${idx + 1}`,
            row.nip || '-',
            row.teacherName,
            row.subject || '-',
            `${row.tepatWaktu}`,
            `${row.terlambat}`,
            `${row.pulang || 0}`,
            `${row.teladan || 0}`,
            `${row.izin}`,
            `${row.sakit}`,
            `${row.totalHadir}`,
            `${row.totalRecorded}`,
            `${row.attendanceRate}%`,
          ]);

    autoTable(doc, {
      startY: curY,
      margin: { left: marginX, right: marginX },
      theme: 'striped',
      head: [
        [
          'No',
          'NIP',
          'Nama Guru',
          'Mapel',
          'Tepat',
          'Telat',
          'Pulang',
          'Teladan',
          'Izin',
          'Sakit',
          'Hadir',
          'Cat.',
          '%',
        ],
      ],
      body: periodRows,
      styles: { fontSize: 7.2, cellPadding: 1.6, textColor: [30, 41, 59] },
      headStyles: { fillColor: [30, 64, 175], textColor: 255, fontStyle: 'bold', halign: 'center' },
      columnStyles: {
        0: { halign: 'center', cellWidth: 7.5 },
        1: { cellWidth: 20 },
        2: { cellWidth: 34, fontStyle: 'bold' },
        3: { cellWidth: 22 },
        4: { halign: 'center' },
        5: { halign: 'center' },
        6: { halign: 'center' },
        7: { halign: 'center' },
        8: { halign: 'center' },
        9: { halign: 'center' },
        10: { halign: 'center', fontStyle: 'bold' },
        11: { halign: 'center' },
        12: { halign: 'center', fontStyle: 'bold' },
      },
    });
  }

  curY = getLastTableY(doc, curY + 25) + 6;

  // Section 2: Daily Breakdown (if weekly/monthly)
  if (period !== 'daily' && recap.dailyBreakdown && recap.dailyBreakdown.length > 0) {
    const pageH = doc.internal.pageSize.getHeight();
    if (curY + 28 > pageH - 16) {
      doc.addPage();
      curY = 18;
    }

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.5);
    doc.setTextColor(15, 23, 42);
    doc.text(`2. Ringkasan Harian Per Tanggal (${recap.dailyBreakdown.length} Hari)`, marginX, curY);
    curY += 2.5;

    autoTable(doc, {
      startY: curY,
      margin: { left: marginX, right: marginX },
      theme: 'grid',
      head: [['No', 'Tanggal', 'Tepat Waktu', 'Terlambat', 'Pulang', 'Teladan', 'Izin', 'Sakit', 'Total Catatan']],
      body: recap.dailyBreakdown.map((d, idx) => [
        `${idx + 1}`,
        formatIndoDate(d.date),
        `${d.tepatWaktu}`,
        `${d.terlambat}`,
        `${d.pulang || 0}`,
        `${d.teladan || 0}`,
        `${d.izin}`,
        `${d.sakit}`,
        `${d.total}`,
      ]),
      styles: { fontSize: 7.4, cellPadding: 1.6, halign: 'center' },
      headStyles: { fillColor: [51, 65, 85], textColor: 255, fontStyle: 'bold' },
      columnStyles: {
        0: { cellWidth: 9 },
        1: { halign: 'left', cellWidth: 46 },
      },
    });

    curY = getLastTableY(doc, curY + 20) + 6;
  }

  // Section 3: Detailed Period Log (if weekly/monthly or multiple records exist)
  if (period !== 'daily' && filteredRecords.length > 0) {
    const pageH = doc.internal.pageSize.getHeight();
    if (curY + 28 > pageH - 16) {
      doc.addPage();
      curY = 18;
    }

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.5);
    doc.setTextColor(15, 23, 42);
    doc.text(`3. Log Detail Presensi Guru (${filteredRecords.length} Baris)`, marginX, curY);
    curY += 2.5;

    autoTable(doc, {
      startY: curY,
      margin: { left: marginX, right: marginX },
      theme: 'striped',
      head: [['No', 'Tanggal', 'Sesi', 'Nama Guru', 'Masuk', 'Pulang', 'Status', 'Catatan / GPS', 'Bukti']],
      body: filteredRecords.map((rec, idx) => {
        const hasPhoto = Boolean(rec.photoUrl || rec.photoFileId);
        const gpsPrefix = rec.distanceMeters !== undefined ? `${rec.distanceMeters}m • ` : '';
        return [
          `${idx + 1}`,
          formatIndoDateShort(rec.date),
          rec.sessionName || '-',
          rec.teacherName || '-',
          rec.timeIn || '-',
          rec.timeOut || '-',
          rec.status,
          `${gpsPrefix}${rec.notes || rec.method || '-'}`,
          hasPhoto ? 'Ada Foto' : '-',
        ];
      }),
      styles: { fontSize: 7.1, cellPadding: 1.5, textColor: [30, 41, 59] },
      headStyles: { fillColor: [71, 85, 105], textColor: 255, fontStyle: 'bold' },
      columnStyles: {
        0: { halign: 'center', cellWidth: 8 },
        1: { cellWidth: 21 },
        2: { cellWidth: 22 },
        3: { cellWidth: 32, fontStyle: 'bold' },
        4: { halign: 'center', cellWidth: 13 },
        5: { halign: 'center', cellWidth: 13 },
        6: { halign: 'center', cellWidth: 19, fontStyle: 'bold' },
        7: { cellWidth: 'auto' },
        8: { halign: 'center', cellWidth: 14 },
      },
      didParseCell: (data) => {
        if (data.section === 'body' && data.column.index === 6) {
          applyStatusCellStyle(String(data.cell.raw || ''), data.cell);
        }
      },
    });

    curY = getLastTableY(doc, curY + 20) + 6;
  }

  // Section 4: Dedicated Izin / Sakit Table + Embedded Photo Evidence Cards
  const permitOnlyItems = evidenceItems.filter((item) => item.status === 'Izin' || item.status === 'Sakit');
  const pageH = doc.internal.pageSize.getHeight();
  if (curY + 28 > pageH - 16) {
    doc.addPage();
    curY = 18;
  }

  const sectionNum = period === 'daily' ? 2 : filteredRecords.length > 0 ? 4 : 3;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.5);
  doc.setTextColor(15, 23, 42);
  doc.text(
    `${sectionNum}. Rekap Pengajuan Izin / Sakit Guru & Bukti (${permitOnlyItems.length} Pengajuan)`,
    marginX,
    curY
  );
  curY += 2.5;

  const permitTableBody =
    permitOnlyItems.length === 0
      ? [['-', '-', 'Tidak ada pengajuan Izin / Sakit guru pada periode ini', '-', '-', '-', '-', '-']]
      : permitOnlyItems.map((item, idx) => [
          `${idx + 1}`,
          formatIndoDateShort(item.date),
          item.teacherName,
          item.nip,
          item.status,
          item.sessionName || 'Tanpa Sesi',
          item.notes || '-',
          item.photoRef ? (photoMap.get(item.photoRef) ? 'Terlampir' : 'Gagal Muat') : 'Tidak Ada',
        ]);

  autoTable(doc, {
    startY: curY,
    margin: { left: marginX, right: marginX },
    theme: 'grid',
    head: [['No', 'Tanggal', 'Nama Guru', 'NIP', 'Jenis', 'Sesi / Sumber', 'Keterangan / Alasan', 'Bukti Foto']],
    body: permitTableBody,
    styles: { fontSize: 7.3, cellPadding: 1.7, textColor: [30, 41, 59] },
    headStyles: { fillColor: [37, 99, 235], textColor: 255, fontStyle: 'bold' },
    columnStyles: {
      0: { halign: 'center', cellWidth: 8 },
      1: { cellWidth: 21 },
      2: { cellWidth: 32, fontStyle: 'bold' },
      3: { cellWidth: 21 },
      4: { halign: 'center', cellWidth: 15, fontStyle: 'bold' },
      5: { cellWidth: 22 },
      6: { cellWidth: 'auto' },
      7: { halign: 'center', cellWidth: 18 },
    },
    didParseCell: (data) => {
      if (data.section === 'body' && data.column.index === 4) {
        applyStatusCellStyle(String(data.cell.raw || ''), data.cell);
      }
    },
  });

  curY = getLastTableY(doc, curY + 20) + 6;

  if (evidenceItems.length > 0) {
    curY = renderEvidenceGalleryCards(
      doc,
      curY,
      'LAMPIRAN BUKTI FOTO IZIN / SAKIT & PRESENSI GURU',
      evidenceItems,
      photoMap
    );
  }

  drawPrincipalSignatureFooter(doc, meta, curY);
  applyPageNumbers(doc);

  const periodSlug = period === 'daily' ? 'Harian' : period === 'weekly' ? 'Mingguan' : 'Bulanan';
  doc.save(`Rekap_Presensi_Guru_Lengkap_${periodSlug}_${recap.rangeStart}_sd_${recap.rangeEnd}.pdf`);
}

export async function exportIndividualTeacherPdf(params: {
  teacher: {
    id: string;
    name: string;
    nip?: string;
    subject?: string;
    email?: string;
  };
  history: TeacherAttendance[];
  dateFilter?: string;
  monthFilter?: string;
  sessionLabel: string;
  meta: TeacherPdfSchoolMeta;
  onProgress?: (label: string) => void;
}): Promise<void> {
  const { teacher, history, dateFilter, monthFilter, sessionLabel, meta, onProgress } = params;

  onProgress?.('Mengambil riwayat izin & bukti foto guru...');

  const fetchedPermits = await fetchTeacherPermitsInRange(
    dateFilter
      ? { startDate: dateFilter, endDate: dateFilter }
      : monthFilter
      ? { startDate: `${monthFilter}-01`, endDate: `${monthFilter}-31` }
      : {}
  );

  const teacherPermits = fetchedPermits.filter((p) => {
    if (p.personType !== 'teacher') return false;
    const matchTeacher =
      (p.personId && p.personId === teacher.id) ||
      (teacher.nip && p.identifier && p.identifier.trim() === teacher.nip.trim()) ||
      (p.personName && p.personName.trim().toLowerCase() === teacher.name.trim().toLowerCase());
    if (!matchTeacher) return false;
    if (dateFilter && p.date !== dateFilter) return false;
    if (monthFilter && !String(p.date || '').startsWith(monthFilter)) return false;
    return true;
  });

  const existingIds = new Set(history.map((h) => String(h.id || '').trim()).filter(Boolean));
  const existingKeys = new Set(history.map((h) => `${h.date}__${h.status}__${h.timeIn || ''}`));

  const mergedRows: TeacherAttendance[] = [...history];
  for (const p of teacherPermits) {
    const key = `${p.date}__${p.status}__${p.timeIn || ''}`;
    if ((p.id && existingIds.has(p.id)) || existingKeys.has(key)) continue;
    mergedRows.push({
      id: p.id,
      sessionId: p.sessionId || '',
      sessionName: p.sessionName || 'Tanpa Sesi',
      teacherId: teacher.id,
      teacherName: teacher.name,
      nip: teacher.nip || p.identifier || '',
      subject: teacher.subject || p.subLabel || '',
      date: p.date,
      timeIn: p.timeIn || '-',
      timeOut: '',
      status: p.status,
      method: (p.method as TeacherAttendance['method']) || 'MANUAL',
      notes: p.notes || '',
      photoFileId: p.photoFileId || '',
      photoUrl: buildPhotoRef(p.photoUrl, p.photoFileId),
      createdAt: p.date,
      updatedAt: p.date,
      updatedBy: p.updatedBy || 'system',
    });
  }

  mergedRows.sort((a, b) => {
    const dCmp = String(b.date || '').localeCompare(String(a.date || ''));
    if (dCmp !== 0) return dCmp;
    return String(b.timeOut || b.timeIn || '').localeCompare(String(a.timeOut || a.timeIn || ''));
  });

  let tw = 0;
  let tl = 0;
  let pl = 0;
  let tld = 0;
  let iz = 0;
  let sk = 0;
  for (const r of mergedRows) {
    if (r.status === 'Tepat Waktu') tw++;
    else if (r.status === 'Terlambat') tl++;
    else if (r.status === 'Pulang') pl++;
    else if (r.status === 'Teladan') tld++;
    else if (r.status === 'Izin') iz++;
    else if (r.status === 'Sakit') sk++;
  }
  const total = mergedRows.length;
  const hadir = tw + tl + pl + tld;
  const rate = total > 0 ? Math.round((hadir / total) * 100) : 0;

  const evidenceItems: PdfPermitEvidenceItem[] = [];
  for (const r of mergedRows) {
    const photoRef = buildPhotoRef(r.photoUrl, r.photoFileId);
    const isPermit = r.status === 'Izin' || r.status === 'Sakit';
    if (!isPermit && !photoRef) continue;
    evidenceItems.push({
      key: r.id,
      teacherId: teacher.id,
      teacherName: teacher.name,
      nip: teacher.nip || '-',
      subject: teacher.subject || 'Guru',
      date: r.date,
      timeIn: r.timeIn || '-',
      status: r.status,
      sessionName: r.sessionName || (isPermit ? 'Tanpa Sesi' : '-'),
      method: r.method || '-',
      notes: r.notes || '-',
      photoRef,
      photoFileId: r.photoFileId || '',
    });
  }

  const refs: Array<{ ref: string; fileId?: string }> = [];
  if (meta.schoolLogo) refs.push({ ref: meta.schoolLogo });
  for (const item of evidenceItems) {
    if (item.photoRef || item.photoFileId) {
      refs.push({ ref: item.photoRef, fileId: item.photoFileId });
    }
  }

  const photoMap = await preloadPhotoMap(refs, onProgress);
  onProgress?.('Menyusun dokumen PDF...');

  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageW = doc.internal.pageSize.getWidth();
  const marginX = 14;
  const logoImg = meta.schoolLogo ? photoMap.get(meta.schoolLogo) || null : null;

  const filterDesc = dateFilter
    ? `Tanggal: ${formatIndoDate(dateFilter)}`
    : monthFilter
    ? `Bulan: ${formatIndoMonth(monthFilter)}`
    : 'Semua Riwayat Tercatat';

  let curY = drawSchoolReportHeader(
    doc,
    meta,
    'LAPORAN RIWAYAT PRESENSI & IZIN GURU',
    [`Filter Periode: ${filterDesc}   |   Sesi: ${sessionLabel}   |   Termasuk Pengajuan Izin/Sakit`],
    logoImg
  );

  // Teacher Identity Card
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(226, 232, 240);
  doc.roundedRect(marginX, curY, pageW - marginX * 2, 17, 2, 2, 'FD');

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.5);
  doc.setTextColor(15, 23, 42);
  doc.text(teacher.name.toUpperCase(), marginX + 4, curY + 6.2);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.2);
  doc.setTextColor(71, 85, 105);
  doc.text(
    `NIP: ${teacher.nip || '-'}   |   Mapel / Jabatan: ${teacher.subject || '-'}`,
    marginX + 4,
    curY + 12.2
  );

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10);
  doc.setTextColor(29, 78, 216);
  doc.text(`${rate}% Hadir`, pageW - marginX - 4, curY + 9.5, { align: 'right' });

  curY += 21;

  autoTable(doc, {
    startY: curY,
    margin: { left: marginX, right: marginX },
    theme: 'grid',
    head: [['Total Catatan', 'Tepat Waktu', 'Terlambat', 'Pulang', 'Teladan', 'Izin', 'Sakit', 'Total Hadir', 'Tingkat Hadir']],
    body: [[`${total}`, `${tw}`, `${tl}`, `${pl}`, `${tld}`, `${iz}`, `${sk}`, `${hadir}`, `${rate}%`]],
    headStyles: { fillColor: [30, 58, 138], textColor: 255, fontSize: 7.3, halign: 'center' },
    bodyStyles: { fontSize: 8.8, fontStyle: 'bold', halign: 'center', textColor: [15, 23, 42] },
  });

  curY = getLastTableY(doc, curY + 15) + 6;

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.5);
  doc.setTextColor(15, 23, 42);
  doc.text(`1. Riwayat Kehadiran & Pengajuan Izin/Sakit (${mergedRows.length} Catatan)`, marginX, curY);
  curY += 2.5;

  const bodyRows =
    mergedRows.length === 0
      ? [['-', '-', '-', '-', '-', 'Belum ada catatan presensi pada filter ini', '-', '-', '-']]
      : mergedRows.map((h, idx) => {
          const gpsStr = h.distanceMeters !== undefined ? ` (${h.distanceMeters}m GPS)` : '';
          const hasPhoto = Boolean(h.photoUrl || h.photoFileId);
          return [
            `${idx + 1}`,
            formatIndoDateShort(h.date),
            h.sessionName || '-',
            h.timeIn || '-',
            h.timeOut || '-',
            h.status,
            `${h.method || '-'}${gpsStr}`,
            h.notes || '-',
            hasPhoto ? 'Ada Foto' : '-',
          ];
        });

  autoTable(doc, {
    startY: curY,
    margin: { left: marginX, right: marginX },
    theme: 'striped',
    head: [['No', 'Tanggal', 'Sesi', 'Masuk', 'Pulang', 'Status', 'Metode & GPS', 'Catatan', 'Bukti']],
    body: bodyRows,
    styles: { fontSize: 7.3, cellPadding: 1.7, textColor: [30, 41, 59] },
    headStyles: { fillColor: [30, 64, 175], textColor: 255, fontStyle: 'bold' },
    columnStyles: {
      0: { halign: 'center', cellWidth: 8 },
      1: { cellWidth: 21 },
      2: { cellWidth: 23 },
      3: { halign: 'center', cellWidth: 14 },
      4: { halign: 'center', cellWidth: 14 },
      5: { halign: 'center', cellWidth: 20, fontStyle: 'bold' },
      6: { cellWidth: 27 },
      7: { cellWidth: 'auto' },
      8: { halign: 'center', cellWidth: 14 },
    },
    didParseCell: (data) => {
      if (data.section === 'body' && data.column.index === 5) {
        applyStatusCellStyle(String(data.cell.raw || ''), data.cell);
      }
    },
  });

  curY = getLastTableY(doc, curY + 20) + 6;

  if (evidenceItems.length > 0) {
    curY = renderEvidenceGalleryCards(
      doc,
      curY,
      '2. LAMPIRAN BUKTI FOTO IZIN / SAKIT & PRESENSI',
      evidenceItems,
      photoMap
    );
  }

  drawPrincipalSignatureFooter(doc, meta, curY);
  applyPageNumbers(doc);

  const dateSlug = dateFilter || monthFilter || getWibTodayStr();
  doc.save(`Presensi_Guru_${sanitizeFilePart(teacher.name)}_${sanitizeFilePart(dateSlug)}.pdf`);
}
