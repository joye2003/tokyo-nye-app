import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import http from 'node:http';

const ROOT = path.resolve(import.meta.dirname, '..');
const CODE_GS_SRC = fs.readFileSync(path.join(ROOT, 'apps-script/Code.gs'), 'utf8');
const INDEX_HTML_SRC = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const SW_JS_SRC = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
const STYLES_CSS_SRC = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');

const VALID_TOKEN = 'test-mock-sync-token-2026-secure-01';
const VALID_DRIVE_URL_1 = 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view';
const VALID_DRIVE_URL_2 = 'https://drive.google.com/file/d/9ZyXwVuTsRqPoNmLkJiHgFeDcBa/view?usp=drivesdk';
const VALID_DRIVE_URL_2_CANON = 'https://drive.google.com/file/d/9ZyXwVuTsRqPoNmLkJiHgFeDcBa/view';
const VALID_DRIVE_URL_RK = 'https://drive.google.com/u/0/file/d/1MockReceiptFileId_987654321/preview?usp=sharing&resourcekey=0-RkAbCdEf99';
const VALID_DRIVE_URL_RK_CANON = 'https://drive.google.com/file/d/1MockReceiptFileId_987654321/view?resourcekey=0-RkAbCdEf99';

// ---- Mock Google Apps Script Environment (in-memory, zero live Sheet access) ----
function createMockSheet(name, initialRows, initialFormulas = null) {
  const rows = initialRows.map(r => [...r]);
  const formulas = initialFormulas
    ? initialFormulas.map(r => [...r])
    : rows.map(r => r.map(v => (typeof v === 'string' && v.startsWith('=') ? v : '')));
  const writeLog = [];

  function ensureSize(rCount, cCount) {
    while (rows.length < rCount) {
      rows.push([]);
      formulas.push([]);
    }
    for (let i = 0; i < rows.length; i++) {
      while (rows[i].length < cCount) {
        rows[i].push('');
        formulas[i].push('');
      }
    }
  }

  function evalFormulaIfTwd(rowIdx, colIdx, val) {
    if (colIdx === 5 && typeof val === 'string' && val.startsWith('=IF(D')) {
      const cur = String(rows[rowIdx][3] || 'JPY').trim();
      const orig = Number(rows[rowIdx][4] || 0);
      return cur === 'JPY' ? Math.round(orig * 0.2075 * 100) / 100 : orig;
    }
    return val;
  }

  return {
    name,
    rows,
    formulas,
    writeLog,
    getLastRow() {
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i].some(v => v !== '' && v !== null && v !== undefined)) return i + 1;
      }
      return 0;
    },
    getLastColumn() {
      let max = 0;
      for (const r of rows) {
        for (let c = r.length - 1; c >= 0; c--) {
          if (r[c] !== '' && r[c] !== null && r[c] !== undefined) {
            max = Math.max(max, c + 1);
            break;
          }
        }
      }
      return max;
    },
    getRange(row, col, numRows = 1, numCols = 1) {
      return {
        getValues() {
          const out = [];
          for (let r = 0; r < numRows; r++) {
            const rr = rows[row - 1 + r] || [];
            const line = [];
            for (let c = 0; c < numCols; c++) {
              line.push(rr[col - 1 + c] === undefined ? '' : rr[col - 1 + c]);
            }
            out.push(line);
          }
          return out;
        },
        getValue() {
          const rr = rows[row - 1] || [];
          return rr[col - 1] === undefined ? '' : rr[col - 1];
        },
        getFormulas() {
          const out = [];
          for (let r = 0; r < numRows; r++) {
            const ff = formulas[row - 1 + r] || [];
            const line = [];
            for (let c = 0; c < numCols; c++) {
              line.push(ff[col - 1 + c] === undefined ? '' : ff[col - 1 + c]);
            }
            out.push(line);
          }
          return out;
        },
        getRichTextValues() {
          const out = [];
          for (let r = 0; r < numRows; r++) {
            const line = [];
            for (let c = 0; c < numCols; c++) {
              line.push({ getLinkUrl: () => null, getRuns: () => [] });
            }
            out.push(line);
          }
          return out;
        },
        setValues(vals) {
          ensureSize(row - 1 + numRows, col - 1 + numCols);
          writeLog.push({ op: 'setValues', row, col, numRows, numCols });
          for (let r = 0; r < numRows; r++) {
            for (let c = 0; c < numCols; c++) {
              const rawVal = vals[r][c];
              if (typeof rawVal === 'string' && rawVal.startsWith('=')) {
                formulas[row - 1 + r][col - 1 + c] = rawVal;
                rows[row - 1 + r][col - 1 + c] = evalFormulaIfTwd(row - 1 + r, col - 1 + c, rawVal);
              } else {
                formulas[row - 1 + r][col - 1 + c] = '';
                rows[row - 1 + r][col - 1 + c] = rawVal;
              }
            }
          }
        },
        setValue(val) {
          ensureSize(row, col);
          writeLog.push({ op: 'setValue', row, col });
          if (typeof val === 'string' && val.startsWith('=')) {
            formulas[row - 1][col - 1] = val;
            rows[row - 1][col - 1] = evalFormulaIfTwd(row - 1, col - 1, val);
          } else {
            formulas[row - 1][col - 1] = '';
            rows[row - 1][col - 1] = val;
          }
        }
      };
    },
    deleteRow(rowNum) {
      writeLog.push({ op: 'deleteRow', row: rowNum });
      rows.splice(rowNum - 1, 1);
      formulas.splice(rowNum - 1, 1);
    },
    insertRowBefore(rowNum, values) {
      rows.splice(rowNum - 1, 0, [...values]);
      formulas.splice(rowNum - 1, 0, values.map(v => (typeof v === 'string' && v.startsWith('=') ? v : '')));
    }
  };
}

function createGasHarness({ token = VALID_TOKEN } = {}) {
  const propsStore = new Map();
  if (token) propsStore.set('SYNC_API_TOKEN', token);

  const sheets = new Map();
  sheets.set('每日行程', createMockSheet('每日行程', [
    ['日期', '時間', '項目', '地點', '狀態', '備註', '', '逛過', '商店', '說明', '連結', '', '想去', '跑團', '說明', '連結'],
    ['12/31 四', '14:00', '入住 Do-C 五反田', '五反田', '已確認', 'Mock 行程', '', false, 'Mock 選物店', '澀谷', '', '', false, 'Mock 跑團', '代代木', '']
  ]));
  sheets.set('費用記錄', createMockSheet('費用記錄', [
    ['項目', '幣別', '原幣', '台幣', '狀態', '備註', '', '湘南項目', '日幣', '台幣', '說明', '連結'],
    ['總計', 'TWD', 25000, 25000, '', '', '', '衝浪板租借', 5000, 1038, '', ''],
    ['自理餐飲預算', 'TWD', 5000, 5000, '預算上限', '', '', '', '', '', '', ''],
    ['市區交通預算', 'JPY', 5600, 1162, '預算上限', '', '', '', '', '', '', ''],
    ['', '', '', '', '', '', '', '', '', '', '', ''],
    ['', '', '', '', '', '', '', '參考匯率', 0.2075, '', '', '']
  ]));
  sheets.set('日本現場記帳', createMockSheet(
    '日本現場記帳',
    [
      ['日期', '項目', '類別', '幣別', '原幣金額', '折合台幣', '付款方式', '備註', '收據連結'],
      ['行前', 'Mock 相機配件', '購物', 'JPY', 12000, 2490, '日圓現金', '來自採買清單', ''],
      ['12/31', 'Mock Skyliner', '交通', 'JPY', 2580, 535.35, '熊本熊實體卡', '機場接駁 [額外]', '']
    ],
    [
      ['', '', '', '', '', '', '', '', ''],
      ['', '', '', '', '', '=IF(D2="JPY",ROUND(E2*\'費用記錄\'!$I$6,2),E2)', '', '', ''],
      ['', '', '', '', '', '=IF(D3="JPY",ROUND(E3*\'費用記錄\'!$I$6,2),E3)', '', '', '']
    ]
  ));
  sheets.set('去程準備清單', createMockSheet('去程準備清單', [
    ['完成', '時機', '項目', '細節'],
    [false, '出發前', 'Mock 護照確認', '有效期限 6 個月以上']
  ]));
  sheets.set('採買清單', createMockSheet('採買清單', [
    ['買了', '優先', '項目', '參考價', '備註', '連結'],
    [false, '高', 'Mock 藥妝', '¥1,500', '澀谷', '']
  ]));
  sheets.set('日本退稅｜羽田', createMockSheet('日本退稅｜羽田', [
    ['完成', '時機', '項目', '細節', '來源'],
    [false, '離境前', 'Mock 羽田海關確認', 'T3 3F', '']
  ]));
  sheets.set('熊本熊卡優惠', createMockSheet('熊本熊卡優惠', [
    ['期間', '用途', '優惠', '條件', '怎麼用', '備註', '標籤'],
    ['', '', '', '', '', '', ''],
    ['12/31 前', '指定店', '最高 8.5%', '登錄', '刷實體卡', '', '活動頁']
  ]));

  let lockCount = 0;
  const sandbox = {
    SpreadsheetApp: {
      getActiveSpreadsheet() {
        return {
          getSheetByName(name) { return sheets.get(name) || null; },
          insertSheet(name) {
            const s = createMockSheet(name, []);
            sheets.set(name, s);
            return s;
          }
        };
      }
    },
    PropertiesService: {
      getScriptProperties() {
        return {
          getProperty(k) { return propsStore.has(k) ? propsStore.get(k) : null; },
          setProperty(k, v) { propsStore.set(k, String(v)); }
        };
      }
    },
    LockService: {
      getScriptLock() {
        return {
          waitLock() { lockCount++; },
          releaseLock() { lockCount = Math.max(0, lockCount - 1); }
        };
      }
    },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput(str) {
        return {
          _text: str,
          setMimeType() { return this; },
          getContent() { return this._text; }
        };
      }
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(CODE_GS_SRC, sandbox);

  function callGet(params = {}) {
    const out = sandbox.doGet({ parameter: params });
    return JSON.parse(out.getContent());
  }
  function callPost(payload) {
    const out = sandbox.doPost({ postData: { contents: JSON.stringify(payload) } });
    return JSON.parse(out.getContent());
  }

  return { sandbox, sheets, propsStore, callGet, callPost, getLockCount: () => lockCount };
}

// ---- Mock Frontend Harness (executes real inline <script> from index.html) ----
function createFrontendHarness(gasHarness, { apiUrl = 'https://script.google.com/macros/s/mock/exec', syncToken = VALID_TOKEN, online = true, fetchInterceptor = null } = {}) {
  const scriptMatches = [...INDEX_HTML_SRC.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scriptMatches.length > 0, 'index.html should contain main inline script');
  const mainScript = scriptMatches[scriptMatches.length - 1][1];

  const storageMap = new Map();
  if (apiUrl) storageMap.set('tokyo_nye_api_url_v1', apiUrl);
  if (syncToken) storageMap.set('tokyo_nye_sync_token_v1', syncToken);

  const elements = new Map();
  function makeEl(id, extra = {}) {
    const classes = new Set(extra.classes || []);
    const el = {
      id,
      value: extra.value ?? '',
      checked: extra.checked ?? true,
      textContent: '',
      innerHTML: '',
      src: '',
      href: '',
      className: '',
      dataset: extra.dataset || {},
      classList: {
        add(...c) { c.forEach(x => classes.add(x)); },
        remove(...c) { c.forEach(x => classes.delete(x)); },
        contains(c) { return classes.has(c); }
      },
      querySelector() { return null; },
      focus() {},
      click() {},
      scrollIntoView() {}
    };
    elements.set(id, el);
    return el;
  }

  // Register all DOM elements touched by index.html
  [
    'boarding-hdr-btn', 'sync-btn', 'sync-label', 'sync-dot', 'main-content',
    'pocket-bar-wrap', 'pocket-modal', 'pocket-modal-body',
    'toast', 'toast-msg', 'toast-tag',
    'settings-modal', 'api-url-input', 'sync-token-input', 'gemini-key-input',
    'doc-modal', 'doc-leg', 'doc-title', 'doc-url', 'doc-note',
    'vault-pass-modal', 'vault-pass-input', 'vault-remember',
    'offline-add-modal', 'offline-file-input', 'offline-file-leg', 'offline-file-title',
    'viewer-modal', 'viewer-title', 'viewer-ext-link', 'viewer-body',
    'receipt-cam-input',
    'expense-modal', 'exp-modal-title', 'exp-modal-sub', 'exp-photo-wrap', 'exp-photo-thumb', 'exp-photo-status',
    'exp-date', 'exp-cat', 'exp-item', 'exp-cur', 'exp-amt', 'exp-twd-preview',
    'exp-pay', 'exp-note', 'exp-receipt-url', 'exp-receipt-err',
    'exp-pool-hint', 'exp-trans-pool-wrap', 'exp-trans-pool', 'exp-save-btn', 'exp-skip-btn',
    'nav-choice-modal', 'nav-modal-title', 'nav-modal-map', 'nav-modal-ref', 'nav-modal-copy'
  ].forEach(id => makeEl(id));
  elements.get('exp-date').value = '12/31';
  elements.get('exp-cat').value = '餐飲';
  elements.get('exp-cur').value = 'JPY';
  elements.get('exp-pay').value = '熊本熊實體卡';
  elements.get('exp-trans-pool').checked = true;

  const networkLog = [];
  const navigatorObj = { onLine: online };
  const windowListeners = new Map();

  async function mockFetch(url, opts = {}) {
    const method = (opts.method || 'GET').toUpperCase();
    const parsedBody = opts.body ? JSON.parse(opts.body) : null;
    const entry = { url, method, action: parsedBody ? parsedBody.action : 'GET', body: parsedBody };
    networkLog.push(entry);

    if (fetchInterceptor) {
      const intercepted = await fetchInterceptor(entry, () => executeAgainstGas(entry));
      if (intercepted !== undefined) return intercepted;
    }
    return executeAgainstGas(entry);
  }

  function executeAgainstGas(entry) {
    let data;
    if (entry.method === 'POST') {
      data = gasHarness.callPost(entry.body || {});
    } else {
      const u = new URL(entry.url);
      const params = {};
      u.searchParams.forEach((v, k) => { params[k] = v; });
      data = gasHarness.callGet(params);
    }
    return {
      ok: true,
      status: 200,
      async json() { return data; }
    };
  }

  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    Promise,
    Error,
    RegExp,
    URL,
    URLSearchParams,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout: (fn) => { return 1; },
    clearTimeout: () => {},
    navigator: navigatorObj,
    location: { search: '', origin: 'https://joye2003.github.io', reload() {} },
    CSS: { escape: s => s },
    localStorage: {
      getItem(k) { return storageMap.has(k) ? storageMap.get(k) : null; },
      setItem(k, v) { storageMap.set(k, String(v)); },
      removeItem(k) { storageMap.delete(k); }
    },
    indexedDB: {
      open() {
        const req = {};
        return req;
      }
    },
    document: {
      visibilityState: 'visible',
      getElementById(id) { return elements.get(id) || null; },
      querySelectorAll() { return []; },
      addEventListener() {},
      createElement() { return { click() {}, getContext() { return { drawImage() {} }; } }; }
    },
    window: null,
    fetch: mockFetch
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = (ev, fn) => {
    if (!windowListeners.has(ev)) windowListeners.set(ev, []);
    windowListeners.get(ev).push(fn);
  };

  vm.createContext(sandbox);
  // Prevent immediate boot syncFromSheet(false) from racing with test setup; tests invoke syncFromSheet explicitly
  const patchedScript = mainScript.replace(/syncFromSheet\(false\);\s*loadLocalVaultDocs\(\);\s*loadReceiptsMap\(\);/, '/* controlled by test harness */');
  vm.runInContext(patchedScript, sandbox);

  // Expose top-level let bindings for assertions
  vm.runInContext(`
    globalThis.__inspect = () => ({
      TRIP,
      pendingOps,
      state,
      LAST_RAW_DATA
    });
    globalThis.__setPendingOps = (ops) => { pendingOps = ops; savePendingOps(); };
  `, sandbox);

  return {
    sandbox,
    elements,
    storageMap,
    networkLog,
    navigatorObj,
    setFetchInterceptor(fn) { fetchInterceptor = fn; },
    inspect: () => sandbox.__inspect(),
    emitWindowEvent(name) {
      for (const fn of (windowListeners.get(name) || [])) fn({});
    }
  };
}

// =========================================================================
// 1. STRICT DRIVE FILE URL VALIDATION TESTS (Apps Script + Frontend parity)
// =========================================================================
test('URL validation accepts blank and valid Drive file HTTPS URLs and rejects folder/arbitrary/HTTP/HTML URLs', () => {
  const gas = createGasHarness();
  const fe = createFrontendHarness(gas);

  const validCases = [
    ['', ''],
    ['   ', ''],
    [VALID_DRIVE_URL_1, VALID_DRIVE_URL_1],
    [VALID_DRIVE_URL_2, VALID_DRIVE_URL_2_CANON],
    ['https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz', VALID_DRIVE_URL_1],
    ['https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/preview', VALID_DRIVE_URL_1],
    [VALID_DRIVE_URL_RK, VALID_DRIVE_URL_RK_CANON]
  ];

  for (const [input, expected] of validCases) {
    const gRes = gas.sandbox.validateReceiptUrl_(input);
    const fRes = fe.sandbox.validateReceiptUrl(input);
    assert.equal(gRes.valid, true, `GAS should accept: ${input}`);
    assert.equal(fRes.valid, true, `Frontend should accept: ${input}`);
    assert.equal(gRes.url, expected);
    assert.equal(fRes.url, expected);
  }

  const invalidCases = [
    'https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUv',
    'https://drive.google.com/drive/u/0/folders/1AbCdEfGhIjKlMnOpQrStUv',
    'https://drive.google.com/folders/1AbCdEfGhIjKlMnOpQrStUv',
    'https://drive.google.com/open?id=1AbCdEfGhIjKlMnOpQrStUv',
    'https://drive.google.com/uc?id=1AbCdEfGhIjKlMnOpQrStUv',
    'http://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view',
    'https://example.com/receipt.jpg',
    'https://drive.google.com.evil.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view',
    'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/edit',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    '<script>alert(1)</script>',
    '<a href="https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view">x</a>',
    'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view" onclick="alert(1)',
    'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view#<img src=x onerror=alert(1)>',
    'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view https://drive.google.com/file/d/9ZyXwVuTsRqPoNmLkJiHgFeDcBa/view',
    'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view?evil=1',
    'https://drive.google.com/file/d/short/view'
  ];

  for (const bad of invalidCases) {
    const gRes = gas.sandbox.validateReceiptUrl_(bad);
    const fRes = fe.sandbox.validateReceiptUrl(bad);
    assert.equal(gRes.valid, false, `GAS must reject: ${bad}`);
    assert.equal(fRes.valid, false, `Frontend must reject: ${bad}`);
    assert.equal(gRes.url, '');
    assert.equal(fRes.url, '');
  }
});

// =========================================================================
// 2. UNAUTHORIZED READ & WRITE REJECTION (Fail-Closed Auth)
// =========================================================================
test('Apps Script rejects unauthorized GET/POST and fails closed when SYNC_API_TOKEN is missing', () => {
  // 2a. Server without SYNC_API_TOKEN configured -> fail-closed
  const unconfigured = createGasHarness({ token: '' });
  const r1 = unconfigured.callGet({});
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'AUTH_NOT_CONFIGURED');
  assert.equal(r1.onsiteExpenses, undefined);

  const r2 = unconfigured.callPost({ action: 'getData', authToken: 'anything' });
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'AUTH_NOT_CONFIGURED');
  assert.equal(r2.onsiteExpenses, undefined);

  // 2b. Server with SYNC_API_TOKEN configured
  const gas = createGasHarness({ token: VALID_TOKEN });
  // Put a mock receipt URL on row 2 directly to prove it is never leaked on unauthorized calls
  gas.sheets.get('日本現場記帳').getRange(2, 9).setValue(VALID_DRIVE_URL_1);

  const noTokenGet = gas.callGet({});
  assert.equal(noTokenGet.ok, false);
  assert.equal(noTokenGet.code, 'UNAUTHORIZED');
  assert.equal(JSON.stringify(noTokenGet).includes('drive.google.com'), false);

  const wrongTokenGet = gas.callGet({ token: 'wrong-token-12345678' });
  assert.equal(wrongTokenGet.ok, false);
  assert.equal(wrongTokenGet.code, 'UNAUTHORIZED');
  assert.equal(JSON.stringify(wrongTokenGet).includes('drive.google.com'), false);

  const noTokenPostRead = gas.callPost({ action: 'getData' });
  assert.equal(noTokenPostRead.ok, false);
  assert.equal(noTokenPostRead.code, 'UNAUTHORIZED');
  assert.equal(JSON.stringify(noTokenPostRead).includes('drive.google.com'), false);

  const rowCountBefore = gas.sheets.get('日本現場記帳').getLastRow();
  const wrongTokenWrite = gas.callPost({
    action: 'addExpense',
    authToken: 'wrong-token-12345678',
    date: '1/1',
    item: 'Unauthorized Item',
    cat: '餐飲',
    currency: 'JPY',
    orig: 999,
    pay: '日圓現金',
    note: '',
    receiptUrl: VALID_DRIVE_URL_1
  });
  assert.equal(wrongTokenWrite.ok, false);
  assert.equal(wrongTokenWrite.code, 'UNAUTHORIZED');
  assert.equal(gas.sheets.get('日本現場記帳').getLastRow(), rowCountBefore);

  // Authorized GET & POST getData both return validated receiptUrl
  const authGet = gas.callGet({ token: VALID_TOKEN });
  assert.equal(authGet.onsiteExpenses[0].receiptUrl, VALID_DRIVE_URL_1);

  const authPost = gas.callPost({ action: 'getData', authToken: VALID_TOKEN });
  assert.equal(authPost.onsiteExpenses[0].receiptUrl, VALID_DRIVE_URL_1);
});

// =========================================================================
// 3. BACKEND CREATE, IN-PLACE EDIT, A:H INVARIANTS, AND RETRY DEDUP
// =========================================================================
test('Apps Script addExpense & updateExpense sync Column I in-place, preserve A:H, and deduplicate retries', () => {
  const gas = createGasHarness();
  const sh = gas.sheets.get('日本現場記帳');
  assert.equal(sh.getLastRow(), 3);

  // 3a. Create with blank receiptUrl
  const addBlank = gas.callPost({
    action: 'addExpense',
    authToken: VALID_TOKEN,
    clientId: 'loc_blank_1',
    requestId: 'add_blank_1',
    date: '12/31',
    item: 'Mock 烏龍麵',
    cat: '餐飲',
    currency: 'JPY',
    orig: 850,
    pay: '日圓現金',
    note: '五反田',
    receiptUrl: ''
  });
  assert.equal(addBlank.ok, true);
  assert.equal(addBlank.row, 4);
  assert.equal(addBlank.receiptUrl, '');
  assert.equal(sh.getLastRow(), 4);

  // 3b. Create with valid Drive file URL + network retry dedup
  const addPayload = {
    action: 'addExpense',
    authToken: VALID_TOKEN,
    clientId: 'loc_valid_2',
    requestId: 'add_valid_2',
    date: '1/1',
    item: 'Mock 拉麵',
    cat: '餐飲',
    currency: 'JPY',
    orig: 1200,
    pay: '熊本熊實體卡',
    note: '新宿',
    receiptUrl: VALID_DRIVE_URL_2
  };
  const firstAdd = gas.callPost(addPayload);
  assert.equal(firstAdd.ok, true);
  assert.equal(firstAdd.row, 5);
  assert.equal(firstAdd.receiptUrl, VALID_DRIVE_URL_2_CANON);
  assert.equal(sh.getLastRow(), 5);

  // Retry exact same addExpense twice (simulating lost HTTP responses) -> ZERO duplicates!
  const retry1 = gas.callPost(addPayload);
  const retry2 = gas.callPost(addPayload);
  assert.equal(retry1.ok, true);
  assert.equal(retry1.deduped, true);
  assert.equal(retry1.row, 5);
  assert.equal(retry2.ok, true);
  assert.equal(retry2.deduped, true);
  assert.equal(retry2.row, 5);
  assert.equal(sh.getLastRow(), 5, 'Retries must NOT append duplicate rows');

  // 3c. Reject invalid / folder / HTML receiptUrl on create and edit
  for (const bad of [
    'https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQr',
    'https://evil.example/receipt.png',
    '<script>alert(1)</script>'
  ]) {
    const badAdd = gas.callPost({
      action: 'addExpense',
      authToken: VALID_TOKEN,
      clientId: 'loc_bad_' + bad.length,
      date: '1/1',
      item: 'Bad Receipt',
      cat: '餐飲',
      currency: 'JPY',
      orig: 500,
      pay: '日圓現金',
      note: '',
      receiptUrl: bad
    });
    assert.equal(badAdd.ok, false);
    assert.equal(badAdd.code, 'INVALID_RECEIPT_URL');
    assert.equal(sh.getLastRow(), 5);
  }

  // 3d. Edit ONLY receiptUrl on existing row 4 -> MUST touch ONLY Column I, leaving A:H & F formula untouched!
  const row4AHBefore = sh.getRange(4, 1, 1, 8).getValues()[0];
  const row4FormulaBefore = sh.getRange(4, 6).getFormulas()[0][0];
  sh.writeLog.length = 0;

  const updReceiptOnly = gas.callPost({
    action: 'updateExpense',
    authToken: VALID_TOKEN,
    requestId: 'upd_row4_receipt_1',
    row: 4,
    expectedDate: '12/31',
    expectedItem: 'Mock 烏龍麵',
    expectedOrig: 850,
    date: '12/31',
    item: 'Mock 烏龍麵',
    cat: '餐飲',
    currency: 'JPY',
    orig: 850,
    pay: '日圓現金',
    note: '五反田',
    receiptUrl: VALID_DRIVE_URL_1
  });
  assert.equal(updReceiptOnly.ok, true);
  assert.equal(updReceiptOnly.row, 4);
  assert.equal(sh.getLastRow(), 5, 'updateExpense must NOT append');
  assert.deepEqual(sh.getRange(4, 1, 1, 8).getValues()[0], row4AHBefore, 'A:H must remain byte-for-byte unchanged');
  assert.equal(sh.getRange(4, 6).getFormulas()[0][0], row4FormulaBefore, 'Column F formula must remain intact');
  assert.equal(sh.getRange(4, 9).getValue(), VALID_DRIVE_URL_1);
  assert.deepEqual(sh.writeLog, [{ op: 'setValue', row: 4, col: 9 }], 'Only Column I should be written when A:H unchanged');

  // 3e. Retry same updateExpense -> deduped, no duplicate write
  sh.writeLog.length = 0;
  const updRetry = gas.callPost({
    action: 'updateExpense',
    authToken: VALID_TOKEN,
    requestId: 'upd_row4_receipt_1',
    row: 4,
    expectedDate: '12/31',
    expectedItem: 'Mock 烏龍麵',
    expectedOrig: 850,
    date: '12/31',
    item: 'Mock 烏龍麵',
    cat: '餐飲',
    currency: 'JPY',
    orig: 850,
    pay: '日圓現金',
    note: '五反田',
    receiptUrl: VALID_DRIVE_URL_1
  });
  assert.equal(updRetry.ok, true);
  assert.equal(updRetry.deduped, true);
  assert.equal(sh.writeLog.length, 0);

  // 3f. Clear receiptUrl back to blank + edit amount in-place (no append!)
  const updClear = gas.callPost({
    action: 'updateExpense',
    authToken: VALID_TOKEN,
    requestId: 'upd_row4_clear_2',
    row: 4,
    expectedDate: '12/31',
    expectedItem: 'Mock 烏龍麵',
    expectedOrig: 850,
    date: '12/31',
    item: 'Mock 烏龍麵',
    cat: '餐飲',
    currency: 'JPY',
    orig: 950,
    pay: '日圓現金',
    note: '五反田',
    receiptUrl: ''
  });
  assert.equal(updClear.ok, true);
  assert.equal(updClear.row, 4);
  assert.equal(sh.getLastRow(), 5);
  assert.equal(sh.getRange(4, 5).getValue(), 950);
  assert.equal(sh.getRange(4, 9).getValue(), '');
  assert.equal(sh.getRange(4, 6).getFormulas()[0][0], '=IF(D4="JPY",ROUND(E4*\'費用記錄\'!$I$6,2),E4)');

  // 3g. Row-shift calibration on updateExpense
  sh.insertRowBefore(2, ['行前', 'Inserted Above', '其他', 'JPY', 100, 20.75, '日圓現金', '', '']);
  // Old row 5 (Mock 拉麵) shifted down to row 6
  const updShifted = gas.callPost({
    action: 'updateExpense',
    authToken: VALID_TOKEN,
    requestId: 'upd_shifted_1',
    row: 5,
    expectedDate: '1/1',
    expectedItem: 'Mock 拉麵',
    expectedOrig: 1200,
    date: '1/1',
    item: 'Mock 拉麵',
    cat: '餐飲',
    currency: 'JPY',
    orig: 1200,
    pay: '熊本熊實體卡',
    note: '新宿',
    receiptUrl: VALID_DRIVE_URL_RK
  });
  assert.equal(updShifted.ok, true);
  assert.equal(updShifted.shifted, true);
  assert.equal(updShifted.row, 6);
  assert.equal(sh.getLastRow(), 6, 'Row-shifted update must NOT append');
  assert.equal(sh.getRange(6, 9).getValue(), VALID_DRIVE_URL_RK_CANON);

  // 3h. Non-existent item update -> rejected, NEVER appends
  const missingUpd = gas.callPost({
    action: 'updateExpense',
    authToken: VALID_TOKEN,
    requestId: 'upd_missing_1',
    row: 99,
    expectedDate: '1/5',
    expectedItem: '不存在的項目',
    expectedOrig: 500,
    date: '1/5',
    item: '不存在的項目',
    cat: '餐飲',
    currency: 'JPY',
    orig: 500,
    pay: '日圓現金',
    note: '',
    receiptUrl: VALID_DRIVE_URL_1
  });
  assert.equal(missingUpd.ok, false);
  assert.equal(sh.getLastRow(), 6);

  // 3i. Sheet-injected malicious HTML / folder link in Column I is sanitized on readback
  sh.getRange(2, 9).setValue('<script>alert("xss")</script>');
  sh.getRange(3, 9).setValue('https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQr');
  const readback = gas.callPost({ action: 'getData', authToken: VALID_TOKEN });
  assert.equal(readback.onsiteExpenses[0].receiptUrl, '');
  assert.equal(readback.onsiteExpenses[1].receiptUrl, '');
  assert.equal(readback.onsiteExpenses[4].receiptUrl, VALID_DRIVE_URL_RK_CANON);
  assert.equal(gas.getLockCount(), 0);
});

// =========================================================================
// 4. FRONTEND END-TO-END: CREATE, EDIT, OFFLINE QUEUE, PUSH-BEFORE-PULL,
//    RETRY DEDUP, UI RENDERING (NO THUMBNAILS), BUDGET INVARIANTS, AUTH
// =========================================================================
test('Frontend end-to-end: online CRUD, invalid input rejection, safe UI rendering, no thumbnail preloading', async () => {
  const gas = createGasHarness();
  const fe = createFrontendHarness(gas);

  await fe.sandbox.syncFromSheet(false);
  const { TRIP: initialTrip } = fe.inspect();
  assert.equal(initialTrip.onsiteExpenses.length, 2);

  // Snapshot budget pools BEFORE touching Column I
  const poolsBefore = fe.sandbox.computeBudgetPools();

  // Switch to onsite expenses tab & render
  fe.inspect().state.tab = 'expenses';
  fe.inspect().state.expSub = 'onsite';
  fe.sandbox.render();
  let html = fe.elements.get('main-content').innerHTML;
  assert.ok(html.includes('未附收據'), 'Blank receipt should show 未附收據');
  assert.equal(html.includes('查看收據 ↗'), false);
  assert.equal(/<img\b/i.test(html), false, 'Must NEVER preload thumbnail <img> tags in expense list');

  // Attempt to save invalid URLs (folder, arbitrary, HTML) -> rejected client-side!
  fe.sandbox.openExpenseModal('12/31');
  fe.elements.get('exp-item').value = '非法測試';
  fe.elements.get('exp-amt').value = '500';
  for (const bad of [
    'https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQr',
    'https://example.com/a.jpg',
    '<img src=x onerror=alert(1)>'
  ]) {
    fe.elements.get('exp-receipt-url').value = bad;
    await fe.sandbox.saveNewExpense();
    assert.equal(fe.elements.get('exp-receipt-err').classList.contains('hidden'), false, `Should display error for ${bad}`);
    assert.equal(fe.inspect().pendingOps.length, 0);
    assert.equal(gas.sheets.get('日本現場記帳').getLastRow(), 3);
  }

  // Edit existing row 2 ONLY to attach a valid Drive file receipt URL -> A:H & budget pools unchanged!
  fe.sandbox.editOnsite(0);
  fe.elements.get('exp-receipt-url').value = VALID_DRIVE_URL_1;
  await fe.sandbox.saveNewExpense();
  // Wait for follow-up syncFromSheet readback
  await fe.sandbox.syncFromSheet(false);

  const poolsAfterReceiptOnly = fe.sandbox.computeBudgetPools();
  assert.equal(poolsAfterReceiptOnly.grandTotal, poolsBefore.grandTotal);
  assert.equal(poolsAfterReceiptOnly.foodSpentTwd, poolsBefore.foodSpentTwd);
  assert.equal(poolsAfterReceiptOnly.transSpentJpy, poolsBefore.transSpentJpy);
  assert.equal(poolsAfterReceiptOnly.extraSpentTwd, poolsBefore.extraSpentTwd);
  assert.equal(poolsAfterReceiptOnly.onsiteRealTotal, poolsBefore.onsiteRealTotal);
  assert.equal(gas.sheets.get('日本現場記帳').getLastRow(), 3, 'Editing existing expense must NOT append');
  assert.equal(fe.inspect().TRIP.onsiteExpenses[0].receiptUrl, VALID_DRIVE_URL_1);

  fe.sandbox.render();
  html = fe.elements.get('main-content').innerHTML;
  assert.ok(html.includes(`href="${VALID_DRIVE_URL_1}"`), 'Should render safe canonical Drive link');
  assert.ok(html.includes('target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer"'), 'External link must use safe rel/referrerpolicy');
  assert.ok(html.includes('查看收據 ↗'), 'Valid receipt should display 查看收據 ↗');
  assert.equal(html.includes('連結待同步'), false, 'Synced link should NOT show 連結待同步');
  assert.equal(/<img\b/i.test(html), false, 'Must NEVER render thumbnail <img> tags for Drive receipts');

  // Clear receipt URL back to blank via editOnsite -> updates same row in place and renders 未附收據
  fe.sandbox.editOnsite(0);
  assert.equal(fe.elements.get('exp-receipt-url').value, VALID_DRIVE_URL_1);
  fe.elements.get('exp-receipt-url').value = '';
  await fe.sandbox.saveNewExpense();
  await fe.sandbox.syncFromSheet(false);
  assert.equal(gas.sheets.get('日本現場記帳').getLastRow(), 3);
  assert.equal(fe.inspect().TRIP.onsiteExpenses[0].receiptUrl, '');
  fe.sandbox.render();
  html = fe.elements.get('main-content').innerHTML;
  assert.equal(html.includes('查看收據 ↗'), false);
  assert.ok(html.includes('未附收據'));

  // Defense-in-depth: malicious HTML or folder URL injected directly in Sheet Column I never renders as link or XSS
  gas.sheets.get('日本現場記帳').getRange(2, 9).setValue('"><script>alert(1)</script>');
  gas.sheets.get('日本現場記帳').getRange(3, 9).setValue('https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQr');
  await fe.sandbox.syncFromSheet(false);
  fe.sandbox.render();
  html = fe.elements.get('main-content').innerHTML;
  assert.equal(html.includes('<script>'), false);
  assert.equal(html.includes('drive/folders'), false);
  assert.equal(html.includes('查看收據 ↗'), false);
  assert.ok(html.includes('未附收據'));

  // v6.6 regression: checklist toggleCheck still works unchanged
  const shopItem = fe.inspect().TRIP.shopping.find(x => !x.is_section);
  assert.ok(shopItem);
  assert.equal(shopItem.done, false);
  await fe.sandbox.toggleSheetItem(shopItem);
  assert.equal(gas.sheets.get('採買清單').getRange(2, 1).getValue(), true);
});

test('Frontend offline queue, local pending receipt badge, push-before-pull, and network retry dedup', async () => {
  const gas = createGasHarness();
  const fe = createFrontendHarness(gas);

  await fe.sandbox.syncFromSheet(false);
  fe.inspect().state.tab = 'expenses';
  fe.inspect().state.expSub = 'onsite';

  // Go OFFLINE
  fe.navigatorObj.onLine = false;
  fe.emitWindowEvent('offline');

  // 1. Offline CREATE with valid Drive file URL
  fe.sandbox.openExpenseModal('1/2');
  fe.elements.get('exp-item').value = '離線拉麵';
  fe.elements.get('exp-amt').value = '1100';
  fe.elements.get('exp-receipt-url').value = VALID_DRIVE_URL_2;
  await fe.sandbox.saveNewExpense();

  // 2. Offline EDIT existing synced expense (row 3: Mock Skyliner) twice -> coalesced into 1 updateExpense!
  const skylinerIdx = fe.inspect().TRIP.onsiteExpenses.findIndex(e => e.item === 'Mock Skyliner');
  assert.ok(skylinerIdx >= 0);
  fe.sandbox.editOnsite(skylinerIdx);
  fe.elements.get('exp-receipt-url').value = VALID_DRIVE_URL_1;
  await fe.sandbox.saveNewExpense();

  const skylinerIdx2 = fe.inspect().TRIP.onsiteExpenses.findIndex(e => e.item === 'Mock Skyliner');
  fe.sandbox.editOnsite(skylinerIdx2);
  fe.elements.get('exp-receipt-url').value = VALID_DRIVE_URL_RK;
  await fe.sandbox.saveNewExpense();

  // Verify pending queue has exactly 2 ops (1 addExpense + 1 coalesced updateExpense, NO deleteExpense!)
  const opsOffline = fe.inspect().pendingOps;
  assert.equal(opsOffline.length, 2);
  assert.equal(opsOffline[0].type, 'addExpense');
  assert.equal(opsOffline[1].type, 'updateExpense');

  // Verify offline UI shows 查看收據 ↗ AND 待同步 / 連結待同步, and NO duplicate Skyliner, NO <img>
  const htmlOffline = fe.elements.get('main-content').innerHTML;
  assert.ok(htmlOffline.includes('查看收據 ↗'));
  assert.ok(htmlOffline.includes('待同步'));
  assert.ok(htmlOffline.includes('連結待同步'));
  assert.equal((htmlOffline.match(/Mock Skyliner/g) || []).length, 1, 'Offline edit must NOT duplicate existing expense');
  assert.equal(/<img\b/i.test(htmlOffline), false);

  // 3. Reconnect ONLINE with a simulated dropped HTTP response on first addExpense -> retry dedup + push-before-pull!
  fe.networkLog.length = 0;
  let droppedOnce = false;
  fe.setFetchInterceptor(async (entry, proceed) => {
    if (entry.action === 'addExpense' && !droppedOnce) {
      droppedOnce = true;
      // Server EXECUTES addExpense, then network drops before response reaches client!
      proceed();
      throw new Error('Simulated TCP reset after server write');
    }
    return undefined;
  });

  fe.navigatorObj.onLine = true;
  await fe.sandbox.syncFromSheet(false);
  // First attempt aborted on network drop after server wrote row 4 -> pendingOps still has 2 ops, getData NOT called yet!
  assert.equal(fe.inspect().pendingOps.length, 2);
  assert.equal(fe.networkLog.every(e => e.action !== 'getData'), true, 'Push-before-pull must NOT pull while push is offline');
  assert.equal(gas.sheets.get('日本現場記帳').getLastRow(), 4, 'Server already persisted row 4 before drop');

  // Second reconnect attempt succeeds -> addExpense is DEDUPED on server, updateExpense updates row 3 in-place, then getData pulls readback!
  fe.networkLog.length = 0;
  await fe.sandbox.syncFromSheet(false);

  const actionsOrder = fe.networkLog.map(e => e.action);
  assert.deepEqual(actionsOrder, ['addExpense', 'updateExpense', 'getData'], 'Must execute push-before-pull in exact order');
  assert.equal(fe.inspect().pendingOps.length, 0, 'Pending queue must be empty after reconnect sync');
  assert.equal(gas.sheets.get('日本現場記帳').getLastRow(), 4, 'Retry MUST NOT append duplicate row');

  const syncedList = fe.inspect().TRIP.onsiteExpenses;
  assert.equal(syncedList.length, 3);
  const syncedRamen = syncedList.find(e => e.item === '離線拉麵');
  const syncedSkyliner = syncedList.find(e => e.item === 'Mock Skyliner');
  assert.equal(syncedRamen.receiptUrl, VALID_DRIVE_URL_2_CANON);
  assert.equal(syncedSkyliner.receiptUrl, VALID_DRIVE_URL_RK_CANON);
  assert.equal(Boolean(syncedRamen._pending), false);
  assert.equal(Boolean(syncedRamen._receiptPending), false);
  assert.equal(Boolean(syncedSkyliner._pending), false);
  assert.equal(Boolean(syncedSkyliner._receiptPending), false);

  fe.sandbox.render();
  const htmlSynced = fe.elements.get('main-content').innerHTML;
  assert.equal(htmlSynced.includes('連結待同步'), false);
  assert.equal(htmlSynced.includes('待同步'), false);
  assert.ok(htmlSynced.includes(`href="${VALID_DRIVE_URL_2_CANON}"`));
  assert.ok(htmlSynced.includes(`href="${VALID_DRIVE_URL_RK_CANON}"`));
});

test('Frontend unauthorized protection: blocks receipt upload without token and rejects unauthorized reads without leaking', async () => {
  const gas = createGasHarness({ token: VALID_TOKEN });
  gas.sheets.get('日本現場記帳').getRange(2, 9).setValue(VALID_DRIVE_URL_1);

  // Client with NO sync token configured
  const fe = createFrontendHarness(gas, { syncToken: '' });
  await fe.sandbox.syncFromSheet(false);

  // Server rejected unauthorized GET -> client cache must NOT contain receipt URL, badge shows 需驗證
  assert.equal(fe.elements.get('sync-label').textContent, '需驗證');
  assert.equal(fe.storageMap.get('tokyo_nye_live_cache_v1') || '', '');
  assert.equal(fe.inspect().TRIP.onsiteExpenses.length, 0);

  // Client attempts to save an expense WITH receiptUrl while unauthenticated -> blocked BEFORE hitting network!
  fe.networkLog.length = 0;
  fe.sandbox.openExpenseModal('1/3');
  fe.elements.get('exp-item').value = '未認證測試';
  fe.elements.get('exp-amt').value = '600';
  fe.elements.get('exp-receipt-url').value = VALID_DRIVE_URL_1;
  await fe.sandbox.saveNewExpense();

  assert.equal(fe.networkLog.length, 0, 'Client must NOT transmit receiptUrl over network when syncToken is unset');
  assert.equal(fe.inspect().pendingOps.length, 1, 'Pending op is safely preserved locally until user configures token');
  assert.equal(fe.elements.get('sync-label').textContent, '需驗證(1)');

  // Defense-in-depth: even if a legacy/unauthenticated endpoint returned a receiptUrl, client strips it when token is empty
  fe.setFetchInterceptor(async () => ({
    ok: true,
    status: 200,
    async json() {
      return {
        itinerary: [{ row: 2, date: '12/31 四', time: '14:00', title: 'Mock', place: '', status: '', note: '' }],
        onsiteExpenses: [{ row: 2, id: 'sheet_2', date: '12/31', item: 'Legacy', cat: '餐飲', currency: 'JPY', orig: 500, twd: 104, pay: '日圓現金', note: '', receiptUrl: VALID_DRIVE_URL_1 }],
        rate: 0.2075
      };
    }
  }));
  fe.sandbox.__setPendingOps([]);
  await fe.sandbox.syncFromSheet(false);
  assert.equal(fe.inspect().TRIP.onsiteExpenses[0].receiptUrl, '', 'Unauthenticated read must strip receiptUrl');
});

// =========================================================================
// 5. VERSION, SERVICE WORKER CACHE POLICY, AND PRECOMPILED CSS CHECKS
// =========================================================================
test('Version v6.8, SW cache v6.8 policy (never caches API/Drive/token), and compiled styles.css integrity', () => {
  // Version in index.html & sw.js
  assert.ok(INDEX_HTML_SRC.includes('v6.8'), 'index.html should display version v6.8');
  assert.ok(SW_JS_SRC.includes("const CACHE_NAME = 'tokyo-nye-pwa-v6.8';"), 'sw.js CACHE_NAME should be v6.8');

  // Execute sw.js fetch listener in mock SW sandbox to verify bypass rules
  const listeners = {};
  const swSandbox = {
    self: {
      location: { origin: 'https://joye2003.github.io' },
      addEventListener(ev, fn) { listeners[ev] = fn; },
      skipWaiting() {},
      clients: { claim() {} }
    },
    URL,
    caches: {
      async open() { return { addAll: async () => {}, add: async () => {}, put: async () => {} }; },
      async keys() { return []; },
      async match() { return null; }
    },
    fetch: async () => ({ status: 200, headers: { get: () => 'text/css' }, clone() { return this; } })
  };
  vm.createContext(swSandbox);
  vm.runInContext(SW_JS_SRC, swSandbox);

  function checkIntercepted(urlStr, { method = 'GET', authHeader = false } = {}) {
    let responded = false;
    listeners.fetch({
      request: {
        url: urlStr,
        method,
        mode: 'cors',
        headers: { has: (h) => authHeader && h.toLowerCase() === 'authorization' }
      },
      respondWith() { responded = true; }
    });
    return responded;
  }

  // Must NEVER cache API, Drive, Docs, usercontent, POST, /api, ?token=, or Authorization requests
  assert.equal(checkIntercepted('https://script.google.com/macros/s/abc/exec'), false);
  assert.equal(checkIntercepted('https://script.googleusercontent.com/macros/echo'), false);
  assert.equal(checkIntercepted('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view'), false);
  assert.equal(checkIntercepted('https://docs.google.com/spreadsheets/d/123/edit'), false);
  assert.equal(checkIntercepted('https://lh3.googleusercontent.com/d/123'), false);
  assert.equal(checkIntercepted('https://joye2003.github.io/api/sync'), false);
  assert.equal(checkIntercepted('https://joye2003.github.io/index.html?token=secret'), false);
  assert.equal(checkIntercepted('https://joye2003.github.io/index.html', { authHeader: true }), false);
  assert.equal(checkIntercepted('https://joye2003.github.io/index.html', { method: 'POST' }), false);

  // Must STILL cache same-origin static assets (v6.7 behavior preserved)
  assert.equal(checkIntercepted('https://joye2003.github.io/styles.css'), true);
  assert.equal(checkIntercepted('https://joye2003.github.io/index.html'), true);

  // Verify every Tailwind class used in our new markup exists in precompiled styles.css
  const escapeCss = c => '.' + c.replace(/([^\w-])/g, '\\$1');
  const usedClasses = [
    'inline-flex', 'items-center', 'gap-1', 'text-[10px]', 'px-1.5', 'py-0.5',
    'rounded', 'bg-[#EEF3F6]', 'border', 'border-[#CFDCE5]', 'text-[#2E4A62]',
    'font-semibold', 'no-underline', 'bg-[#F2EFE8]', 'text-[#8C8476]', 'font-medium',
    'bg-[#FFF9EE]', 'border-[#E8D5B5]', 'text-[#B87424]', 'bg-[#F8EAE6]', 'border-[#ECCBC2]', 'text-[#C24B38]'
  ];
  for (const cls of usedClasses) {
    assert.ok(STYLES_CSS_SRC.includes(escapeCss(cls)), `styles.css must include compiled class: ${cls}`);
  }
});

// =========================================================================
// 6. REAL LOCALHOST HTTP TRANSPORT TEST (GET/POST + 401/200 + READBACK)
// =========================================================================
test('Real HTTP transport against mock GAS bridge enforces auth and syncs receiptUrl end-to-end', async () => {
  const gas = createGasHarness({ token: VALID_TOKEN });
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET') {
      const params = {};
      reqUrl.searchParams.forEach((v, k) => { params[k] = v; });
      const data = gas.callGet(params);
      const status = data.ok === false && data.code === 'UNAUTHORIZED' ? 401 : 200;
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        const data = gas.callPost(parsed);
        const status = data.ok === false && data.code === 'UNAUTHORIZED' ? 401 : 200;
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(data));
      });
      return;
    }
    res.writeHead(405);
    res.end();
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/api/exec`;

  try {
    // Unauthorized GET -> HTTP 401, no leak
    const unauthGet = await fetch(baseUrl);
    assert.equal(unauthGet.status, 401);
    const unauthJson = await unauthGet.json();
    assert.equal(unauthJson.ok, false);
    assert.equal(unauthJson.code, 'UNAUTHORIZED');
    assert.equal(unauthJson.onsiteExpenses, undefined);

    // Authorized POST addExpense with receiptUrl
    const addRes = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        action: 'addExpense',
        authToken: VALID_TOKEN,
        clientId: 'http_loc_1',
        requestId: 'http_add_1',
        date: '1/4',
        item: 'HTTP 測試咖啡',
        cat: '餐飲',
        currency: 'JPY',
        orig: 650,
        pay: 'Suica / IC',
        note: '表參道',
        receiptUrl: VALID_DRIVE_URL_1
      })
    });
    assert.equal(addRes.status, 200);
    const addJson = await addRes.json();
    assert.equal(addJson.ok, true);
    assert.equal(addJson.row, 4);

    // Authorized POST updateExpense on same row (change receiptUrl, no duplicate)
    const updRes = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        action: 'updateExpense',
        authToken: VALID_TOKEN,
        requestId: 'http_upd_1',
        row: 4,
        expectedDate: '1/4',
        expectedItem: 'HTTP 測試咖啡',
        expectedOrig: 650,
        date: '1/4',
        item: 'HTTP 測試咖啡',
        cat: '餐飲',
        currency: 'JPY',
        orig: 650,
        pay: 'Suica / IC',
        note: '表參道',
        receiptUrl: VALID_DRIVE_URL_2
      })
    });
    assert.equal(updRes.status, 200);
    const updJson = await updRes.json();
    assert.equal(updJson.ok, true);
    assert.equal(updJson.row, 4);

    // Authorized readback via POST getData -> confirms updated receiptUrl and total 3 rows
    const readRes = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: 'getData', authToken: VALID_TOKEN })
    });
    assert.equal(readRes.status, 200);
    const readJson = await readRes.json();
    assert.equal(readJson.onsiteExpenses.length, 3);
    const coffee = readJson.onsiteExpenses.find(e => e.item === 'HTTP 測試咖啡');
    assert.equal(coffee.row, 4);
    assert.equal(coffee.receiptUrl, VALID_DRIVE_URL_2_CANON);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
