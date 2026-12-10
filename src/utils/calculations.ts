import dayjs from 'dayjs';

import {
  DAILY_REGULAR_MINUTES,
  MAX_ADDITIONAL_OVERTIME_MINUTES,
  OVERTIME_APPROVAL_UNIT_MINUTES,
  REGULAR_TARGET_MINUTES_2WEEK,
} from '../constants';
import {
  AnnualLeaveType,
  DayRecord,
  DayRecordMeta,
  Period,
  PeriodCalculationResult,
  SummaryValues,
} from '../types';
import {
  CLOCK_IN_MIN_MINUTES,
  normalizeOvernightCheckout,
  parseTime24,
} from './time';
import { getMealBreakMinutes } from './meal';

const BREAK_THRESHOLD_MINUTES = 8 * 60 + 30;
const EXTRA_BREAK_THRESHOLD_MINUTES = 13 * 60;
const SHORT_BREAK_MINUTES = 30;
const SHORT_SHIFT_BREAK_THRESHOLD_MINUTES = 4 * 60 + SHORT_BREAK_MINUTES;
const LONG_BREAK_MINUTES = 60;
const EXTRA_BREAK_MINUTES = 90;
const MIN_WORK_MINUTES_FOR_PARTIAL_LEAVE = 4 * 60;

function getDayFlags(dateIso: string): {
  isWeekday: boolean;
  isSaturday: boolean;
  isSunday: boolean;
} {
  const day = dayjs(dateIso).day();

  return {
    isWeekday: day >= 1 && day <= 5,
    isSaturday: day === 6,
    isSunday: day === 0,
  };
}

function sanitizeMinutes(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }

  return Math.max(0, Math.round(value));
}

function clampOfficialLeaveMinutes(value: number): number {
  return Math.min(480, sanitizeMinutes(value));
}

function normalizeAnnualLeaveType(value: unknown): AnnualLeaveType {
  if (
    value === 'quarter' ||
    value === 'half' ||
    value === 'full' ||
    value === 'official'
  ) {
    return value;
  }

  return 'none';
}

function getAnnualLeaveMinutes(type: AnnualLeaveType): number {
  switch (type) {
    case 'quarter':
      return 2 * 60;
    case 'half':
      return 4 * 60;
    case 'full':
      return 8 * 60;
    default:
      return 0;
  }
}

function isPartialLeave(type: AnnualLeaveType): boolean {
  return type === 'quarter' || type === 'half';
}

export function usesShortShiftBreakRule(date: string): boolean {
  return date >= '2026-12-10';
}

function getBreakMinutesFromStayed(stayedMinutes: number, date: string): number {
  if (usesShortShiftBreakRule(date) && stayedMinutes < SHORT_SHIFT_BREAK_THRESHOLD_MINUTES) {
    return 0;
  }
  if (stayedMinutes >= EXTRA_BREAK_THRESHOLD_MINUTES) {
    return EXTRA_BREAK_MINUTES;
  }

  return stayedMinutes < BREAK_THRESHOLD_MINUTES
    ? SHORT_BREAK_MINUTES
    : LONG_BREAK_MINUTES;
}

export function getExpectedStayMinutes(targetWorkMinutes: number, extraDeductionMinutes: number, date: string): number {
  const requiredMinutes = Math.max(0, Math.round(targetWorkMinutes)) + extraDeductionMinutes;
  for (const breakMinutes of [0, SHORT_BREAK_MINUTES, LONG_BREAK_MINUTES, EXTRA_BREAK_MINUTES]) {
    const stay = requiredMinutes + breakMinutes;
    if (getBreakMinutesFromStayed(stay, date) === breakMinutes) return stay;
  }
  return requiredMinutes + EXTRA_BREAK_MINUTES;
}

export function recalculateDayRecord(source: DayRecord): {
  record: DayRecord;
  meta: DayRecordMeta;
} {
  const dayFlags = getDayFlags(source.date);
  const selectedAnnualLeaveType = normalizeAnnualLeaveType(source.annualLeaveType);
  const sanitizedOfficialLeaveMinutes = clampOfficialLeaveMinutes(
    source.officialLeaveMinutes,
  );
  const isSpecialWorkMode =
    dayFlags.isSaturday || dayFlags.isSunday || source.isHoliday;

  const effectiveAnnualLeaveType: AnnualLeaveType = isSpecialWorkMode
    ? 'none'
    : selectedAnnualLeaveType;
  const effectiveOfficialLeaveMinutes = isSpecialWorkMode
    ? 0
    : sanitizedOfficialLeaveMinutes;
  const isAnnualLeaveFullMode = effectiveAnnualLeaveType === 'full';

  const claimedOtMinutes = isAnnualLeaveFullMode
    ? 0
    : sanitizeMinutes(source.claimedOtMinutes);
  const nonWorkMinutes = sanitizeMinutes(source.nonWorkMinutes);
  const validationErrors: string[] = [];

  let leaveNotice: string | null = null;
  let leaveWarning: string | null = null;

  const hasClockIn = source.clockIn.trim() !== '';
  const hasClockOut = source.clockOut.trim() !== '';
  const isPastWorkDate = dayjs(source.date).isBefore(dayjs(), 'day');

  let clockInMinutes: number | null = null;
  let clockOutMinutes: number | null = null;

  if (!isSpecialWorkMode && !isAnnualLeaveFullMode) {
    const parsedClockIn = hasClockIn ? parseTime24(source.clockIn) : null;
    const parsedClockOut = hasClockOut ? parseTime24(source.clockOut) : null;

    clockInMinutes = parsedClockIn ? parsedClockIn.totalMinutes + parsedClockIn.seconds / 60 : null;
    clockOutMinutes = parsedClockOut ? parsedClockOut.totalMinutes + parsedClockOut.seconds / 60 : null;

    if (hasClockIn && clockInMinutes === null) {
      validationErrors.push('\uCD9C\uADFC\uC2DC\uAC04 \uD615\uC2DD\uC740 HH:mm (24\uC2DC\uAC04) \uC774\uC5B4\uC57C \uD569\uB2C8\uB2E4.');
    }

    if (hasClockOut && clockOutMinutes === null) {
      validationErrors.push('\uD1F4\uADFC\uC2DC\uAC04 \uD615\uC2DD\uC740 HH:mm (24\uC2DC\uAC04) \uC774\uC5B4\uC57C \uD569\uB2C8\uB2E4.');
    }

    if (clockInMinutes !== null && clockInMinutes < CLOCK_IN_MIN_MINUTES) {
      validationErrors.push('\uCD9C\uADFC\uC2DC\uAC04\uC740 06:00~23:59 \uBC94\uC704\uB9CC \uC785\uB825\uD560 \uC218 \uC788\uC2B5\uB2C8\uB2E4.');
    }

    if (isPastWorkDate && ((hasClockIn && !hasClockOut) || (!hasClockIn && hasClockOut))) {
      validationErrors.push('\uBBF8\uC785\uB825\uB41C \uC2DC\uAC04\uC774 \uC788\uC2B5\uB2C8\uB2E4.');
    }
  }

  if (
    effectiveAnnualLeaveType === 'official' &&
    effectiveOfficialLeaveMinutes <= 0
  ) {
    leaveNotice = '\uACF5\uAC00\u2022\uC678\uCD9C \uC2DC\uAC04\uC740 \uBD84 \uB2E8\uC704\uB85C \uC785\uB825\uD558\uC138\uC694.';
  }

  if (isPartialLeave(effectiveAnnualLeaveType) && !isAnnualLeaveFullMode) {
    if (!hasClockIn || !hasClockOut) {
      leaveNotice = '\uBC18\uCC28/\uBC18\uBC18\uCC28\uB294 \uC2E4\uC81C \uADFC\uBB34\uC2DC\uAC04 4\uC2DC\uAC04 \uC774\uC0C1\uC77C \uB54C \uC778\uC815\uB429\uB2C8\uB2E4.';
    }
  }

  let workMinutes: number | null = null;
  let regularMinutes: number | null = null;
  let overtimeMinutes: number | null = null;
  let recommendedOtMinutes: number | null = null;
  let earlyLeaveBalanceMinutes: number | null = null;

  if (isAnnualLeaveFullMode) {
    regularMinutes = DAILY_REGULAR_MINUTES;
    overtimeMinutes = 0;
    recommendedOtMinutes = null;
    earlyLeaveBalanceMinutes = null;
    leaveNotice = '\uC5F0\uCC28 \uC0AC\uC6A9\uC77C\uC740 \uCD9C\uD1F4\uADFC \uC785\uB825\uC774 \uD544\uC694 \uC5C6\uC2B5\uB2C8\uB2E4.';
  } else {
    const canCalculateFromClock =
      !isSpecialWorkMode &&
      clockInMinutes !== null &&
      clockOutMinutes !== null &&
      clockInMinutes >= CLOCK_IN_MIN_MINUTES;

    let actualWorkedMinutes: number | null = null;
    let actualWorkedSeconds = 0;

    if (canCalculateFromClock && clockInMinutes !== null && clockOutMinutes !== null) {
      const normalizedClockOutMinutes = normalizeOvernightCheckout(
        clockInMinutes,
        clockOutMinutes,
      );
      const stayedSeconds = Math.max(0, Math.round(normalizedClockOutMinutes * 60) - Math.round(clockInMinutes * 60));
      const stayedMinutes = stayedSeconds / 60;
      const breakMinutes = getBreakMinutesFromStayed(stayedMinutes, source.date);
      const mealDeductionMinutes = getMealBreakMinutes(source.mealCount);

      actualWorkedSeconds = Math.max(
        0,
        stayedSeconds - 60 * (breakMinutes + mealDeductionMinutes + nonWorkMinutes),
      );
      actualWorkedMinutes = Math.round(actualWorkedSeconds / 60);
      // Keep rounded work time below the threshold until the break applies.
      if (breakMinutes === 0) {
        actualWorkedMinutes = Math.min(actualWorkedMinutes, SHORT_SHIFT_BREAK_THRESHOLD_MINUTES - 1);
      }
      workMinutes = actualWorkedMinutes;
    } else if (effectiveAnnualLeaveType === 'official' && !hasClockIn && !hasClockOut) {
      actualWorkedMinutes = 0;
      workMinutes = 0;
    }

    if (actualWorkedMinutes !== null) {
      let appliedLeaveMinutes = 0;

      if (effectiveAnnualLeaveType === 'official') {
        appliedLeaveMinutes = effectiveOfficialLeaveMinutes;
      } else {
        appliedLeaveMinutes = getAnnualLeaveMinutes(effectiveAnnualLeaveType);
      }

      if (
        isPartialLeave(effectiveAnnualLeaveType) &&
        (usesShortShiftBreakRule(source.date) ? actualWorkedSeconds : actualWorkedMinutes * 60) <
          MIN_WORK_MINUTES_FOR_PARTIAL_LEAVE * 60
      ) {
        appliedLeaveMinutes = 0;
        leaveWarning =
          '\uBC18\uCC28/\uBC18\uBC18\uCC28\uB294 \uC2E4\uC81C \uADFC\uBB34\uC2DC\uAC04 4\uC2DC\uAC04 \uC774\uC0C1\uC77C \uB54C\uB9CC \uC0AC\uC6A9\uD560 \uC218 \uC788\uC2B5\uB2C8\uB2E4.';
      }

      const recognizedWorkedMinutes = actualWorkedMinutes + appliedLeaveMinutes;

      regularMinutes = Math.min(recognizedWorkedMinutes, DAILY_REGULAR_MINUTES);
      overtimeMinutes = Math.max(0, recognizedWorkedMinutes - DAILY_REGULAR_MINUTES);
      recommendedOtMinutes =
        Math.floor(overtimeMinutes / OVERTIME_APPROVAL_UNIT_MINUTES) *
        OVERTIME_APPROVAL_UNIT_MINUTES;

      const dailyTargetMinutes =
        dayFlags.isWeekday && !source.isHoliday ? DAILY_REGULAR_MINUTES : 0;
      earlyLeaveBalanceMinutes =
        Math.round(recognizedWorkedMinutes - dailyTargetMinutes) - claimedOtMinutes;
    }
  }

  return {
    record: {
      ...source,
      annualLeaveType: effectiveAnnualLeaveType,
      officialLeaveMinutes: effectiveOfficialLeaveMinutes,
      claimedOtMinutes,
      nonWorkMinutes,
      workMinutes,
      regularMinutes,
      overtimeMinutes,
      recommendedOtMinutes,
      earlyLeaveBalanceMinutes,
    },
    meta: {
      isWeekday: dayFlags.isWeekday,
      isSaturday: dayFlags.isSaturday,
      isSunday: dayFlags.isSunday,
      isSpecialWorkMode,
      isAnnualLeaveFullMode,
      effectiveAnnualLeaveType,
      leaveNotice,
      leaveWarning,
      validationErrors,
    },
  };
}

export function recalculateRecords(records: DayRecord[]): {
  records: DayRecord[];
  rowMeta: DayRecordMeta[];
} {
  const recalculated = records.map(recalculateDayRecord);

  return {
    records: recalculated.map((item) => item.record),
    rowMeta: recalculated.map((item) => item.meta),
  };
}

function sumNullable(values: Array<number | null>): number {
  return values.reduce<number>(
    (acc, value) => (value === null ? acc : acc + value),
    0,
  );
}

function getRegularMinutesForSummary(
  record: DayRecord,
  meta?: DayRecordMeta,
): number {
  if (meta?.isSpecialWorkMode) {
    return 0;
  }

  const claimedMinutes = sanitizeMinutes(record.claimedOtMinutes);
  const effectiveLeaveType =
    meta?.effectiveAnnualLeaveType ?? normalizeAnnualLeaveType(record.annualLeaveType);

  // 일반근무 행은 실제 근무시간 기준으로 정규 업무시간을 계산한다.
  // 휴가 유형(연차/반차/공가)은 기존 인정 근무시간 로직을 유지한다.
  const baseMinutes =
    effectiveLeaveType === 'none'
      ? sanitizeMinutes(record.workMinutes ?? 0)
      : sanitizeMinutes(record.regularMinutes ?? 0);

  return Math.max(0, baseMinutes - claimedMinutes);
}

export function calculateSummary(
  records: DayRecord[],
  rowMeta: DayRecordMeta[],
): SummaryValues {
  const weekdayHolidayCount = records.reduce((acc, record, index) => {
    if (record.isHoliday && rowMeta[index]?.isWeekday) {
      return acc + 1;
    }

    return acc;
  }, 0);

  const requiredMinutes =
    REGULAR_TARGET_MINUTES_2WEEK - weekdayHolidayCount * DAILY_REGULAR_MINUTES;

  const regularWorkedMinutes = records.reduce(
    (acc, record, index) =>
      acc + getRegularMinutesForSummary(record, rowMeta[index]),
    0,
  );
  const remainingMinutes = Math.max(0, requiredMinutes - regularWorkedMinutes);

  const earlyLeaveAvailableMinutes = sumNullable(
    records.map((record) => record.earlyLeaveBalanceMinutes),
  );

  const overtimeApprovalTotalMinutes = records.reduce(
    (acc, record) => acc + sanitizeMinutes(record.claimedOtMinutes),
    0,
  );

  const additionalOvertimeAvailableMinutes = Math.min(
    MAX_ADDITIONAL_OVERTIME_MINUTES,
    Math.max(
      0,
      MAX_ADDITIONAL_OVERTIME_MINUTES -
        Math.max(0, earlyLeaveAvailableMinutes) -
        overtimeApprovalTotalMinutes,
    ),
  );

  return {
    requiredMinutes,
    remainingMinutes,
    additionalOvertimeAvailableMinutes,
    earlyLeaveAvailableMinutes,
    overtimeApprovalTotalMinutes,
  };
}

export function recalculatePeriod(period: Period): PeriodCalculationResult {
  const { records, rowMeta } = recalculateRecords(period.records);

  return {
    records,
    rowMeta,
    summary: calculateSummary(records, rowMeta),
  };
}

