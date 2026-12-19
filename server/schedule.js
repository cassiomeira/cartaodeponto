// Compartilhado entre o servidor e o frontend (src/App.jsx importa daqui).

export const DAY_KEYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
export const FIXED_LUNCH_TYPES = ['lunch_offline', 'auto_lunch'];

const DEFAULT_LUNCH_MINUTES = 60;
const MAX_DAILY_MINUTES = 8 * 60;

export function localDateStr(date) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

export function parseTime(str) {
  if (!str) return null;
  const [h, m] = str.split(':').map(Number);
  return h * 60 + m;
}

export function scheduleFor(user, date) {
  const history = user?.scheduleHistory || user?.schedule_history || [];
  const current = user?.workSchedule || user?.work_schedule || user?.schedule || {};
  const dateStr = localDateStr(date);
  return history.findLast(h => h.from <= dateStr)?.schedule || current;
}

export function dayScheduleFor(user, date) {
  return scheduleFor(user, date)[DAY_KEYS[date.getDay()]];
}

export function lunchMinutesFor(user, date) {
  const day = dayScheduleFor(user, date);
  return day?.active && day.lunchMinutes > 0 ? day.lunchMinutes : DEFAULT_LUNCH_MINUTES;
}

// Sem histórico, a escala atual é gravada como válida desde sempre para preservar os saldos antigos.
export function addToHistory(user, schedule, from) {
  const history = user.schedule_history?.length
    ? user.schedule_history
    : [{ from: '0001-01-01', schedule: user.work_schedule || {} }];
  return [...history.filter(h => h.from < from), { from, schedule }];
}

export function dayMinutes(day) {
  if (!day?.active) return 0;
  return parseTime(day.end || '18:00') - parseTime(day.start || '08:00') - (day.lunchMinutes || 0);
}

export function weeklyMinutes(schedule) {
  return DAY_KEYS.reduce((total, key) => total + dayMinutes(schedule[key]), 0);
}

// EC 141/2026: 42h a partir de 16/12/2026 e 40h a partir de 16/12/2027.
export function weeklyLimitHours(dateStr) {
  if (dateStr >= '2027-12-16') return 40;
  if (dateStr >= '2026-12-16') return 42;
  return 44;
}

export function scheduleIssues(schedule, dateStr) {
  const issues = [];
  const limit = weeklyLimitHours(dateStr);
  if (weeklyMinutes(schedule) > limit * 60) issues.push(`Passa do limite de ${limit}h semanais.`);
  const daysOff = DAY_KEYS.filter(key => !schedule[key]?.active).length;
  if (dateStr >= '2026-12-16' && daysOff < 2) issues.push('Tem menos de 2 folgas na semana.');
  if (DAY_KEYS.some(key => dayMinutes(schedule[key]) > MAX_DAILY_MINUTES)) issues.push('Tem dia com mais de 8h de trabalho.');
  if (DAY_KEYS.some(key => schedule[key]?.active && dayMinutes(schedule[key]) <= 0)) issues.push('Tem dia com horário inválido.');
  return issues;
}
