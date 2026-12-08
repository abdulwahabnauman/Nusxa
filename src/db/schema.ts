/** SQL statements for creating the Nusxa database schema (version 1) */

/**
 * Single source of truth for the database schema version. Every migration
 * updates the stored `schema_version` row to its own version, so after all
 * migrations run the stored value always equals this constant.
 */
export const CURRENT_SCHEMA_VERSION = 23;

export const CREATE_PROFILE_TABLE = `
CREATE TABLE IF NOT EXISTS profile (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  name TEXT,
  name_ur TEXT,
  date_of_birth TEXT,
  blood_group TEXT,
  allergies TEXT DEFAULT '[]',
  emergency_contact TEXT,
  primary_physician TEXT,
  elderly_mode INTEGER DEFAULT 0,
  onboarding_complete INTEGER DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  language TEXT DEFAULT 'en',
  notifications_enabled INTEGER DEFAULT 1,
  reduced_motion INTEGER DEFAULT 0,
  use_own_keys INTEGER DEFAULT 0,
  theme_preference TEXT DEFAULT 'system'
);
`;

export const CREATE_PRESCRIPTIONS_TABLE = `
CREATE TABLE IF NOT EXISTS prescriptions (
  id TEXT PRIMARY KEY,
  doctor_name TEXT,
  hospital TEXT,
  date TEXT,
  follow_up_date TEXT,
  source_image_uri TEXT,
  verification_status TEXT DEFAULT 'pending',
  overall_confidence REAL DEFAULT 0,
  patient_notes TEXT,
  treatment_status TEXT DEFAULT 'active',
  deleted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export const CREATE_MEDICINES_TABLE = `
CREATE TABLE IF NOT EXISTS medicines (
  id TEXT PRIMARY KEY,
  prescription_id TEXT NOT NULL REFERENCES prescriptions(id) ON DELETE CASCADE,
  name TEXT,
  generic_name TEXT,
  brand_name TEXT,
  strength TEXT,
  form TEXT,
  dosage TEXT,
  frequency TEXT,
  meal_instruction TEXT,
  duration TEXT,
  purpose TEXT,
  side_effects TEXT DEFAULT '[]',
  food_interactions TEXT DEFAULT '[]',
  storage TEXT,
  purpose_ur TEXT,
  side_effects_ur TEXT DEFAULT '[]',
  food_interactions_ur TEXT DEFAULT '[]',
  storage_ur TEXT,
  warnings_ur TEXT DEFAULT '[]',
  confidence REAL DEFAULT 0,
  warnings TEXT DEFAULT '[]',
  verification_status TEXT DEFAULT 'pending',
  initial_quantity REAL,
  remaining_quantity REAL,
  deleted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export const CREATE_SCHEDULES_TABLE = `
CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY,
  medicine_id TEXT NOT NULL REFERENCES medicines(id) ON DELETE CASCADE,
  time TEXT NOT NULL,
  window_minutes INTEGER DEFAULT 120,
  timezone TEXT NOT NULL,
  frequency TEXT NOT NULL,
  /** Comma-separated weekday numbers (0=Sun .. 6=Sat); NULL means every day */
  days_of_week TEXT,
  /** Minimum days between doses (1 = daily, 2 = alternate days) */
  interval_days INTEGER DEFAULT 1,
  meal_instruction TEXT,
  start_date TEXT NOT NULL,
  end_date TEXT,
  is_active INTEGER DEFAULT 1,
  notification_id TEXT,
  created_at TEXT NOT NULL
);
`;

export const CREATE_DOSE_RECORDS_TABLE = `
CREATE TABLE IF NOT EXISTS dose_records (
  id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  medicine_id TEXT NOT NULL REFERENCES medicines(id) ON DELETE CASCADE,
  scheduled_time TEXT NOT NULL,
  actual_time TEXT,
  status TEXT NOT NULL,
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export const CREATE_SCHEMA_VERSION_TABLE = `
CREATE TABLE IF NOT EXISTS schema_version (
  version INTEGER PRIMARY KEY
);
`;

/** Indexes for common queries */
export const CREATE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_medicines_prescription ON medicines(prescription_id);`,
  `CREATE INDEX IF NOT EXISTS idx_schedules_medicine ON schedules(medicine_id);`,
  `CREATE INDEX IF NOT EXISTS idx_schedules_active ON schedules(is_active);`,
  `CREATE INDEX IF NOT EXISTS idx_dose_records_schedule ON dose_records(schedule_id);`,
  `CREATE INDEX IF NOT EXISTS idx_dose_records_medicine ON dose_records(medicine_id);`,
  `CREATE INDEX IF NOT EXISTS idx_dose_records_scheduled ON dose_records(scheduled_time);`,
  `CREATE INDEX IF NOT EXISTS idx_prescriptions_status ON prescriptions(treatment_status);`,
];

/** Migration v2 SQL */
export const ALTER_PROFILE_ADD_LANGUAGE = `
ALTER TABLE profile ADD COLUMN language TEXT DEFAULT 'en';
`;

/** Migration v3 SQL - Add settings persistence columns */
export const ALTER_PROFILE_ADD_SETTINGS = `
ALTER TABLE profile ADD COLUMN notifications_enabled INTEGER DEFAULT 1;
ALTER TABLE profile ADD COLUMN reduced_motion INTEGER DEFAULT 0;
ALTER TABLE profile ADD COLUMN theme_preference TEXT DEFAULT 'system';
`;

/** Clinical drug monograph knowledge base table */
export const CREATE_DRUG_MONOGRAPHS_TABLE = `
CREATE TABLE IF NOT EXISTS drug_monographs (
  id TEXT PRIMARY KEY,
  generic_name TEXT NOT NULL,
  brand_names TEXT NOT NULL,
  drug_class TEXT NOT NULL,
  indications TEXT NOT NULL,
  food_interactions TEXT NOT NULL,
  contraindications TEXT NOT NULL,
  severe_interactions TEXT NOT NULL,
  side_effects TEXT NOT NULL,
  precautions TEXT NOT NULL,
  content TEXT NOT NULL
);
`;

/** FTS5 Full-Text Search virtual table with BM25 ranking */
export const CREATE_DRUG_MONOGRAPHS_FTS_TABLE = `
CREATE VIRTUAL TABLE IF NOT EXISTS drug_monographs_fts USING fts5(
  generic_name,
  brand_names,
  drug_class,
  content,
  content='drug_monographs',
  content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 1'
);
`;

/** Triggers to keep FTS5 synchronized with drug_monographs */
export const CREATE_DRUG_MONOGRAPHS_TRIGGERS = [
  `CREATE TRIGGER IF NOT EXISTS drug_monographs_ai AFTER INSERT ON drug_monographs BEGIN
     INSERT INTO drug_monographs_fts(rowid, generic_name, brand_names, drug_class, content)
     VALUES (new.rowid, new.generic_name, new.brand_names, new.drug_class, new.content);
   END;`,
  `CREATE TRIGGER IF NOT EXISTS drug_monographs_ad AFTER DELETE ON drug_monographs BEGIN
     INSERT INTO drug_monographs_fts(drug_monographs_fts, rowid, generic_name, brand_names, drug_class, content)
     VALUES ('delete', old.rowid, old.generic_name, old.brand_names, old.drug_class, old.content);
   END;`,
  `CREATE TRIGGER IF NOT EXISTS drug_monographs_au AFTER UPDATE ON drug_monographs BEGIN
     INSERT INTO drug_monographs_fts(drug_monographs_fts, rowid, generic_name, brand_names, drug_class, content)
     VALUES ('delete', old.rowid, old.generic_name, old.brand_names, old.drug_class, old.content);
     INSERT INTO drug_monographs_fts(rowid, generic_name, brand_names, drug_class, content)
     VALUES (new.rowid, new.generic_name, new.brand_names, new.drug_class, new.content);
   END;`,
];

/**
 * Section-level chunks of the monographs (v22). Retrieval and reranking work
 * on these rows: a food question should return the food section, not the
 * whole document. Seed-only data — written once by the v22 migration, which
 * rebuilds the FTS index immediately after, so no sync triggers are needed.
 */
export const CREATE_DRUG_MONOGRAPH_CHUNKS_TABLE = `
CREATE TABLE IF NOT EXISTS drug_monograph_chunks (
  id TEXT PRIMARY KEY,
  monograph_id TEXT NOT NULL,
  generic_name TEXT NOT NULL,
  brand_names TEXT NOT NULL,
  drug_class TEXT NOT NULL,
  section TEXT NOT NULL,
  content TEXT NOT NULL
);
`;

export const CREATE_DRUG_MONOGRAPH_CHUNKS_FTS_TABLE = `
CREATE VIRTUAL TABLE IF NOT EXISTS drug_monograph_chunks_fts USING fts5(
  generic_name,
  brand_names,
  drug_class,
  section,
  content,
  content='drug_monograph_chunks',
  content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 1'
);
`;
