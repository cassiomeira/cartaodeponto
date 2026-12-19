CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- Empresas (multi-tenant)
CREATE TABLE companies (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  name VARCHAR(255) NOT NULL,
  slug VARCHAR(100) UNIQUE NOT NULL,
  admin_email VARCHAR(255) NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Usuarios (tecnicos e admins)
CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  email VARCHAR(255) NOT NULL,
  name VARCHAR(255) NOT NULL,
  phone VARCHAR(50),
  password VARCHAR(255) NOT NULL,
  role VARCHAR(20) NOT NULL DEFAULT 'tech' CHECK (role IN ('admin', 'tech')),
  city VARCHAR(255),
  work_schedule JSONB DEFAULT '{}',
  schedule_history JSONB DEFAULT '[]',
  auto_lunch JSONB DEFAULT '{"override": false, "enabled": false, "limitTime": "15:30", "deductionMinutes": 60}',
  tracking_enabled BOOLEAN DEFAULT TRUE,
  trusted_device_id VARCHAR(255),
  trusted_device_model VARCHAR(255),
  current_location JSONB,
  allowed_location JSONB,
  last_seen TIMESTAMPTZ,
  fcm_token VARCHAR(500),
  face_descriptor JSONB,
  last_action VARCHAR(50),
  last_action_time TIMESTAMPTZ,
  last_location JSONB,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(company_id, email)
);

-- Registros de ponto
CREATE TABLE punches (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_email VARCHAR(255) NOT NULL,
  user_name VARCHAR(255) NOT NULL,
  type VARCHAR(50) NOT NULL CHECK (type IN ('entrada', 'saida', 'saida_almoco', 'volta_almoco', 'ferias', 'falta', 'folga', 'atestado', 'justificativa_hora_extra', 'auto_lunch', 'lunch_offline')),
  timestamp TIMESTAMPTZ NOT NULL,
  location JSONB,
  device VARCHAR(50),
  justification TEXT,
  duration_minutes INTEGER,
  edited_by_admin BOOLEAN DEFAULT FALSE,
  edited_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_punches_company ON punches(company_id);
CREATE INDEX idx_punches_user ON punches(user_id);
CREATE INDEX idx_punches_email_ts ON punches(user_email, timestamp);
CREATE INDEX idx_punches_ts ON punches(timestamp);

-- Feriados
CREATE TABLE holidays (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  date DATE NOT NULL,
  name VARCHAR(255) NOT NULL,
  cities JSONB DEFAULT '[]',
  UNIQUE(company_id, date)
);

-- Observacoes diarias por tecnico
CREATE TABLE daily_observations (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_email VARCHAR(255) NOT NULL,
  date DATE NOT NULL,
  observation TEXT NOT NULL DEFAULT '',
  updated_by VARCHAR(255),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(company_id, user_email, date)
);

-- Configuracoes (notificacoes, etc)
CREATE TABLE settings (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  company_id UUID UNIQUE NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  delay_window INTEGER DEFAULT 60,
  overtime_window INTEGER DEFAULT 120,
  auto_lunch JSONB DEFAULT '{"enabled": false, "limitTime": "15:30", "minutes": 60}',
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Logs de hora extra
CREATE TABLE overtime_logs (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  user_email VARCHAR(255) NOT NULL,
  user_name VARCHAR(255) NOT NULL,
  date DATE NOT NULL,
  type VARCHAR(50) NOT NULL,
  minutes INTEGER NOT NULL,
  description TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Compensacoes (abatimento de horas)
CREATE TABLE compensations (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_email VARCHAR(255) NOT NULL,
  user_name VARCHAR(255) NOT NULL,
  hours_ms BIGINT NOT NULL,
  description TEXT,
  date DATE NOT NULL,
  created_by VARCHAR(255),
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_compensations_email ON compensations(user_email);

-- Push subscriptions (Web Push)
CREATE TABLE push_subscriptions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_email VARCHAR(255) NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  keys_p256dh TEXT NOT NULL,
  keys_auth TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_push_subs_email ON push_subscriptions(user_email);

-- Empresa padrao Netcar
INSERT INTO companies (name, slug, admin_email) VALUES ('Netcar Telecom', 'netcar', 'cassiomeiraelis@gmail.com');
