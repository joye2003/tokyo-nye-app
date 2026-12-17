/**
 * 東京跨年手札｜Google Sheets 雙向同步後端 (Google Apps Script)
 *
 * 部署方式：
 * 1. 打開你的 Google 試算表 → 上方選單「擴充功能」→「Apps Script」
 * 2. 把這整份程式碼貼上覆蓋原本內容並儲存 (Ctrl+S)
 * 3. 右上角「部署」→「新增部署作業」→ 類型選「網頁應用程式」
 *    - 執行身分：我
 *    - 誰可以存取：所有人
 * 4. 點「部署」並授權，複製產生的「網頁應用程式網址」(結尾為 /exec)
 */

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

function doGet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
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

  // 3. 日本現場記帳 (A:H)
  const onsite = getSheetBundle_(ss, '日本現場記帳');
  if (onsite) {
    for (let i = 1; i < onsite.rows.length; i++) {
      const r = onsite.rows[i];
      if (!r[1] && !r[4]) continue;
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
        note: String(r[7] || '').trim()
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

  return jsonOut_(data);
}

/**
 * 雙向寫回：支援列號位移自動校準，防止插列後勾錯格
 */
function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents || '{}');
    const ss = SpreadsheetApp.getActiveSpreadsheet();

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
      let sh = ss.getSheetByName('日本現場記帳');
      if (!sh) {
        sh = ss.insertSheet('日本現場記帳');
        sh.getRange(1, 1, 1, 8).setValues([['日期', '項目', '類別', '幣別', '原幣金額', '折合台幣', '付款方式', '備註']]);
      }
      const nextRow = Math.max(2, sh.getLastRow() + 1);
      const cur = String(body.currency || 'JPY').trim();
      const orig = Number(body.orig || 0);
      const twdFormula = '=IF(D' + nextRow + '="JPY",ROUND(E' + nextRow + "*'費用記錄'!$I$6,2),E" + nextRow + ')';
      sh.getRange(nextRow, 1, 1, 8).setValues([[
        String(body.date || '').trim(),
        String(body.item || '').trim(),
        String(body.cat || '其他').trim(),
        cur,
        orig,
        twdFormula,
        String(body.pay || '').trim(),
        String(body.note || '').trim()
      ]]);
      return jsonOut_({ ok: true, row: nextRow });
    }

    if (body.action === 'deleteExpense') {
      const sh = ss.getSheetByName('日本現場記帳');
      if (!sh) return jsonOut_({ ok: false, error: '找不到日本現場記帳分頁' });
      const expected = String(body.expectedName || '').trim();
      let targetRow = Number(body.row);
      const currentText = targetRow >= 2 && targetRow <= sh.getLastRow()
        ? String(sh.getRange(targetRow, 2).getValue() || '').trim()
        : '';
      if (expected && currentText !== expected) {
        const allNames = sh.getRange(1, 2, sh.getLastRow(), 1).getValues();
        targetRow = -1;
        for (let i = 1; i < allNames.length; i++) {
          if (String(allNames[i][0] || '').trim() === expected) {
            targetRow = i + 1;
            break;
          }
        }
      }
      if (targetRow < 2) return jsonOut_({ ok: false, error: '找不到要刪除的記帳項目' });
      sh.deleteRow(targetRow);
      return jsonOut_({ ok: true, deletedRow: targetRow });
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
