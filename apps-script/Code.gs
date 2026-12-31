/**
 * 東京跨年手札｜Google Sheets 雙向同步後端 (Google Apps Script)
 * v6.8：支援「日本現場記帳」I 欄受限 Google Drive 檔案收據連結、in-place 更新、重送防重複與強制驗證金鑰
 *
 * 部署方式：
 * 1. 打開你的 Google 試算表 → 上方選單「擴充功能」→「Apps Script」
 * 2. 把這整份程式碼貼上覆蓋原本內容並儲存 (Ctrl+S)
 * 3. 左側「專案設定」→「指令碼屬性」新增：
 *    - 屬性名稱：SYNC_API_TOKEN
 *    - 值：自訂至少 16 字元的隨機高強度金鑰（切勿寫進前端程式碼或公開倉庫）
 * 4. 右上角「部署」→「新增部署作業」→ 類型選「網頁應用程式」：
 *    - 執行身分：我
 *    - 誰可以存取：所有人（由 SYNC_API_TOKEN 嚴格驗證，未授權請求一律拒絕）
 * 5. 點「部署」並授權，將 `/exec` 網址與 SYNC_API_TOKEN 貼進手機 App 的 ⚙ 設定（只存本機）
 */

const SYNC_TOKEN_PROP_KEY_ = 'SYNC_API_TOKEN';
const IDEMPOTENCY_PROP_KEY_ = 'EXPENSE_IDEMPOTENCY_V1';
const IDEMPOTENCY_MAX_ENTRIES_ = 60;
const MIN_AUTH_TOKEN_LEN_ = 16;

function timingSafeEqual_(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || !sb || sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

function getConfiguredAuthToken_() {
  try {
    if (typeof PropertiesService !== 'undefined' && PropertiesService && PropertiesService.getScriptProperties) {
      return String(PropertiesService.getScriptProperties().getProperty(SYNC_TOKEN_PROP_KEY_) || '').trim();
    }
  } catch (e) {}
  return '';
}

function authorizeRequest_(e, body) {
  const expected = getConfiguredAuthToken_();
  if (!expected || expected.length < MIN_AUTH_TOKEN_LEN_) {
    return {
      ok: false,
      code: 'AUTH_NOT_CONFIGURED',
      error: '伺服器尚未設定同步驗證金鑰（SYNC_API_TOKEN），已拒絕存取'
    };
  }
  let provided = '';
  if (body && typeof body.authToken === 'string') {
    provided = body.authToken.trim();
  } else if (e && e.parameter && typeof e.parameter.token === 'string') {
    provided = e.parameter.token.trim();
  }
  if (!provided || !timingSafeEqual_(provided, expected)) {
    return {
      ok: false,
      code: 'UNAUTHORIZED',
      error: '未授權存取：缺少或無效的同步驗證金鑰'
    };
  }
  return { ok: true };
}

/**
 * 嚴格驗證 Google Drive 單一檔案 HTTPS 連結（或留空）。
 * - 允許：空字串，或 https://drive.google.com/file/d/<FILE_ID>(/view|/preview)?（可選安全參數 usp/resourcekey）
 * - 禁止：資料夾連結、http://、任意網域、/open?id=、/uc?id=、HTML/腳本字元、空白或多網址、錨點 #
 */
function validateReceiptUrl_(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return { valid: true, url: '' };
  if (s.length > 500) {
    return { valid: false, url: '', error: '收據連結過長，請確認為單一 Google Drive 檔案連結' };
  }
  if (/[\s<>"'`\\]/.test(s) || /[\x00-\x1f\x7f]/.test(s)) {
    return { valid: false, url: '', error: '收據連結含不允許的空白或特殊字元（禁止 HTML 或多筆連結）' };
  }
  if (s.indexOf('#') !== -1) {
    return { valid: false, url: '', error: '收據連結不可包含片段識別碼 (#)' };
  }
  if (/(?:\/drive\/.*folders\/|\/folders\/)/i.test(s)) {
    return { valid: false, url: '', error: '禁止貼上 Google Drive 資料夾連結，請改貼單一檔案連結' };
  }
  const m = s.match(/^https:\/\/drive\.google\.com\/(?:u\/\d+\/)?file\/d\/([A-Za-z0-9_-]{10,128})(?:\/(?:view|preview))?(?:\?([A-Za-z0-9_=&-]+))?$/);
  if (!m) {
    return { valid: false, url: '', error: '僅接受單一 Google Drive 檔案 HTTPS 連結（https://drive.google.com/file/d/.../view）或留空' };
  }
  const fileId = m[1];
  const queryStr = m[2] || '';
  let resourceKey = '';
  if (queryStr) {
    const parts = queryStr.split('&');
    const seen = {};
    for (let i = 0; i < parts.length; i++) {
      const kv = parts[i].split('=');
      if (kv.length !== 2) {
        return { valid: false, url: '', error: '收據連結參數格式不合法' };
      }
      const k = kv[0];
      const v = kv[1];
      if ((k !== 'usp' && k !== 'resourcekey') || seen[k] || !/^[A-Za-z0-9_-]{1,128}$/.test(v)) {
        return { valid: false, url: '', error: '收據連結包含未允許的查詢參數' };
      }
      seen[k] = true;
      if (k === 'resourcekey') resourceKey = v;
    }
  }
  const canonical = 'https://drive.google.com/file/d/' + fileId + '/view' + (resourceKey ? ('?resourcekey=' + resourceKey) : '');
  return { valid: true, url: canonical };
}

function readIdempotencyList_() {
  try {
    if (typeof PropertiesService !== 'undefined' && PropertiesService && PropertiesService.getScriptProperties) {
      const raw = PropertiesService.getScriptProperties().getProperty(IDEMPOTENCY_PROP_KEY_);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
      }
    }
  } catch (e) {}
  return [];
}

function writeIdempotencyList_(list) {
  try {
    if (typeof PropertiesService !== 'undefined' && PropertiesService && PropertiesService.getScriptProperties) {
      const trimmed = list.slice(-IDEMPOTENCY_MAX_ENTRIES_);
      PropertiesService.getScriptProperties().setProperty(IDEMPOTENCY_PROP_KEY_, JSON.stringify(trimmed));
    }
  } catch (e) {}
}

function findIdempotencyRecord_(key) {
  if (!key) return null;
  const list = readIdempotencyList_();
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i] && list[i].k === key) return list[i];
  }
  return null;
}

function saveIdempotencyRecord_(key, rec) {
  if (!key) return;
  const list = readIdempotencyList_().filter(function (x) { return x && x.k !== key; });
  list.push({
    k: key,
    row: Number(rec.row || 0),
    date: String(rec.date || '').trim(),
    item: String(rec.item || '').trim(),
    orig: Number(rec.orig || 0),
    receiptUrl: String(rec.receiptUrl || ''),
    ts: Date.now()
  });
  writeIdempotencyList_(list);
}

function withScriptLock_(fn) {
  let lock = null;
  try {
    if (typeof LockService !== 'undefined' && LockService && LockService.getScriptLock) {
      lock = LockService.getScriptLock();
      lock.waitLock(10000);
    }
  } catch (e) {
    return jsonOut_({ ok: false, error: '系統忙碌中，請稍後重試' });
  }
  try {
    return fn();
  } finally {
    if (lock) {
      try { lock.releaseLock(); } catch (e) {}
    }
  }
}

function buildTwdFormula_(rowNum) {
  return '=IF(D' + rowNum + '="JPY",ROUND(E' + rowNum + "*'費用記錄'!$I$6,2),E" + rowNum + ')';
}

function locateOnsiteExpenseRow_(sh, rowHint, expectedItem, expectedDate, expectedOrig) {
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return { row: -1, shifted: false };
  const targetRow = Number(rowHint || 0);
  const expItem = String(expectedItem || '').trim();
  const expDate = String(expectedDate || '').trim();
  const hasExpOrig = expectedOrig !== undefined && expectedOrig !== null && expectedOrig !== '' && !Number.isNaN(Number(expectedOrig));
  const expOrigNum = hasExpOrig ? Number(expectedOrig) : null;

  function matchesRow_(vals, strict) {
    const rDate = String(vals[0] || '').trim();
    const rItem = String(vals[1] || '').trim();
    const rOrig = Number(vals[4] || 0);
    if (expItem && rItem !== expItem) return false;
    if (!strict) return Boolean(expItem);
    if (expDate && rDate !== expDate) return false;
    if (hasExpOrig && rOrig !== expOrigNum) return false;
    return true;
  }

  if (targetRow >= 2 && targetRow <= lastRow) {
    const curVals = sh.getRange(targetRow, 1, 1, 8).getValues()[0];
    if (!expItem || matchesRow_(curVals, true)) {
      return { row: targetRow, shifted: false };
    }
  }

  if (!expItem) return { row: -1, shifted: false };
  const allRows = sh.getRange(2, 1, lastRow - 1, 8).getValues();
  // First pass: exact match on item + date + orig
  for (let i = 0; i < allRows.length; i++) {
    if (matchesRow_(allRows[i], true)) {
      return { row: i + 2, shifted: (i + 2) !== targetRow };
    }
  }
  // Second pass: fallback match on item name
  for (let i = 0; i < allRows.length; i++) {
    if (matchesRow_(allRows[i], false)) {
      return { row: i + 2, shifted: (i + 2) !== targetRow };
    }
  }
  return { row: -1, shifted: false };
}

function extractUrl_(richText, formula) {
  if (richText) {
    try {
      const direct = richText.getLinkUrl();
      if (direct) return direct;
      const runs = richText.getRuns();
      for (let i = 0; i < runs.length; i++) {
        const u = runs[i].getLinkUrl();
        if (u) return u;
      }
    } catch (e) {}
  }
  if (typeof formula === 'string' && formula) {
    const m = formula.match(/HYPERLINK\(\s*"([^"]+)"/i);
    if (m) return m[1];
  }
  return null;
}

function getSheetBundle_(ss, name) {
  const sh = ss.getSheetByName(name);
  if (!sh) return null;
  const lastRow = sh.getLastRow();
  const lastCol = sh.getLastColumn();
  if (lastRow < 1 || lastCol < 1) return { rows: [], formulas: [], rich: [] };
  const range = sh.getRange(1, 1, lastRow, lastCol);
  return {
    rows: range.getValues(),
    formulas: range.getFormulas(),
    rich: range.getRichTextValues()
  };
}

function buildTripData_(ss) {
  const data = {
    updatedAt: new Date().toISOString(),
    itinerary: [],
    shops: [],
    runs: [],
    expenses: [],
    shonan: [],
    onsiteExpenses: [],
    rate: 0.2075,
    prep: [],
    shopping: [],
    taxfree: [],
    promos: []
  };

  // 1. 每日行程 (A:F 主行程, H:K 想逛/景點/美食/體驗/衝浪, M:P 跑團/當地待辦)
  const itin = getSheetBundle_(ss, '每日行程');
  if (itin) {
    for (let i = 1; i < itin.rows.length; i++) {
      const r = itin.rows[i];
      const f = itin.formulas[i];
      const rt = itin.rich[i];
      const rowNum = i + 1;

      if (r[0] || r[2]) {
        data.itinerary.push({
          row: rowNum,
          date: String(r[0] || '').trim(),
          time: String(r[1] || '').trim(),
          title: String(r[2] || '').trim(),
          place: String(r[3] || '').trim(),
          status: String(r[4] || '').trim(),
          note: String(r[5] || '').trim(),
          link: extractUrl_(rt[5], f[5]) || extractUrl_(rt[3], f[3]) || extractUrl_(rt[2], f[2])
        });
      }
      if (r[8]) {
        data.shops.push({
          row: rowNum,
          done: r[7] === true,
          hasCheckbox: typeof r[7] === 'boolean',
          name: String(r[8] || '').trim(),
          note: String(r[9] || '').trim(),
          link: extractUrl_(rt[10], f[10]) || extractUrl_(rt[9], f[9]) || extractUrl_(rt[8], f[8])
        });
      }
      if (r[13]) {
        data.runs.push({
          row: rowNum,
          done: r[12] === true,
          hasCheckbox: typeof r[12] === 'boolean',
          name: String(r[13] || '').trim(),
          note: String(r[14] || '').trim(),
          link: extractUrl_(rt[15], f[15]) || extractUrl_(rt[14], f[14]) || extractUrl_(rt[13], f[13])
        });
      }
    }
  }

  // 2. 費用記錄 (A:F 行前預定, H:L 湘南與未計入)
  const exp = getSheetBundle_(ss, '費用記錄');
  if (exp) {
    if (exp.rows[5] && typeof exp.rows[5][8] === 'number' && exp.rows[5][8] > 0) {
      data.rate = exp.rows[5][8];
    }
    for (let i = 1; i < exp.rows.length; i++) {
      const r = exp.rows[i];
      const f = exp.formulas[i];
      const rt = exp.rich[i];
      const rowNum = i + 1;
      if (r[0]) {
        data.expenses.push({
          row: rowNum,
          item: String(r[0] || '').trim(),
          currency: String(r[1] || '').trim(),
          orig: r[2] === '' ? null : r[2],
          twd: r[3] === '' ? null : r[3],
          status: String(r[4] || '').trim(),
          note: String(r[5] || '').trim()
        });
      }
      if (r[7]) {
        data.shonan.push({
          row: rowNum,
          item: String(r[7] || '').trim(),
          jpy: r[8] === '' ? null : r[8],
          twd: r[9] === '' ? null : r[9],
          detail: String(r[10] || '').trim(),
          link: extractUrl_(rt[11], f[11])
        });
      }
    }
  }

  // 3. 日本現場記帳 (A:H 帳務不動, I 欄為受限 Drive 檔案收據連結)
  const onsite = getSheetBundle_(ss, '日本現場記帳');
  if (onsite) {
    for (let i = 1; i < onsite.rows.length; i++) {
      const r = onsite.rows[i];
      const f = onsite.formulas[i] || [];
      const rt = onsite.rich[i] || [];
      if (!r[1] && !r[4]) continue;
      const rawReceipt = extractUrl_(rt[8], f[8]) || String(r[8] || '').trim();
      const receiptCheck = validateReceiptUrl_(rawReceipt);
      data.onsiteExpenses.push({
        row: i + 1,
        id: 'sheet_' + (i + 1),
        date: String(r[0] || '').trim(),
        item: String(r[1] || '').trim(),
        cat: String(r[2] || '其他').trim(),
        currency: String(r[3] || 'JPY').trim(),
        orig: Number(r[4] || 0),
        twd: typeof r[5] === 'number' ? r[5] : null,
        pay: String(r[6] || '').trim(),
        note: String(r[7] || '').trim(),
        receiptUrl: receiptCheck.valid ? receiptCheck.url : ''
      });
    }
  }

  // 4. 去程準備清單
  const prep = getSheetBundle_(ss, '去程準備清單');
  if (prep) {
    for (let i = 1; i < prep.rows.length; i++) {
      const r = prep.rows[i];
      const f = prep.formulas[i];
      const rt = prep.rich[i];
      if (!r[2]) continue;
      const isSection = typeof r[0] !== 'boolean';
      data.prep.push({
        row: i + 1,
        is_section: isSection,
        done: r[0] === true,
        when: String(r[1] || '').trim(),
        item: String(r[2] || '').trim(),
        detail: String(r[3] || '').trim(),
        link: extractUrl_(rt[3], f[3]) || extractUrl_(rt[2], f[2])
      });
    }
  }

  // 5. 採買清單
  const shop = getSheetBundle_(ss, '採買清單');
  if (shop) {
    for (let i = 1; i < shop.rows.length; i++) {
      const r = shop.rows[i];
      const f = shop.formulas[i];
      const rt = shop.rich[i];
      if (!r[2]) continue;
      const isSection = typeof r[0] !== 'boolean';
      data.shopping.push({
        row: i + 1,
        is_section: isSection,
        done: r[0] === true,
        priority: String(r[1] || '').trim(),
        item: String(r[2] || '').trim(),
        price: String(r[3] || '').trim(),
        note: String(r[4] || '').trim(),
        link: extractUrl_(rt[5], f[5]) || extractUrl_(rt[4], f[4])
      });
    }
  }

  // 6. 日本退稅｜羽田
  const tf = getSheetBundle_(ss, '日本退稅｜羽田');
  if (tf) {
    for (let i = 1; i < tf.rows.length; i++) {
      const r = tf.rows[i];
      const f = tf.formulas[i];
      const rt = tf.rich[i];
      if (!r[2]) continue;
      data.taxfree.push({
        row: i + 1,
        done: r[0] === true,
        when: String(r[1] || '').trim(),
        item: String(r[2] || '').trim(),
        detail: String(r[3] || '').trim(),
        source: String(r[4] || '').trim(),
        link: extractUrl_(rt[4], f[4])
      });
    }
  }

  // 7. 熊本熊卡優惠
  const promos = getSheetBundle_(ss, '熊本熊卡優惠');
  if (promos) {
    for (let i = 2; i < promos.rows.length; i++) {
      const r = promos.rows[i];
      const f = promos.formulas[i];
      const rt = promos.rich[i];
      if (!r[1]) continue;
      data.promos.push({
        row: i + 1,
        period: String(r[0] || '').trim(),
        use: String(r[1] || '').trim(),
        offer: String(r[2] || '').trim(),
        condition: String(r[3] || '').trim(),
        howto: String(r[4] || '').trim(),
        note: String(r[5] || '').trim(),
        link_label: String(r[6] || '').trim(),
        link: extractUrl_(rt[6], f[6])
      });
    }
  }

  return data;
}

function doGet(e) {
  const auth = authorizeRequest_(e, null);
  if (!auth.ok) {
    return jsonOut_({ ok: false, code: auth.code, error: auth.error });
  }
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  return jsonOut_(buildTripData_(ss));
}

/**
 * 雙向寫回：強制驗證金鑰、列號位移自動校準、in-place 編輯與重送防重複
 */
function doPost(e) {
  try {
    const rawBody = (e && e.postData && typeof e.postData.contents === 'string') ? e.postData.contents : '{}';
    const body = JSON.parse(rawBody || '{}');
    const auth = authorizeRequest_(e, body);
    if (!auth.ok) {
      return jsonOut_({ ok: false, code: auth.code, error: auth.error });
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();

    if (body.action === 'getData') {
      return jsonOut_(buildTripData_(ss));
    }

    if (body.action === 'toggleCheck') {
      const sh = ss.getSheetByName(body.sheet);
      if (!sh) return jsonOut_({ ok: false, error: '找不到分頁：' + body.sheet });

      const col = Number(body.col);
      const nameCol = Number(body.nameCol);
      const expected = String(body.expectedName || '').trim();
      let targetRow = Number(body.row);
      let shifted = false;

      const currentText = targetRow >= 2 && targetRow <= sh.getLastRow()
        ? String(sh.getRange(targetRow, nameCol).getValue() || '').trim()
        : '';

      if (expected && currentText !== expected) {
        // 列號可能因上方插入或刪除列而位移 → 搜尋完全吻合的項目名稱
        const allNames = sh.getRange(1, nameCol, sh.getLastRow(), 1).getValues();
        let found = -1;
        for (let i = 1; i < allNames.length; i++) {
          if (String(allNames[i][0] || '').trim() === expected) {
            found = i + 1;
            break;
          }
        }
        if (found === -1) {
          return jsonOut_({ ok: false, error: '項目名稱已變更或移除，請重新同步清單' });
        }
        targetRow = found;
        shifted = true;
      }

      sh.getRange(targetRow, col).setValue(Boolean(body.value));
      return jsonOut_({ ok: true, actualRow: targetRow, shifted: shifted });
    }

    if (body.action === 'addExpense') {
      const receiptCheck = validateReceiptUrl_(body.receiptUrl);
      if (!receiptCheck.valid) {
        return jsonOut_({ ok: false, code: 'INVALID_RECEIPT_URL', error: receiptCheck.error });
      }
      const item = String(body.item || '').trim();
      const orig = Number(body.orig || 0);
      if (!item || !(orig > 0)) {
        return jsonOut_({ ok: false, error: '項目名稱與金額不可為空' });
      }

      return withScriptLock_(function () {
        let sh = ss.getSheetByName('日本現場記帳');
        if (!sh) {
          sh = ss.insertSheet('日本現場記帳');
          sh.getRange(1, 1, 1, 9).setValues([['日期', '項目', '類別', '幣別', '原幣金額', '折合台幣', '付款方式', '備註', '收據連結']]);
        }

        const dateStr = String(body.date || '').trim();
        const catStr = String(body.cat || '其他').trim();
        const curStr = String(body.currency || 'JPY').trim();
        const payStr = String(body.pay || '').trim();
        const noteStr = String(body.note || '').trim();
        const dedupeToken = String(body.clientId || body.requestId || '').trim();
        const dedupeKey = dedupeToken ? ('add:' + dedupeToken) : '';

        if (dedupeKey) {
          const prev = findIdempotencyRecord_(dedupeKey);
          if (prev) {
            const found = locateOnsiteExpenseRow_(sh, prev.row, prev.item, prev.date, prev.orig);
            if (found.row >= 2) {
              const existingAH = sh.getRange(found.row, 1, 1, 8).getValues()[0];
              const existingI = String(sh.getRange(found.row, 9).getValue() || '').trim();
              const ahChanged =
                String(existingAH[0] || '').trim() !== dateStr ||
                String(existingAH[1] || '').trim() !== item ||
                String(existingAH[2] || '其他').trim() !== catStr ||
                String(existingAH[3] || 'JPY').trim() !== curStr ||
                Number(existingAH[4] || 0) !== orig ||
                String(existingAH[6] || '').trim() !== payStr ||
                String(existingAH[7] || '').trim() !== noteStr;
              let updated = false;
              if (ahChanged) {
                sh.getRange(found.row, 1, 1, 9).setValues([[
                  dateStr, item, catStr, curStr, orig, buildTwdFormula_(found.row), payStr, noteStr, receiptCheck.url
                ]]);
                updated = true;
              } else if (existingI !== receiptCheck.url) {
                sh.getRange(found.row, 9).setValue(receiptCheck.url);
                updated = true;
              }
              saveIdempotencyRecord_(dedupeKey, { row: found.row, date: dateStr, item: item, orig: orig, receiptUrl: receiptCheck.url });
              return jsonOut_({ ok: true, row: found.row, deduped: true, updated: updated, receiptUrl: receiptCheck.url });
            }
          }
        }

        const nextRow = Math.max(2, sh.getLastRow() + 1);
        sh.getRange(nextRow, 1, 1, 9).setValues([[
          dateStr,
          item,
          catStr,
          curStr,
          orig,
          buildTwdFormula_(nextRow),
          payStr,
          noteStr,
          receiptCheck.url
        ]]);
        if (dedupeKey) {
          saveIdempotencyRecord_(dedupeKey, { row: nextRow, date: dateStr, item: item, orig: orig, receiptUrl: receiptCheck.url });
        }
        return jsonOut_({ ok: true, row: nextRow, receiptUrl: receiptCheck.url });
      });
    }

    if (body.action === 'updateExpense') {
      const receiptCheck = validateReceiptUrl_(body.receiptUrl);
      if (!receiptCheck.valid) {
        return jsonOut_({ ok: false, code: 'INVALID_RECEIPT_URL', error: receiptCheck.error });
      }
      const item = String(body.item || '').trim();
      const orig = Number(body.orig || 0);
      if (!item || !(orig > 0)) {
        return jsonOut_({ ok: false, error: '項目名稱與金額不可為空' });
      }

      return withScriptLock_(function () {
        const sh = ss.getSheetByName('日本現場記帳');
        if (!sh) return jsonOut_({ ok: false, error: '找不到日本現場記帳分頁' });

        const reqId = String(body.requestId || '').trim();
        const dedupeKey = reqId ? ('upd:' + reqId) : '';
        if (dedupeKey) {
          const prev = findIdempotencyRecord_(dedupeKey);
          if (prev) {
            return jsonOut_({ ok: true, row: prev.row, deduped: true, receiptUrl: prev.receiptUrl });
          }
        }

        const expectedItem = String(body.expectedItem || body.expectedName || '').trim();
        const expectedDate = String(body.expectedDate || '').trim();
        const expectedOrig = body.expectedOrig;
        const found = locateOnsiteExpenseRow_(sh, body.row, expectedItem, expectedDate, expectedOrig);
        if (found.row < 2) {
          return jsonOut_({ ok: false, error: '找不到要更新的記帳項目，請重新同步後再試' });
        }

        const targetRow = found.row;
        const dateStr = String(body.date || '').trim();
        const catStr = String(body.cat || '其他').trim();
        const curStr = String(body.currency || 'JPY').trim();
        const payStr = String(body.pay || '').trim();
        const noteStr = String(body.note || '').trim();

        const existingAH = sh.getRange(targetRow, 1, 1, 8).getValues()[0];
        const ahChanged =
          String(existingAH[0] || '').trim() !== dateStr ||
          String(existingAH[1] || '').trim() !== item ||
          String(existingAH[2] || '其他').trim() !== catStr ||
          String(existingAH[3] || 'JPY').trim() !== curStr ||
          Number(existingAH[4] || 0) !== orig ||
          String(existingAH[6] || '').trim() !== payStr ||
          String(existingAH[7] || '').trim() !== noteStr;

        if (ahChanged) {
          sh.getRange(targetRow, 1, 1, 9).setValues([[
            dateStr, item, catStr, curStr, orig, buildTwdFormula_(targetRow), payStr, noteStr, receiptCheck.url
          ]]);
        } else {
          // A:H 未變更時只寫入 I 欄，完全不動 A:H（含 F 欄公式）
          sh.getRange(targetRow, 9).setValue(receiptCheck.url);
        }

        if (dedupeKey) {
          saveIdempotencyRecord_(dedupeKey, { row: targetRow, date: dateStr, item: item, orig: orig, receiptUrl: receiptCheck.url });
        }
        return jsonOut_({ ok: true, row: targetRow, shifted: found.shifted, receiptUrl: receiptCheck.url });
      });
    }

    if (body.action === 'deleteExpense') {
      return withScriptLock_(function () {
        const sh = ss.getSheetByName('日本現場記帳');
        if (!sh) return jsonOut_({ ok: false, error: '找不到日本現場記帳分頁' });
        const expected = String(body.expectedName || '').trim();
        const found = locateOnsiteExpenseRow_(sh, body.row, expected, body.expectedDate || '', body.expectedOrig);
        if (found.row < 2) return jsonOut_({ ok: false, error: '找不到要刪除的記帳項目' });
        sh.deleteRow(found.row);
        return jsonOut_({ ok: true, deletedRow: found.row });
      });
    }

    return jsonOut_({ ok: false, error: '未知操作：' + body.action });
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err) });
  }
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
