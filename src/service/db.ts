import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  handle TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  email TEXT,
  avatar_color TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'closed')),
  auth_provider TEXT NOT NULL CHECK (auth_provider IN ('local', 'github')),
  github_login TEXT,
  password_hash TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS identity_links (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('local', 'github')),
  provider_subject TEXT NOT NULL,
  verified_at INTEGER NOT NULL,
  UNIQUE(provider, provider_subject),
  UNIQUE(account_id, provider)
);

CREATE INDEX IF NOT EXISTS idx_identity_links_account ON identity_links(account_id);

CREATE TABLE IF NOT EXISTS login_attempts (
  attempt_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('local', 'github')),
  mode TEXT NOT NULL CHECK (mode IN ('signin', 'create')),
  return_screen TEXT NOT NULL CHECK (return_screen IN ('home', 'invite', 'room')),
  invite_code TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'canceled', 'expired')),
  generation INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS device_sessions (
  token TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_device_sessions_account ON device_sessions(account_id);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  owner_account_id TEXT NOT NULL REFERENCES accounts(id),
  root_path TEXT NOT NULL,
  git_root TEXT,
  default_branch TEXT NOT NULL DEFAULT 'main',
  remote_origin TEXT,
  github_repo TEXT,
  mode TEXT NOT NULL DEFAULT 'local' CHECK (mode IN ('local', 'cloud')),
  setup_state TEXT NOT NULL DEFAULT 'requested' CHECK (setup_state IN ('requested', 'registered', 'checkout_ready', 'host_ready', 'error')),
  setup_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects(owner_account_id);

CREATE TABLE IF NOT EXISTS project_members (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member', 'observer')),
  can_write INTEGER NOT NULL DEFAULT 1,
  can_invite INTEGER NOT NULL DEFAULT 0,
  can_approve INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER NOT NULL,
  access_revision INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(project_id, account_id)
);

CREATE INDEX IF NOT EXISTS idx_project_members_account ON project_members(account_id);

CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('session', 'channel', 'dm')),
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  parent_room_id TEXT REFERENCES rooms(id) ON DELETE SET NULL,
  branch TEXT,
  base_branch TEXT,
  worktree_path TEXT,
  is_main INTEGER NOT NULL DEFAULT 0,
  plan_only INTEGER NOT NULL DEFAULT 0,
  approval_policy TEXT NOT NULL DEFAULT 'owner' CHECK (approval_policy IN ('owner', 'majority', 'unanimous', 'auto')),
  archived INTEGER NOT NULL DEFAULT 0,
  last_sequence INTEGER NOT NULL DEFAULT 0,
  membership_version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rooms_project ON rooms(project_id);

CREATE TABLE IF NOT EXISTS invitations (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  room_id TEXT REFERENCES rooms(id) ON DELETE SET NULL,
  invited_by_account_id TEXT NOT NULL REFERENCES accounts(id),
  offered_role TEXT NOT NULL CHECK (offered_role IN ('member', 'observer')),
  target_handle TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  accepted_by_account_id TEXT REFERENCES accounts(id),
  accepted_at INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_invitations_project ON invitations(project_id);

CREATE TABLE IF NOT EXISTS room_members (
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  participant_id TEXT NOT NULL,
  participant_kind TEXT NOT NULL CHECK (participant_kind IN ('human', 'agent')),
  display_name TEXT NOT NULL,
  handle TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member', 'observer', 'agent')),
  can_write INTEGER NOT NULL DEFAULT 1,
  can_invite INTEGER NOT NULL DEFAULT 0,
  can_approve INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER NOT NULL,
  access_since INTEGER NOT NULL,
  access_since_sequence INTEGER NOT NULL DEFAULT 0,
  access_revision INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(room_id, participant_id)
);

CREATE INDEX IF NOT EXISTS idx_room_members_participant ON room_members(participant_id);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  handle TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  base_url TEXT,
  effort TEXT NOT NULL DEFAULT 'high',
  capabilities_json TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agents_project ON agents(project_id);

CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  instructions TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 1,
  archived_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_teams_project ON teams(project_id);

CREATE TABLE IF NOT EXISTS team_members (
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  PRIMARY KEY(team_id, agent_id)
);

CREATE TABLE IF NOT EXISTS room_events (
  event_id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(room_id, sequence)
);

CREATE INDEX IF NOT EXISTS idx_room_events_room_seq ON room_events(room_id, sequence);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,
  actor_id TEXT NOT NULL,
  author_kind TEXT NOT NULL CHECK (author_kind IN ('human', 'agent', 'system')),
  author_name TEXT NOT NULL,
  client_message_id TEXT NOT NULL,
  intent_digest TEXT NOT NULL,
  parent_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
  resolves_request_id TEXT,
  purpose TEXT NOT NULL CHECK (purpose IN ('request', 'discussion', 'answer', 'final', 'system')),
  text TEXT NOT NULL,
  recipients_json TEXT NOT NULL DEFAULT '[]',
  team_selections_json TEXT NOT NULL DEFAULT '[]',
  attachments_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  UNIQUE(room_id, actor_id, client_message_id)
);

CREATE INDEX IF NOT EXISTS idx_messages_room_seq ON messages(room_id, sequence);

CREATE TABLE IF NOT EXISTS assignments (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  agent_name TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  attempt_number INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'waiting', 'stopping', 'stopped', 'completed', 'failed', 'blocked')),
  host_generation INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER,
  finished_at INTEGER,
  last_step TEXT,
  error TEXT,
  stream_text TEXT NOT NULL DEFAULT '',
  usage_json TEXT,
  activities_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(message_id, agent_id)
);

CREATE INDEX IF NOT EXISTS idx_assignments_room_status ON assignments(room_id, status);

CREATE TABLE IF NOT EXISTS outbox_publications (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE REFERENCES room_events(event_id) ON DELETE CASCADE,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'published', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  published_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox_publications(status, created_at);

CREATE TABLE IF NOT EXISTS inbox_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  inbox_owner_id TEXT NOT NULL,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  assignment_id TEXT REFERENCES assignments(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('trigger', 'silent')),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'delivered', 'acknowledged')),
  message_created_at INTEGER NOT NULL,
  delivered_at INTEGER,
  acknowledged_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(inbox_owner_id, room_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_inbox_owner_state ON inbox_entries(inbox_owner_id, state, id);
CREATE INDEX IF NOT EXISTS idx_inbox_owner_room_id ON inbox_entries(inbox_owner_id, room_id, id);

CREATE TABLE IF NOT EXISTS open_requests (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  assignment_id TEXT NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
  requester_agent_id TEXT NOT NULL,
  requester_name TEXT NOT NULL,
  question TEXT NOT NULL,
  options_json TEXT,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'resolved')),
  resolution_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
  answer_text TEXT,
  resolved_by_account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,
  resolved_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_open_requests_room ON open_requests(room_id, state);

CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  assignment_id TEXT NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  agent_name TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('file_edit', 'command')),
  relative_path TEXT,
  branch TEXT,
  checkout_path TEXT,
  base_hash TEXT,
  old_content TEXT,
  new_content TEXT,
  diff TEXT,
  command TEXT,
  cwd TEXT,
  command_output TEXT,
  command_exit_code INTEGER,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'approved', 'applying', 'applied', 'rejected', 'stale', 'failed')),
  host_generation INTEGER NOT NULL,
  operation_id TEXT,
  expected_result_hash TEXT,
  actual_result_hash TEXT,
  disk_conflict_content TEXT,
  decided_by_account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,
  rejection_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_proposals_room ON proposals(room_id, created_at);

CREATE TABLE IF NOT EXISTS operation_journal (
  operation_id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  host_generation INTEGER NOT NULL,
  relative_path TEXT NOT NULL,
  base_hash TEXT NOT NULL,
  expected_result_hash TEXT NOT NULL,
  actual_result_hash TEXT,
  status TEXT NOT NULL DEFAULT 'claimed' CHECK (status IN ('claimed', 'applying', 'applied', 'conflict', 'failed', 'reconciled_uncertain')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_operation_journal_proposal ON operation_journal(proposal_id);

CREATE TABLE IF NOT EXISTS host_leases (
  room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released', 'revoked')),
  acquired_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  audience TEXT NOT NULL CHECK (audience IN ('project', 'room')),
  source_room_id TEXT REFERENCES rooms(id) ON DELETE SET NULL,
  source_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
  author_account_id TEXT NOT NULL REFERENCES accounts(id),
  author_name TEXT NOT NULL,
  reviewer_status TEXT NOT NULL DEFAULT 'published' CHECK (reviewer_status IN ('published', 'in_review', 'blocked', 'superseded')),
  revision INTEGER NOT NULL DEFAULT 1,
  superseded_by_id TEXT REFERENCES decisions(id) ON DELETE SET NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_decisions_project ON decisions(project_id, deleted);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'in_progress', 'review', 'done')),
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high')),
  assignee_id TEXT,
  assignee_name TEXT,
  linked_room_id TEXT REFERENCES rooms(id) ON DELETE SET NULL,
  linked_branch TEXT,
  linked_pr_url TEXT,
  subtasks_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id);

CREATE TABLE IF NOT EXISTS rules (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  owner_account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('project', 'personal')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  provenance_room_id TEXT REFERENCES rooms(id) ON DELETE SET NULL,
  held INTEGER NOT NULL DEFAULT 0,
  author_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rules_project ON rules(project_id);

CREATE TABLE IF NOT EXISTS connectors (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  owner_account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('project', 'personal')),
  kind TEXT NOT NULL CHECK (kind IN ('mcp', 'skill')),
  name TEXT NOT NULL,
  command_or_url TEXT NOT NULL,
  args_json TEXT,
  env_keys_json TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_connectors_project ON connectors(project_id);

CREATE TABLE IF NOT EXISTS room_drafts (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  text TEXT NOT NULL DEFAULT '',
  selected_agent_ids_json TEXT NOT NULL DEFAULT '[]',
  selected_teams_json TEXT NOT NULL DEFAULT '[]',
  reply_to_message_id TEXT,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(account_id, room_id)
);

CREATE TABLE IF NOT EXISTS plan_handoffs (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  source_room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  plan_key TEXT NOT NULL,
  target_room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  initial_message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  UNIQUE(account_id, source_room_id, plan_key)
);
`;

export function openCrewDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    const dir = path.dirname(path.resolve(dbPath));
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(dbPath);

  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA_SQL);

  // Safe idempotent migration for pre-existing databases lacking accounts.password_hash
  const accountColumns = db.prepare('PRAGMA table_info(accounts)').all() as Array<{
    name?: unknown;
  }>;
  if (!accountColumns.some((col) => String(col.name) === 'password_hash')) {
    db.exec('ALTER TABLE accounts ADD COLUMN password_hash TEXT;');
  }

  return db;
}

export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) {
    return fn();
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    if (db.isTransaction) {
      db.exec('ROLLBACK');
    }
    throw err;
  }
}
