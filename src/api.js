const API_BASE = import.meta.env.VITE_API_URL || '';

function snakeToCamel(str) {
  return str.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
}

function camelToSnake(str) {
  return str.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`);
}

function transformKeys(obj) {
  if (Array.isArray(obj)) return obj.map(transformKeys);
  if (obj && typeof obj === 'object' && !(obj instanceof Date)) {
    return Object.fromEntries(
      Object.entries(obj).map(([k, v]) => [snakeToCamel(k), transformKeys(v)])
    );
  }
  return obj;
}

function toSnakeKeys(obj) {
  if (Array.isArray(obj)) return obj.map(toSnakeKeys);
  if (obj && typeof obj === 'object' && !(obj instanceof Date)) {
    return Object.fromEntries(
      Object.entries(obj).map(([k, v]) => [camelToSnake(k), v])
    );
  }
  return obj;
}

let _token = localStorage.getItem('ponto_token');

function setToken(token) {
  _token = token;
  if (token) localStorage.setItem('ponto_token', token);
  else localStorage.removeItem('ponto_token');
}

function getToken() {
  return _token;
}

async function request(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...opts.headers };
  if (_token) headers['Authorization'] = `Bearer ${_token}`;
  const res = await fetch(`${API_BASE}${path}`, { ...opts, headers });
  if (!res.ok) {
    let errMsg;
    try {
      const errData = await res.json();
      errMsg = errData.error || `Erro ${res.status}`;
    } catch {
      errMsg = `Erro ${res.status}`;
    }
    if (res.status === 401 && !path.startsWith('/api/auth/')) {
      setToken(null);
      localStorage.removeItem('ponto_user');
      window.location.reload();
    }
    throw new Error(errMsg);
  }
  const data = await res.json();
  return data;
}

// Auth
export async function checkEmail(email) {
  return request('/api/auth/check-email', { method: 'POST', body: JSON.stringify({ email }) });
}

export async function login(email, password, companyId) {
  const body = { email, password };
  if (companyId) body.company_id = companyId;
  const data = await request('/api/auth/login', { method: 'POST', body: JSON.stringify(body) });
  setToken(data.token);
  return transformKeys(data.user);
}

export async function register({ email, name, phone, password }) {
  const data = await request('/api/auth/register', { method: 'POST', body: JSON.stringify({ email, name, phone, password }) });
  setToken(data.token);
  return transformKeys(data.user);
}

export async function registerCompany({ company_name, admin_email, admin_name, admin_phone, password }) {
  const data = await request('/api/auth/register-company', {
    method: 'POST',
    body: JSON.stringify({ company_name, admin_email, admin_name, admin_phone, password })
  });
  setToken(data.token);
  return transformKeys(data.user);
}

export function logout() {
  setToken(null);
  localStorage.removeItem('ponto_user');
}

export function getSavedToken() {
  return _token;
}

// Users
export async function fetchUsers() {
  const data = await request('/api/users');
  return transformKeys(data);
}

export async function addUser({ email, name, phone, password, role }) {
  return request('/api/users', { method: 'POST', body: JSON.stringify({ email, name, phone, password, role }) });
}

export async function updateUser(id, data) {
  return request(`/api/users/${id}`, { method: 'PATCH', body: JSON.stringify(toSnakeKeys(data)) });
}

export async function updateUserCredentials(id, { password, email }) {
  return request(`/api/users/${id}/password`, { method: 'PATCH', body: JSON.stringify({ password, email }) });
}

export async function deleteUser(id) {
  return request(`/api/users/${id}`, { method: 'DELETE' });
}

// Punches
export async function fetchPunches({ start, end, user_email } = {}) {
  const params = new URLSearchParams();
  if (start) params.set('start', start);
  if (end) params.set('end', end);
  if (user_email) params.set('user_email', user_email);
  const data = await request(`/api/punches?${params}`);
  return transformKeys(data);
}

export async function createPunch({ type, location, device, justification }) {
  return request('/api/punches', { method: 'POST', body: JSON.stringify({ type, location, device, justification }) });
}

export async function editDayPunches({ user_email, user_name, date, punches }) {
  return request('/api/punches/edit-day', { method: 'PUT', body: JSON.stringify({ user_email, user_name, date, punches }) });
}

export async function registerVacation({ user_email, user_name, start_date, days }) {
  return request('/api/punches/vacation', { method: 'POST', body: JSON.stringify({ user_email, user_name, start_date, days }) });
}

// Holidays
export async function fetchHolidays() {
  const data = await request('/api/holidays');
  return transformKeys(data).map(h => ({
    ...h,
    date: h.date ? h.date.substring(0, 10) : h.date
  }));
}

export async function addHoliday(date, name, cities) {
  return request('/api/holidays', { method: 'POST', body: JSON.stringify({ date, name, cities: cities || [] }) });
}

export async function importHolidaysBulk(holidays) {
  return request('/api/holidays/bulk', { method: 'POST', body: JSON.stringify({ holidays }) });
}

export async function deleteHoliday(id) {
  return request(`/api/holidays/${id}`, { method: 'DELETE' });
}

// Settings
export async function fetchSettings() {
  const data = await request('/api/settings');
  return transformKeys(data);
}

export async function saveSettings(data) {
  return request('/api/settings', { method: 'PUT', body: JSON.stringify(data) });
}

// Admin punch (create punch for any user)
export async function createPunchAdmin({ user_email, user_name, type, timestamp, device, justification }) {
  return request('/api/punches/admin', { method: 'POST', body: JSON.stringify({ user_email, user_name, type, timestamp, device, justification }) });
}

// Compensations
export async function fetchCompensations(user_email) {
  const params = new URLSearchParams();
  if (user_email) params.set('user_email', user_email);
  const data = await request(`/api/compensations?${params}`);
  return transformKeys(data).map(c => ({
    ...c,
    hoursMs: Number(c.hoursMs),
    date: c.date ? c.date.substring(0, 10) : c.date
  }));
}

export async function addCompensation({ user_email, user_name, hours_ms, description, date }) {
  return request('/api/compensations', { method: 'POST', body: JSON.stringify({ user_email, user_name, hours_ms, description, date }) });
}

export async function deleteCompensation(id) {
  return request(`/api/compensations/${id}`, { method: 'DELETE' });
}

// Daily observations
export async function fetchObservations({ user_email, date } = {}) {
  const params = new URLSearchParams();
  if (user_email) params.set('user_email', user_email);
  if (date) params.set('date', date);
  const data = await request(`/api/observations?${params}`);
  return transformKeys(data).map(o => ({
    ...o,
    date: o.date ? o.date.substring(0, 10) : o.date
  }));
}

export async function saveObservation({ user_email, date, observation }) {
  return request('/api/observations', { method: 'PUT', body: JSON.stringify({ user_email, date, observation }) });
}

// Overtime logs
export async function createOvertimeLog(data) {
  return request('/api/overtime-logs', { method: 'POST', body: JSON.stringify(data) });
}

// Push notifications
export async function getVapidKey() {
  const data = await request('/api/push/vapid-key');
  return data.publicKey;
}

export async function subscribePush(subscription) {
  return request('/api/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription }) });
}

export async function unsubscribePush(endpoint) {
  return request('/api/push/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint }) });
}

export async function registerServiceWorkerAndSubscribe() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return null;
  try {
    const reg = await navigator.serviceWorker.register('/sw.js');
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') return null;

    const vapidKey = await getVapidKey();
    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidKey)
    });
    await subscribePush(sub.toJSON());
    return sub;
  } catch (err) {
    console.warn('Push registration failed:', err);
    return null;
  }
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const arr = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
  return arr;
}
