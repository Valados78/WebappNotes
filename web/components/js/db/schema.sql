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
ALTER TABLE users ADD COLUMN IF NOT EXISTS job_title VARCHAR(150);
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'task' CHECK (kind IN ('task','project'));
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS project_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL CHECK (project_id <> id);
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS tasks_project ON tasks(project_id);
CREATE TABLE IF NOT EXISTS task_members (
 task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 PRIMARY KEY(task_id,user_id)
);
CREATE OR REPLACE FUNCTION track_task_dates() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' THEN
   IF NEW.status='in_progress' THEN NEW.started_at=now(); END IF;
   IF NEW.status='completed' THEN NEW.completed_at=now(); END IF;
 ELSE
   IF NEW.status='in_progress' AND OLD.status IS DISTINCT FROM NEW.status THEN NEW.started_at=COALESCE(OLD.started_at,now()); END IF;
   IF NEW.status='completed' AND OLD.status IS DISTINCT FROM NEW.status THEN NEW.completed_at=now(); END IF;
   IF NEW.status<>'completed' THEN NEW.completed_at=NULL; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER task_dates BEFORE INSERT OR UPDATE OF status ON tasks FOR EACH ROW EXECUTE FUNCTION track_task_dates();
CREATE TABLE IF NOT EXISTS note_groups (
 id SERIAL PRIMARY KEY,
 name VARCHAR(100) NOT NULL CHECK(length(btrim(name))>0),
 color TEXT NOT NULL CHECK(color IN ('red','green','blue')),
 created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE notes ADD COLUMN IF NOT EXISTS group_id INTEGER REFERENCES note_groups(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS notes_group ON notes(group_id);
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK(role IN ('sysadmin','admin','employee','viewer'));
ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS temporary_password_expires_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_data BYTEA;
ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_updated_at TIMESTAMPTZ;
ALTER TABLE note_groups ADD COLUMN IF NOT EXISTS owner_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
UPDATE note_groups SET owner_id=created_by WHERE owner_id IS NULL AND created_by IS NOT NULL;
DROP INDEX IF EXISTS note_groups_name_unique;
CREATE UNIQUE INDEX IF NOT EXISTS note_groups_owner_name_unique ON note_groups(owner_id,lower(name));
INSERT INTO note_groups(name,color,created_by,owner_id)
 SELECT DISTINCT g.name,g.color,n.author_id,n.author_id FROM notes n JOIN note_groups g ON g.id=n.group_id
 WHERE n.author_id IS NOT NULL AND g.owner_id IS DISTINCT FROM n.author_id
 ON CONFLICT (owner_id,(lower(name))) DO NOTHING;
UPDATE notes n SET group_id=personal.id FROM note_groups original,note_groups personal
 WHERE n.group_id=original.id AND n.author_id IS NOT NULL AND personal.owner_id=n.author_id
 AND lower(personal.name)=lower(original.name) AND original.owner_id IS DISTINCT FROM n.author_id;

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS is_private BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS comments_task_id ON comments(task_id,id);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS sessions_last_seen ON sessions(last_seen_at);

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

CREATE TABLE IF NOT EXISTS task_plugins (
 task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 plugin_id TEXT NOT NULL,
 enabled BOOLEAN NOT NULL,
 installed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
 updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY(task_id,plugin_id)
);

CREATE TABLE IF NOT EXISTS task_attachments (
 id SERIAL PRIMARY KEY,
 task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
 section TEXT NOT NULL CHECK(section IN ('official','results')),
 filename VARCHAR(200) NOT NULL,
 content_type TEXT NOT NULL,
 description VARCHAR(300) NOT NULL DEFAULT '',
 size INTEGER NOT NULL CHECK(size>0 AND size<=10485760),
 content BYTEA NOT NULL CHECK(octet_length(content)>0 AND octet_length(content)<=10485760),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 CHECK(size=octet_length(content))
);

CREATE TABLE IF NOT EXISTS chat_attachments (
 id SERIAL PRIMARY KEY,
 message_id INTEGER NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
 filename VARCHAR(200) NOT NULL,
 content_type TEXT NOT NULL CHECK(content_type IN ('image/jpeg','text/plain; charset=utf-8','application/vnd.openxmlformats-officedocument.wordprocessingml.document')),
 size INTEGER NOT NULL CHECK(size>0 AND size<=10485760),
 content BYTEA NOT NULL CHECK(octet_length(content)=size),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS attachments_task ON task_attachments(task_id,section,created_at);
CREATE INDEX IF NOT EXISTS chat_attachments_message ON chat_attachments(message_id);

CREATE TABLE IF NOT EXISTS login_failures (
 email_hash CHAR(64) PRIMARY KEY,
 attempts INTEGER NOT NULL CHECK(attempts BETWEEN 1 AND 20),
 window_start TIMESTAMPTZ NOT NULL,
 blocked_until TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS login_failures_window ON login_failures(window_start);
