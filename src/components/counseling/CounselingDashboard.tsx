import React, { useState, useEffect, useCallback, useMemo } from 'react';
import * as XLSX from 'xlsx';
import {
  HeartHandshake,
  AlertTriangle,
  BarChart3,
  FileSpreadsheet,
  Plus,
  Search,
  Phone,
  MessageSquare,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext.tsx';
import { useSync } from '../../context/SyncContext.tsx';
import { ProblemStudent } from '../../types/index.ts';
import { gasGet, gasPost, getWibTodayStr } from '../../lib/api.ts';
import { sortSessions } from '../../lib/sessions.ts';
import { emitActionToast } from '../../lib/toast.ts';

export const CounselingDashboard: React.FC = () => {
  const { user } = useAuth();
  const {
    settings,
    students,
    sessions,
    activeStudentSession,
    followUpNotes,
    serverVersion,
    serverDate,
    notifyFaceDatabaseChanged,
  } = useSync();

  const studentSessions = useMemo(
    () => sortSessions(sessions.filter((s) => s.targetType === 'student')),
    [sessions]
  );
  const [sessionFilter, setSessionFilter] = useState<string>(
    () => activeStudentSession?.id || studentSessions[0]?.id || 'TANPA_SESI'
  );

  useEffect(() => {
    const validIds = new Set(studentSessions.map((s) => s.id));
    if (sessionFilter === 'TANPA_SESI' || validIds.has(sessionFilter)) return;
    setSessionFilter(activeStudentSession?.id || studentSessions[0]?.id || 'TANPA_SESI');
  }, [studentSessions, activeStudentSession?.id, sessionFilter]);

  const [problemStudents, setProblemStudents] = useState<ProblemStudent[]>([]);
  const [classComparison, setClassComparison] = useState<
    Array<{
      classId: string;
      className: string;
      attendanceRate: number;
      hadir: number;
      terlambat: number;
      alpa: number;
      totalStudents: number;
    }>
  >([]);

  const [activeTab, setActiveTab] = useState<'radar' | 'classes' | 'notes'>('radar');
  const [searchQuery, setSearchQuery] = useState<string>('');

  // New Note Modal
  const [showNoteModal, setShowNoteModal] = useState<boolean>(false);
  const [selectedStudentForNote, setSelectedStudentForNote] = useState<string>('');
  const [noteCategory, setNoteCategory] = useState<'Absensi' | 'Keterlambatan' | 'Toilet' | 'Perilaku' | 'Lainnya'>('Absensi');
  const [noteContent, setNoteContent] = useState<string>('');
  const [actionPlan, setActionPlan] = useState<string>('');
  const [noteError, setNoteError] = useState<string | null>(null);
  const [isSubmittingNote, setIsSubmittingNote] = useState<boolean>(false);

  const loadAnalytics = useCallback(async () => {
    try {
      const [radarRes, recapRes] = await Promise.all([
        gasGet<ProblemStudent[]>('counselingRadar', { sessionId: sessionFilter }),
        gasGet<{ classSummaries: any[] }>('studentRecap', { sessionId: sessionFilter }),
      ]);
      if (radarRes.success && Array.isArray(radarRes.data)) {
        setProblemStudents(radarRes.data);
      }
      if (recapRes.success && Array.isArray(recapRes.classSummaries)) {
        setClassComparison(recapRes.classSummaries);
      }
    } catch (err) {
      console.warn('Gagal memuat analitik BK:', err);
    }
  }, [sessionFilter]);

  useEffect(() => {
    void loadAnalytics();
  }, [loadAnalytics, serverVersion]);

  const handleExportRadar = () => {
    const rows = problemStudents.map((p, idx) => ({
      No: idx + 1,
      NIS: p.nis,
      'Nama Siswa': p.studentName,
      Kelas: p.className,
      'No HP Orang Tua': p.parentPhone || '-',
      'Peringatan Otomatis': p.warningLevel,
      'Total Alpa': p.alpaCount,
      'Total Terlambat': p.lateCount,
      'Izin Toilet Melebihi Batas': p.toiletExceededCount,
      'Rincian Masalah': p.issues.join('; '),
    }));

    const worksheet = XLSX.utils.json_to_sheet(rows);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Radar_Siswa_BK');
    XLSX.writeFile(
      workbook,
      `Radar_BK_Kesiswaan_${serverDate || getWibTodayStr()}.xlsx`
    );
  };

  const handleSaveNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedStudentForNote || !noteContent) return;

    const student = students.find((s) => s.id === selectedStudentForNote);
    setIsSubmittingNote(true);
    setNoteError(null);

    try {
      const res = await gasPost('createRecord', {
        entity: 'FollowUpNotes',
        data: {
          studentId: selectedStudentForNote,
          studentName: student?.name || '',
          studentNis: student?.nis || '',
          date: serverDate || getWibTodayStr(),
          category: noteCategory,
          notes: noteContent,
          actionPlan,
          status: 'Open',
          counselorId: user?.id || user?.username || 'bk',
        },
      });

      if (res.success) {
        await notifyFaceDatabaseChanged();
        setShowNoteModal(false);
        setNoteContent('');
        setActionPlan('');
        emitActionToast({
          type: 'saved',
          title: 'Tersimpan',
          message: `Catatan tindak lanjut BK untuk "${student?.name || 'siswa'}" berhasil disimpan ke Google Sheets.`,
        });
      } else {
        const errMsg = res.error || 'Gagal menyimpan catatan BK.';
        setNoteError(errMsg);
        emitActionToast({ type: 'error', title: 'Gagal', message: errMsg });
      }
    } catch (err: any) {
      const errMsg = err?.message || 'Gagal menyimpan catatan BK.';
      setNoteError(errMsg);
      emitActionToast({ type: 'error', title: 'Gagal', message: errMsg });
    } finally {
      setIsSubmittingNote(false);
    }
  };

  return (
    <div className="max-w-7xl mx-auto p-4 sm:p-6 lg:p-8 space-y-8">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-6 rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-sm">
        <div>
          <div className="flex items-center gap-2 text-xs font-semibold text-rose-600 dark:text-rose-400 mb-1">
            <HeartHandshake className="w-4 h-4" />
            <span>Ruang Kerja Bimbingan Konseling & Kesiswaan</span>
          </div>
          <h1 className="text-2xl font-black text-slate-900 dark:text-white tracking-tight">
            Pemantauan & Tindak Lanjut Siswa
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Petugas Aktif: <strong>{user?.name || 'Guru BK'}</strong>
            {user?.nip ? ` (NIP: ${user.nip})` : ''} • Ambang Batas: Alpa ({settings?.warningThresholdAbsent}x) • Terlambat ({settings?.warningThresholdLate}x) • Toilet ({settings?.warningThresholdToilet}x)
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <select
            value={sessionFilter}
            onChange={(e) => setSessionFilter(e.target.value)}
            className="px-3 py-2.5 text-xs font-bold bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-800 dark:text-slate-100"
            title="Pilih Sesi Presensi Siswa"
          >
            {studentSessions.map((ses) => (
              <option key={ses.id} value={ses.id}>
                {ses.name}
              </option>
            ))}
            <option value="TANPA_SESI">Izin / Sakit (Tanpa Sesi)</option>
          </select>

          <button
            onClick={() => {
              setNoteError(null);
              setShowNoteModal(true);
            }}
            className="flex items-center gap-1.5 px-4 py-2.5 text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 rounded-xl shadow-md shadow-blue-500/20 transition"
          >
            <Plus className="w-4 h-4" />
            <span>Catatan Tindak Lanjut</span>
          </button>

          <button
            onClick={handleExportRadar}
            className="flex items-center gap-1.5 px-4 py-2.5 text-xs font-semibold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 dark:bg-emerald-950/60 dark:text-emerald-300 rounded-xl border border-emerald-200 dark:border-emerald-800 transition"
          >
            <FileSpreadsheet className="w-4 h-4" />
            <span>Ekspor Excel</span>
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex items-center gap-2 border-b border-slate-200 dark:border-slate-800 pb-3">
        <button
          onClick={() => setActiveTab('radar')}
          className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold transition ${
            activeTab === 'radar'
              ? 'bg-rose-600 text-white shadow-sm shadow-rose-500/20'
              : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
          }`}
        >
          <AlertTriangle className="w-3.5 h-3.5" />
          <span>Radar Siswa Bermasalah ({problemStudents.length})</span>
        </button>

        <button
          onClick={() => setActiveTab('classes')}
          className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold transition ${
            activeTab === 'classes'
              ? 'bg-rose-600 text-white shadow-sm shadow-rose-500/20'
              : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
          }`}
        >
          <BarChart3 className="w-3.5 h-3.5" />
          <span>Perbandingan Antar Kelas</span>
        </button>

        <button
          onClick={() => setActiveTab('notes')}
          className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold transition ${
            activeTab === 'notes'
              ? 'bg-rose-600 text-white shadow-sm shadow-rose-500/20'
              : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
          }`}
        >
          <MessageSquare className="w-3.5 h-3.5" />
          <span>Riwayat Tindak Lanjut ({followUpNotes.length})</span>
        </button>
      </div>

      {activeTab === 'radar' && (
        <div className="p-6 rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-sm space-y-4">
          <div className="flex flex-col sm:flex-row items-center justify-between gap-4">
            <div>
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                Daftar Deteksi Dini Siswa Butuh Pendampingan
              </h3>
              <p className="text-xs text-slate-500">
                Peringatan merah menandakan tingkat pelanggaran 2x lipat dari batas toleransi.
              </p>
            </div>
            <div className="relative w-full sm:w-64">
              <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-3" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Cari siswa atau NIS..."
                className="w-full pl-10 pr-4 py-2 text-xs bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl"
              />
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-400 uppercase font-semibold">
                  <th className="py-3 px-3">Tingkat</th>
                  <th className="py-3 px-3">Siswa & Kelas</th>
                  <th className="py-3 px-3">Rincian Pelanggaran</th>
                  <th className="py-3 px-3">Kontak Orang Tua</th>
                  <th className="py-3 px-3 text-right">Tindakan</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {problemStudents.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-12 text-center text-slate-400">
                      Tidak ada siswa yang melebihi ambang batas toleransi. Kondisi aman!
                    </td>
                  </tr>
                ) : (
                  problemStudents
                    .filter(
                      (p) =>
                        p.studentName.toLowerCase().includes(searchQuery.toLowerCase()) ||
                        p.nis.includes(searchQuery)
                    )
                    .map((p) => (
                      <tr key={p.studentId} className="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                        <td className="py-3.5 px-3">
                          <span
                            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[10px] font-black ${
                              p.warningLevel === 'MERAH'
                                ? 'bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300'
                                : 'bg-amber-100 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300'
                            }`}
                          >
                            <AlertTriangle className="w-3 h-3" />
                            {p.warningLevel}
                          </span>
                        </td>
                        <td className="py-3.5 px-3">
                          <div className="font-bold text-slate-900 dark:text-white">{p.studentName}</div>
                          <div className="text-[11px] text-slate-500">
                            {p.className} • NIS: {p.nis}
                          </div>
                        </td>
                        <td className="py-3.5 px-3">
                          <div className="flex flex-wrap gap-1">
                            {p.issues.map((iss, i) => (
                              <span
                                key={i}
                                className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-[10px] font-medium"
                              >
                                {iss}
                              </span>
                            ))}
                          </div>
                        </td>
                        <td className="py-3.5 px-3 font-mono text-slate-600 dark:text-slate-400">
                          {p.parentPhone ? (
                            <a href={`tel:${p.parentPhone}`} className="flex items-center gap-1.5 hover:text-blue-600 transition">
                              <Phone className="w-3.5 h-3.5 text-slate-400" />
                              <span>{p.parentPhone}</span>
                            </a>
                          ) : (
                            <span className="text-slate-400">-</span>
                          )}
                        </td>
                        <td className="py-3.5 px-3 text-right">
                          <button
                            onClick={() => {
                              setSelectedStudentForNote(p.studentId);
                              setNoteError(null);
                              setShowNoteModal(true);
                            }}
                            className="px-3 py-1.5 text-xs font-semibold text-rose-600 bg-rose-50 hover:bg-rose-100 dark:bg-rose-950/60 dark:text-rose-300 rounded-xl transition"
                          >
                            Buat Catatan BK
                          </button>
                        </td>
                      </tr>
                    ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {activeTab === 'classes' && (
        <div className="p-6 rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-sm space-y-6">
          <div>
            <h3 className="text-base font-bold text-slate-900 dark:text-white">Tingkat Kehadiran Antar Kelas</h3>
            <p className="text-xs text-slate-500">Perbandingan persentase kehadiran (terlambat tetap dihitung hadir) dan rincian alpa/terlambat di semua kelas</p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {classComparison.map((cls) => (
              <div
                key={cls.classId}
                className="p-5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 space-y-3"
              >
                <div className="flex items-center justify-between">
                  <h4 className="font-bold text-sm text-slate-900 dark:text-white">Kelas {cls.className}</h4>
                  <span
                    className={`px-2.5 py-0.5 rounded-md text-xs font-black ${
                      cls.attendanceRate >= 90
                        ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300'
                        : cls.attendanceRate >= 75
                        ? 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300'
                        : 'bg-rose-100 text-rose-700 dark:bg-rose-950 dark:text-rose-300'
                    }`}
                  >
                    {cls.attendanceRate}%
                  </span>
                </div>

                <div className="w-full h-3 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
                  <div style={{ width: `${cls.attendanceRate}%` }} className="h-full bg-blue-600 rounded-full transition-all" />
                </div>

                <div className="grid grid-cols-3 gap-2 text-center text-xs pt-1">
                  <div className="p-2 rounded-xl bg-white dark:bg-slate-900" title="Total hadir termasuk siswa terlambat">
                    <span className="text-[10px] text-slate-400 block">Total Hadir</span>
                    <span className="font-bold text-emerald-600">{cls.hadir}</span>
                  </div>
                  <div className="p-2 rounded-xl bg-white dark:bg-slate-900" title="Tetap dihitung hadir">
                    <span className="text-[10px] text-slate-400 block">Terlambat</span>
                    <span className="font-bold text-amber-500">{cls.terlambat}</span>
                  </div>
                  <div className="p-2 rounded-xl bg-white dark:bg-slate-900">
                    <span className="text-[10px] text-slate-400 block">Alpa</span>
                    <span className="font-bold text-rose-600">{cls.alpa}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {activeTab === 'notes' && (
        <div className="p-6 rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-sm space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-bold text-slate-900 dark:text-white">Log Konseling & Pemanggilan Siswa</h3>
            <span className="text-xs text-slate-500">{followUpNotes.length} Catatan tersimpan</span>
          </div>

          <div className="space-y-3">
            {followUpNotes.length === 0 ? (
              <div className="py-12 text-center text-slate-400 text-xs">Belum ada catatan tindak lanjut yang disimpan.</div>
            ) : (
              followUpNotes.map((n) => (
                <div
                  key={n.id}
                  className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 space-y-2"
                >
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <span className="px-2 py-0.5 rounded-md bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-300 text-[10px] font-bold">
                        {n.category}
                      </span>
                      <span className="font-bold text-xs text-slate-900 dark:text-white">{n.studentName}</span>
                    </div>
                    <span className="text-[11px] text-slate-400">{n.date}</span>
                  </div>
                  <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">{n.notes}</p>
                  {n.actionPlan && (
                    <div className="pt-2 border-t border-slate-200 dark:border-slate-700 text-xs text-slate-500">
                      <strong>Rencana Tindakan:</strong> {n.actionPlan}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {showNoteModal && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-xs p-2 sm:p-4 animate-in fade-in duration-150">
          <div className="w-full max-w-lg max-h-[92dvh] overflow-y-auto rounded-3xl bg-white dark:bg-slate-900 p-5 sm:p-8 shadow-2xl border border-slate-200 dark:border-slate-800 animate-in zoom-in-95">
            <h3 className="text-lg font-bold text-slate-900 dark:text-white">Catatan Tindak Lanjut Guru BK / Kesiswaan</h3>
            <p className="text-xs text-slate-500 mb-5">Simpan laporan pemanggilan, bimbingan, atau kontak wali murid.</p>

            {noteError && (
              <div className="mb-4 p-3 rounded-xl bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 text-xs">
                {noteError}
              </div>
            )}

            <form onSubmit={handleSaveNote} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">Pilih Siswa</label>
                <select
                  value={selectedStudentForNote}
                  onChange={(e) => setSelectedStudentForNote(e.target.value)}
                  className="w-full px-4 py-2.5 text-xs bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl"
                  required
                >
                  <option value="">-- Pilih Siswa --</option>
                  {students
                    .filter((s) => s.isActive)
                    .map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.nis} - {s.name}
                      </option>
                    ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Kategori Permasalahan
                </label>
                <select
                  value={noteCategory}
                  onChange={(e) => setNoteCategory(e.target.value as any)}
                  className="w-full px-4 py-2.5 text-xs bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl"
                >
                  <option value="Absensi">Absensi / Sering Alpa</option>
                  <option value="Keterlambatan">Sering Terlambat</option>
                  <option value="Toilet">Frekuensi / Durasi Toilet Berlebihan</option>
                  <option value="Perilaku">Perilaku & Ketertiban</option>
                  <option value="Lainnya">Lainnya</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Catatan Pembinaan / Wawancara
                </label>
                <textarea
                  value={noteContent}
                  onChange={(e) => setNoteContent(e.target.value)}
                  placeholder="Hasil bimbingan atau klarifikasi bersama siswa..."
                  rows={3}
                  className="w-full p-3 text-xs bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl"
                  required
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Rencana Tindak Lanjut (Action Plan)
                </label>
                <input
                  type="text"
                  value={actionPlan}
                  onChange={(e) => setActionPlan(e.target.value)}
                  placeholder="Contoh: Pemanggilan orang tua atau pembatasan izin keluar"
                  className="w-full px-4 py-2.5 text-xs bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl"
                />
              </div>

              <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setShowNoteModal(false)}
                  className="px-4 py-2 text-xs font-semibold rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingNote}
                  className="px-5 py-2 text-xs font-semibold rounded-xl bg-blue-600 hover:bg-blue-700 text-white shadow"
                >
                  {isSubmittingNote ? 'Menyimpan...' : 'Simpan Catatan'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
