const { chromium } = require('playwright');
const TARGET = 'http://localhost:3000/dashboard.html';

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push('PAGEERROR: ' + e.message));

  await page.goto(TARGET, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2000);
  await page.screenshot({ path: 'C:/Users/Purnendu/Desktop/Cybermitra/_shot1_dark.png' });
  console.log('shot1 dark done');

  // Expand Telegram panel + analyse
  await page.click('#hdr_p0');
  await page.waitForTimeout(400);
  await page.fill('#tg_msg', 'Congratulations you won 10 lakh rupees send your aadhaar and bank details now urgent');
  await page.click('#btn_tg_msg');
  await page.waitForTimeout(4500);
  await page.screenshot({ path: 'C:/Users/Purnendu/Desktop/Cybermitra/_shot2_result.png' });
  console.log('shot2 result done');

  // Theme toggle → light
  await page.click('#themeBtn');
  await page.waitForTimeout(600);
  await page.screenshot({ path: 'C:/Users/Purnendu/Desktop/Cybermitra/_shot3_light.png' });
  console.log('shot3 light done');

  // History tab
  await page.click('#rtab_history');
  await page.waitForTimeout(700);
  await page.screenshot({ path: 'C:/Users/Purnendu/Desktop/Cybermitra/_shot4_history.png' });
  console.log('shot4 history done');

  // Mobile responsive check
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: 'C:/Users/Purnendu/Desktop/Cybermitra/_shot5_mobile.png', fullPage: true });
  console.log('shot5 mobile done');

  console.log('CONSOLE_ERRORS:', JSON.stringify(errors));
  await browser.close();
})();
