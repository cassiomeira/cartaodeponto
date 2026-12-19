import express from 'express';
import cors from 'cors';
import bcrypt from 'bcryptjs';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import webpush from 'web-push';
import pool from './db.js';
import { generateToken, authMiddleware, adminOnly } from './auth.js';
import { FIXED_LUNCH_TYPES, addToHistory, dayScheduleFor, localDateStr, lunchMinutesFor, parseTime } from './schedule.js';

const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY || 'BENNaKnWIDKiJ4VJzphuY4kAfh71Ps8F-ov4TOHj3GgZ_oDGPHsutqDPS_8uReXLRUhe_oMJNhklJUXrDlToMeQ';
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY || 'pV93gE52O1A1sgHoXZ2hFFGVb9sPT9ouKbk-X5miswM';
webpush.setVapidDetails('mailto:cassiomeiraelis@gmail.com', VAPID_PUBLIC, VAPID_PRIVATE);

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '5mb' }));

// Auto-migrate on startup
async function autoMigrate() {
  try {
    const { rows } = await pool.query(
      "SELECT EXISTS (SELECT FROM information_schema.tables WHERE table_name = 'companies')"
    );
    if (!rows[0].exists) {
      console.log('Running initial migration...');
      const sql = readFileSync(join(__dirname, 'schema.sql'), 'utf-8');
      await pool.query(sql);
      console.log('Migration completed');
    } else {
      console.log('Database already migrated');

      // Migration v2: add missing columns and tables
      const v2 = [];

      // Add columns to users if missing
      const { rows: cols } = await pool.query(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'users'"
      );
      const existing = new Set(cols.map(c => c.column_name));
      if (!existing.has('trusted_device_model')) v2.push("ALTER TABLE users ADD COLUMN trusted_device_model VARCHAR(255)");
      if (!existing.has('current_location')) v2.push("ALTER TABLE users ADD COLUMN current_location JSONB");
      if (!existing.has('allowed_location')) v2.push("ALTER TABLE users ADD COLUMN allowed_location JSONB");
      if (!existing.has('last_seen')) v2.push("ALTER TABLE users ADD COLUMN last_seen TIMESTAMPTZ");

      v2.push("ALTER TABLE users ADD COLUMN IF NOT EXISTS schedule_history JSONB DEFAULT '[]'");
      v2.push('ALTER TABLE punches ADD COLUMN IF NOT EXISTS duration_minutes INTEGER');

      // Create compensations table if missing
      const { rows: compTable } = await pool.query(
        "SELECT EXISTS (SELECT FROM information_schema.tables WHERE table_name = 'compensations')"
      );
      if (!compTable[0].exists) {
        v2.push(`CREATE TABLE compensations (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
          user_email VARCHAR(255) NOT NULL,
          user_name VARCHAR(255) NOT NULL,
          hours_ms BIGINT NOT NULL,
          description TEXT,
          date DATE NOT NULL,
          created_by VARCHAR(255),
          created_at TIMESTAMPTZ DEFAULT NOW()
        )`);
        v2.push("CREATE INDEX idx_compensations_email ON compensations(user_email)");
      }

      // Add cities column to holidays if missing
      const { rows: holCols } = await pool.query(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'holidays'"
      );
      const holExisting = new Set(holCols.map(c => c.column_name));
      if (!holExisting.has('cities')) v2.push("ALTER TABLE holidays ADD COLUMN cities JSONB DEFAULT '[]'");

      // Create daily_observations table if missing
      const { rows: obsTable } = await pool.query(
        "SELECT EXISTS (SELECT FROM information_schema.tables WHERE table_name = 'daily_observations')"
      );
      if (!obsTable[0].exists) {
        v2.push(`CREATE TABLE daily_observations (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
          user_email VARCHAR(255) NOT NULL,
          date DATE NOT NULL,
          observation TEXT NOT NULL DEFAULT '',
          updated_by VARCHAR(255),
          updated_at TIMESTAMPTZ DEFAULT NOW(),
          UNIQUE(company_id, user_email, date)
        )`);
      }

      // Fix punch type CHECK constraint to include all types
      v2.push("ALTER TABLE punches DROP CONSTRAINT IF EXISTS punches_type_check");
      v2.push("ALTER TABLE punches ADD CONSTRAINT punches_type_check CHECK (type IN ('entrada', 'saida', 'saida_almoco', 'volta_almoco', 'ferias', 'falta', 'folga', 'atestado', 'justificativa_hora_extra', 'auto_lunch', 'lunch_offline'))");

      // Create push_subscriptions table if missing
      const { rows: pushTable } = await pool.query(
        "SELECT EXISTS (SELECT FROM information_schema.tables WHERE table_name = 'push_subscriptions')"
      );
      if (!pushTable[0].exists) {
        v2.push(`CREATE TABLE push_subscriptions (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
          user_email VARCHAR(255) NOT NULL,
          endpoint TEXT NOT NULL UNIQUE,
          keys_p256dh TEXT NOT NULL,
          keys_auth TEXT NOT NULL,
          created_at TIMESTAMPTZ DEFAULT NOW()
        )`);
        v2.push("CREATE INDEX idx_push_subs_email ON push_subscriptions(user_email)");
      }

      if (v2.length > 0) {
        console.log(`Running ${v2.length} v2 migrations...`);
        for (const sql of v2) {
          await pool.query(sql).catch(e => console.warn('v2 migration step skipped:', e.message));
        }
        console.log('v2 migrations done');
      }
    }
  } catch (err) {
    console.error('Migration error:', err.message);
  }
}
await autoMigrate();

// Serve frontend estático
app.use(express.static(join(__dirname, '..', 'dist')));

// Health check
app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', db: 'connected', time: new Date().toISOString() });
  } catch {
    res.status(503).json({ status: 'error', db: 'disconnected' });
  }
});

// ============================
// AUTH
// ============================

// Verificar se email existe (busca em todas as empresas)
app.post('/api/auth/check-email', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Email obrigatório' });

  const { rows } = await pool.query(
    `SELECT u.id, u.name, u.email, u.role, u.company_id, c.name as company_name
     FROM users u JOIN companies c ON u.company_id = c.id
     WHERE u.email = $1`,
    [email.toLowerCase().trim()]
  );
  if (rows.length === 1) {
    return res.json({ exists: true, user: { id: rows[0].id, name: rows[0].name, companyName: rows[0].company_name } });
  }
  if (rows.length > 1) {
    return res.json({
      exists: true,
      multiple: true,
      companies: rows.map(r => ({ id: r.company_id, name: r.company_name, userId: r.id, userName: r.name }))
    });
  }
  res.json({ exists: false });
});

// Login (busca em todas as empresas, aceita company_id opcional para desambiguar)
app.post('/api/auth/login', async (req, res) => {
  const { email, password, company_id } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Email e senha obrigatórios' });

  let sql = 'SELECT u.*, c.name as company_name FROM users u JOIN companies c ON u.company_id = c.id WHERE u.email = $1';
  const vals = [email.toLowerCase().trim()];
  if (company_id) { sql += ' AND u.company_id = $2'; vals.push(company_id); }
  sql += ' LIMIT 1';

  const { rows } = await pool.query(sql, vals);
  if (rows.length === 0) return res.status(401).json({ error: 'Usuário não encontrado' });

  const user = rows[0];
  const valid = await bcrypt.compare(password, user.password);
  if (!valid) return res.status(401).json({ error: 'Senha incorreta' });

  const token = generateToken(user);
  res.json({
    token,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      phone: user.phone,
      role: user.role,
      company_id: user.company_id,
      company_name: user.company_name,
      city: user.city,
      work_schedule: user.work_schedule,
      schedule_history: user.schedule_history,
      auto_lunch: user.auto_lunch,
      tracking_enabled: user.tracking_enabled,
      trusted_device_id: user.trusted_device_id,
      face_descriptor: user.face_descriptor,
      last_action: user.last_action,
      last_action_time: user.last_action_time,
      last_location: user.last_location,
    }
  });
});

// Registro de nova empresa (cria company + admin user)
app.post('/api/auth/register-company', async (req, res) => {
  const { company_name, admin_email, admin_name, admin_phone, password } = req.body;
  if (!company_name || !admin_email || !admin_name || !password) {
    return res.status(400).json({ error: 'Campos obrigatórios: company_name, admin_email, admin_name, password' });
  }

  const emailNorm = admin_email.toLowerCase().trim();
  const slug = company_name.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/-+$/, '') + '-' + Date.now().toString(36);

  const { rows: existingUser } = await pool.query('SELECT id FROM users WHERE email = $1', [emailNorm]);
  if (existingUser.length > 0) return res.status(409).json({ error: 'Este e-mail já está cadastrado em outra empresa' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows: compRows } = await client.query(
      'INSERT INTO companies (name, slug, admin_email) VALUES ($1, $2, $3) RETURNING *',
      [company_name.trim(), slug, emailNorm]
    );
    const company = compRows[0];

    const hashed = await bcrypt.hash(password, 10);
    const { rows: userRows } = await client.query(
      `INSERT INTO users (company_id, email, name, phone, password, role)
       VALUES ($1, $2, $3, $4, $5, 'admin') RETURNING *`,
      [company.id, emailNorm, admin_name.trim(), admin_phone?.trim() || '', hashed]
    );

    await client.query(
      `INSERT INTO settings (company_id) VALUES ($1)`,
      [company.id]
    );

    await client.query('COMMIT');

    const user = userRows[0];
    const token = generateToken(user);
    res.status(201).json({
      token,
      user: { id: user.id, email: user.email, name: user.name, role: user.role, company_id: user.company_id, company_name: company.name }
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Register company error:', err);
    res.status(500).json({ error: 'Erro ao criar empresa' });
  } finally {
    client.release();
  }
});

// ============================
// USERS (autenticado)
// ============================

// Listar todos os users da empresa
app.get('/api/users', authMiddleware, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, email, name, phone, role, city, work_schedule, schedule_history, auto_lunch,
            tracking_enabled, trusted_device_id, trusted_device_model,
            face_descriptor, current_location, allowed_location, last_seen,
            last_action, last_action_time, last_location, created_at
     FROM users WHERE company_id = $1 ORDER BY name`,
    [req.user.company_id]
  );
  res.json(rows);
});

// Atualizar user (admin ou proprio)
app.patch('/api/users/:id', authMiddleware, async (req, res) => {
  const { id } = req.params;
  const allowed = [
    'name', 'phone', 'city', 'role', 'work_schedule', 'auto_lunch',
    'tracking_enabled', 'trusted_device_id', 'trusted_device_model',
    'fcm_token', 'face_descriptor',
    'last_action', 'last_action_time', 'last_location',
    'current_location', 'allowed_location', 'last_seen', 'email'
  ];

  // Técnicos só podem atualizar seus próprios campos limitados
  if (req.user.role !== 'admin' && req.user.id !== id) {
    return res.status(403).json({ error: 'Sem permissão' });
  }

  const sets = [];
  const vals = [];
  let idx = 1;

  if (req.body.work_schedule !== undefined) {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Sem permissão' });
    const from = req.body.schedule_from || localDateStr(new Date());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) return res.status(400).json({ error: 'Data de início da escala inválida' });
    const { rows: current } = await pool.query(
      'SELECT work_schedule, schedule_history FROM users WHERE id = $1 AND company_id = $2',
      [id, req.user.company_id]
    );
    if (current.length === 0) return res.status(404).json({ error: 'Usuário não encontrado' });
    sets.push(`schedule_history = $${idx}`);
    vals.push(JSON.stringify(addToHistory(current[0], req.body.work_schedule, from)));
    idx++;
  }

  for (const key of allowed) {
    if (req.body[key] !== undefined) {
      sets.push(`${key} = $${idx}`);
      vals.push(typeof req.body[key] === 'object' ? JSON.stringify(req.body[key]) : req.body[key]);
      idx++;
    }
  }

  if (sets.length === 0) return res.status(400).json({ error: 'Nenhum campo para atualizar' });

  vals.push(id);
  vals.push(req.user.company_id);
  const { rows } = await pool.query(
    `UPDATE users SET ${sets.join(', ')} WHERE id = $${idx} AND company_id = $${idx + 1} RETURNING id`,
    vals
  );
  if (rows.length === 0) return res.status(404).json({ error: 'Usuário não encontrado' });
  res.json({ ok: true });
});

// Alterar senha (admin) — also supports updating email in same call
app.patch('/api/users/:id/password', authMiddleware, adminOnly, async (req, res) => {
  const { password, email } = req.body;
  if (!password && !email) return res.status(400).json({ error: 'Senha ou email obrigatório' });

  const sets = [];
  const vals = [];
  let idx = 1;

  if (password) {
    const hashed = await bcrypt.hash(password, 10);
    sets.push(`password = $${idx}`);
    vals.push(hashed);
    idx++;
  }
  if (email) {
    sets.push(`email = $${idx}`);
    vals.push(email.toLowerCase().trim());
    idx++;
  }

  vals.push(req.params.id, req.user.company_id);
  await pool.query(
    `UPDATE users SET ${sets.join(', ')} WHERE id = $${idx} AND company_id = $${idx + 1}`,
    vals
  );
  res.json({ ok: true });
});

// Criar user (admin)
app.post('/api/users', authMiddleware, adminOnly, async (req, res) => {
  const { email, name, phone, password, role } = req.body;
  if (!email || !name || !password) return res.status(400).json({ error: 'email, name e password obrigatórios' });

  const emailNorm = email.toLowerCase().trim();
  const { rows: existing } = await pool.query(
    'SELECT id FROM users WHERE company_id = $1 AND email = $2',
    [req.user.company_id, emailNorm]
  );
  if (existing.length > 0) return res.status(409).json({ error: 'Email já cadastrado' });

  const hashed = await bcrypt.hash(password, 10);
  const { rows } = await pool.query(
    `INSERT INTO users (company_id, email, name, phone, password, role, tracking_enabled)
     VALUES ($1, $2, $3, $4, $5, $6, true) RETURNING id, email, name, phone, role`,
    [req.user.company_id, emailNorm, name.trim(), phone?.trim() || '', hashed, role || 'tech']
  );
  res.status(201).json(rows[0]);
});

// Deletar user e seus punches (admin)
app.delete('/api/users/:id', authMiddleware, adminOnly, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Get user email for compensations cleanup
    const { rows: uRows } = await client.query('SELECT email FROM users WHERE id = $1 AND company_id = $2', [req.params.id, req.user.company_id]);
    await client.query('DELETE FROM punches WHERE user_id = $1 AND company_id = $2', [req.params.id, req.user.company_id]);
    await client.query('DELETE FROM overtime_logs WHERE user_id = $1 AND company_id = $2', [req.params.id, req.user.company_id]);
    if (uRows.length > 0) {
      await client.query('DELETE FROM compensations WHERE user_email = $1 AND company_id = $2', [uRows[0].email, req.user.company_id]);
    }
    await client.query('DELETE FROM users WHERE id = $1 AND company_id = $2', [req.params.id, req.user.company_id]);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// ============================
// PUNCHES
// ============================

// Listar punches (com filtros)
app.get('/api/punches', authMiddleware, async (req, res) => {
  const { start, end, user_email } = req.query;
  let sql = 'SELECT * FROM punches WHERE company_id = $1';
  const vals = [req.user.company_id];
  let idx = 2;

  if (start) {
    sql += ` AND timestamp >= $${idx}`;
    vals.push(start);
    idx++;
  }
  if (end) {
    sql += ` AND timestamp <= $${idx}`;
    vals.push(end);
    idx++;
  }
  if (user_email) {
    sql += ` AND user_email = $${idx}`;
    vals.push(user_email);
    idx++;
  }

  // Técnicos só veem seus próprios punches
  if (req.user.role !== 'admin') {
    sql += ` AND user_email = $${idx}`;
    vals.push(req.user.email);
  }

  sql += ' ORDER BY timestamp DESC';

  const { rows } = await pool.query(sql, vals);
  res.json(rows);
});

// Registrar ponto
app.post('/api/punches', authMiddleware, async (req, res) => {
  const { type, location, device, justification } = req.body;
  if (!type) return res.status(400).json({ error: 'Tipo obrigatório' });

  // Buscar dados do user
  const { rows: users } = await pool.query('SELECT * FROM users WHERE id = $1', [req.user.id]);
  if (users.length === 0) return res.status(404).json({ error: 'Usuário não encontrado' });
  const user = users[0];

  const { rows } = await pool.query(
    `INSERT INTO punches (company_id, user_id, user_email, user_name, type, timestamp, location, device, justification, duration_minutes)
     VALUES ($1, $2, $3, $4, $5, NOW(), $6, $7, $8, $9) RETURNING *`,
    [user.company_id, user.id, user.email, user.name, type,
     location ? JSON.stringify(location) : null, device || null, justification || null,
     FIXED_LUNCH_TYPES.includes(type) ? lunchMinutesFor(user, new Date()) : null]
  );

  // Atualiza status do user (fire-and-forget)
  pool.query(
    'UPDATE users SET last_action = $1, last_action_time = NOW(), last_location = $2 WHERE id = $3',
    [type, location ? JSON.stringify(location) : null, user.id]
  ).catch(() => {});

  res.status(201).json(rows[0]);
});

// Editar punches de um dia (admin) — batch delete+create
app.put('/api/punches/edit-day', authMiddleware, adminOnly, async (req, res) => {
  const { user_email, user_name, date, punches: newPunches } = req.body;
  if (!user_email || !date) return res.status(400).json({ error: 'user_email e date obrigatórios' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Deletar punches existentes desse user nesse dia
    const { rows: oldPunches } = await client.query(
      `DELETE FROM punches WHERE company_id = $1 AND user_email = $2
       AND timestamp >= $3::date AND timestamp < ($3::date + interval '1 day')
       RETURNING type, duration_minutes`,
      [req.user.company_id, user_email, date]
    );
    const { rows: users } = await client.query(
      'SELECT work_schedule, schedule_history FROM users WHERE company_id = $1 AND email = $2',
      [req.user.company_id, user_email]
    );

    // Inserir novos
    for (const p of (newPunches || [])) {
      const ts = new Date(`${date}T${p.time}:00`);
      let duration = null;
      if (FIXED_LUNCH_TYPES.includes(p.type)) {
        const previous = oldPunches.find(o => o.type === p.type);
        duration = previous ? previous.duration_minutes : lunchMinutesFor(users[0], ts);
      }
      await client.query(
        `INSERT INTO punches (company_id, user_id, user_email, user_name, type, timestamp, duration_minutes, edited_by_admin, edited_at)
         VALUES ($1, (SELECT id FROM users WHERE company_id = $1 AND email = $2 LIMIT 1), $2, $3, $4, $5, $6, true, NOW())`,
        [req.user.company_id, user_email, user_name, p.type, ts, duration]
      );
    }

    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// Registrar férias (admin)
app.post('/api/punches/vacation', authMiddleware, adminOnly, async (req, res) => {
  const { user_email, user_name, start_date, days } = req.body;
  if (!user_email || !start_date || !days) return res.status(400).json({ error: 'Campos obrigatórios' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const startDate = new Date(start_date + 'T00:00:00');
    const endDate = new Date(startDate);
    endDate.setDate(startDate.getDate() + days);

    // Deletar punches existentes no período
    await client.query(
      `DELETE FROM punches WHERE company_id = $1 AND user_email = $2
       AND timestamp >= $3 AND timestamp < $4`,
      [req.user.company_id, user_email, startDate, endDate]
    );

    // Criar punch de férias para cada dia
    for (let i = 0; i < days; i++) {
      const d = new Date(startDate);
      d.setDate(startDate.getDate() + i);
      await client.query(
        `INSERT INTO punches (company_id, user_id, user_email, user_name, type, timestamp, edited_by_admin, edited_at)
         VALUES ($1, (SELECT id FROM users WHERE company_id = $1 AND email = $2 LIMIT 1), $2, $3, 'ferias', $4, true, NOW())`,
        [req.user.company_id, user_email, user_name, d]
      );
    }

    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// ============================
// HOLIDAYS
// ============================

app.get('/api/holidays', authMiddleware, async (req, res) => {
  const { rows } = await pool.query(
    'SELECT * FROM holidays WHERE company_id = $1 ORDER BY date',
    [req.user.company_id]
  );
  res.json(rows);
});

app.post('/api/holidays', authMiddleware, adminOnly, async (req, res) => {
  const { date, name, cities } = req.body;
  if (!date || !name) return res.status(400).json({ error: 'Data e nome obrigatórios' });

  const { rows } = await pool.query(
    'INSERT INTO holidays (company_id, date, name, cities) VALUES ($1, $2, $3, $4) ON CONFLICT (company_id, date) DO UPDATE SET name = $3, cities = $4 RETURNING *',
    [req.user.company_id, date, name, JSON.stringify(cities || [])]
  );
  res.status(201).json(rows[0]);
});

app.post('/api/holidays/bulk', authMiddleware, adminOnly, async (req, res) => {
  const { holidays } = req.body;
  if (!Array.isArray(holidays)) return res.status(400).json({ error: 'holidays deve ser um array' });

  let count = 0;
  for (const h of holidays) {
    const { rowCount } = await pool.query(
      'INSERT INTO holidays (company_id, date, name, cities) VALUES ($1, $2, $3, $4) ON CONFLICT (company_id, date) DO NOTHING',
      [req.user.company_id, h.date, h.name, JSON.stringify(h.cities || [])]
    );
    count += rowCount;
  }
  res.json({ inserted: count });
});

app.delete('/api/holidays/:id', authMiddleware, adminOnly, async (req, res) => {
  await pool.query('DELETE FROM holidays WHERE id = $1 AND company_id = $2', [req.params.id, req.user.company_id]);
  res.json({ ok: true });
});

// ============================
// SETTINGS
// ============================

app.get('/api/settings', authMiddleware, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM settings WHERE company_id = $1', [req.user.company_id]);
  if (rows.length === 0) {
    return res.json({ delay_window: 60, overtime_window: 120, auto_lunch: { enabled: false, limitTime: '15:30', minutes: 60 } });
  }
  res.json(rows[0]);
});

app.put('/api/settings', authMiddleware, adminOnly, async (req, res) => {
  const { delay_window, overtime_window, auto_lunch } = req.body;
  const { rows } = await pool.query(
    `INSERT INTO settings (company_id, delay_window, overtime_window, auto_lunch, updated_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (company_id) DO UPDATE SET
       delay_window = EXCLUDED.delay_window,
       overtime_window = EXCLUDED.overtime_window,
       auto_lunch = EXCLUDED.auto_lunch,
       updated_at = NOW()
     RETURNING *`,
    [req.user.company_id, delay_window || 60, overtime_window || 120, JSON.stringify(auto_lunch || {})]
  );
  res.json(rows[0]);
});

// Admin cria punch para qualquer user (manual close, falta, etc)
app.post('/api/punches/admin', authMiddleware, adminOnly, async (req, res) => {
  const { user_email, user_name, type, timestamp, device, justification } = req.body;
  if (!user_email || !type || !timestamp) return res.status(400).json({ error: 'user_email, type e timestamp obrigatórios' });

  const { rows } = await pool.query(
    `INSERT INTO punches (company_id, user_id, user_email, user_name, type, timestamp, device, justification, edited_by_admin, edited_at)
     VALUES ($1, (SELECT id FROM users WHERE company_id = $1 AND email = $2 LIMIT 1), $2, $3, $4, $5, $6, $7, true, NOW()) RETURNING *`,
    [req.user.company_id, user_email, user_name || '', type, timestamp, device || null, justification || null]
  );
  res.status(201).json(rows[0]);
});

// ============================
// COMPENSATIONS
// ============================

app.get('/api/compensations', authMiddleware, async (req, res) => {
  const { user_email } = req.query;
  let sql = 'SELECT * FROM compensations WHERE company_id = $1';
  const vals = [req.user.company_id];
  let idx = 2;

  if (user_email) {
    sql += ` AND user_email = $${idx}`;
    vals.push(user_email);
    idx++;
  }

  sql += ' ORDER BY date DESC';
  const { rows } = await pool.query(sql, vals);
  res.json(rows);
});

app.post('/api/compensations', authMiddleware, adminOnly, async (req, res) => {
  const { user_email, user_name, hours_ms, description, date } = req.body;
  if (!user_email || !hours_ms || !date) return res.status(400).json({ error: 'user_email, hours_ms e date obrigatórios' });

  const { rows } = await pool.query(
    `INSERT INTO compensations (company_id, user_email, user_name, hours_ms, description, date, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [req.user.company_id, user_email, user_name || '', hours_ms, description || '', date, req.user.email]
  );
  res.status(201).json(rows[0]);
});

app.delete('/api/compensations/:id', authMiddleware, adminOnly, async (req, res) => {
  await pool.query('DELETE FROM compensations WHERE id = $1 AND company_id = $2', [req.params.id, req.user.company_id]);
  res.json({ ok: true });
});

// ============================
// DAILY OBSERVATIONS
// ============================

app.get('/api/observations', authMiddleware, async (req, res) => {
  const { user_email, date } = req.query;
  let sql = 'SELECT * FROM daily_observations WHERE company_id = $1';
  const vals = [req.user.company_id];
  let idx = 2;
  if (user_email) { sql += ` AND user_email = $${idx++}`; vals.push(user_email); }
  if (date) { sql += ` AND date = $${idx++}`; vals.push(date); }
  const { rows } = await pool.query(sql, vals);
  res.json(rows);
});

app.put('/api/observations', authMiddleware, adminOnly, async (req, res) => {
  const { user_email, date, observation } = req.body;
  if (!user_email || !date) return res.status(400).json({ error: 'user_email e date obrigatórios' });

  if (!observation || !observation.trim()) {
    await pool.query(
      'DELETE FROM daily_observations WHERE company_id = $1 AND user_email = $2 AND date = $3',
      [req.user.company_id, user_email, date]
    );
    return res.json({ ok: true, deleted: true });
  }

  const { rows } = await pool.query(
    `INSERT INTO daily_observations (company_id, user_email, date, observation, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, NOW())
     ON CONFLICT (company_id, user_email, date)
     DO UPDATE SET observation = $4, updated_by = $5, updated_at = NOW()
     RETURNING *`,
    [req.user.company_id, user_email, date, observation.trim(), req.user.email]
  );
  res.json(rows[0]);
});

// ============================
// OVERTIME LOGS
// ============================

app.post('/api/overtime-logs', authMiddleware, async (req, res) => {
  const { user_email, user_name, date, type, minutes, description } = req.body;
  const { rows } = await pool.query(
    `INSERT INTO overtime_logs (company_id, user_id, user_email, user_name, date, type, minutes, description)
     VALUES ($1, (SELECT id FROM users WHERE company_id = $1 AND email = $2 LIMIT 1), $2, $3, $4, $5, $6, $7) RETURNING *`,
    [req.user.company_id, user_email, user_name, date, type, minutes, description]
  );
  res.status(201).json(rows[0]);
});

// ============================
// PUSH NOTIFICATIONS
// ============================

app.get('/api/push/vapid-key', (req, res) => {
  res.json({ publicKey: VAPID_PUBLIC });
});

app.post('/api/push/subscribe', authMiddleware, async (req, res) => {
  const { subscription } = req.body;
  if (!subscription?.endpoint || !subscription?.keys) {
    return res.status(400).json({ error: 'Subscription inválida' });
  }
  await pool.query(
    `INSERT INTO push_subscriptions (company_id, user_email, endpoint, keys_p256dh, keys_auth)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (endpoint) DO UPDATE SET
       keys_p256dh = EXCLUDED.keys_p256dh,
       keys_auth = EXCLUDED.keys_auth,
       user_email = EXCLUDED.user_email`,
    [req.user.company_id, req.user.email, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth]
  );
  res.json({ ok: true });
});

app.post('/api/push/unsubscribe', authMiddleware, async (req, res) => {
  const { endpoint } = req.body;
  if (endpoint) {
    await pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
  }
  res.json({ ok: true });
});

async function sendPushToUser(email, payload) {
  const { rows: subs } = await pool.query(
    'SELECT * FROM push_subscriptions WHERE user_email = $1',
    [email]
  );
  for (const sub of subs) {
    const pushSub = {
      endpoint: sub.endpoint,
      keys: { p256dh: sub.keys_p256dh, auth: sub.keys_auth }
    };
    try {
      await webpush.sendNotification(pushSub, JSON.stringify(payload));
    } catch (err) {
      if (err.statusCode === 410 || err.statusCode === 404) {
        await pool.query('DELETE FROM push_subscriptions WHERE id = $1', [sub.id]);
      }
    }
  }
}

async function sendPushToAdmins(companyId, payload) {
  const { rows: admins } = await pool.query(
    "SELECT email FROM users WHERE company_id = $1 AND role = 'admin'",
    [companyId]
  );
  for (const admin of admins) {
    await sendPushToUser(admin.email, payload);
  }
}

// ============================
// SCHEDULE CHECKER (cron every 10 min)
// ============================

async function checkSchedules() {
  try {
    const { rows: companies } = await pool.query('SELECT * FROM companies');
    for (const company of companies) {
      const { rows: settings } = await pool.query('SELECT * FROM settings WHERE company_id = $1', [company.id]);
      const cfg = settings[0] || { delay_window: 60, overtime_window: 120 };
      const delayWindow = cfg.delay_window || 60;
      const overtimeWindow = cfg.overtime_window || 120;

      const { rows: users } = await pool.query(
        "SELECT * FROM users WHERE company_id = $1 AND role = 'tech'",
        [company.id]
      );

      const now = new Date();
      const nowMinutes = now.getHours() * 60 + now.getMinutes();
      const todayStr = localDateStr(now);

      const { rows: holidays } = await pool.query(
        'SELECT * FROM holidays WHERE company_id = $1 AND date = $2',
        [company.id, todayStr]
      );

      for (const user of users) {
        const daySchedule = dayScheduleFor(user, now);
        if (!daySchedule?.active) continue;
        const schedStart = daySchedule.start || daySchedule.entrada;
        const schedEnd = daySchedule.end || daySchedule.saida;
        if (!schedStart) continue;

        const userCity = user.city;
        const isHoliday = holidays.some(h => {
          if (!h.cities || h.cities.length === 0) return true;
          if (!userCity) return false;
          return h.cities.includes(userCity);
        });
        if (isHoliday) continue;

        const entradaMin = parseTime(schedStart);
        const saidaMin = parseTime(schedEnd);
        if (entradaMin === null) continue;

        const { rows: todayPunches } = await pool.query(
          `SELECT * FROM punches WHERE company_id = $1 AND user_email = $2
           AND timestamp >= $3::date AND timestamp < ($3::date + interval '1 day')
           ORDER BY timestamp`,
          [company.id, user.email, todayStr]
        );

        const specialTypes = ['ferias', 'falta', 'folga', 'atestado'];
        if (todayPunches.some(p => specialTypes.includes(p.type))) continue;

        const hasEntrada = todayPunches.some(p => p.type === 'entrada');
        const hasSaida = todayPunches.some(p => p.type === 'saida');

        // Check delay: past scheduled entry + tolerance, no entrada punch
        if (!hasEntrada && entradaMin !== null) {
          const lateBy = nowMinutes - entradaMin;
          if (lateBy >= delayWindow && lateBy < delayWindow + 10) {
            await sendPushToAdmins(company.id, {
              title: 'Atraso detectado',
              body: `${user.name} não registrou entrada (previsto ${schedStart})`,
              tag: `delay-${user.email}-${todayStr}`
            });
            await sendPushToUser(user.email, {
              title: 'Lembrete de ponto',
              body: `Você ainda não registrou entrada hoje (previsto ${schedStart})`,
              tag: `delay-self-${todayStr}`
            });
          }
        }

        // Check overtime: past scheduled exit + tolerance, no saida punch
        if (hasEntrada && !hasSaida && saidaMin !== null) {
          const overBy = nowMinutes - saidaMin;
          if (overBy >= overtimeWindow && overBy < overtimeWindow + 10) {
            await sendPushToAdmins(company.id, {
              title: 'Hora extra detectada',
              body: `${user.name} ainda não registrou saída (previsto ${schedEnd})`,
              tag: `overtime-${user.email}-${todayStr}`
            });
            await sendPushToUser(user.email, {
              title: 'Lembrete de ponto',
              body: `Você ainda não registrou saída (previsto ${schedEnd})`,
              tag: `overtime-self-${todayStr}`
            });
          }
        }
      }
    }
  } catch (err) {
    console.error('Schedule check error:', err.message);
  }
}

async function applyAutoLunch() {
  try {
    const now = new Date();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    const { rows: users } = await pool.query(
      `SELECT u.*, s.auto_lunch AS company_auto_lunch
       FROM users u LEFT JOIN settings s ON s.company_id = u.company_id
       WHERE u.role = 'tech'`
    );

    for (const user of users) {
      const own = user.auto_lunch;
      const cfg = own?.override
        ? { enabled: own.enabled, limitTime: own.limitTime, minutes: own.deductionMinutes }
        : user.company_auto_lunch;
      if (!cfg?.enabled || nowMinutes <= parseTime(cfg.limitTime || '15:30')) continue;

      const { rows: today } = await pool.query(
        "SELECT type FROM punches WHERE user_id = $1 AND timestamp >= $2::date AND timestamp < ($2::date + interval '1 day')",
        [user.id, localDateStr(now)]
      );
      const has = (...types) => today.some(p => types.includes(p.type));
      if (!has('entrada') || has('saida', 'saida_almoco', ...FIXED_LUNCH_TYPES)) continue;

      const minutes = cfg.minutes || 60;
      await pool.query(
        `INSERT INTO punches (company_id, user_id, user_email, user_name, type, timestamp, device, duration_minutes)
         VALUES ($1, $2, $3, $4, 'auto_lunch', NOW(), 'Sistema Automático', $5)`,
        [user.company_id, user.id, user.email, user.name, minutes]
      );
      await sendPushToUser(user.email, {
        title: 'Almoço automático',
        body: `O sistema registrou um intervalo de ${minutes} min porque você passou do horário limite.`,
        tag: `auto-lunch-${localDateStr(now)}`
      });
    }
  } catch (err) {
    console.error('Auto lunch error:', err.message);
  }
}

async function runScheduledChecks() {
  await checkSchedules();
  await applyAutoLunch();
}

setInterval(runScheduledChecks, 10 * 60 * 1000);
setTimeout(runScheduledChecks, 30 * 1000);

// ============================
// ERROR HANDLER
// ============================

app.use((err, req, res, _next) => {
  console.error('API Error:', err);
  res.status(500).json({ error: 'Erro interno do servidor' });
});

// SPA fallback — qualquer rota não-API serve o index.html
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Endpoint não encontrado' });
  }
  res.sendFile(join(__dirname, '..', 'dist', 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Ponto API running on port ${PORT}`);
});
