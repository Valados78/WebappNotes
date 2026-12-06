CREATE TABLE IF NOT EXISTS departments (
 id SERIAL PRIMARY KEY, name VARCHAR(100) NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS users (
 id SERIAL PRIMARY KEY, name VARCHAR(100) NOT NULL, email VARCHAR(200) NOT NULL UNIQUE,
 password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','employee','viewer')),
 department_id INTEGER REFERENCES departments(id) ON DELETE SET NULL,
 active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sessions (
 token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
CREATE TABLE IF NOT EXISTS tasks (
 id SERIAL PRIMARY KEY, title VARCHAR(200) NOT NULL, description TEXT NOT NULL DEFAULT '',
 status TEXT NOT NULL DEFAULT 'planned' CHECK(status IN ('planned','in_progress','completed')),
 priority TEXT NOT NULL DEFAULT 'medium' CHECK(priority IN ('low','medium','high')),
 deadline DATE, department_id INTEGER REFERENCES departments(id) ON DELETE SET NULL,
 assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
 created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS comments (
 id SERIAL PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 author_id INTEGER REFERENCES users(id) ON DELETE SET NULL, body TEXT NOT NULL,
 deadline DATE, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS comments_task ON comments(task_id, created_at);
CREATE TABLE IF NOT EXISTS notes (
 id SERIAL PRIMARY KEY, title VARCHAR(200) NOT NULL, body TEXT NOT NULL DEFAULT '',
 author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
 department_id INTEGER REFERENCES departments(id) ON DELETE SET NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Совместимость с напоминаниями первого этапа.
ALTER TABLE notes ADD COLUMN IF NOT EXISTS reminder_date DATE;
ALTER TABLE notes ADD COLUMN IF NOT EXISTS reminder_time TIME;
ALTER TABLE notes ADD COLUMN IF NOT EXISTS email_reminder BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE notes ADD COLUMN IF NOT EXISTS reminder_email VARCHAR(200);
ALTER TABLE notes ADD COLUMN IF NOT EXISTS legacy_status TEXT NOT NULL DEFAULT 'active' CHECK(legacy_status IN ('active','completed'));
CREATE TABLE IF NOT EXISTS note_notifications (
 id SERIAL PRIMARY KEY, note_id INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
 email VARCHAR(200) NOT NULL, title TEXT NOT NULL, message TEXT NOT NULL,
 reminder_date DATE NOT NULL, reminder_time TIME NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(), sent BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX IF NOT EXISTS note_notifications_note ON note_notifications(note_id);
CREATE TABLE IF NOT EXISTS app_migrations (
 name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
