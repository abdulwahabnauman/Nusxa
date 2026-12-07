import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { useSettingsStore } from '../stores/settings-store';
import { getActiveMedicines, getMedicine } from '../db/repositories/medicine';
import { getActiveSchedules } from '../db/repositories/schedule';
import { getTodayDoseRecords, createDoseRecord } from '../db/repositories/dose';
import { getAllPrescriptions } from '../db/repositories/prescription';
import { estimateDaysUntilRefillFromFrequency } from './inventory';
import { getKV, setKV } from '../db/repositories/kv';
import { getTodayISO, getDaysAgoISO } from './date';
import { occurrenceDates, parseDaysOfWeek, repeatFromSchedule, scheduleOccursOn } from './repeat';
import { budgetArms, oneShotBudget } from './notificationBudget';

/* Android channel used for all medicine reminders */
export const DOSE_CHANNEL_ID = 'medication-reminders';
/* Quieter channel for non-critical reminders (refills) — deliberately not HIGH */
export const REFILL_CHANNEL_ID = 'refill-reminders';

/** Category attached to dose reminders so Android/iOS show quick actions */
export const DOSE_CATEGORY_ID = 'dose-actions';
/** Action identifier for marking a dose taken straight from the notification */
export const ACTION_TAKE = 'take';
/** Action identifier for snoozing a reminder straight from the notification */
export const ACTION_SNOOZE = 'snooze';

/** Bilingual copy for reminders, picked from the current app language. */
interface ReminderCopy {
  doseTitle: string;
  doseBody: (name: string, dosage: string, mealText: string) => string;
  snoozeTitle: string;
  snoozeBody: (name: string) => string;
  warningTitle: string;
  warningBody: (name: string) => string;
  escalationTitle: string;
  escalationBody: (name: string) => string;
  refillTitle: string;
  refillBody: (name: string, days: number) => string;
  followUpTitle: string;
  followUpBody: (doctor: string, date: string) => string;
  rearmTitle: string;
  rearmBody: string;
  actionTake: string;
  actionSnooze: string;
}

const REMINDER_COPY: Record<'en' | 'ur', ReminderCopy> = {
  en: {
    doseTitle: 'Medicine reminder',
    doseBody: (name, dosage, mealText) => `It is time to take ${name}${dosage ? `, ${dosage}` : ''}${mealText}.`,
    snoozeTitle: 'Medicine reminder (snoozed)',
    snoozeBody: (name) => `Time to take ${name}. You snoozed this reminder.`,
    warningTitle: 'Medicine not taken yet',
    warningBody: (name) => `You have not taken ${name} yet. Please take it now. If it is still not taken by the end of the day, it will be marked as missed.`,
    escalationTitle: 'Medicine still not taken',
    escalationBody: (name) => `${name} was due earlier and is still not taken. Please take it now.`,
    refillTitle: 'Running low on medicine',
    refillBody: (name, days) => `You have about ${days} day${days === 1 ? '' : 's'} of ${name} left. Plan a refill soon.`,
    followUpTitle: 'Doctor visit coming up',
    followUpBody: (doctor, date) => `Your follow-up${doctor ? ` with ${doctor}` : ''} is on ${date}.`,
    rearmTitle: 'Keep your reminders running',
    rearmBody: 'Open Nusxa once so upcoming dose reminders stay scheduled.',
    actionTake: 'Mark taken',
    actionSnooze: 'Snooze',
  },
  ur: {
    doseTitle: 'دوا کی یاد دہانی',
    doseBody: (name, dosage) => `${name}${dosage ? ` (${dosage})` : ''} لینے کا وقت ہو گیا ہے۔`,
    snoozeTitle: 'دوا کی یاد دہانی (اسنوز)',
    snoozeBody: (name) => `${name} لینے کا وقت۔ آپ نے یہ یاد دہانی ملتوی کی تھی۔`,
    warningTitle: 'دوا ابھی تک نہیں لی گئی',
    warningBody: (name) => `آپ نے ابھی تک ${name} نہیں لی۔ براہ کرم ابھی لے لیں۔ دن کے اختتام تک نہ لینے پر یہ چوکی ہوئی دوا شمار ہوگی۔`,
    escalationTitle: 'دوا ابھی تک نہیں لی گئی',
    escalationBody: (name) => `${name} کا وقت پہلے آ چکا تھا مگر ابھی تک نہیں لی گئی۔ براہ کرم ابھی لے لیں۔`,
    refillTitle: 'دوا کم ہو رہی ہے',
    refillBody: (name, days) => `${name} تقریباً ${days} دن کے لیے باقی ہے۔ جلد نئی خریداری کا منصوبہ بنائیں۔`,
    followUpTitle: 'ڈاکٹر سے ملاقات قریب ہے',
    followUpBody: (doctor, date) => `آپ کی فالو اپ${doctor ? ` ${doctor} کے ساتھ` : ''} ${date} کو ہے۔`,
    rearmTitle: 'اپنی یاد دہانیاں جاری رکھیں',
    rearmBody: 'نُسخہ ایک بار کھولیں تاکہ آنے والی خوراک کی یاد دہانیاں شیڈول رہیں۔',
    actionTake: 'لے لی',
    actionSnooze: 'ملتوی کریں',
  },
};

function reminderCopy(): ReminderCopy {
  const language = useSettingsStore.getState().language;
  return REMINDER_COPY[language === 'ur' ? 'ur' : 'en'];
}

/** Configure notification behavior - wrapped in try/catch for safety */
export async function configureNotifications(): Promise<void> {
  try {
    // Set up notification handler with safe defaults
    Notifications.setNotificationHandler({
      handleNotification: async () => {
        return {
          shouldShowAlert: true,
          shouldPlaySound: Platform.OS !== 'web',
          shouldSetBadge: false,
          shouldShowBanner: Platform.OS === 'android',
          shouldShowList: true,
        };
      },
    });

    // Android requires a notification channel; create it explicitly
    // (setAndroidChannelDefaultsAsync does not exist in this SDK version)
    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync(DOSE_CHANNEL_ID, {
        name: 'Medication reminders',
        importance: Notifications.AndroidImportance.HIGH,
        sound: 'default',
      });
      await Notifications.setNotificationChannelAsync(REFILL_CHANNEL_ID, {
        name: 'Refill reminders',
        importance: Notifications.AndroidImportance.DEFAULT,
        sound: 'default',
      });
    }

    // Quick actions on dose reminders: mark taken or snooze without opening
    // the app first. Registered once here; the response handler in
    // useNotificationHandler acts on the tapped action identifier.
    const copy = reminderCopy();
    await Notifications.setNotificationCategoryAsync(DOSE_CATEGORY_ID, [
      { identifier: ACTION_TAKE, buttonTitle: copy.actionTake },
      { identifier: ACTION_SNOOZE, buttonTitle: copy.actionSnooze },
    ]);
  } catch (error) {
    console.error('[Notifications] Failed to configure:', error);
    // Don't crash app if notifications fail
  }
}

/** Check notification permission status */
export async function checkNotificationPermission(): Promise<boolean> {
  const { status } = await Notifications.getPermissionsAsync();
  return status === 'granted';
}

/**
 * Schedule the daily repeating reminder for a medicine dose.
 * The OS re-fires it every day at `time` — even when the app is closed or
 * the device is offline — so reminders never need re-arming after day one.
 * If `time` has already passed today, the first ring happens tomorrow.
 * The window (window_minutes) only relaxes the displayed target range,
 * it never adds extra alerts.
 */
export async function scheduleDoseNotification(params: {
  id: string;
  medicineId: string;
  medicineName: string;
  dosage: string;
  mealInstruction: string | null;
  time: string; // HH:mm
  /** When set, arms a one-shot reminder on this date instead of repeating daily */
  dateISO?: string;
  /** Real schedule id when `id` is an occurrence-qualified identifier */
  scheduleId?: string;
}): Promise<string | null> {
  const hasPermission = await checkNotificationPermission();
  if (!hasPermission) return null;

  const [hours, minutes] = params.time.split(':').map(Number);

  const mealText = params.mealInstruction && params.mealInstruction !== 'none'
    ? ` (${params.mealInstruction} meals)`
    : '';

  const copy = reminderCopy();

  const notificationId = await Notifications.scheduleNotificationAsync({
    identifier: params.id,
    content: {
      title: copy.doseTitle,
      body: copy.doseBody(params.medicineName, params.dosage, mealText),
      data: {
        type: 'dose',
        medicineId: params.medicineId,
        medicineName: params.medicineName,
        dosage: params.dosage,
        scheduleId: params.scheduleId ?? params.id,
      },
      ...(Platform.OS === 'android' ? { channelId: DOSE_CHANNEL_ID } : {}),
      categoryIdentifier: DOSE_CATEGORY_ID,
      sound: true,
      priority: Notifications.AndroidNotificationPriority.HIGH,
    },
    trigger: params.dateISO
      ? {
          type: Notifications.SchedulableTriggerInputTypes.DATE,
          date: new Date(`${params.dateISO}T${params.time}:00`),
        }
      : {
          type: Notifications.SchedulableTriggerInputTypes.DAILY,
          hour: hours ?? 8,
          minute: minutes ?? 0,
        },
  });

  return notificationId;
}

/** How many days of one-shot reminders are armed for non-daily schedules */
export const OCCURRENCE_LOOKAHEAD_DAYS = 21;

/** Identifier for a single dated occurrence of a non-daily schedule */
export function doseOccurrenceNotificationId(scheduleId: string, dateISO: string): string {
  return `${scheduleId}@${dateISO}`;
}

/** Cancel a scheduled notification */
export async function cancelNotification(notificationId: string): Promise<void> {
  await Notifications.cancelScheduledNotificationAsync(notificationId);
}

/** Notification identifier used for a snoozed dose's one-shot re-ring. */
export function snoozeNotificationId(scheduleId: string): string {
  return `snooze-${scheduleId}`;
}

/**
 * Schedule the one-shot re-ring for a snoozed dose. Cancelled again as soon
 * as the dose is taken or skipped, so it never fires uselessly.
 */
export async function scheduleSnoozeReminder(params: {
  scheduleId: string;
  medicineId: string;
  medicineName: string;
  at: Date;
}): Promise<string | null> {
  const hasPermission = await checkNotificationPermission();
  if (!hasPermission) return null;

  const copy = reminderCopy();
  const identifier = snoozeNotificationId(params.scheduleId);

  return Notifications.scheduleNotificationAsync({
    identifier,
    content: {
      title: copy.snoozeTitle,
      body: copy.snoozeBody(params.medicineName),
      data: {
        type: 'dose',
        medicineId: params.medicineId,
        medicineName: params.medicineName,
        scheduleId: params.scheduleId,
      },
      ...(Platform.OS === 'android' ? { channelId: DOSE_CHANNEL_ID } : {}),
      categoryIdentifier: DOSE_CATEGORY_ID,
      sound: true,
      priority: Notifications.AndroidNotificationPriority.HIGH,
    },
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.DATE,
      date: params.at,
    },
  });
}

/** How many minutes before the window closes the "still not taken" warning fires */
export const MISSED_WARNING_LEAD_MINUTES = 10;

/** Notification identifier for a schedule's end-of-window warning. */
export function missedWarningNotificationId(scheduleId: string): string {
  return `missed-warning-${scheduleId}`;
}

/** Date object for today at an "HH:mm" time, optionally shifted by minutes */
function dateForTime(time: string, extraMinutes = 0): Date {
  const [h, m] = time.split(':').map(Number);
  const d = new Date();
  d.setHours(h ?? 0, m ?? 0, 0, 0);
  if (extraMinutes !== 0) d.setTime(d.getTime() + extraMinutes * 60_000);
  return d;
}

/**
 * One-shot warning fired near the end of a slot's reminder window while the
 * dose is still pending. Cancelled again as soon as the dose is taken or
 * skipped, so it never nags about a handled dose. Re-armed per day by
 * syncDoseNotifications.
 */
export async function scheduleMissedWarning(params: {
  scheduleId: string;
  medicineId: string;
  medicineName: string;
  at: Date;
}): Promise<string | null> {
  const hasPermission = await checkNotificationPermission();
  if (!hasPermission) return null;

  const copy = reminderCopy();

  return Notifications.scheduleNotificationAsync({
    identifier: missedWarningNotificationId(params.scheduleId),
    content: {
      title: copy.warningTitle,
      body: copy.warningBody(params.medicineName),
      data: {
        type: 'dose',
        medicineId: params.medicineId,
        medicineName: params.medicineName,
        scheduleId: params.scheduleId,
      },
      ...(Platform.OS === 'android' ? { channelId: DOSE_CHANNEL_ID } : {}),
      categoryIdentifier: DOSE_CATEGORY_ID,
      sound: true,
      priority: Notifications.AndroidNotificationPriority.HIGH,
    },
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.DATE,
      date: params.at,
    },
  });
}

/** How many minutes after the window closes the escalation re-ring fires */
export const ESCALATION_EXTRA_MINUTES = 15;

/** Notification identifier for a schedule's post-window escalation re-ring. */
export function escalationNotificationId(scheduleId: string): string {
  return `escalation-${scheduleId}`;
}

/**
 * Escalation re-ring (settings toggle "reminder escalation"): fires a second
 * loud reminder a few minutes after the window closed while the dose is
 * still pending. Cancelled as soon as the dose is taken or skipped, and
 * re-armed per day by syncDoseNotifications while the setting is on.
 */
export async function scheduleEscalationReminder(params: {
  scheduleId: string;
  medicineId: string;
  medicineName: string;
  at: Date;
}): Promise<string | null> {
  const hasPermission = await checkNotificationPermission();
  if (!hasPermission) return null;

  const copy = reminderCopy();

  return Notifications.scheduleNotificationAsync({
    identifier: escalationNotificationId(params.scheduleId),
    content: {
      title: copy.escalationTitle,
      body: copy.escalationBody(params.medicineName),
      data: {
        type: 'dose',
        medicineId: params.medicineId,
        medicineName: params.medicineName,
        scheduleId: params.scheduleId,
      },
      ...(Platform.OS === 'android' ? { channelId: DOSE_CHANNEL_ID } : {}),
      categoryIdentifier: DOSE_CATEGORY_ID,
      sound: true,
      priority: Notifications.AndroidNotificationPriority.HIGH,
    },
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.DATE,
      date: params.at,
    },
  });
}

/** Identifier for the "open the app so reminders continue" nudge. */
export const REARM_NOTIFICATION_ID = 'rearm-reminder';

/** How many days before the armed window ends the re-arm nudge fires */
const REARM_LEAD_DAYS = 2;

/**
 * Monthly/selected-day regimens are armed as dated one-shots for a bounded
 * window (`OCCURRENCE_LOOKAHEAD_DAYS`), and the window only moves forward
 * when the app opens. If the user stops opening Nusxa, those reminders
 * would silently run out — so a single quiet nudge fires shortly before the
 * last armed dose, asking them to reopen the app.
 */
export async function scheduleRearmReminder(at: Date): Promise<string | null> {
  const hasPermission = await checkNotificationPermission();
  if (!hasPermission) return null;

  const copy = reminderCopy();

  return Notifications.scheduleNotificationAsync({
    identifier: REARM_NOTIFICATION_ID,
    content: {
      title: copy.rearmTitle,
      body: copy.rearmBody,
      data: { type: 'rearm' },
      ...(Platform.OS === 'android' ? { channelId: REFILL_CHANNEL_ID } : {}),
      sound: true,
    },
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.DATE,
      date: at,
    },
  });
}

/** How many past days are backfilled with missed records when the app reopens (covers extended absences/hospital stays up to 30 days) */
export const MISSED_CATCHUP_DAYS = 30;

/**
 * Mark past days' doses as missed once the day has ended without a
 * taken/skipped decision. Runs lazily on home-screen load — the OS fires
 * reminders offline, but only the app can record the outcome, so this
 * backfill keeps the timeline and adherence honest. It walks the previous
 * {@link MISSED_CATCHUP_DAYS} days (covering time the app stayed closed)
 * and never touches today: today's doses stay actionable until midnight.
 */
export async function markEndOfDayMissed(): Promise<void> {
  try {
    const schedules = await getActiveSchedules();
    if (schedules.length === 0) return;

    for (let dayOffset = 1; dayOffset <= MISSED_CATCHUP_DAYS; dayOffset++) {
      const dateStr = getDaysAgoISO(dayOffset);
      const records = await getTodayDoseRecords(dateStr);
      const handled = new Set(records.map((r) => r.schedule_id));

      for (const schedule of schedules) {
        if (handled.has(schedule.id)) continue;
        // Only days the schedule was actually in effect
        if (schedule.start_date > dateStr) continue;
        if (schedule.end_date !== null && schedule.end_date < dateStr) continue;
        // Weekly / alternate-day medicines are not missed on off-days
        if (!scheduleOccursOn(schedule, dateStr)) continue;

        try {
          await createDoseRecord({
            id: `missed-${schedule.id}-${dateStr}`,
            schedule_id: schedule.id,
            medicine_id: schedule.medicine_id,
            scheduled_time: `${dateStr}T${schedule.time}:00`,
            actual_time: null,
            status: 'missed',
            notes: null,
          });
        } catch {
          // Record may already exist from a concurrent load — safe to skip
        }
      }
    }
  } catch (error) {
    if (__DEV__) console.warn('[Notifications] Missed marking skipped:', error);
  }
}

/**
 * Self-healing sync for dose reminders, run on every home-screen load:
 * - keeps one daily repeating reminder per active, unexpired schedule (also
 *   repairs older installs whose one-shot reminders already fired),
 * - arms today's end-of-window warning for doses that are still pending,
 * - cancels reminders belonging to schedules that ended, were deactivated,
 *   or were deleted.
 */
export async function syncDoseNotifications(): Promise<void> {
  try {
    const { notificationsEnabled: enabled, reminderEscalation } = useSettingsStore.getState();
    const today = getTodayISO();
    const [schedules, records] = await Promise.all([
      getActiveSchedules(),
      getTodayDoseRecords(today),
    ]);
    const handledToday = new Set(records.map((r) => r.schedule_id));
    const now = new Date();
    const validIds = new Set<string>();
    /** Schedules whose today-warning/escalation one-shots should survive */
    const warningScheduleIds = new Set<string>();

    interface OneShotArm {
      at: number;
      run: () => Promise<unknown>;
      /** Occurrence identifier that should survive the stray sweep */
      keepId?: string;
      /** Schedule whose warning/escalation this arm is */
      warningScheduleId?: string;
    }
    const oneShotArms: OneShotArm[] = [];
    let repeatingCount = 0;

    for (const schedule of schedules) {
      const ended = schedule.end_date !== null && schedule.end_date < today;
      const warningId = missedWarningNotificationId(schedule.id);
      const escalationId = escalationNotificationId(schedule.id);

      if (!enabled || ended) {
        await cancelNotification(schedule.id).catch(() => {});
        await cancelNotification(warningId).catch(() => {});
        await cancelNotification(escalationId).catch(() => {});
        continue;
      }

      const medicine = await getMedicine(schedule.medicine_id);
      const medicineName = medicine?.name ?? 'Your medicine';
      const repeat = repeatFromSchedule(schedule);

      if (repeat.kind === 'daily') {
        repeatingCount++;
        validIds.add(schedule.id);
        // Idempotent: re-registering with the same identifier replaces the
        // existing request, so this is safe to run on every load.
        await scheduleDoseNotification({
          id: schedule.id,
          medicineId: schedule.medicine_id,
          medicineName,
          dosage: medicine?.dosage ?? '',
          mealInstruction: schedule.meal_instruction,
          time: schedule.time,
        });
      } else {
        // Weekly / selected-days / alternate-day regimens: a DAILY trigger
        // would ring on off-days, so arm dated one-shots for the upcoming
        // occurrences and let the stray sweep retire expired ones.
        const days = occurrenceDates(
          {
            startDate: schedule.start_date,
            endDate: schedule.end_date,
            daysOfWeek: parseDaysOfWeek(schedule.days_of_week),
            intervalDays: schedule.interval_days,
          },
          today,
          OCCURRENCE_LOOKAHEAD_DAYS,
        );
        for (const dateISO of days) {
          // Today's slot may have already elapsed (the user opened the app
          // after the reminder time) — arming a past DATE trigger makes the
          // OS deliver it immediately.
          const at = new Date(`${dateISO}T${schedule.time}:00`).getTime();
          if (at <= now.getTime()) continue;
          const occurrenceId = doseOccurrenceNotificationId(schedule.id, dateISO);
          oneShotArms.push({
            at,
            keepId: occurrenceId,
            run: () =>
              scheduleDoseNotification({
                id: occurrenceId,
                scheduleId: schedule.id,
                medicineId: schedule.medicine_id,
                medicineName,
                dosage: medicine?.dosage ?? '',
                mealInstruction: schedule.meal_instruction,
                time: schedule.time,
                dateISO,
              }),
          });
        }
      }

      // Warnings and escalation only apply on days the dose actually runs
      if (!scheduleOccursOn(schedule, today)) continue;

      // Replace any stale one-shots with today's — only while still pending
      await cancelNotification(warningId).catch(() => {});
      await cancelNotification(escalationId).catch(() => {});
      if (handledToday.has(schedule.id)) continue;

      const lead = Math.min(MISSED_WARNING_LEAD_MINUTES, Math.floor(schedule.window_minutes / 2));
      const warningAt = dateForTime(schedule.time, schedule.window_minutes - lead);
      if (warningAt.getTime() > now.getTime()) {
        oneShotArms.push({
          at: warningAt.getTime(),
          warningScheduleId: schedule.id,
          run: () =>
            scheduleMissedWarning({
              scheduleId: schedule.id,
              medicineId: schedule.medicine_id,
              medicineName,
              at: warningAt,
            }),
        });
      }

      // Escalation re-ring after the window closes, only when the user has
      // opted in via Settings. Fires even if the warning slot already passed.
      if (reminderEscalation) {
        const escalationAt = dateForTime(schedule.time, schedule.window_minutes + ESCALATION_EXTRA_MINUTES);
        if (escalationAt.getTime() > now.getTime()) {
          oneShotArms.push({
            at: escalationAt.getTime(),
            warningScheduleId: schedule.id,
            run: () =>
              scheduleEscalationReminder({
                scheduleId: schedule.id,
                medicineId: schedule.medicine_id,
                medicineName,
                at: escalationAt,
              }),
          });
        }
      }
    }

    // iOS keeps only 64 pending requests and silently drops the rest, so the
    // one-shot budget is spent earliest-first — a reminder dropped for being
    // three weeks away is harmless; one dropped for tomorrow is not.
    const budget = oneShotBudget(Platform.OS, repeatingCount);
    const keptArms = budgetArms(oneShotArms, budget);
    for (const arm of keptArms) {
      await arm.run();
      if (arm.keepId) validIds.add(arm.keepId);
      if (arm.warningScheduleId) warningScheduleIds.add(arm.warningScheduleId);
    }

    // Non-daily reminders only exist inside the armed window, which moves
    // forward when the app opens. Nudge the user shortly before the last
    // armed dose so the schedule never lapses silently.
    let lastArmedOccurrenceAt: number | null = null;
    for (const arm of keptArms) {
      if (arm.keepId && (lastArmedOccurrenceAt === null || arm.at > lastArmedOccurrenceAt)) {
        lastArmedOccurrenceAt = arm.at;
      }
    }
    const nudgeAt = lastArmedOccurrenceAt !== null ? new Date(lastArmedOccurrenceAt) : null;
    if (nudgeAt) {
      nudgeAt.setDate(nudgeAt.getDate() - REARM_LEAD_DAYS);
      nudgeAt.setHours(9, 0, 0, 0);
    }
    if (enabled && nudgeAt && nudgeAt.getTime() > now.getTime()) {
      await scheduleRearmReminder(nudgeAt).catch(() => null);
    } else {
      await cancelNotification(REARM_NOTIFICATION_ID).catch(() => {});
    }

    // Drop strays: reminders whose schedule no longer exists, is inactive,
    // or has ended. Refill, snooze, follow-up and re-arm notifications
    // manage their own lifecycle.
    const scheduled = await Notifications.getAllScheduledNotificationsAsync();
    const WARNING_PREFIX = 'missed-warning-';
    const ESCALATION_PREFIX = 'escalation-';
    for (const request of scheduled) {
      const id = String(request.identifier);
      if (
        id.startsWith('refill-') ||
        id.startsWith('snooze-') ||
        id.startsWith('followup-') ||
        id.startsWith('rearm-')
      ) {
        continue;
      }
      const isWarning = id.startsWith(WARNING_PREFIX) || id.startsWith(ESCALATION_PREFIX);
      const baseId = id.startsWith(WARNING_PREFIX)
        ? id.slice(WARNING_PREFIX.length)
        : id.startsWith(ESCALATION_PREFIX)
          ? id.slice(ESCALATION_PREFIX.length)
          : id;
      // Dated occurrences are kept only while still inside the armed window;
      // warnings are judged by today's schedule set.
      const keep = baseId.includes('@')
        ? validIds.has(baseId)
        : isWarning
          ? warningScheduleIds.has(baseId)
          : validIds.has(baseId);
      if (!keep) {
        await Notifications.cancelScheduledNotificationAsync(id).catch(() => {});
      }
    }
  } catch (error) {
    if (__DEV__) console.warn('[Notifications] Dose sync skipped:', error);
  }
}

/**
 * Refill reminders — deliberately quiet and throttled:
 * - only fire when ≤3 days of supply remain
 * - max once per medicine per 3 days (throttle lives in reminders_state KV)
 * - scheduled for 09:00 on a low-importance channel, never at dose times
 */
export async function syncRefillNotifications(): Promise<void> {
  try {
    const enabled = useSettingsStore.getState().notificationsEnabled;
    const scheduled = await Notifications.getAllScheduledNotificationsAsync();
    const refillScheduled = scheduled.filter((n) => String(n.identifier).startsWith('refill-'));

    if (!enabled) {
      for (const n of refillScheduled) {
        await Notifications.cancelScheduledNotificationAsync(n.identifier).catch(() => {});
      }
      return;
    }

    const medicines = await getActiveMedicines();
    const activeIds = new Set(medicines.map((m) => `refill-${m.id}`));

    // Drop refill reminders for medicines that no longer qualify/exist
    for (const n of refillScheduled) {
      if (!activeIds.has(n.identifier)) {
        await Notifications.cancelScheduledNotificationAsync(n.identifier).catch(() => {});
      }
    }

    for (const med of medicines) {
      const identifier = `refill-${med.id}`;
      const daysLeft =
        med.remaining_quantity !== null && med.remaining_quantity !== undefined && med.frequency
          ? estimateDaysUntilRefillFromFrequency(med.remaining_quantity, med.frequency)
          : null;

      if (daysLeft === null || daysLeft > 3) continue;

      // Already armed or reminded recently? Don't nag again.
      const armedKey = `refill-armed-${med.id}`;
      const lastArmed = await getKV(armedKey);
      if (lastArmed) {
        const diffDays = Math.floor((Date.now() - new Date(lastArmed).getTime()) / 86_400_000);
        if (diffDays < 3) continue;
      }

      const copy = reminderCopy();
      const triggerDate = new Date();
      triggerDate.setDate(triggerDate.getDate() + 1);
      triggerDate.setHours(9, 0, 0, 0);

      await Notifications.scheduleNotificationAsync({
        identifier,
        content: {
          title: copy.refillTitle,
          body: copy.refillBody(med.name ?? 'Your medicine', Math.max(daysLeft, 0)),
          data: { type: 'refill', medicineId: med.id },
          ...(Platform.OS === 'android' ? { channelId: REFILL_CHANNEL_ID } : {}),
        },
        trigger: {
          type: Notifications.SchedulableTriggerInputTypes.DATE,
          date: triggerDate,
        },
      });
      await setKV(armedKey, getTodayISO());
    }
  } catch (error) {
    if (__DEV__) console.warn('[Notifications] Refill sync skipped:', error);
  }
}

/** Cancel all scheduled notifications */
export async function cancelAllNotifications(): Promise<void> {
  await Notifications.cancelAllScheduledNotificationsAsync();
}

/** How many days ahead follow-up visit reminders are armed */
const FOLLOWUP_LOOKAHEAD_DAYS = 3;

/**
 * Follow-up visit reminders (one per prescription with a follow_up_date):
 * rings at 09:00 on the visit day, armed up to 3 days ahead. Quiet channel,
 * cancelled again if the prescription is archived or the date passes.
 */
export async function syncFollowUpNotifications(): Promise<void> {
  try {
    const enabled = useSettingsStore.getState().notificationsEnabled;
    const language = useSettingsStore.getState().language;
    const locale = language === 'ur' ? 'ur-PK' : 'en-US';
    const today = getTodayISO();
    const horizon = new Date();
    horizon.setDate(horizon.getDate() + FOLLOWUP_LOOKAHEAD_DAYS);
    const horizonISO = horizon.toISOString().slice(0, 10);

    const prescriptions = await getAllPrescriptions();
    const upcoming = new Map<string, { date: string; doctor: string }>();
    for (const p of prescriptions) {
      if (!p.follow_up_date || p.treatment_status === 'archived') continue;
      if (p.follow_up_date < today || p.follow_up_date > horizonISO) continue;
      upcoming.set(p.id, { date: p.follow_up_date, doctor: p.doctor_name ?? '' });
    }

    const scheduled = await Notifications.getAllScheduledNotificationsAsync();
    for (const n of scheduled) {
      const id = String(n.identifier);
      if (!id.startsWith('followup-')) continue;
      const prescriptionId = id.slice('followup-'.length);
      if (!enabled || !upcoming.has(prescriptionId)) {
        await Notifications.cancelScheduledNotificationAsync(id).catch(() => {});
      }
    }
    if (!enabled) return;

    const copy = reminderCopy();
    for (const [prescriptionId, info] of upcoming) {
      const triggerDate = new Date(`${info.date}T09:00:00`);
      if (triggerDate.getTime() <= Date.now()) continue;

      const prettyDate = new Date(`${info.date}T00:00:00`).toLocaleDateString(locale, {
        weekday: 'long',
        day: 'numeric',
        month: 'long',
      });

      await Notifications.scheduleNotificationAsync({
        identifier: `followup-${prescriptionId}`,
        content: {
          title: copy.followUpTitle,
          body: copy.followUpBody(info.doctor, prettyDate),
          data: { type: 'followup', prescriptionId },
          ...(Platform.OS === 'android' ? { channelId: REFILL_CHANNEL_ID } : {}),
        },
        trigger: {
          type: Notifications.SchedulableTriggerInputTypes.DATE,
          date: triggerDate,
        },
      });
    }
  } catch (error) {
    if (__DEV__) console.warn('[Notifications] Follow-up sync skipped:', error);
  }
}

/** Get all pending scheduled notifications */
export async function getPendingNotifications(): Promise<Notifications.NotificationRequest[]> {
  return Notifications.getAllScheduledNotificationsAsync();
}