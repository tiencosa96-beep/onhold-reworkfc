-- =============================================================================
-- IPQC FGs ONHOLD & REWORK — CLOUDFLARE D1 (SQLite) SCHEMA (v1.0)
-- =============================================================================
-- Chạy lệnh khởi tạo:
--   npx wrangler d1 execute ipqc-onhold-db --remote --file=./schema.sql
-- Hoặc dán trực tiếp vào Cloudflare Dashboard -> Workers & Pages -> D1 -> Console
-- =============================================================================

PRAGMA foreign_keys = ON;

-- 1. Bảng Tài khoản người dùng (từ Master_Users)
CREATE TABLE IF NOT EXISTS users (
  msnv          TEXT PRIMARY KEY,
  full_name     TEXT NOT NULL,
  password      TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'USER',     -- ADMIN | USER
  status        TEXT NOT NULL DEFAULT 'ACTIVE',   -- ACTIVE | LOCK
  note          TEXT DEFAULT '',
  updated_at    TEXT DEFAULT (datetime('now'))
);

-- 2. Bảng Danh mục Model (từ Master_Models)
CREATE TABLE IF NOT EXISTS master_models (
  model         TEXT PRIMARY KEY,
  product       TEXT NOT NULL,
  bu            TEXT NOT NULL DEFAULT 'FC',
  updated_at    TEXT DEFAULT (datetime('now'))
);

-- 3. Bảng Danh mục Dropdown (Line, Supervisor, Category, PIC, Action)
CREATE TABLE IF NOT EXISTS master_dropdowns (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  group_type    TEXT NOT NULL,                    -- LINE | SUP | CATEGORY | PIC | ACTION | ADMIN
  value         TEXT NOT NULL,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  active        INTEGER NOT NULL DEFAULT 1,
  UNIQUE(group_type, value)
);

-- 4. Bảng Hồ sơ Onhold chính (Tickets)
CREATE TABLE IF NOT EXISTS tickets (
  id                  TEXT PRIMARY KEY,
  onhold_date         TEXT NOT NULL,              -- YYYY-MM-DD
  created_at          TEXT NOT NULL,              -- YYYY-MM-DD HH:mm
  line                TEXT DEFAULT '',
  shift               TEXT DEFAULT 'Day',
  sup                 TEXT DEFAULT '',
  model               TEXT NOT NULL,
  product             TEXT DEFAULT '',
  bu                  TEXT DEFAULT 'FC',
  job                 TEXT NOT NULL,
  category            TEXT DEFAULT '',
  part_number         TEXT DEFAULT '',
  pic                 TEXT DEFAULT '',
  action              TEXT DEFAULT '',
  onhold_system       INTEGER NOT NULL DEFAULT 0,
  lot_file_name       TEXT DEFAULT '',
  lot_sp_file_name    TEXT DEFAULT '',
  evidence_folder_url TEXT DEFAULT '',
  date_finish         TEXT DEFAULT '',
  ipqc_follow_close   TEXT DEFAULT '',
  status              TEXT NOT NULL DEFAULT 'ONHOLD', -- ONHOLD | REWORK | DONE | RELEASE
  created_by          TEXT DEFAULT '',
  updated_at          TEXT NOT NULL,
  updated_by          TEXT DEFAULT ''
);

-- 5. Bảng Pallet thuộc Hồ sơ
CREATE TABLE IF NOT EXISTS pallets (
  id                  TEXT PRIMARY KEY,           -- "{ticket_id}__{pallet_no}"
  ticket_id           TEXT NOT NULL,
  pallet_no           TEXT NOT NULL,
  job                 TEXT DEFAULT '',
  total_qty           INTEGER NOT NULL DEFAULT 0,
  pallet_role         TEXT NOT NULL DEFAULT 'NORMAL', -- NORMAL | NG_CONSOLIDATED
  is_split_new_pallet INTEGER NOT NULL DEFAULT 0,
  shortfall_qty       INTEGER NOT NULL DEFAULT 0,
  status              TEXT NOT NULL DEFAULT 'ONHOLD', -- ONHOLD | REWORK | DONE | RELEASE
  sort_order          INTEGER NOT NULL DEFAULT 0,
  updated_at          TEXT DEFAULT '',
  UNIQUE(ticket_id, pallet_no),
  FOREIGN KEY (ticket_id) REFERENCES tickets(id) ON DELETE CASCADE
);

-- 6. Bảng Lỗi trên từng Pallet
CREATE TABLE IF NOT EXISTS defects (
  id                    TEXT PRIMARY KEY,
  pallet_id             TEXT NOT NULL,
  ticket_id             TEXT NOT NULL,
  name                  TEXT NOT NULL,
  part_number           TEXT DEFAULT '',
  issue_category        TEXT DEFAULT '',
  issue_line            TEXT DEFAULT '',
  issue_sup             TEXT DEFAULT '',
  issue_pic             TEXT DEFAULT '',
  issue_action          TEXT DEFAULT '',
  workflow_type         TEXT DEFAULT '',          -- QUALITY | SHORTAGE | NG_ONLY
  is_new                INTEGER NOT NULL DEFAULT 0,
  is_added              INTEGER NOT NULL DEFAULT 0,
  is_split              INTEGER NOT NULL DEFAULT 0,
  is_partial_shortage   INTEGER NOT NULL DEFAULT 0,
  shortage_qty          INTEGER NOT NULL DEFAULT 0,
  initial_qty           INTEGER NOT NULL DEFAULT 0,
  ok_qty                INTEGER NOT NULL DEFAULT 0,
  sort_ok_qty           INTEGER,                  -- NULL nếu dữ liệu cũ chưa dùng V2
  ng_found_qty          INTEGER,
  ng_reworked_qty       INTEGER,
  ng_split_out_qty      INTEGER,
  ng_released_qty       INTEGER,
  unsorted_released_qty INTEGER,
  split_shortfall_adj   INTEGER NOT NULL DEFAULT 0,
  status                TEXT DEFAULT '',          -- '' | Release
  issue_date            TEXT DEFAULT '',
  issue_shift           TEXT DEFAULT '',
  added_date            TEXT DEFAULT '',
  added_by              TEXT DEFAULT '',
  defect_photo_name     TEXT DEFAULT '',
  defect_sp_file_name   TEXT DEFAULT '',
  issue_lot_file        TEXT DEFAULT '',
  sort_order            INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (pallet_id) REFERENCES pallets(id) ON DELETE CASCADE,
  FOREIGN KEY (ticket_id) REFERENCES tickets(id) ON DELETE CASCADE
);

-- 7. Bảng Serial Number (NG / Thiếu lẻ) gắn theo Lỗi
CREATE TABLE IF NOT EXISTS defect_sns (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  defect_id       TEXT NOT NULL,
  pallet_id       TEXT NOT NULL,
  ticket_id       TEXT NOT NULL,
  sn              TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'PENDING', -- PENDING | REWORKED | RELEASED | SPLIT_OUT
  target_pallet   TEXT DEFAULT '',
  found_at        TEXT DEFAULT '',
  found_by        TEXT DEFAULT '',
  resolved_at     TEXT DEFAULT '',
  sort_order      INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (defect_id) REFERENCES defects(id) ON DELETE CASCADE,
  FOREIGN KEY (pallet_id) REFERENCES pallets(id) ON DELETE CASCADE,
  FOREIGN KEY (ticket_id) REFERENCES tickets(id) ON DELETE CASCADE
);

-- 8. Bảng Lịch sử thao tác (Rework / Sorting / Release / Tách / Bù)
CREATE TABLE IF NOT EXISTS action_logs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id       TEXT NOT NULL,
  pallet_id       TEXT NOT NULL,
  defect_id       TEXT,                           -- NULL nếu là splitLogs cấp Pallet
  log_scope       TEXT NOT NULL DEFAULT 'DEFECT', -- DEFECT | PALLET_SPLIT
  mode            TEXT DEFAULT '',                -- Sort_OK | Sort_NG | Rework_NG | Shortage_RW | Single | Bulk | Release | SplitOut | SplitIn | CompOut | CompIn | NewDefect | AdminEdit
  method          TEXT DEFAULT '',                -- System | Physical (cho Release)
  qty             INTEGER NOT NULL DEFAULT 0,
  prod_date       TEXT DEFAULT '',
  shift           TEXT DEFAULT '',
  action_time     TEXT DEFAULT '',
  actor           TEXT DEFAULT '',
  sn_list_json    TEXT DEFAULT '',
  note            TEXT DEFAULT '',
  sort_order      INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (ticket_id) REFERENCES tickets(id) ON DELETE CASCADE,
  FOREIGN KEY (pallet_id) REFERENCES pallets(id) ON DELETE CASCADE,
  FOREIGN KEY (defect_id) REFERENCES defects(id) ON DELETE CASCADE
);

-- 9. Bảng Nhật ký kiểm toán hệ thống (Audit Trail)
CREATE TABLE IF NOT EXISTS audit_logs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp       TEXT NOT NULL,
  action          TEXT NOT NULL,
  record_id       TEXT DEFAULT '',
  actor           TEXT DEFAULT '',
  summary         TEXT DEFAULT '',
  snapshot_json   TEXT DEFAULT ''
);

-- =============================================================================
-- CHỈ MỤC TỐI ƯU TRUY VẤN (INDEXES)
-- =============================================================================
CREATE INDEX IF NOT EXISTS idx_tickets_status_date ON tickets(status, onhold_date);
CREATE INDEX IF NOT EXISTS idx_tickets_model_job   ON tickets(model, job);
CREATE INDEX IF NOT EXISTS idx_tickets_updated_at  ON tickets(updated_at);
CREATE INDEX IF NOT EXISTS idx_pallets_ticket      ON pallets(ticket_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_pallets_no          ON pallets(pallet_no);
CREATE INDEX IF NOT EXISTS idx_defects_pallet      ON defects(pallet_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_defects_ticket      ON defects(ticket_id);
CREATE INDEX IF NOT EXISTS idx_defects_name        ON defects(name);
CREATE INDEX IF NOT EXISTS idx_defects_is_new      ON defects(is_new);
CREATE INDEX IF NOT EXISTS idx_sns_defect          ON defect_sns(defect_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_sns_ticket          ON defect_sns(ticket_id);
CREATE INDEX IF NOT EXISTS idx_sns_sn              ON defect_sns(sn);
CREATE INDEX IF NOT EXISTS idx_logs_defect         ON action_logs(defect_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_logs_pallet_scope   ON action_logs(pallet_id, log_scope, sort_order);
CREATE INDEX IF NOT EXISTS idx_logs_ticket         ON action_logs(ticket_id);
CREATE INDEX IF NOT EXISTS idx_logs_prod_shift     ON action_logs(prod_date, shift, mode);
CREATE INDEX IF NOT EXISTS idx_audit_ts            ON audit_logs(timestamp);

-- =============================================================================
-- DỮ LIỆU MẶC ĐỊNH BAN ĐẦU (INSERT OR IGNORE — AN TOÀN KHI CHẠY LẠI)
-- =============================================================================
INSERT OR IGNORE INTO users (msnv, full_name, password, role, status, note) VALUES
  ('633203', 'Levi Tiến', 'IPQC2026', 'ADMIN', 'ACTIVE', 'Quản trị hệ thống mặc định');

INSERT OR IGNORE INTO master_models (model, product, bu) VALUES
  ('025790001', 'SV061', 'FC'),
  ('025790002', 'SV061', 'FC'),
  ('025790007', 'SV061', 'FC'),
  ('025790009', 'SV061', 'FC'),
  ('025790015', 'SV061-CPT', 'CPT'),
  ('025810004', 'BH536', 'FC'),
  ('025810012', 'BH536', 'FC'),
  ('025920003', 'CW102', 'FC'),
  ('026040008', 'SV075', 'FC'),
  ('026110005', 'HV380', 'FC');

INSERT OR IGNORE INTO master_dropdowns (group_type, value, sort_order) VALUES
  ('LINE', 'D4/5-01', 1), ('LINE', 'D4/5-02', 2), ('LINE', 'D4/5-03B', 3), ('LINE', 'D4/5-03C', 4),
  ('LINE', 'D4/5-06', 5), ('LINE', 'D4/5-11', 6), ('LINE', 'D4/5-12', 7),
  ('SUP', 'TAI', 1), ('SUP', 'NAM', 2), ('SUP', 'GIAN', 3), ('SUP', 'BUU', 4),
  ('CATEGORY', 'Assembly', 1), ('CATEGORY', 'Cosmetic', 2), ('CATEGORY', 'Function', 3),
  ('CATEGORY', 'Material', 4), ('CATEGORY', 'Shortage material', 5), ('CATEGORY', 'Packing', 6), ('CATEGORY', 'Other', 7),
  ('PIC', 'PDN', 1), ('PIC', 'SQE', 2), ('PIC', 'PIE', 3), ('PIC', 'PE', 4),
  ('PIC', 'ME', 5), ('PIC', 'WH', 6), ('PIC', 'IQC', 7), ('PIC', 'IPQC', 8), ('PIC', 'TBD', 9),
  ('ACTION', 'Sorting & Rework 100%', 1), ('ACTION', 'Rework 100%', 2), ('ACTION', 'Sorting 100%', 3),
  ('ACTION', 'PDN need to check material and rework', 4), ('ACTION', 'Replace component', 5),
  ('ACTION', 'Repacking', 6), ('ACTION', 'Return to Supplier', 7), ('ACTION', 'Scrap', 8), ('ACTION', 'TBD', 9),
  ('ADMIN', '633203', 1), ('ADMIN', 'ADMIN', 2);
