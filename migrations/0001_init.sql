-- 時間一律以 UTC 毫秒儲存；日期字串與畫面都以 Asia/Taipei 呈現
CREATE TABLE bookings (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  token TEXT NOT NULL UNIQUE,             -- 借用者追蹤連結的憑證
  kind TEXT NOT NULL,                     -- booking：借用 / block：不開放或 Google 上自行新增的行程
  source TEXT NOT NULL,                   -- web / admin / google
  status TEXT NOT NULL,                   -- pending / reported / paid / active(block) / cancelled / expired
  title TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  admin_note TEXT NOT NULL DEFAULT '',
  start_at INTEGER NOT NULL,
  end_at INTEGER NOT NULL,
  amount INTEGER NOT NULL DEFAULT 0,
  due_at INTEGER,
  last5 TEXT NOT NULL DEFAULT '',
  reported_at INTEGER,
  paid_at INTEGER,
  refunded_at INTEGER,
  time_set_at INTEGER NOT NULL,           -- 時段最後一次決定的時間，用來判斷提醒信是否多餘
  gcal_id TEXT NOT NULL UNIQUE,
  gcal_updated TEXT NOT NULL DEFAULT '',  -- 已知的 Google 端版本，較舊的資料一律忽略
  dirty INTEGER NOT NULL DEFAULT 0,       -- 1：有變更尚未寫到 Google
  rev INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  CHECK (end_at > start_at)
);
CREATE INDEX bookings_time ON bookings (start_at, end_at);
CREATE INDEX bookings_status ON bookings (status, due_at);
CREATE INDEX bookings_email ON bookings (email);
CREATE INDEX bookings_dirty ON bookings (dirty) WHERE dirty = 1;

CREATE TABLE history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,                    -- user / admin / google / system
  text TEXT NOT NULL
);
CREATE INDEX history_booking ON history (booking_id, at);

-- 寄件匣：信先寫進來再寄，失敗會重試；dedupe_key 保證同一封不會排兩次
CREATE TABLE mails (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key TEXT NOT NULL UNIQUE,
  recipient TEXT NOT NULL,
  subject TEXT NOT NULL,
  html TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',  -- queued / sending / sent / failed
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  next_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX mails_status ON mails (status, next_at);

CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);

-- 只需列出落在週一至週五的假日；六日自動視為假日
CREATE TABLE holidays (date TEXT PRIMARY KEY, name TEXT NOT NULL);
INSERT INTO holidays VALUES
 ('2027-01-01','開國紀念日'),('2027-02-04','小年夜'),('2027-02-05','農曆除夕'),('2027-02-08','春節'),
 ('2027-02-09','補假'),('2027-02-10','補假'),('2027-03-01','補假'),('2027-04-05','清明節'),
 ('2027-04-06','補假'),('2027-04-30','補假'),('2027-06-09','端午節'),('2027-09-15','中秋節'),
 ('2027-09-28','教師節'),('2027-10-11','補假'),('2027-10-25','臺灣光復節'),('2027-12-24','補假'),
 ('2027-12-31','補假');
