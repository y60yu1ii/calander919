# 微行星聲樂藝術空間｜場地借用

- `/`：選日期與時段、即時試算費用、直接登記
- `/my`：借用者追蹤自己的時段、回報付款、取消未付款的借用
- `/admin`：總覽、日曆（拖拉改期、封鎖時段）、付款核對、訊息、寄信範本、Telegram 與日曆串接、設定

以 Cloudflare Workers、D1 與 Cron Triggers 執行；Google 日曆與寄信透過 Apps Script，以你自己的 Google 帳號運作。

## 規則

| 項目 | 內容 |
| --- | --- |
| 費用 | 平日 1000 元／時、假日（六日與國定假日）1200 元／時，後台可改 |
| 優惠 | 每滿 3 小時按 2 小時計；不足 3 小時的部分最多算 2 小時，所以 2.5 小時與 3 小時同價 |
| 付款 | 登記後保留 48 小時（可改），逾期未回報就釋出；已回報的不會自動釋出 |
| 信件 | 登記成功、回報付款、確認入帳、異動、取消、逾期、使用前 24 小時、使用前 1 小時 |

提醒由每 5 分鐘一次的排程寄出。未付款但仍保留的借用也會收到提醒，並附付款資訊。
在提醒時間點之後才登記或改期的，不再重複寄該封提醒。

## Google 日曆同步

- 每 5 分鐘同步一次，有人登記前也會先抓一次最新日曆。
- 在 Google 改期、改名或刪除網站建立的借用，會套用回網站；改期與刪除會寄信通知借用者。
- 在 Google 自行新增的行程會佔用時段；顯示狀態設為「有空」的不佔用。
- 寫到 Google 的只有活動名稱與時間，不含姓名、電話、Email、付款資料。

## 付款核對

借用者可在網頁填末五碼或上傳水單，也可以直接回信附上。照片與末五碼只是線索，**以銀行明細的實際入帳為準**，核對後在後台或 Telegram 按「確認入帳」。水單保留一年後自動刪除。

## 訊息與 Telegram

- 後台「串接」貼上 BotFather 給的 Token，再開啟機器人按「開始」即完成綁定。
- 新登記、付款回報、網頁留言與回信都會傳到 Telegram；在 Telegram「回覆」該則訊息，就會寄信給借用者。
- 借用者的回信由 Cloudflare Email Routing 收下（規則：回信地址 → 本 Worker），原信另外轉寄到管理者 Email。寄件人與登記的 Email 相同才會對應到借用。

## 多個日曆

後台「串接」可加入其他日曆 ID，它們的行程也會佔用時段。新登記一律寫入主要日曆。

## 首次部署

### 1. Apps Script

1. 用擁有場地日曆的 Google 帳號，在 <https://script.google.com> 建立**新的**專案。
2. 專案設定勾選「在編輯器中顯示 appsscript.json」，貼上 `gas/appsscript.json` 與 `gas/Code.gs`。
3. 專案設定 → 指令碼屬性，新增：
   - `CALENDAR_ID`：場地日曆 ID
   - `SECRET`：一段長亂數，可用 `openssl rand -hex 32` 產生
4. 在編輯器執行一次 `setup` 並完成授權，確認紀錄有列出行程數。
5. 部署 → 新增部署作業 → 網頁應用程式，執行身分選「我」，存取權選「所有人」，複製 `/exec` 結尾的網址。

之後修改 `Code.gs`，要在「管理部署作業」建立新版本才會生效。

### 2. Cloudflare

```sh
npm install
npx wrangler login
npx wrangler d1 create calander919     # 把 database_id 填進 wrangler.jsonc
npm run deploy
npx wrangler secret put ADMIN_PASSWORD # 請用夠長的密碼
npx wrangler secret put GAS_URL        # 上一步的 /exec 網址
npx wrangler secret put GAS_SECRET     # 與 SECRET 相同
```

### 3. 後台

登入 `/admin` → 設定：填匯款帳號、管理者 Email、開放時間，再按「寄測試信給管理者」與日曆頁的「同步 Google 日曆」。
現有 Google 日曆的行程會在第一次同步時自動帶入。

確認無誤後，請到 Apps Script 停用舊網站使用的部署；舊網址不需密碼就能建立行程。

## 開發

```sh
npm run dev        # 後台密碼寫在 .dev.vars：ADMIN_PASSWORD=...
npm test           # 計費單元測試與整合測試（Google 端為模擬）
```

每年底到後台「國定假日」匯入下一年度。一般 Gmail 帳號的 Apps Script 每天約可寄給 100 位收件人。
