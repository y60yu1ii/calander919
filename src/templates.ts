/** 可在後台編輯的寄信範本。「# 」開頭是標題；{…} 會換成實際內容。 */
export interface Template { subject: string; body: string }

export const INLINE = ['姓名', '活動', '時段', '開始時間', '金額', '編號', '場地', '地點', '付款期限', '聯絡方式', '銀行', '帳號', '戶名'] as const;
/** 需獨立一行的區塊 */
export const BLOCKS = ['借用明細', '付款資訊', '鑰匙須知', '訊息內容', '借用清單'] as const;

const FOOT = '\n\n— 此信由系統自動寄出 —';
export const TEMPLATES: Record<string, Template & { label: string }> = {
  created: { label: '登記成功', subject: '登記成功：{時段}', body: `# 登記成功\n{姓名} 您好，已為您保留以下時段。\n\n{借用明細}\n\n{付款資訊}\n\n{鑰匙須知}${FOOT}` },
  payment: {
    label: '「付款資訊」區塊（未付款時才會出現）', subject: '',
    body: '匯款資訊：\n銀行：{銀行}\n戶名：{戶名}\n帳號：{帳號}\n金額：{金額}\n期限：{付款期限}\n\n完成匯款後請回覆此信附上後 5 碼／水單，或點下方按鈕上傳，方便對帳，謝謝。\n\n※ 金額為系統依據時段自動估算，若後續有異動將再與您確認。',
  },
  reported: { label: '已收到付款回報', subject: '已收到付款回報：{時段}', body: `# 已收到付款回報\n{姓名} 您好，我們會核對入帳，確認後再寄信通知您。\n\n{借用明細}${FOOT}` },
  paid: { label: '付款已確認', subject: '付款已確認：{時段}', body: `# 付款已確認\n{姓名} 您好，款項已入帳，期待您的到來。\n\n{借用明細}\n\n{鑰匙須知}${FOOT}` },
  changed: { label: '借用內容異動', subject: '時段異動：{時段}', body: `# 借用內容已更新\n{姓名} 您好，您的借用內容有異動，請以下列資訊為準。\n\n{借用明細}\n\n{付款資訊}\n\n{鑰匙須知}${FOOT}` },
  cancelled: { label: '借用取消', subject: '借用已取消：{時段}', body: `# 借用已取消\n{姓名} 您好，這筆借用已取消，時段已釋出。若您先前已付款，管理者會與您聯繫退款事宜。\n\n{借用明細}${FOOT}` },
  expired: { label: '逾期未付款', subject: '逾期未付款，時段已釋出：{時段}', body: `# 時段已釋出\n{姓名} 您好，付款期限已過，保留的時段已釋出。如仍需借用，歡迎重新登記；若您已經轉帳，請回覆此信與我們聯繫。\n\n{借用明細}${FOOT}` },
  day: { label: '前一天提醒', subject: '借用提醒：{時段}', body: `# 您的借用時段快到了\n{姓名} 您好，提醒您，借用時段為 {時段}。\n\n{借用明細}\n\n{鑰匙須知}\n\n{付款資訊}${FOOT}` },
  hour: { label: '前一小時提醒', subject: '即將開始：{開始時間} 借用', body: `# 借用即將在一小時內開始\n{姓名} 您好，您的借用時段為 {時段}。\n\n{鑰匙須知}\n\n{借用明細}\n\n{付款資訊}${FOOT}` },
  message: { label: '管理者回覆', subject: '管理者回覆：{活動}', body: '{姓名} 您好：\n\n{訊息內容}\n\n{借用明細}\n\n您可以直接回覆此信，或點下方按鈕在網頁上回覆。' },
  lookup: { label: '查詢借用紀錄', subject: '您的借用紀錄', body: `# 您的借用紀錄\n點下方按鈕即可一次查看所有借用與付款狀態。\n\n{借用清單}${FOOT}` },
};

/** 回傳不認得的欄位，儲存時用來提醒打錯字 */
export const unknownFields = (text: string) =>
  [...text.matchAll(/\{([^{}\n]*)\}/g)].map((m) => m[1]).filter((k) => !([...INLINE, ...BLOCKS] as string[]).includes(k));
