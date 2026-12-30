// 智慧盆栽：定時檢查土壤濕度，低於「建議澆水」門檻就推播到使用者手機
// 由 GitHub Actions 每 5 分鐘執行一次。金鑰從環境變數 FIREBASE_SERVICE_ACCOUNT 讀取（GitHub Secret）。
let admin; // firebase-admin 在 main() 才載入
const PLANTS = require('./plants.json');

const DB_URL = process.env.DB_URL || 'https://plant-detection-system-f377e-default-rtdb.asia-southeast1.firebasedatabase.app';
const DEFAULT_CAL = { dry: 3278, wet: 1151 };
const STALE_MS = 30 * 60 * 1000;      // 感測資料超過 30 分鐘沒更新就不通知（可能離線）
const COOLDOWN_MS = 12 * 60 * 60 * 1000; // 同一株 12 小時內最多提醒一次

// 與 App 相同的公式（index.html 的 soilPercent / soilThresholds）
function soilPercent(raw, cal) {
  const span = cal.wet - cal.dry;
  if (typeof raw !== 'number' || !span) return undefined;
  return Math.max(0, Math.min(100, Math.round((raw - cal.dry) / span * 100)));
}
function thresholds(water) { const base = 20 + water * 10; return { water: base - 10, warn: base + 10 }; }

/* 純邏輯（方便測試）：回傳 'send' | 'reset' | 'skip' */
function decide(soil, th, lastAt, now) {
  if (soil === undefined) return 'skip';
  if (soil >= th.warn) return lastAt ? 'reset' : 'skip';   // 澆過水了，重置冷卻
  if (soil < th.water) return (!lastAt || now - lastAt >= COOLDOWN_MS) ? 'send' : 'skip';
  return 'skip';
}

async function main() {
  admin = require('firebase-admin');
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error('缺少環境變數 FIREBASE_SERVICE_ACCOUNT');
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)), databaseURL: DB_URL });
  const db = admin.database(), now = Date.now();
  const devCache = {};
  async function device(id) {
    if (!(id in devCache)) {
      const [r, t] = await Promise.all([db.ref('devices/' + id + '/raw').get(), db.ref('devices/' + id + '/ts').get()]);
      devCache[id] = { raw: r.val(), ts: t.val() };
    }
    return devCache[id];
  }
  let sent = 0, users = 0, pageToken;
  do {
    const res = await admin.auth().listUsers(1000, pageToken);
    pageToken = res.pageToken;
    for (const u of res.users) {
      const snap = await db.ref('users/' + u.uid).get();
      const data = snap.val(); if (!data) continue;
      const tokens = Object.keys(data.fcmTokens || {});
      if (!tokens.length) continue;
      users++;
      for (const [key, m] of Object.entries(data.myPlants || {})) {
        if (!m || !m.deviceId) continue;
        const sp = PLANTS[m.speciesId]; if (!sp) continue;
        const d = await device(m.deviceId);
        if (!d.ts || now - d.ts > STALE_MS) continue;
        const cal = (data.devices && data.devices[m.deviceId] && data.devices[m.deviceId].cal) || DEFAULT_CAL;
        const soil = soilPercent(d.raw, cal);
        const th = thresholds(sp.water);
        const stRef = db.ref('users/' + u.uid + '/notifyState/' + key + '/lastAt');
        const lastAt = ((data.notifyState || {})[key] || {}).lastAt;
        const act = decide(soil, th, lastAt, now);
        if (act === 'reset') { await stRef.remove(); continue; }
        if (act !== 'send') continue;
        const msg = { data: { title: '🌱 ' + sp.name + ' 該澆水了', body: '目前土壤濕度約 ' + soil + '%，低於建議澆水門檻（' + th.water + '%）。', tag: 'water-' + key, url: './' },
                      webpush: { headers: { Urgency: 'high', TTL: '3600' } } };
        let ok = 0;
        for (const t of tokens) {
          try { await admin.messaging().send({ ...msg, token: t }); ok++; }
          catch (e) {
            if (e.code === 'messaging/registration-token-not-registered' || e.code === 'messaging/invalid-registration-token') {
              await db.ref('users/' + u.uid + '/fcmTokens/' + t).remove();
            } else console.error('send fail', e.code);
          }
        }
        if (ok) { await stRef.set(now); sent++; }
      }
    }
  } while (pageToken);
  console.log(`完成：檢查 ${users} 位已開通知的使用者，送出 ${sent} 則提醒。`);
  process.exit(0);
}

module.exports = { soilPercent, thresholds, decide };
if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
