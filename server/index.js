import express from 'express';
import cors from 'cors';
import bcrypt from 'bcryptjs';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import pool from './db.js';
import { generateToken, authMiddleware, adminOnly } from './auth.js';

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

// Verificar se email existe
app.post('/api/auth/check-email', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Email obrigatório' });

  const { rows } = await pool.query(
    'SELECT id, name, email, role, company_id FROM users WHERE email = $1',
    [email.toLowerCase().trim()]
  );
  if (rows.length > 0) {
    return res.json({ exists: true, user: { id: rows[0].id, name: rows[0].name } });
  }
  res.json({ exists: false });
});

// Login
app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Email e senha obrigatórios' });

  const { rows } = await pool.query('SELECT * FROM users WHERE email = $1', [email.toLowerCase().trim()]);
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
      city: user.city,
      work_schedule: user.work_schedule,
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

// Registro
app.post('/api/auth/register', async (req, res) => {
  const { email, name, phone, password, company_slug } = req.body;
  if (!email || !name || !password) return res.status(400).json({ error: 'Campos obrigatórios: email, name, password' });

  const slug = company_slug || 'netcar';
  const { rows: companies } = await pool.query('SELECT id, admin_email FROM companies WHERE slug = $1', [slug]);
  if (companies.length === 0) return res.status(400).json({ error: 'Empresa não encontrada' });

  const company = companies[0];
  const emailNorm = email.toLowerCase().trim();
  const role = emailNorm === company.admin_email ? 'admin' : 'tech';

  const { rows: existing } = await pool.query(
    'SELECT id FROM users WHERE company_id = $1 AND email = $2',
    [company.id, emailNorm]
  );
  if (existing.length > 0) return res.status(409).json({ error: 'Email já cadastrado' });

  const hashed = await bcrypt.hash(password, 10);
  const { rows } = await pool.query(
    `INSERT INTO users (company_id, email, name, phone, password, role)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [company.id, emailNorm, name.trim(), phone?.trim() || '', hashed, role]
  );

  const user = rows[0];
  const token = generateToken(user);
  res.status(201).json({
    token,
    user: { id: user.id, email: user.email, name: user.name, role: user.role, company_id: user.company_id }
  });
});

// ============================
// USERS (autenticado)
// ============================

// Listar todos os users da empresa
app.get('/api/users', authMiddleware, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, email, name, phone, role, city, work_schedule, auto_lunch,
            tracking_enabled, trusted_device_id, face_descriptor,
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
    'tracking_enabled', 'trusted_device_id', 'fcm_token', 'face_descriptor',
    'last_action', 'last_action_time', 'last_location'
  ];

  // Técnicos só podem atualizar seus próprios campos limitados
  if (req.user.role !== 'admin' && req.user.id !== id) {
    return res.status(403).json({ error: 'Sem permissão' });
  }

  const sets = [];
  const vals = [];
  let idx = 1;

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

// Alterar senha (admin)
app.patch('/api/users/:id/password', authMiddleware, adminOnly, async (req, res) => {
  const { password } = req.body;
  if (!password) return res.status(400).json({ error: 'Senha obrigatória' });

  const hashed = await bcrypt.hash(password, 10);
  await pool.query(
    'UPDATE users SET password = $1 WHERE id = $2 AND company_id = $3',
    [hashed, req.params.id, req.user.company_id]
  );
  res.json({ ok: true });
});

// Deletar user e seus punches (admin)
app.delete('/api/users/:id', authMiddleware, adminOnly, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM punches WHERE user_id = $1 AND company_id = $2', [req.params.id, req.user.company_id]);
    await client.query('DELETE FROM overtime_logs WHERE user_id = $1 AND company_id = $2', [req.params.id, req.user.company_id]);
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
    `INSERT INTO punches (company_id, user_id, user_email, user_name, type, timestamp, location, device, justification)
     VALUES ($1, $2, $3, $4, $5, NOW(), $6, $7, $8) RETURNING *`,
    [user.company_id, user.id, user.email, user.name, type,
     location ? JSON.stringify(location) : null, device || null, justification || null]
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
    await client.query(
      `DELETE FROM punches WHERE company_id = $1 AND user_email = $2
       AND timestamp >= $3::date AND timestamp < ($3::date + interval '1 day')`,
      [req.user.company_id, user_email, date]
    );

    // Inserir novos
    for (const p of (newPunches || [])) {
      const ts = new Date(`${date}T${p.time}:00`);
      await client.query(
        `INSERT INTO punches (company_id, user_id, user_email, user_name, type, timestamp, edited_by_admin, edited_at)
         VALUES ($1, (SELECT id FROM users WHERE company_id = $1 AND email = $2 LIMIT 1), $2, $3, $4, $5, true, NOW())`,
        [req.user.company_id, user_email, user_name, p.type, ts]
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
  const { date, name } = req.body;
  if (!date || !name) return res.status(400).json({ error: 'Data e nome obrigatórios' });

  const { rows } = await pool.query(
    'INSERT INTO holidays (company_id, date, name) VALUES ($1, $2, $3) ON CONFLICT (company_id, date) DO NOTHING RETURNING *',
    [req.user.company_id, date, name]
  );
  res.status(201).json(rows[0] || { exists: true });
});

app.post('/api/holidays/bulk', authMiddleware, adminOnly, async (req, res) => {
  const { holidays } = req.body;
  if (!Array.isArray(holidays)) return res.status(400).json({ error: 'holidays deve ser um array' });

  let count = 0;
  for (const h of holidays) {
    const { rowCount } = await pool.query(
      'INSERT INTO holidays (company_id, date, name) VALUES ($1, $2, $3) ON CONFLICT (company_id, date) DO NOTHING',
      [req.user.company_id, h.date, h.name]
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
