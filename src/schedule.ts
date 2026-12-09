import prisma from './prisma';

export const DAY_NUMBERS: Record<string, number> = {
  Sunday: 0, Monday: 1, Tuesday: 2, Wednesday: 3,
  Thursday: 4, Friday: 5, Saturday: 6,
};

export const localIsoDate = (date: Date) => {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
};

export const parseIsoDate = (value: string) => {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12);
  return Number.isNaN(date.getTime()) || localIsoDate(date) !== value ? null : date;
};

export const getMondayOfDate = (date: Date) => {
  const monday = new Date(date);
  const day = monday.getDay();
  monday.setDate(monday.getDate() - day + (day === 0 ? -6 : 1));
  monday.setHours(0, 0, 0, 0);
  return monday;
};

type Season = {
  startDate: string;
  endDate: string;
  bakingDays?: string[];
  bakeTime?: string;
  cutoffHours?: number | string;
};

export type BakingAvailability = {
  date: string;
  bakeTime: string;
  source: 'OPEN_SLOT' | 'NEXT_BAKING';
};

export const getSchedulingSettings = async () => {
  const rows = await prisma.setting.findMany({
    where: { key: { in: ['bakingDays', 'bakingSeasons', 'scheduleMode', 'leadTimeHours', 'bakeTimeOfDay'] } },
  });
  const values = Object.fromEntries(rows.map(row => [row.key, row.value]));
  const safeJson = <T>(value: string | undefined, fallback: T): T => {
    try { return value ? JSON.parse(value) as T : fallback; } catch { return fallback; }
  };
  return {
    bakingDays: safeJson<string[]>(values.bakingDays, ['Tuesday', 'Saturday']),
    bakingSeasons: values.scheduleMode === 'easy' ? [] : safeJson<Season[]>(values.bakingSeasons, []),
    leadTimeHours: Number.isFinite(Number(values.leadTimeHours)) ? Number(values.leadTimeHours) : 72,
    bakeTimeOfDay: values.bakeTimeOfDay || '06:00',
  };
};

export const getScheduleForDate = (
  date: Date,
  settings: Awaited<ReturnType<typeof getSchedulingSettings>>,
) => {
  const dateIso = localIsoDate(date);
  const season = settings.bakingSeasons.find(item => item.startDate <= dateIso && dateIso <= item.endDate);
  return {
    bakingDays: season?.bakingDays ?? settings.bakingDays,
    bakeTime: season?.bakeTime || settings.bakeTimeOfDay,
    cutoffHours: season?.cutoffHours !== undefined && season?.cutoffHours !== ''
      ? Number(season.cutoffHours)
      : settings.leadTimeHours,
  };
};

export const isBeforeBakeCutoff = (date: Date, now: Date, bakeTime: string, cutoffHours: number) => {
  const [hours, minutes] = bakeTime.split(':').map(Number);
  const bakeStart = new Date(date.getFullYear(), date.getMonth(), date.getDate(), hours || 0, minutes || 0);
  return now.getTime() < bakeStart.getTime() - Math.max(0, cutoffHours) * 60 * 60 * 1000;
};

export const getNextBakes = async (count = 1, now = new Date()) : Promise<BakingAvailability[]> => {
  const settings = await getSchedulingSettings();
  const blocked = await prisma.batch.findMany({
    where: {
      OR: [
        { ordersClosed: true },
        { status: { in: ['LOCKED', 'IN_PRODUCTION', 'BAKED', 'COMPLETED'] } },
      ],
    },
    select: { date: true },
  });
  const blockedDates = new Set(blocked.map(batch => localIsoDate(batch.date)));
  const result: BakingAvailability[] = [];
  const cursor = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
  for (let i = 0; i < 42 && result.length < count; i += 1) {
    const date = new Date(cursor);
    date.setDate(cursor.getDate() + i);
    const schedule = getScheduleForDate(date, settings);
    const dayNames = schedule.bakingDays || [];
    const isBakingDay = dayNames.some(day => DAY_NUMBERS[day] === date.getDay());
    if (isBakingDay && !blockedDates.has(localIsoDate(date))
        && isBeforeBakeCutoff(date, now, schedule.bakeTime, schedule.cutoffHours)) {
      result.push({ date: localIsoDate(date), bakeTime: schedule.bakeTime, source: 'NEXT_BAKING' });
    }
  }
  return result;
};

export const getCustomerAvailability = async (now = new Date()) => {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const openBatches = await prisma.batch.findMany({
    where: {
      date: { gte: start },
      ordersClosed: false,
      status: 'DRAFT',
    },
    orderBy: { date: 'asc' },
  });
  const validOpen = [];
  for (const batch of openBatches) {
    const date = new Date(batch.date);
    const schedule = getScheduleForDate(date, await getSchedulingSettings());
    if (schedule.bakingDays.some(day => DAY_NUMBERS[day] === date.getDay())
        && isBeforeBakeCutoff(date, now, schedule.bakeTime, schedule.cutoffHours)) {
      validOpen.push({ date: localIsoDate(date), bakeTime: schedule.bakeTime, source: 'OPEN_SLOT' as const });
    }
  }
  return {
    slots: validOpen.length > 0 ? validOpen : await getNextBakes(1, now),
    mode: validOpen.length > 0 ? 'OPEN_SLOTS' : 'NEXT_BAKING',
  };
};

export const dateForPickupSlot = async (pickupSlot: string, after = new Date()) => {
  const iso = parseIsoDate(pickupSlot);
  if (iso) return iso;
  const dayName = pickupSlot.trim().split(/\s+/)[0];
  const targetDay = DAY_NUMBERS[dayName];
  if (targetDay === undefined) return null;
  const settings = await getSchedulingSettings();
  const cursor = new Date(after.getFullYear(), after.getMonth(), after.getDate(), 12);
  for (let i = 0; i < 42; i += 1) {
    const date = new Date(cursor);
    date.setDate(cursor.getDate() + i);
    const schedule = getScheduleForDate(date, settings);
    if (date.getDay() === targetDay && schedule.bakingDays.some(day => DAY_NUMBERS[day] === targetDay)
        && isBeforeBakeCutoff(date, after, schedule.bakeTime, schedule.cutoffHours)) {
      return date;
    }
  }
  return null;
};

export const dateForSubscriptionSlot = async (pickupSlot: string, after = new Date()) => {
  const iso = parseIsoDate(pickupSlot);
  if (!iso) return dateForPickupSlot(pickupSlot, after);
  // Legacy checkouts stored a concrete date in StandingOrder. Treat its weekday
  // as the recurring schedule so those subscriptions remain weekly.
  const weekday = Object.keys(DAY_NUMBERS).find(day => DAY_NUMBERS[day] === iso.getDay())!;
  return dateForPickupSlot(weekday, after);
};
