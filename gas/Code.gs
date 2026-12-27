/**
 * Cloudflare Worker 與 Google 之間的橋接：讀寫日曆、寄信。
 * 專案設定 → 指令碼屬性需有：
 *   SECRET       與 Worker 的 GAS_SECRET 相同
 *   CALENDAR_ID  場地日曆 ID
 */
function doPost(e) {
  try {
    const props = PropertiesService.getScriptProperties();
    const secret = props.getProperty('SECRET');
    const req = JSON.parse(e.postData.contents);
    if (!secret || req.secret !== secret) return reply({ ok: false, error: 'Apps Script 密鑰不符' });
    const action = { list, upsert, remove, mail }[req.action];
    if (!action) return reply({ ok: false, error: '未知的操作' });
    return reply({ ok: true, data: action(req, props.getProperty('CALENDAR_ID')) });
  } catch (err) {
    return reply({ ok: false, error: String((err && err.message) || err) });
  }
}

function reply(out) {
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

/** 全日行程的日期以台北時間 00:00 計 */
function ms(t) {
  return Date.parse(t.dateTime || t.date + 'T00:00:00+08:00');
}

function list(req, calendarId) {
  const out = [];
  let pageToken;
  do {
    const page = Calendar.Events.list(calendarId, {
      timeMin: new Date(req.from).toISOString(), timeMax: new Date(req.to).toISOString(),
      singleEvents: true, showDeleted: true, maxResults: 2500, pageToken: pageToken,
    });
    (page.items || []).forEach(function (v) {
      const hasTime = v.start && v.end;
      if (!hasTime && v.status !== 'cancelled') return;
      out.push({
        id: v.id, status: v.status, title: v.summary || '', updated: v.updated || '',
        start: hasTime ? ms(v.start) : 0, end: hasTime ? ms(v.end) : 0, free: v.transparency === 'transparent',
      });
    });
    pageToken = page.nextPageToken;
  } while (pageToken);
  return out;
}

function upsert(req, calendarId) {
  const time = function (t) { return { dateTime: new Date(t).toISOString(), timeZone: 'Asia/Taipei', date: null }; };
  const event = { summary: req.title, start: time(req.start), end: time(req.end), status: 'confirmed' };
  try {
    return { updated: Calendar.Events.patch(event, calendarId, req.id).updated };
  } catch (err) {
    if (!/not found|404/i.test(String(err))) throw err;
  }
  delete event.start.date;
  delete event.end.date;
  event.id = req.id;
  return { updated: Calendar.Events.insert(event, calendarId).updated };
}

function remove(req, calendarId) {
  try {
    Calendar.Events.remove(calendarId, req.id);
  } catch (err) {
    if (!/not found|404|deleted|410/i.test(String(err))) throw err;
  }
  return { updated: new Date().toISOString() };
}

function mail(req) {
  MailApp.sendEmail({ to: req.to, subject: req.subject, htmlBody: req.html, body: '請使用支援 HTML 的郵件軟體開啟。', name: req.name || '場地借用' });
  return {};
}

/** 首次設定時在編輯器手動執行一次，用來授權並確認日曆讀得到 */
function setup() {
  const id = PropertiesService.getScriptProperties().getProperty('CALENDAR_ID');
  const now = Date.now();
  console.log('未來 30 天行程數：' + list({ from: now, to: now + 30 * 86400000 }, id).length);
  console.log('今日剩餘寄信額度：' + MailApp.getRemainingDailyQuota());
}
