/**
 * Shared prescription persistence.
 * Used by the processing screen (quick approve with default times) and the
 * schedule screen (user-confirmed times) so both paths write identical rows.
 */
import { PrescriptionJSON } from '../ai/types';
import { DEFAULT_SCHEDULE_TIMES } from '../constants/medical';
import { getDatabase } from '../db/database';
import { createPrescription, getAllPrescriptions, hardDeletePrescription } from '../db/repositories/prescription';
import { createMedicine, getActiveMedicines, getAllMedicines, updateMedicine, hardDeleteMedicine, getMedicinesByPrescription } from '../db/repositories/medicine';
import { createSchedule, getSchedulesByMedicine, updateSchedule, hardDeleteSchedule } from '../db/repositories/schedule';
import { getDoseRecordsBySchedule } from '../db/repositories/dose';
import { scheduleDoseNotification, cancelNotification } from './notifications';
import { getTodayISO } from './date';
import {
  isDailyRepeat,
  normalizeDaysOfWeek,
  repeatFrequencyLabel,
  serializeDaysOfWeek,
} from './repeat';
import type { MealInstruction, Medicine, MedicineForm, Schedule } from '../types/models';

export interface ScheduleDraft {
  medicineIndex: number;
  medicineName: string;
  dosage: string;
  frequency: string;
  mealInstruction: MealInstruction;
  times: string[];
  /** Reminder window length in minutes from each reminder time */
  windowMinutes: number;
  /** Selected weekdays (0=Sun … 6=Sat); empty means any day */
  daysOfWeek: number[];
  /** Minimum days between doses (1 = daily, 2 = alternate days) */
  intervalDays: number;
}

const generateId = () =>
  `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

const MEDICINE_FORMS: readonly Exclude<MedicineForm, null>[] = [
  'tablet', 'capsule', 'syrup', 'injection', 'cream', 'drops', 'inhaler', 'patch', 'other',
];

/** Clamp scanner output to a known form, anything else -> null */
function parseMedicineForm(value: string | null): MedicineForm {
  const normalized = value?.trim().toLowerCase();
  return MEDICINE_FORMS.find((form) => form === normalized) ?? null;
}

const normalize = (s?: string | null) => (s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

/** Lowercase, no spaces/punctuation — "500 mg" and "500mg" compare equal */
const compact = (s?: string | null) => (s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');

/** Drop parentheticals: "amoxicillin (himiox)" also matches as "amoxicillin" */
const stripParens = (s: string) => s.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * All plausible identity keys for a medicine: its name, generic and brand
 * names — each both with and without parentheticals. Re-scans rarely
 * reproduce the exact same name string, so matching considers every variant.
 */
function nameVariants(med: {
  name?: string | null;
  generic_name?: string | null;
  brand_name?: string | null;
}): string[] {
  const out = new Set<string>();
  for (const raw of [med.name, med.generic_name, med.brand_name]) {
    const n = normalize(raw);
    if (!n) continue;
    const full = compact(n);
    if (full.length >= 3) out.add(full);
    const stripped = compact(stripParens(n));
    if (stripped.length >= 3) out.add(stripped);
  }
  return [...out];
}

/** Coarse form bucket so "cap"/"capsule" and "tab"/"tablet" compare equal */
function formKey(form?: string | null): string {
  const f = (form ?? '').toLowerCase();
  if (!f) return '';
  if (f.includes('capsul') || f.includes('cap')) return 'capsule';
  if (f.includes('tablet') || f.includes('tab')) return 'tablet';
  if (f.includes('syrup') || f.includes('suspension') || f.includes('solution')) return 'syrup';
  if (f.includes('inj') || f.includes('ampoule') || f.includes('ampule') || f.includes('vial')) return 'injection';
  if (f.includes('cream') || f.includes('ointment') || f.includes('gel') || f.includes('lotion')) return 'cream';
  if (f.includes('drop')) return 'drops';
  if (f.includes('inhal')) return 'inhaler';
  if (f.includes('patch')) return 'patch';
  return compact(f);
}

/**
 * Match an incoming medicine against the user's active list so re-scanning
 * the same prescription never creates duplicates. Matching is fuzzy on
 * purpose: OCR/AI rarely reproduces the identical name string twice
 * ("Amoxicillin" vs "Amoxicillin (Himiox)" vs "Himiox"), so name/generic/
 * brand variants are compared with equality or containment. Strength and
 * form must still agree whenever both sides know them, so Panadol 500mg
 * and Panadol 1000mg stay separate medicines.
 */
function findExistingMatch(
  med: {
    name?: string | null;
    generic_name?: string | null;
    brand_name?: string | null;
    strength?: string | null;
    form?: string | null;
  },
  existing: Medicine[]
): Medicine | undefined {
  const incoming = nameVariants(med);
  if (incoming.length === 0) return undefined;
  const inStrength = compact(med.strength);
  const inForm = formKey(med.form);

  return existing.find((e) => {
    const existingNames = nameVariants(e);
    const nameMatch = incoming.some((a) =>
      existingNames.some(
        (b) =>
          a === b ||
          // "amoxicillin" vs "amoxicillintrihydrate": containment counts when
          // the shorter side is long enough to be meaningful (keeps
          // "vitamin d" and "vitamin d3" separate)
          (Math.min(a.length, b.length) >= 10 && (a.includes(b) || b.includes(a)))
      )
    );
    if (!nameMatch) return false;
    if (inStrength && compact(e.strength) && compact(e.strength) !== inStrength) return false;
    if (inForm && formKey(e.form) && formKey(e.form) !== inForm) return false;
    return true;
  });
}

/**
 * Pre-save duplicate analysis for the review screen. Tells the UI which
 * incoming medicines already exist (so re-scanning the same prescription
 * can be flagged up front instead of looking like a fresh add), and whether
 * the exact same prescription (same doctor + date) was scanned before.
 */
export interface DuplicateAnalysis {
  /** Per incoming medicine: true when it matches an existing active medicine */
  matched: boolean[];
  matchedCount: number;
  total: number;
  /** Every incoming medicine already exists in the active list */
  isFullDuplicate: boolean;
  /** A saved prescription shares the same doctor (and date when both known) */
  samePrescriptionOnRecord: boolean;
}

export async function analyzePrescriptionDuplicates(
  prescription: PrescriptionJSON
): Promise<DuplicateAnalysis> {
  const existing = await getActiveMedicines();
  const matched = prescription.medicines.map((med) => !!findExistingMatch(med, existing));
  const matchedCount = matched.filter(Boolean).length;
  const total = prescription.medicines.length;

  let samePrescriptionOnRecord = false;
  try {
    const doctor = normalize(prescription.prescription?.doctor_name);
    const date = normalize(prescription.prescription?.date);
    if (doctor) {
      const saved = await getAllPrescriptions();
      samePrescriptionOnRecord = saved.some((p) => {
        if (normalize(p.doctor_name) !== doctor) return false;
        // Dates may be missing or free-text; only reject on a definite mismatch
        if (date && normalize(p.date) && normalize(p.date) !== date) return false;
        return true;
      });
    }
  } catch {
    // Detection is best-effort; never block the review flow on it
  }

  return {
    matched,
    matchedCount,
    total,
    isFullDuplicate: total > 0 && matchedCount === total,
    samePrescriptionOnRecord,
  };
}

/**
 * Cleanup for duplicates created before fuzzy matching existed. Walks the
 * active list oldest-first; any medicine that fuzzy-matches an older kept
 * one is removed (schedules/dose records cascade-delete, pending
 * notifications are cancelled first). Prescriptions left with no medicines
 * are dropped as well. Idempotent — a no-op once the list is clean.
 */
export async function dedupeActiveMedicines(): Promise<number> {
  const active = await getActiveMedicines();
  const kept: Medicine[] = [];
  let removed = 0;

  for (const med of active) {
    const twin = findExistingMatch(med, kept);
    if (!twin) {
      kept.push(med);
      continue;
    }

    const schedules = await getSchedulesByMedicine(med.id);
    for (const s of schedules) {
      if (s.notification_id) {
        try {
          await cancelNotification(s.notification_id);
        } catch {
          // Notification already gone — nothing to cancel
        }
      }
    }

    const prescriptionId = med.prescription_id;
    await hardDeleteMedicine(med.id);
    removed++;

    try {
      const remaining = await getMedicinesByPrescription(prescriptionId);
      if (remaining.length === 0) await hardDeletePrescription(prescriptionId);
    } catch {
      // Cosmetic cleanup only — never fail the dedupe over it
    }
  }

  return removed;
}

/**
 * One-time cleanup for schedule generations stacked by older builds: a
 * re-scan used to deactivate the previous schedules and insert fresh ones,
 * so N re-saves left N generations of dead rows. Hard-deletes every
 * inactive schedule that has no dose records (dose history keeps its
 * rows), cancelling the pending notification first. Idempotent — a no-op
 * on a clean database.
 */
export async function cleanupDeadSchedules(): Promise<number> {
  const medicines = await getAllMedicines();
  let removed = 0;

  for (const med of medicines) {
    const schedules = await getSchedulesByMedicine(med.id);
    for (const s of schedules) {
      if (s.is_active) continue;
      const records = await getDoseRecordsBySchedule(s.id);
      if (records.length > 0) continue;

      if (s.notification_id) {
        try {
          await cancelNotification(s.notification_id);
        } catch {
          // Notification already gone — nothing to cancel
        }
      }
      await hardDeleteSchedule(s.id);
      removed++;
    }
  }

  return removed;
}

/** Derive sensible default reminder times from each medicine's frequency. */
export function buildDefaultSchedules(
  prescription: PrescriptionJSON
): ScheduleDraft[] {
  return prescription.medicines.map((med, i) => {
    const freq = (med.frequency ?? 'once daily').toLowerCase();
    const dailyCount =
      freq.includes('twice') || freq.includes('bid') ? 2
      : freq.includes('three') || freq.includes('tid') || freq.includes('tds') ? 3
      : freq.includes('four') || freq.includes('qid') || freq.includes('qds') ? 4
      : 1;

    // Non-daily regimens: weekly counts and alternate days skip the daily
    // reminder loop and get their own recurrence instead.
    const weeklyCount = detectPerWeek(freq);
    const alternateDays = /alternate|every other day|alt[ .-]?dieb/.test(freq);

    if (weeklyCount > 0) {
      const today = new Date().getDay();
      const offsets =
        weeklyCount === 1 ? [0] : weeklyCount === 2 ? [0, 3] : [0, 2, 4];
      return {
        medicineIndex: i,
        medicineName: med.name ?? `Medicine ${i + 1}`,
        dosage: med.dosage ?? '',
        frequency: med.frequency ?? 'Once weekly',
        mealInstruction: med.meal_instruction ?? 'none',
        times: ['08:00'],
        windowMinutes: 120,
        daysOfWeek: normalizeDaysOfWeek(offsets.map((offset) => (today + offset) % 7)),
        intervalDays: 1,
      };
    }

    const times = DEFAULT_SCHEDULE_TIMES[String(dailyCount)] ?? ['08:00'];
    return {
      medicineIndex: i,
      medicineName: med.name ?? `Medicine ${i + 1}`,
      dosage: med.dosage ?? '',
      frequency: med.frequency ?? 'Once daily',
      mealInstruction: med.meal_instruction ?? 'none',
      times: [...times],
      windowMinutes: 120,
      daysOfWeek: [],
      intervalDays: alternateDays ? 2 : 1,
    };
  });
}

/** How many separate days per week a frequency string describes (0 = daily) */
function detectPerWeek(freq: string): number {
  if (/\bweekly\b/.test(freq) || /once\s*(?:a|per|every|in a)?\s*week/.test(freq)) return 1;
  if (/\bbiweekly\b/.test(freq) || /twice\s*(?:a|per|every|in a)?\s*week/.test(freq)) return 2;
  if (/three\s*(?:times?)?\s*(?:a|per|every|in a)?\s*week/.test(freq)) return 3;
  return 0;
}

/** Create schedule rows + reminder notifications for one medicine.
 *  Draft times that match a kept historical row reuse that row (updated
 *  in place) so a re-scan replaces generations instead of stacking rows. */
async function armSchedules(
  medicineId: string,
  schedule: ScheduleDraft,
  timezone: string,
  startDate: string,
  reusable: Schedule[] = []
): Promise<void> {
  const pool = [...reusable];
  const daysOfWeek = normalizeDaysOfWeek(schedule.daysOfWeek);
  const intervalDays = Math.max(1, schedule.intervalDays ?? 1);
  // Non-daily regimens are armed as dated one-shot reminders by
  // syncDoseNotifications (a DAILY trigger would ring on off-days).
  const daily = isDailyRepeat(daysOfWeek, intervalDays);
  const frequency = repeatFrequencyLabel(daysOfWeek, intervalDays, schedule.times.length);
  const repeatFields = {
    days_of_week: serializeDaysOfWeek(daysOfWeek),
    interval_days: intervalDays,
  };

  for (const time of schedule.times) {
    const reuseIndex = pool.findIndex((s) => s.time === time);
    if (reuseIndex !== -1) {
      const reuse = pool.splice(reuseIndex, 1)[0]!;
      const notificationId = daily
        ? await scheduleDoseNotification({
            id: reuse.id,
            medicineId,
            medicineName: schedule.medicineName,
            dosage: schedule.dosage,
            mealInstruction: schedule.mealInstruction,
            time,
          })
        : null;

      await updateSchedule(reuse.id, {
        frequency,
        ...repeatFields,
        meal_instruction: schedule.mealInstruction ?? null,
        window_minutes: schedule.windowMinutes,
        is_active: true,
        notification_id: notificationId,
      });
      continue;
    }

    const scheduleId = generateId();
    const notificationId = daily
      ? await scheduleDoseNotification({
          id: scheduleId,
          medicineId,
          medicineName: schedule.medicineName,
          dosage: schedule.dosage,
          mealInstruction: schedule.mealInstruction,
          time,
        })
      : null;

    await createSchedule({
      id: scheduleId,
      medicine_id: medicineId,
      time,
      window_minutes: schedule.windowMinutes,
      timezone,
      frequency,
      ...repeatFields,
      meal_instruction: schedule.mealInstruction ?? null,
      start_date: startDate,
      end_date: null,
      is_active: true,
      notification_id: notificationId,
    });
  }
}

/**
 * Persist prescription + medicines + schedules and arm reminder notifications.
 * Duplicate-safe: a medicine that already exists in the active list
 * (same name + strength/form) is updated in place and re-scheduled
 * instead of being inserted again, so scanning the same prescription twice
 * never produces redundant entries.
 */
export async function savePrescription(
  prescription: PrescriptionJSON,
  schedules: ScheduleDraft[],
  imageUri?: string | null
): Promise<{ added: number; updated: number }> {
  // One transaction for the whole save. Before this, a crash between the
  // prescription row and its medicines/schedules left a half-saved visit on
  // disk, and a failed notification arm could strand an orphan schedule.
  const db = getDatabase();
  let added = 0;
  let updated = 0;

  await db.withTransactionAsync(async () => {
  const today = getTodayISO();
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const existing = await getActiveMedicines();

  // Always create a prescription row for the scanned prescription session so the visit
  // (doctor, date, hospital, follow-up date, and image) is durably recorded even when all
  // medicines already exist in the active regimen (e.g. chronic care refills/follow-ups).
  let prescriptionId: string | null = null;
  if (
    imageUri ||
    prescription.prescription?.doctor_name ||
    prescription.prescription?.hospital ||
    prescription.prescription?.date ||
    prescription.medicines.length > 0
  ) {
    prescriptionId = generateId();
    await createPrescription({
      id: prescriptionId,
      doctor_name: prescription.prescription?.doctor_name ?? null,
      hospital: prescription.prescription?.hospital ?? null,
      date: prescription.prescription?.date ?? null,
      follow_up_date: prescription.prescription?.follow_up_date ?? null,
      source_image_uri: imageUri ?? null,
      verification_status: 'verified',
      overall_confidence: prescription.overall_confidence ?? 0,
      patient_notes: null,
      treatment_status: 'active',
    });
  }

  for (let i = 0; i < prescription.medicines.length; i++) {
    const med = prescription.medicines[i]!;
    const schedule = schedules[i];
    if (!schedule) continue;

    const match = findExistingMatch(med, existing);

    if (match) {
      // Refresh details from the new scan (inventory counts are preserved)
      // and re-link to the latest prescription visit if one was recorded.
      await updateMedicine(match.id, {
        ...(prescriptionId ? { prescription_id: prescriptionId } : {}),
        generic_name: med.generic_name ?? match.generic_name,
        brand_name: med.brand_name ?? match.brand_name,
        dosage: med.dosage ?? match.dosage,
        frequency: med.frequency ?? match.frequency,
        meal_instruction: med.meal_instruction ?? match.meal_instruction,
        duration: med.duration ?? match.duration,
        purpose: med.purpose ?? match.purpose,
        side_effects: med.side_effects?.length ? med.side_effects : match.side_effects,
        food_interactions: med.food_interactions?.length ? med.food_interactions : match.food_interactions,
        warnings: med.warnings?.length ? med.warnings : match.warnings,
        verification_status: 'verified',
      });

      // Replace the old reminders with the freshly confirmed times instead
      // of stacking new generations on top: cancel each old notification,
      // then drop rows without dose history outright. Rows with records
      // stay inactive (dose history keeps pointing at them), and a kept row
      // whose time survives into the new draft is updated in place.
      const oldSchedules = await getSchedulesByMedicine(match.id);
      const keptSchedules: Schedule[] = [];
      for (const old of oldSchedules) {
        if (old.notification_id) {
          await cancelNotification(old.notification_id);
        }
        const records = await getDoseRecordsBySchedule(old.id);
        if (records.length === 0) {
          await hardDeleteSchedule(old.id);
        } else {
          await updateSchedule(old.id, { is_active: false });
          keptSchedules.push(old);
        }
      }

      await armSchedules(match.id, schedule, timezone, today, keptSchedules);
      updated++;
      continue;
    }

    // New medicine — ensure prescriptionId exists
    if (!prescriptionId) {
      prescriptionId = generateId();
      await createPrescription({
        id: prescriptionId,
        doctor_name: prescription.prescription?.doctor_name ?? null,
        hospital: prescription.prescription?.hospital ?? null,
        date: prescription.prescription?.date ?? null,
        follow_up_date: prescription.prescription?.follow_up_date ?? null,
        source_image_uri: imageUri ?? null,
        verification_status: 'verified',
        overall_confidence: prescription.overall_confidence ?? 0,
        patient_notes: null,
        treatment_status: 'active',
      });
    }

    const medicineId = generateId();
    await createMedicine({
      id: medicineId,
      prescription_id: prescriptionId,
      name: med.name ?? null,
      generic_name: med.generic_name ?? null,
      brand_name: med.brand_name ?? null,
      strength: med.strength ?? null,
      form: parseMedicineForm(med.form),
      dosage: med.dosage ?? null,
      frequency: med.frequency ?? null,
      meal_instruction: med.meal_instruction ?? null,
      duration: med.duration ?? null,
      purpose: med.purpose ?? null,
      side_effects: med.side_effects ?? [],
      food_interactions: med.food_interactions ?? [],
      storage: med.storage ?? null,
      confidence: med.confidence ?? 0,
      warnings: med.warnings ?? [],
      verification_status: 'verified',
      initial_quantity: null,
      remaining_quantity: null,
    });

    await armSchedules(medicineId, schedule, timezone, today);
    added++;
  }
  });

  return { added, updated };
}

export interface ManualMedicineInput {
  name: string;
  strength?: string | null;
  form?: Medicine['form'];
  dosage?: string | null;
  mealInstruction?: Medicine['meal_instruction'];
  duration?: string | null;
  purpose?: string | null;
  initialQuantity?: number | null;
  remainingQuantity?: number | null;
  times: string[];
  windowMinutes: number;
  daysOfWeek: number[];
  intervalDays: number;
  language?: 'en' | 'ur';
}

/**
 * Add a medicine the user typed in themselves. It lives under a "Manual
 * entry" prescription so history, exports and the doctor-visit report treat
 * it exactly like a verified scan result.
 */
export async function addMedicineManually(input: ManualMedicineInput): Promise<string> {
  const db = getDatabase();
  const medicineId = generateId();

  await db.withTransactionAsync(async () => {
  const today = getTodayISO();
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const prescriptionId = generateId();
  const name = input.name.trim();
  const dosage = input.dosage?.trim() || null;

  const days = normalizeDaysOfWeek(input.daysOfWeek);
  const intervalDays = Math.max(1, input.intervalDays ?? 1);
  const frequency = repeatFrequencyLabel(
    days,
    intervalDays,
    input.times.length,
    input.language ?? 'en',
  );

  await createPrescription({
    id: prescriptionId,
    doctor_name: 'Manual entry',
    hospital: null,
    date: today,
    follow_up_date: null,
    source_image_uri: null,
    verification_status: 'verified',
    overall_confidence: 1,
    patient_notes: null,
    treatment_status: 'active',
  });

  await createMedicine({
    id: medicineId,
    prescription_id: prescriptionId,
    name,
    generic_name: null,
    brand_name: null,
    strength: input.strength?.trim() || null,
    form: input.form ?? null,
    dosage,
    frequency,
    meal_instruction: input.mealInstruction ?? null,
    duration: input.duration?.trim() || null,
    purpose: input.purpose?.trim() || null,
    side_effects: [],
    food_interactions: [],
    storage: null,
    confidence: 1,
    warnings: [],
    verification_status: 'verified',
    initial_quantity: input.initialQuantity ?? null,
    remaining_quantity: input.remainingQuantity ?? input.initialQuantity ?? null,
  });

  const daily = isDailyRepeat(days, intervalDays);
  for (const time of input.times) {
    const scheduleId = generateId();
    // Non-daily patterns are armed as dated one-shots by the notification
    // sync that runs after this function returns.
    const notificationId = daily
      ? await scheduleDoseNotification({
          id: scheduleId,
          medicineId,
          medicineName: name,
          dosage: dosage ?? '',
          mealInstruction: input.mealInstruction ?? null,
          time,
        })
      : null;

    await createSchedule({
      id: scheduleId,
      medicine_id: medicineId,
      time,
      window_minutes: input.windowMinutes,
      timezone,
      frequency,
      days_of_week: serializeDaysOfWeek(days),
      interval_days: intervalDays,
      meal_instruction: input.mealInstruction ?? null,
      start_date: today,
      end_date: null,
      is_active: true,
      notification_id: notificationId,
    });
  }
  });

  return medicineId;
}
