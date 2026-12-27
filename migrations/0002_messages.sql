-- 寄信範本：只存被改過的，其餘用程式內的預設
CREATE TABLE templates (kind TEXT PRIMARY KEY, subject TEXT NOT NULL, body TEXT NOT NULL);

-- 與借用者的往來；booking_id 為空代表無法對應到借用的來信
CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  booking_id TEXT,
  direction TEXT NOT NULL,            -- in：借用者 / out：管理者
  channel TEXT NOT NULL,              -- web / email / telegram / admin
  sender TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  ext_id TEXT UNIQUE,                 -- 來源端的訊息編號，防止重送時重複收錄
  created_at INTEGER NOT NULL,
  read_at INTEGER
);
CREATE INDEX messages_booking ON messages (booking_id, created_at);
CREATE INDEX messages_recent ON messages (created_at);

-- 水單照片（上傳前已在瀏覽器縮小）
CREATE TABLE files (
  id TEXT PRIMARY KEY,
  booking_id TEXT,
  message_id TEXT NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  data BLOB NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX files_booking ON files (booking_id);
CREATE INDEX files_message ON files (message_id);

-- Telegram 寄件匣；message_id 用來把「回覆這則訊息」對應回借用
CREATE TABLE telegram (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key TEXT NOT NULL UNIQUE,
  booking_id TEXT,
  text TEXT NOT NULL,
  file_id TEXT,
  confirm_rev INTEGER,                -- 有值時附上「確認入帳」按鈕
  status TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  message_id INTEGER,
  error TEXT NOT NULL DEFAULT ''
);
CREATE INDEX telegram_status ON telegram (status, next_at);
CREATE INDEX telegram_message ON telegram (message_id);
