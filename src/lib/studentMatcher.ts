import { Student } from '../types/index.ts';

export type ScanMatchedBy = 'RFID' | 'NISN' | 'NIS';

export interface StudentScanMatchResult {
  student: Student | null;
  matchedBy: ScanMatchedBy | null;
  hasLongerPrefixCandidate: boolean;
}

function normalizeCode(val: string | number | undefined | null): string {
  return String(val ?? '').trim().toLowerCase();
}

function stripLeadingZeros(val: string): string {
  if (!/^\d+$/.test(val)) return val;
  return val.replace(/^0+/, '') || '0';
}

export function matchStudentByScanCode(students: Student[], rawCode: string): StudentScanMatchResult {
  const clean = normalizeCode(rawCode);
  if (!clean) {
    return { student: null, matchedBy: null, hasLongerPrefixCandidate: false };
  }

  const activeStudents = students.filter((s) => s.isActive);

  let matchedStudent: Student | null = null;
  let matchedBy: ScanMatchedBy | null = null;

  // Priority 1: Exact match across RFID / BarcodeCard -> NISN -> NIS
  for (const s of activeStudents) {
    if (normalizeCode(s.barcodeCard) === clean) {
      matchedStudent = s;
      matchedBy = 'RFID';
      break;
    }
  }
  if (!matchedStudent) {
    for (const s of activeStudents) {
      if (normalizeCode(s.nisn) === clean) {
        matchedStudent = s;
        matchedBy = 'NISN';
        break;
      }
    }
  }
  if (!matchedStudent) {
    for (const s of activeStudents) {
      if (normalizeCode(s.nis) === clean) {
        matchedStudent = s;
        matchedBy = 'NIS';
        break;
      }
    }
  }

  // Priority 2: Leading-zero tolerant match for numeric NISN / NIS / numeric RFID (>= 5 digits, unique only)
  if (!matchedStudent && /^\d{5,}$/.test(clean)) {
    const cleanNoZero = stripLeadingZeros(clean);
    const candidates: Array<{ student: Student; by: ScanMatchedBy }> = [];
    for (const s of activeStudents) {
      const nCard = normalizeCode(s.barcodeCard);
      const nNisn = normalizeCode(s.nisn);
      const nNis = normalizeCode(s.nis);
      if (nCard && /^\d+$/.test(nCard) && stripLeadingZeros(nCard) === cleanNoZero) {
        candidates.push({ student: s, by: 'RFID' });
      } else if (nNisn && /^\d+$/.test(nNisn) && stripLeadingZeros(nNisn) === cleanNoZero) {
        candidates.push({ student: s, by: 'NISN' });
      } else if (nNis && /^\d+$/.test(nNis) && stripLeadingZeros(nNis) === cleanNoZero) {
        candidates.push({ student: s, by: 'NIS' });
      }
    }
    if (candidates.length === 1) {
      matchedStudent = candidates[0].student;
      matchedBy = candidates[0].by;
    }
  }

  // Prevent premature prefix match if ANOTHER active student has a longer identifier starting with `clean`
  let hasLongerPrefixCandidate = false;
  for (const s of activeStudents) {
    if (matchedStudent && s.id === matchedStudent.id) continue;
    const codes = [normalizeCode(s.barcodeCard), normalizeCode(s.nisn), normalizeCode(s.nis)];
    for (const c of codes) {
      if (c.length > clean.length && c.startsWith(clean)) {
        hasLongerPrefixCandidate = true;
        break;
      }
    }
    if (hasLongerPrefixCandidate) break;
  }

  return { student: matchedStudent, matchedBy, hasLongerPrefixCandidate };
}
