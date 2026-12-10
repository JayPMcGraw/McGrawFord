const https = require('https');
const XLSX = require('xlsx');

// Google Sheets IDs
const NEW_CAR_SHEET_ID = '1bQK2fAjWCF1PnmAw2yV-DbKQg_ef52lB';
const USED_CAR_SHEET_ID = '1t1aXUA5_OjEgTn0uUfVOkWrg_0kH6wuW';

let cache = { data: null, timestamp: null, ttl: 300000 };

function fetchGoogleSheet(sheetId) {
  return new Promise((resolve, reject) => {
    const url = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=xlsx`;

    https.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0'
      }
    }, (response) => {
      // Handle redirects
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        https.get(response.headers.location, (redirectResponse) => {
          const chunks = [];

          redirectResponse.on('data', (chunk) => {
            chunks.push(chunk);
          });

          redirectResponse.on('end', () => {
            try {
              const buffer = Buffer.concat(chunks);
              const workbook = XLSX.read(buffer, { type: 'buffer', sheetRows: 200 });

              // Read ALL sheets/tabs and combine data
              const allData = [];
              workbook.SheetNames.forEach(sheetName => {
                const sheet = workbook.Sheets[sheetName];
                const sheetData = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: null });
                allData.push({ sheetName, data: sheetData });
              });

              resolve(allData);
            } catch (error) {
              reject(error);
            }
          });
        }).on('error', reject);
      } else {
        const chunks = [];

        response.on('data', (chunk) => {
          chunks.push(chunk);
        });

        response.on('end', () => {
          try {
            const buffer = Buffer.concat(chunks);
            const workbook = XLSX.read(buffer, { type: 'buffer', sheetRows: 200 });

            // Read ALL sheets/tabs and combine data
            const allData = [];
            workbook.SheetNames.forEach(sheetName => {
              const sheet = workbook.Sheets[sheetName];
              const sheetData = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: null });
              allData.push({ sheetName, data: sheetData });
            });

            resolve(allData);
          } catch (error) {
            reject(error);
          }
        });
      }
    }).on('error', (error) => {
      reject(error);
    });
  });
}

function excelDateToJSDate(excelDate) {
  // Excel dates are days since 1900-01-01 (with leap year bug)
  const excelEpoch = new Date(1899, 11, 30); // Dec 30, 1899
  const jsDate = new Date(excelEpoch.getTime() + excelDate * 86400000);
  return jsDate.toISOString().split('T')[0]; // Return YYYY-MM-DD format
}

// ============================================================================
// Header-driven column mapping. Each tab's header row is read and every field
// is found by name, so moving/inserting/deleting columns no longer breaks it.
// If a header is renamed, add the new name to FIELD_ALIASES — that's the only edit.
// NOTE: bare "F&I" and bare "Gross" are deliberately NOT aliases — the sheet has
// a standalone F&I column and several "...Gross..." columns that would mis-match.
// ============================================================================
const FIELD_ALIASES = {
  date:        ['date', 'deal date', 'sold date', 'sale date', 'delivery date', 'contract date'],
  salesperson: ['sales person', 'salesperson', 'salesman', 'sales rep', 'sales consultant'],
  model:       ['vehicle type', 'model', 'vehicle model', 'make model', 'year make model', 'ymm'],
  frontEnd:    ['front end vehicle gross', 'front end gross', 'front end', 'front gross', 'fe gross'],
  backEnd:     ['back end vehicle gross', 'back end gross', 'back end', 'back gross', 'be gross', 'f&i gross'],
  total:       ['vehicle deal total', 'total gross', 'total profit', 'deal total'],
};

// Most specific first; "total" last so it can't grab a Front/Back Gross column.
const MATCH_ORDER = ['frontEnd', 'backEnd', 'salesperson', 'model', 'date', 'total'];
const REQUIRED = ['salesperson', 'model', 'frontEnd', 'backEnd', 'total'];

const normHeader = (s) =>
  String(s ?? '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();

function buildColumnMap(headerRow) {
  const headers = (headerRow || []).map(normHeader);
  const map = {};
  const used = new Set();

  // Pass 1: exact header match
  for (const field of MATCH_ORDER) {
    const targets = FIELD_ALIASES[field].map(normHeader);
    const idx = headers.findIndex((h, i) => !used.has(i) && targets.includes(h));
    if (idx !== -1) { map[field] = idx; used.add(idx); }
  }

  // Pass 2: whole-word "contains" match, most specific alias first
  for (const field of MATCH_ORDER) {
    if (field in map) continue;
    const targets = FIELD_ALIASES[field].map(normHeader).filter((t) => t.length > 2)
      .sort((a, b) => b.length - a.length);
    for (const t of targets) {
      const idx = headers.findIndex((h, i) => !used.has(i) && (' ' + h + ' ').includes(' ' + t + ' '));
      if (idx !== -1) { map[field] = idx; used.add(idx); break; }
    }
  }
  return map;
}

// Header isn't always row 1 (title/tracking rows above it). Use the top row
// that matches the most fields.
function findHeaderRow(rows, maxScan = 15) {
  let best = { index: -1, map: {}, score: 0 };
  for (let r = 0; r < Math.min(rows.length, maxScan); r++) {
    const map = buildColumnMap(rows[r]);
    const score = Object.keys(map).length;
    if (score > best.score) best = { index: r, map, score };
  }
  return best;
}

// Fallback when the "Date" header cell has been overwritten (e.g. with a number):
// pick the leftmost column whose values look like dates.
function looksLikeDate(v) {
  if (typeof v === 'number') return v > 36000 && v < 73000; // Excel serial, ~1998–2099
  const s = String(v ?? '').trim();
  return /^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(s) || /^\d{3,4}\/\d{2}$/.test(s) || /^\d{4}-\d{2}-\d{2}/.test(s);
}
function guessDateColumn(rows, headerIdx, usedCols) {
  const body = rows.slice(headerIdx + 1, headerIdx + 60);
  const width = Math.max(0, ...body.map((r) => (r ? r.length : 0)));
  for (let c = 0; c < width; c++) {
    if (usedCols.has(c)) continue;
    const vals = body.map((r) => r && r[c]).filter((v) => v !== null && v !== undefined && String(v).trim() !== '');
    if (vals.length >= 1 && vals.filter(looksLikeDate).length / vals.length >= 0.8) return c;
  }
  return -1;
}

function parseDate(rawDate) {
  if (typeof rawDate === 'number') return excelDateToJSDate(rawDate);
  const dateStr = String(rawDate).trim();
  // Malformed "1015/25" (MMDD/YY)
  if (/^\d{3,4}\/\d{2}$/.test(dateStr)) {
    const [mmddRaw, yy] = dateStr.split('/');
    const mmdd = mmddRaw.padStart(4, '0');
    return `20${yy}-${mmdd.substring(0, 2)}-${mmdd.substring(2, 4)}`;
  }
  // "10/15/25" or "10/15/2025"
  const m = dateStr.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (m) {
    const yyyy = m[3].length === 2 ? `20${m[3]}` : m[3];
    return `${yyyy}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  }
  return dateStr;
}

// "$1,234.50" -> 1234.5, "(500)" -> -500, "" -> 0
function toNumber(v) {
  if (typeof v === 'number') return v;
  const s = String(v ?? '').trim();
  if (!s) return 0;
  const neg = /^\(.*\)$/.test(s) || s.startsWith('-');
  const n = parseFloat(s.replace(/[^0-9.]/g, ''));
  return isNaN(n) ? 0 : neg ? -n : n;
}

function parseSheetData(rows, type, sheetName) {
  if (!rows || rows.length === 0) return [];

  const { index: headerIdx, map } = findHeaderRow(rows);
  const missing = REQUIRED.filter((f) => !(f in map));
  if (headerIdx === -1 || missing.length) {
    // Skip this tab instead of failing the whole dashboard.
    const seen = headerIdx === -1 ? '(none found)' : (rows[headerIdx] || []).join(' | ');
    console.warn(`[${type}] ${sheetName}: SKIPPED — could not locate ${missing.join(', ')}. ` +
      `Headers seen: ${seen}. Add the header name to FIELD_ALIASES.`);
    return [];
  }
  if (!('date' in map)) {
    const c = guessDateColumn(rows, headerIdx, new Set(Object.values(map)));
    if (c === -1) {
      console.warn(`[${type}] ${sheetName}: SKIPPED — no Date header and no date-like column found.`);
      return [];
    }
    map.date = c;
    console.warn(`[${type}] ${sheetName}: "Date" header missing — using date-like column ${String.fromCharCode(65 + c)}.`);
  }

  const letter = (i) => String.fromCharCode(65 + i);
  console.log(`[${type}] ${sheetName} header row ${headerIdx + 1}: ` +
    Object.entries(map).map(([f, i]) => `${f}=${letter(i)}`).join(' '));

  const data = [];
  let consecutiveEmptyRows = 0;
  const MAX_EMPTY_ROWS = 10; // Stop after 10 consecutive empty rows

  for (let i = headerIdx + 1; i < rows.length; i++) {
    const row = rows[i] || [];
    const rawDate = row[map.date];
    const rawSp = row[map.salesperson];
    const hasDate = rawDate !== null && rawDate !== undefined && String(rawDate).trim() !== '';
    const hasSalesperson = rawSp !== null && rawSp !== undefined && String(rawSp).trim() !== '';

    if (!hasDate && !hasSalesperson) {
      if (++consecutiveEmptyRows >= MAX_EMPTY_ROWS) break;
      continue;
    }
    consecutiveEmptyRows = 0;
    if (!hasDate || !hasSalesperson) continue;

    const salesperson = String(rawSp).trim();
    if (/^(grand )?total/i.test(salesperson)) continue; // summary row

    const frontEnd = toNumber(row[map.frontEnd]);
    const backEnd = toNumber(row[map.backEnd]);
    const total = toNumber(row[map.total]) || (frontEnd + backEnd);

    data.push({
      date: parseDate(rawDate),
      salesperson,
      model: row[map.model] ? String(row[map.model]).trim() : '',
      frontEnd,
      backEnd,
      total,
      type
    });
  }

  console.log(`Parsed ${data.length} records from ${sheetName} (${type})`);
  return data;
}

async function getAllSalesData(forceRefresh = false) {
  const now = Date.now();

  if (!forceRefresh && cache.data && cache.timestamp && (now - cache.timestamp < cache.ttl)) {
    return cache.data;
  }

  try {
    console.log('Fetching data from Google Sheets...');
    const [newCarSheets, usedCarSheets] = await Promise.all([
      fetchGoogleSheet(NEW_CAR_SHEET_ID),
      fetchGoogleSheet(USED_CAR_SHEET_ID)
    ]);

    const allSales = [];

    // Process all tabs from new car sheet
    newCarSheets.forEach(({ sheetName, data }) => {
      console.log(`Processing New Car sheet: ${sheetName}`);
      allSales.push(...parseSheetData(data, 'New', sheetName));
    });

    // Process all tabs from used car sheet
    usedCarSheets.forEach(({ sheetName, data }) => {
      console.log(`Processing Used Car sheet: ${sheetName}`);
      allSales.push(...parseSheetData(data, 'Used', sheetName));
    });

    cache.data = allSales;
    cache.timestamp = now;

    console.log(`✅ Loaded ${allSales.length} total sales records from Google Sheets`);
    return allSales;
  } catch (error) {
    console.error('Error fetching sales data from Google Sheets:', error);
    if (cache.data) {
      console.log('Using cached data');
      return cache.data;
    }
    return [];
  }
}

function calculateMetrics(sales) {
  if (!sales || sales.length === 0) {
    return {
      daily: { newSales: 0, usedSales: 0, totalSales: 0, newRevenue: 0, usedRevenue: 0, totalRevenue: 0 },
      monthly: { newSales: 0, usedSales: 0, totalSales: 0, newRevenue: 0, usedRevenue: 0, totalRevenue: 0 },
      averages: { frontEnd: 0, backEnd: 0, total: 0 }
    };
  }

  // Use Central Time (US/Central) for "today"
  const now = new Date();
  const centralDateStr = now.toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }); // YYYY-MM-DD format
  const today = centralDateStr;
  const currentMonth = today.slice(0, 7);

  const todaySales = sales.filter(s => s.date.startsWith(today));
  let monthSales = sales.filter(s => s.date.startsWith(currentMonth));

  // If no sales this month, use the month with the most sales
  if (monthSales.length === 0 && sales.length > 0) {
    const monthCounts = {};
    sales.forEach(s => {
      if (s.date) {
        const month = s.date.slice(0, 7);
        monthCounts[month] = (monthCounts[month] || 0) + 1;
      }
    });
    const mostActiveMonth = Object.keys(monthCounts).sort((a, b) => monthCounts[b] - monthCounts[a])[0];
    monthSales = sales.filter(s => s.date.startsWith(mostActiveMonth));
  }

  const todayNew = todaySales.filter(s => s.type === 'New');
  const todayUsed = todaySales.filter(s => s.type === 'Used');
  const monthNew = monthSales.filter(s => s.type === 'New');
  const monthUsed = monthSales.filter(s => s.type === 'Used');

  return {
    daily: {
      newSales: todayNew.length,
      usedSales: todayUsed.length,
      totalSales: todaySales.length,
      newRevenue: todayNew.reduce((sum, s) => sum + s.total, 0),
      usedRevenue: todayUsed.reduce((sum, s) => sum + s.total, 0),
      totalRevenue: todaySales.reduce((sum, s) => sum + s.total, 0)
    },
    monthly: {
      newSales: monthNew.length,
      usedSales: monthUsed.length,
      totalSales: monthSales.length,
      newRevenue: monthNew.reduce((sum, s) => sum + s.total, 0),
      usedRevenue: monthUsed.reduce((sum, s) => sum + s.total, 0),
      totalRevenue: monthSales.reduce((sum, s) => sum + s.total, 0)
    },
    averages: {
      frontEnd: sales.length > 0 ? sales.reduce((sum, s) => sum + s.frontEnd, 0) / sales.length : 0,
      backEnd: sales.length > 0 ? sales.reduce((sum, s) => sum + s.backEnd, 0) / sales.length : 0,
      total: sales.length > 0 ? sales.reduce((sum, s) => sum + s.total, 0) / sales.length : 0
    }
  };
}

module.exports = async (req, res) => {
  // AGGRESSIVE cache prevention
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, proxy-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('Surrogate-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Cache-Control, Pragma, Expires');

  // Handle OPTIONS requests
  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

  const path = req.url.replace('/api', '');

  try {
    if (path === '/health') {
      res.status(200).json({ status: 'ok', timestamp: new Date().toISOString() });
    } else if (path.startsWith('/metrics')) {
      const sales = await getAllSalesData();
      res.status(200).json(calculateMetrics(sales));
    } else if (path.startsWith('/sales/all') || path.startsWith('/v2/sales')) {
      const sales = await getAllSalesData(true); // Force refresh
      res.status(200).json(sales);
    } else if (path.startsWith('/debug/dates')) {
      const sales = await getAllSalesData(true);
      const monthGroups = {};
      sales.forEach(sale => {
        const month = sale.date.slice(0, 7);
        if (!monthGroups[month]) {
          monthGroups[month] = [];
        }
        monthGroups[month].push(sale.date);
      });

      const summary = Object.keys(monthGroups).sort().map(month => ({
        month,
        count: monthGroups[month].length,
        sampleDates: monthGroups[month].slice(0, 5)
      }));

      res.status(200).json({
        totalSales: sales.length,
        months: summary,
        allMonths: Object.keys(monthGroups).sort()
      });
    } else {
      res.status(404).json({ error: 'Not found' });
    }
  } catch (error) {
    console.error('Error:', error);
    res.status(500).json({ error: error.message });
  }
};
