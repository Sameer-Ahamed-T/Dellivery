// IST (Asia/Kolkata, UTC+5:30) date utilities for re-attempt scheduling.
// Rule: today to 3 days ahead in IST, never Sunday.

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export function getIstNow(baseDate = new Date()) {
  const utc = baseDate.getTime() + baseDate.getTimezoneOffset() * 60 * 1000;
  return new Date(utc + IST_OFFSET_MS);
}

export function formatIstDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getIstDateString(dayOffset = 0, baseDate = new Date()) {
  const d = getIstNow(baseDate);
  d.setDate(d.getDate() + dayOffset);
  return formatIstDate(d);
}

export function isSundayIst(dateStr) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  if (!y || !m || !d) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCDay() === 0;
}

export function getValidReattemptDates(baseDate = new Date()) {
  const dates = [];
  for (let offset = 0; offset <= 3; offset++) {
    const dt = getIstNow(baseDate);
    dt.setDate(dt.getDate() + offset);
    const str = formatIstDate(dt);
    const weekday = dt.toLocaleDateString('en-IN', { weekday: 'short' });
    const sunday = isSundayIst(str);
    if (!sunday) {
      dates.push({ date: str, dayOffset: offset, weekday });
    }
  }
  return dates;
}

export function resolveReattemptDate({ dayOffset, requestedDate, baseDate = new Date() }) {
  const validDates = getValidReattemptDates(baseDate);
  if (requestedDate && /^\d{4}-\d{2}-\d{2}$/.test(requestedDate)) {
    const today = getIstDateString(0, baseDate);
    const maxDate = getIstDateString(3, baseDate);
    if (requestedDate < today || requestedDate > maxDate) {
      return { ok: false, reason: 'out_of_range', validDates };
    }
    if (isSundayIst(requestedDate)) {
      const nextValid = validDates.find((v) => v.date > requestedDate) || validDates[validDates.length - 1];
      return { ok: false, reason: 'sunday', suggested: nextValid?.date, validDates };
    }
    return { ok: true, date: requestedDate, dayOffset: validDates.find((v) => v.date === requestedDate)?.dayOffset ?? 0 };
  }

  const offset = typeof dayOffset === 'number' ? dayOffset : 1;
  if (offset < 0 || offset > 3) {
    return { ok: false, reason: 'out_of_range', validDates };
  }
  const target = getIstDateString(offset, baseDate);
  if (isSundayIst(target)) {
    const next = validDates.find((v) => v.dayOffset > offset) || validDates[validDates.length - 1];
    return {
      ok: true,
      date: next ? next.date : getIstDateString(Math.min(3, offset + 1), baseDate),
      shiftedFromSunday: true,
      requestedDate: target,
      dayOffset: next ? next.dayOffset : offset,
    };
  }
  return { ok: true, date: target, dayOffset: offset };
}

export function formatSlotLabel(slot, lang = 'en') {
  const map = {
    en: { morning: 'Morning (9 AM - 12 PM)', afternoon: 'Afternoon (12 PM - 4 PM)', evening: 'Evening (4 PM - 8 PM)' },
    hinglish: { morning: 'Subah (9 AM - 12 PM)', afternoon: 'Dopahar (12 PM - 4 PM)', evening: 'Shaam (4 PM - 8 PM)' },
    hi: { morning: 'सुबह (9 AM - 12 PM)', afternoon: 'दोपहर (12 PM - 4 PM)', evening: 'शाम (4 PM - 8 PM)' },
    ta: { morning: 'காலை (9 AM - 12 PM)', afternoon: 'மதியம் (12 PM - 4 PM)', evening: 'மாலை (4 PM - 8 PM)' },
  };
  return (map[lang] || map.en)[slot] || slot;
}
