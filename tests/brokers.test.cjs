const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { before, after, test } = require('node:test');
const { chromium, devices } = require('playwright');

const html = readFileSync(join(__dirname, '../index.html'), 'utf8');
const manual = readFileSync(join(__dirname, '../manual/index.html'), 'utf8');
// Simulate the deployed path so both broker pickers are active. All requests
// are intercepted, including popups. Never contact an account or relay.
const url = 'https://daita1421.github.io/fx-risk-manager/';
const manualUrl = new URL('./manual/', url).href;
const legacyKey = 'fx_risk_manager_official_v1';
const stateKey = 'fx_risk_manager_official_v2';
const profileKey = 'fxrisk_broker_profiles_v1';
const names = ['bitcastle', 'BigBoss', 'XS'];
const brokers = [
  { id: 'original' },
  ...[...names, '追加業者（テスト）'].map((name, i) => ({
    id: 'b-test-broker-' + (i + 1), name
  }))
];
const bookKey = (id, base = stateKey) => id === 'original' ? base : base + ':' + id;
const readBook = (page, key) => page.evaluate(k => JSON.parse(localStorage.getItem(k)), key);

// An old ledger must exist on first launch. Writing it after migration is
// a conflicting update from a separate, older app, tested independently.
async function seedLegacy(context, records) {
  await context.addInitScript(data => {
    if (window.top !== window) return;
    for (const [key, raw] of Object.entries(data)) {
      if (localStorage.getItem(key) === null) localStorage.setItem(key, raw);
    }
  }, records);
}

async function waitForBook(page) {
  await page.waitForFunction(() => {
    const field = document.getElementById('initial');
    return field && field.value !== '' && !field.disabled && !field.closest('[inert]');
  }, null, { timeout: 5000 });
}

async function reloadBook(page) {
  await page.reload();
  await waitForBook(page);
}

let browser;
before(async () => {
  browser = await chromium.launch({
    executablePath: process.env.FX_CHROMIUM_PATH || undefined,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND']
  });
});
after(async () => browser?.close());

async function withApp(run, setup) {
  const context = await browser.newContext({
    ...devices['Pixel 7'],
    viewport: { width: 320, height: 800 },
    serviceWorkers: 'block',
    permissions: ['clipboard-read', 'clipboard-write']
  });
  const errors = [];
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message));
  try {
    await context.route('**/*', route => {
      const request = new URL(route.request().url());
      if (request.origin + request.pathname === url) {
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
      }
      if (request.href === manualUrl) {
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: manual });
      }
      return route.abort();
    });
    await context.addInitScript(({ profileKey, brokers }) => {
      if (window.top !== window) return;
      if (!localStorage.getItem(profileKey)) {
        localStorage.setItem(profileKey, JSON.stringify(brokers.filter(broker => broker.name)));
      }
    }, { profileKey, brokers });
    await setup?.(context);
    await page.goto(url);
    await waitForBook(page);
    await run(page);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

const field = (page, id) => page.locator('#' + id);
const value = (page, id) => field(page, id).inputValue();
const shown = (page, id) => field(page, id).textContent();
const fill = (page, id, input) => field(page, id).fill(String(input));
const select = (page, id, input) => field(page, id).selectOption(input);
const waitText = (page, id, expected) => page.waitForFunction(
  ({ id, expected }) => document.getElementById(id).textContent.includes(expected), { id, expected }
);

async function open(page, id) {
  await field(page, id).evaluate(element => { element.open = true; });
}

async function switchTo(page, id) {
  if (await value(page, 'fxBrokerQuick') === id) return;
  if (id === 'original') {
    // Users can reopen a saved URL even though this ledger is no longer listed.
    await page.goto(url + '?broker=original');
  } else {
    const broker = brokers.find(item => item.id === id);
    assert.ok(broker, 'unknown test profile ' + id);
    // Finish a focused edit before opening the picker (the keyboard can resize the viewport).
    await page.evaluate(() => document.activeElement.blur());
    await field(page, 'fxBrokerQuickButton').tap();
    await page.locator('#fxBrokerPanel[open]').waitFor();
    const rows = page.locator('#fxBrokerChoices [role="option"]');
    await rows.first().waitFor({ state: 'visible' });
    const labels = await rows.allTextContents();
    assert.deepEqual(labels, [
      ...names.map(name => name + 'MT4'),
      ...brokers.slice(1).map(item => item.name + '手入力')
    ]);
    await Promise.all([
      page.waitForURL(target => target.searchParams.get('broker') === id),
      rows.nth(labels.indexOf(broker.name + '手入力')).tap()
    ]);
  }
  await waitForBook(page);
  assert.equal(await value(page, 'fxBrokerQuick'), id);
  assert.equal(await value(page, 'fxBrokerSelect'), id);
}

async function seedTrade(page) {
  await open(page, 'accountSettings');
  await fill(page, 'initial', 100000);
  await fill(page, 'entry', 150);
  await fill(page, 'stop', 149.5);
  await fill(page, 'entryLot', '0.50');
}

async function splitTrade(page) {
  await seedTrade(page);
  await open(page, 'splitWorkbench');
  for (const [i, price] of [150, 150.5, 151].entries()) {
    await fill(page, 'split' + (i + 1), price);
  }
  await page.locator('.split-weights').evaluate(element => { element.open = true; });
}

async function eachBroker(page, suite, run) {
  const manualIds = await field(page, 'fxBrokerQuick').locator('option').evaluateAll(
    items => items.map(o => o.value).filter(id => !id.startsWith('@')).sort()
  );
  assert.deepEqual(manualIds, brokers.map(broker => broker.id).sort());
  for (const { id, name } of brokers) {
    await suite.test(name || 'original ledger', async () => {
      await switchTo(page, id);
      await run(id);
    });
  }
}

test('320px: stop chart, touch drag, clipboard and reverse stop', async suite => withApp(async page => {
  await eachBroker(page, suite, async () => {
    await seedTrade(page);
    assert.equal(await page.evaluate(() => innerWidth), 320);
    assert.equal(await shown(page, 'pipsOut'), '50.0 pips');
    assert.equal(await shown(page, 'lossOut'), '25,000円');
    await open(page, 'stopPlanner');
    const handle = field(page, 'stopHandle');
    await handle.scrollIntoViewIfNeeded();
    const { x, y, width, height } = await handle.boundingBox();
    const session = await page.context().newCDPSession(page);
    const point = { x: x + width / 2, y: y + height / 2 };
    try {
      await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      // A one-frame flick can leave Chromium suppressing the next unrelated tap.
      // Use a short, controlled drag ending at exactly the same target.
      for (const dy of [10, 21, 27, 28]) {
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())));
        await session.send('Input.dispatchTouchEvent', {
          type: 'touchMove', touchPoints: [{ ...point, y: point.y - dy }]
        });
      }
      await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } finally {
      await session.detach();
    }
    const stop = await value(page, 'stop');
    const distance = 150 - Number(stop);
    assert.ok(distance > 0 && distance < 0.5, stop);
    assert.equal(await shown(page, 'pipsOut'), (distance * 100).toFixed(1) + ' pips');
    assert.equal(await shown(page, 'lossOut'), Math.round(distance * 50000).toLocaleString('ja-JP') + '円');
    assert.equal(await value(page, 'splitStop'), stop);
    const displayed = await shown(page, 'mt4TransferStop');
    assert.equal(Number(displayed), Number(stop));
    // Center the button clear of the fixed bottom navigation and its touch area.
    await field(page, 'copyStop').evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await field(page, 'copyStop').click();
    await waitText(page, 'copyStopStatus', 'をコピーしました');
    assert.equal(await shown(page, 'copyStopStatus'), displayed + ' をコピーしました。');
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), displayed);

    await open(page, 'reverseSection');
    await fill(page, 'reverseYen', 10000);
    assert.equal(Number(await value(page, 'stop')), 149.8);
    assert.equal(Number(await value(page, 'splitStop')), 149.8);
    await open(page, 'stopPlanner');
    await waitText(page, 'lossMark', '損切り 149.800');
    assert.equal(await shown(page, 'stopLinePips'), '20.0 pips');
    assert.equal(await shown(page, 'stopLineLoss'), '10,000円');
  });
}));

test('320px: tap copies the displayed price when focus leaves an input above the dock', async suite => withApp(async page => {
  await eachBroker(page, suite, async () => {
    await seedTrade(page);
    await fill(page, 'stop', '149.375');
    const button = field(page, 'copyStop');
    const displayed = await shown(page, 'mt4TransferStop');
    assert.equal(displayed, '149.375');
    await page.evaluate(() => navigator.clipboard.writeText('copy-test-sentinel'));
    await field(page, 'entryLot').focus();
    const position = await button.evaluate(element => {
      const dock = document.getElementById('fxAppDock');
      const dockTop = dock.getBoundingClientRect().top;
      const buttonBox = element.getBoundingClientRect();
      scrollBy({ top: buttonBox.top - dockTop, behavior: 'instant' });
      const { top, height } = element.getBoundingClientRect();
      return { focused: document.activeElement.id, dock: getComputedStyle(dock).visibility, y: top + height / 2, dockTop };
    });
    assert.equal(position.focused, 'entryLot');
    assert.equal(position.dock, 'hidden');
    assert.ok(position.y > position.dockTop);
    await button.tap();
    await waitText(page, 'copyStopStatus', 'をコピーしました');
    assert.equal(await shown(page, 'copyStopStatus'), displayed + ' をコピーしました。');
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), displayed);
    await page.waitForFunction(() => getComputedStyle(document.getElementById('fxAppDock')).visibility === 'visible');
  });
}));

test('broker switching and reloading preserve separate balances, records and splits', async suite => withApp(async page => {
  const expected = new Map();
  await eachBroker(page, suite, async id => {
    const index = expected.size;
    await splitTrade(page);
    await fill(page, 'initial', 1000001 + index);
    await fill(page, 'credit', 10001 + index);
    await fill(page, 'split1', 152 + index);
    await select(page, 'splitMode', index % 2 ? 'risk' : 'lot');
    await select(page, 'splitCount', index % 2 ? '2' : '3');
    await fill(page, 'weight1', 40 + index);
    await field(page, 'addSplit').click();
    await waitText(page, 'splitSaved', '記録しました');
    await fill(page, 'split1', 153 + index);
    await open(page, 'historySettings');
    await open(page, 'manualHistory');
    await fill(page, 'closeDate', '2025-01-15');
    await fill(page, 'pnl', 501 + index);
    await fill(page, 'memo', '架空取引 ' + id);
    page.once('dialog', dialog => dialog.accept());
    await field(page, 'addHistory').click();
    await page.waitForFunction(({ key }) => JSON.parse(localStorage.getItem(key) || '{}').history?.length === 1,
      { key: bookKey(id) });
    expected.set(id, index);
  });
  for (const [id, index] of [...expected].reverse()) {
    await switchTo(page, id);
    await reloadBook(page);
    assert.equal(await value(page, 'fxBrokerQuick'), id);
    assert.equal(await value(page, 'initial'), String(1000001 + index));
    assert.equal(await value(page, 'credit'), String(10001 + index));
    assert.equal(await shown(page, 'balanceOut'), (1010503 + index * 3).toLocaleString('ja-JP') + '円');
    assert.equal(await value(page, 'split1'), String(153 + index));
    assert.equal(await value(page, 'weight1'), String(40 + index));
    assert.equal(await value(page, 'splitMode'), index % 2 ? 'risk' : 'lot');
    assert.equal(await value(page, 'splitCount'), index % 2 ? '2' : '3');
    assert.equal(await shown(page, 'positionCount'), (index % 2 ? '2' : '3') + '件');
    const saved = await readBook(page, bookKey(id));
    assert.equal(saved.positions[0].entry, 152 + index);
    assert.deepEqual(saved.history.map(trade => trade.memo), ['架空取引 ' + id]);
  }
}));

async function assertLots(page, lots, total) {
  for (const [i, lot] of lots.entries()) assert.equal(await shown(page, 'splitLot' + (i + 1)), lot);
  assert.equal(await shown(page, 'splitLotTotal'), total);
}

test('fixed-lot split: exact allocation, rounding, remainder and overflow', async suite => withApp(async page => {
  await eachBroker(page, suite, async () => {
    await splitTrade(page);
    await assertLots(page, ['0.25 lot', '0.15 lot', '0.10 lot'], '0.50 lot');
    await fill(page, 'entryLot', '0.53');
    await assertLots(page, ['0.26 lot', '0.16 lot', '0.11 lot'], '0.53 lot');
    await fill(page, 'weight1', 45);
    await fill(page, 'weight2', 25);
    assert.equal(await value(page, 'splitThirdShare'), '30');
    await assertLots(page, ['0.24 lot', '0.13 lot', '0.16 lot'], '0.53 lot');
    await fill(page, 'weight1', 80);
    assert.match(await shown(page, 'splitWeightWarning'), /100％を超え/);
    assert.equal(await value(page, 'splitThirdShare'), '');
    await assertLots(page, ['—', '—', '—'], '—');
    assert.ok(await field(page, 'addSplit').isDisabled());
  });
}));

test('risk split sizes each leg from loss budget and rounds down', async suite => withApp(async page => {
  await eachBroker(page, suite, async () => {
    await splitTrade(page);
    await select(page, 'splitMode', 'risk');
    await fill(page, 'entryLot', '');
    await assertLots(page, ['0.20 lot', '0.06 lot', '0.02 lot'], '0.28 lot');
    assert.equal(await shown(page, 'splitLossTotal'), '19,000円');
    assert.ok(await field(page, 'addSplit').isEnabled());
  });
}));

async function assertComparison(page, mode, values) {
  for (const [i, metric] of ['Total', 'Loss', 'Remaining'].entries()) {
    assert.equal(await shown(page, 'splitCompare' + mode + metric), values[i]);
  }
}

test('320px: comparison uses one allocation and only the selected mode is recorded', async suite => withApp(async page => {
  await eachBroker(page, suite, async () => {
    await splitTrade(page);
    await assertComparison(page, 'Lot', ['0.50 lot', '42,500円', '22,500円超過']);
    await assertComparison(page, 'Risk', ['0.28 lot', '19,000円', '1,000円']);
    assert.ok(await field(page, 'splitCompareLotRemaining').evaluate(element => element.classList.contains('is-over-budget')));
    assert.ok(await field(page, 'addSplit').isDisabled());
    assert.match(await shown(page, 'splitOut'), /このままでは記録できません/);

    for (const theme of ['dark', 'light']) {
      await page.evaluate(theme => { document.documentElement.dataset.fxTheme = theme; }, theme);
      assert.ok(await page.locator('.split-comparison-grid').evaluate(grid => {
        const [left, right] = Array.from(grid.children, column => column.getBoundingClientRect());
        return left.top === right.top && left.left >= 0 && left.right <= right.left &&
          right.right <= innerWidth && grid.scrollWidth === grid.clientWidth &&
          document.documentElement.scrollWidth === innerWidth;
      }), theme + ' comparison fits side by side');
    }
    await fill(page, 'split3', '');
    for (const mode of ['Lot', 'Risk']) {
      await assertComparison(page, mode, ['—', '—', '—']);
      assert.match(await shown(page, 'splitCompare' + mode + 'Reason'), /建値/);
    }
    await fill(page, 'split3', 151);
    await fill(page, 'weight1', 40);
    assert.equal(await value(page, 'weight3'), '20');
    assert.equal(await value(page, 'splitThirdShare'), '30');
    await assertComparison(page, 'Lot', ['0.50 lot', '47,500円', '27,500円超過']);
    await assertComparison(page, 'Risk', ['0.26 lot', '20,000円', '0円']);
    assert.equal(await value(page, 'splitMode'), 'lot');
    await select(page, 'splitMode', 'risk');
    assert.equal(await value(page, 'splitThirdShare'), '30');
    await assertComparison(page, 'Risk', ['0.26 lot', '20,000円', '0円']);
    await field(page, 'addSplit').click();
    await waitText(page, 'splitSaved', '記録しました');
    const id = await value(page, 'fxBrokerQuick');
    const key = bookKey(id);
    await page.waitForFunction(k => JSON.parse(localStorage.getItem(k))?.positions?.length === 3, key);
    const saved = await readBook(page, key);
    assert.equal(saved.splitMode, 'risk');
    assert.deepEqual(saved.positions.map(position => position.lot), [0.16, 0.06, 0.04]);
  });
}));

test('comparison handles sell entries, missing lots, and a fixed conversion rate', async suite => withApp(async page => {
  await eachBroker(page, suite, async () => {
    await splitTrade(page);
    await select(page, 'pair', 'EUR/USD');
    await select(page, 'side', 'sell');
    await fill(page, 'entry', '1.100');
    await fill(page, 'entryLot', '0.50');
    await fill(page, 'splitStop', '1.105');
    for (const [i, price] of ['1.100', '1.095', '1.090'].entries()) await fill(page, 'split' + (i + 1), price);
    assert.equal(await value(page, 'stop'), '1.105');
    for (const mode of ['Lot', 'Risk']) {
      await assertComparison(page, mode, ['—', '—', '—']);
      assert.match(await shown(page, 'splitCompare' + mode + 'Reason'), /USD\/JPYの円換算レート/);
    }
    await fill(page, 'fx', 150);
    await assertComparison(page, 'Lot', ['0.50 lot', '63,750円', '43,750円超過']);
    await assertComparison(page, 'Risk', ['0.18 lot', '18,000円', '2,000円']);
    await fill(page, 'entryLot', '');
    await assertComparison(page, 'Lot', ['—', '—', '—']);
    assert.match(await shown(page, 'splitCompareLotReason'), /使用ロット/);
    await assertComparison(page, 'Risk', ['0.18 lot', '18,000円', '2,000円']);
  });
}));

function legacyHistory(id) {
  const original = { id: 'old', date: '2026-12-08', pnl: 2300, tradePnl: 2500, swap: -200,
    memo: 'settlement memo', trade: { pair: 'USD/JPY', side: 'buy', entry: 150, stop: 149.5, lot: .1, entryReason: '200SMA reaction / ' + id } };
  const manual = { id: 'manual', date: '2026-12-09', pnl: -300, memo: 'manual record' };
  return { initial: '100000', history: [original, manual] };
}

test('320px: migrated closed trades keep their original rationale and separate notes per broker', async suite => withApp(async page => {
  const snapshots = {};
  await eachBroker(page, suite, async id => {
    const key = bookKey(id);
    const [original, manual] = legacyHistory(id).history;
    const rationale = original.trade.entryReason;
    assert.equal(await shown(page, 'historyBalance'), '102,000円');
    const button = id => page.locator('[data-history-reason="' + id + '"]');
    const show = async id => {
      const outer = field(page, 'historySettings');
      if (!await outer.evaluate(el => el.open)) await outer.locator(':scope > summary').click();
      const target = button(id);
      await target.evaluate(el => { el.closest('details').open = true; });
      await target.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
      await target.click();
    };
    const savedHistory = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)).history, key);
    const balance = await shown(page, 'historyBalance');
    await show('old');
    assert.equal(await value(page, 'entryReasonText'), rationale);
    assert.ok(await field(page, 'entryReasonText').evaluate(el => el.readOnly));
    assert.equal(await value(page, 'afterCloseNote'), '');
    await fill(page, 'afterCloseNote', 'cancel this draft');
    await field(page, 'entryReasonCancel').click();
    await field(page, 'entryReasonDialog').waitFor({ state: 'hidden' });
    assert.deepEqual(await savedHistory(), [original, manual]);
    await show('old');
    const note = 'Review after settlement / ' + id + '\nSecond line.';
    await fill(page, 'afterCloseNote', note);
    await field(page, 'entryReasonSave').click();
    await field(page, 'entryReasonDialog').waitFor({ state: 'hidden' });
    assert.ok(await button('old').evaluate(el => el.closest('details').open));
    assert.equal(await shown(page, 'historyBalance'), balance);
    await reloadBook(page);
    await show('old');
    const restoredReason = await value(page, 'entryReasonText');
    const restoredNote = await value(page, 'afterCloseNote');
    await field(page, 'entryReasonCancel').click();
    await field(page, 'entryReasonDialog').waitFor({ state: 'hidden' });
    assert.equal(restoredReason, rationale);
    assert.equal(restoredNote, note);
    await show('manual');
    assert.equal(await value(page, 'entryReasonText'), '');
    await fill(page, 'afterCloseNote', 'an observation without an original rationale');
    await field(page, 'entryReasonSave').click();
    await field(page, 'entryReasonDialog').waitFor({ state: 'hidden' });
    snapshots[id] = [{ ...original, afterCloseNote: note }, { ...manual, afterCloseNote: 'an observation without an original rationale' }];
    assert.deepEqual(await savedHistory(), snapshots[id]);
  });
  for (const [id, history] of Object.entries(snapshots)) {
    await switchTo(page, id);
    assert.deepEqual((await readBook(page, bookKey(id))).history, history);
    assert.deepEqual(await readBook(page, bookKey(id, legacyKey)), legacyHistory(id));
    assert.equal(await shown(page, 'historyBalance'), '102,000円');
  }
  await suite.test('an older tab changing V1 cannot silently overwrite or merge V2', () => withApp(async page => {
    const id = 'original';
    const v1 = legacyKey, v2 = stateKey;
    await open(page, 'accountSettings');
    await select(page, 'risk', '15');
    await page.waitForFunction(k => JSON.parse(localStorage.getItem(k))?.risk === '15', v2);
    const snapshot = () => page.evaluate(keys => keys.map(k => localStorage.getItem(k)), [v1, v2]);
    const current = (await snapshot())[1];
    assert.deepEqual(JSON.parse(current).history, legacyHistory(id).history);
    const older = legacyHistory(id);
    older.history.push({ id: 'later', date: '2026-12-10', pnl: 4700, memo: 'another tab' });
    const changed = JSON.stringify(older);
    // A second same-origin document simulates a late write by the old client.
    const other = await page.context().newPage();
    await other.goto(manualUrl);
    await other.evaluate(([key, value]) => localStorage.setItem(key, value), [v1, changed]);
    await other.close();
    await page.bringToFront();
    await waitText(page, 'fxSaveNotice', '旧画面の保存内容が変わりました');
    const locked = () => field(page, 'initial').evaluate(input => Boolean(input.closest('[inert]')));
    assert.equal(await locked(), true);
    assert.deepEqual(await snapshot(), [changed, current]);

    for (const useCurrent of [false, true]) {
      const [message] = await Promise.all([
        page.waitForEvent('dialog').then(async dialog => {
          if (useCurrent) await dialog.accept();
          else await dialog.dismiss();
          return dialog.message();
        }),
        page.reload()
      ]);
      assert.match(message, /旧画面に別の保存内容/);
      if (useCurrent) await waitForBook(page);
      else await waitText(page, 'fxSaveNotice', '新旧台帳の選択を保留中');
      assert.equal(await locked(), !useCurrent);
      assert.deepEqual(await snapshot(), [changed, current]);
    }
    await reloadBook(page);
    assert.equal(await shown(page, 'historyBalance'), '102,000円');
    assert.equal(await value(page, 'risk'), '15');
    assert.deepEqual(await snapshot(), [changed, current]);
  }, context => seedLegacy(context, { [legacyKey]: JSON.stringify(legacyHistory('original')) })));
}, context => seedLegacy(context, Object.fromEntries(
  brokers.map(({ id }) => [bookKey(id, legacyKey), JSON.stringify(legacyHistory(id))])
))));

test('320px: an off-scale stop exposes a display shortcut without changing the price', async () => withApp(async page => {
  await seedTrade(page);
  await open(page, 'stopPlanner');
  await open(page, 'chartSettings');
  await page.locator('[data-tf="5"]').tap();
  const csv = ['2026.12.10,10:00,150.001,150.010,149.998,150.006',
    '2026.12.10,10:05,150.006,150.012,150.001,150.007',
    '2026.12.10,10:10,150.007,150.015,150.003,150.013'].join('\n');
  await field(page, 'stopCsv').setInputFiles({ name: 'test.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  const shortcut = field(page, 'showStopLine'), line = field(page, 'lossMark');
  await shortcut.waitFor({ state: 'visible' });
  assert.equal(await field(page, 'stopHandle').isVisible(), true);
  assert.match(await line.getAttribute('class'), /outside/);
  const price = await value(page, 'stop');
  const loss = await shown(page, 'lossOut');
  await shortcut.tap();
  await shortcut.waitFor({ state: 'hidden' });
  assert.equal(await value(page, 'stopScale'), '50');
  assert.doesNotMatch(await line.getAttribute('class'), /outside/);
  assert.notEqual(await line.evaluate(el => getComputedStyle(el).borderTopColor), 'rgba(0, 0, 0, 0)');
  assert.equal(await value(page, 'stop'), price);
  assert.equal(await shown(page, 'lossOut'), loss);
  await select(page, 'stopScale', 'auto');
  await shortcut.waitFor({ state: 'visible' });
  await fill(page, 'stop', '149.999');
  await shortcut.waitFor({ state: 'hidden' });
  assert.doesNotMatch(await line.getAttribute('class'), /outside/);
}));

test('entry reference quote is display-only, fits 320px and follows the pair', async () => {
  await withApp(async page => {
    await select(page, 'pair','USD/JPY');
    await waitText(page,'entryQuotePrice','150.125');
    assert.match(await shown(page,'entryQuoteStatus'), /JST$/);
    await fill(page,'entry',150);
    await fill(page,'stop',149.5);
    await fill(page,'entryLot','0.42');
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await waitText(page,'entryQuotePrice','150.125');
    assert.deepEqual(await Promise.all(['entry','stop','entryLot'].map(id=>value(page,id))), ['150','149.5','0.42']);
    const heading = page.locator('#entrySection .quick-heading');
    const bounds = await heading.evaluate(el=>[el.scrollWidth,el.clientWidth,el.querySelector('h2').getBoundingClientRect().top,el.querySelector('.entry-quote').getBoundingClientRect().top]);
    assert.ok(bounds[0]<=bounds[1] && Math.abs(bounds[2]-bounds[3])<10);
    await select(page,'pair','EUR/USD');
    await waitText(page,'entryQuotePrice','1.12347');
    for(const [pair,status] of [['GBP/JPY','休場'],['AUD/JPY','最新値なし'],['CAD/JPY','取得不可']]){
      await select(page,'pair',pair);
      await waitText(page,'entryQuoteStatus',status);
      assert.equal(await shown(page,'entryQuotePrice'),'—');
    }
  },async context => {
    await context.route('https://biquote.io/api/*',route=>{
      const symbol=route.request().url().slice(-6);
      if(symbol==='CADJPY')return route.abort();
      return route.fulfill({json:{
        symbol, marketState:symbol==='GBPJPY'?'closed':'open', stale:symbol==='AUDJPY',
        timestamp:new Date().toISOString(), bid:symbol==='EURUSD'?1.12346:150.124, ask:symbol==='EURUSD'?1.12348:150.126
      },headers:{'Access-Control-Allow-Origin':'*'}});
    });
  });
});

test('320px: chart stop copy sits left of TradingView and copies the current valid stop', async () => {
  await withApp(async page => {
    await open(page,'stopPlanner');
    const copy=field(page,'copyChartStop'), tv=field(page,'tvMenuToggle');
    assert.equal(await page.locator('#mt4TransferTitle #mt4TransferBroker').count(), 1);
    for (const broker of brokers) {
      await switchTo(page, broker.id);
      const heading = await page.locator('.mt4-transfer-heading').boundingBox();
      const brokerBadge = await page.locator('#mt4TransferTitle #mt4TransferBroker').boundingBox();
      assert.equal(await shown(page, 'mt4TransferBroker'), broker.name || 'これまでのデータ');
      assert.ok(brokerBadge.x >= heading.x + heading.width + 11 && brokerBadge.x + brokerBadge.width <= 320);
    }
    await switchTo(page, 'original');
    const cardCopy=field(page,'copyStop');
    assert.ok(await cardCopy.isDisabled());
    assert.equal(await cardCopy.locator('#mt4TransferStop').textContent(),'—');
    assert.ok(!(await field(page,'copyStopHint').isVisible()));
    assert.equal(await copy.textContent(),'損切りコピー');
    assert.ok(await copy.isDisabled());
    await select(page,'pair','USD/JPY');
    await select(page,'side','buy');
    await fill(page,'entry','150.000');
    await fill(page,'stop','149.375');
    assert.ok(await copy.isEnabled());
    assert.ok(await cardCopy.isEnabled());
    assert.equal(await cardCopy.locator('#mt4TransferStop').textContent(),'149.375');
    assert.ok(!(await cardCopy.locator('#copyStopHint').isVisible()));
    assert.ok(await cardCopy.locator('svg').isVisible());
    assert.equal(await cardCopy.evaluate(el => getComputedStyle(el).borderTopWidth), '0px');
    assert.equal(await cardCopy.evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)');
    assert.ok((await cardCopy.boundingBox()).height >= 44);
    const y = await page.evaluate(() => ['mt4TransferLot','mt4TransferStop'].map(id => {
      const range = document.createRange();
      range.selectNodeContents(document.getElementById(id));
      return range.getBoundingClientRect().top;
    }));
    assert.ok(Math.abs(y[0] - y[1]) <= 1, 'lot and stop-price text should share a baseline: ' + y.join(', '));
    await cardCopy.locator('#mt4TransferStop').tap();
    await waitText(page,'copyStopStatus','149.375');
    assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'149.375');
    await copy.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
    const [a,b]=await Promise.all([copy.boundingBox(),tv.boundingBox()]);
    assert.ok(a.x+a.width<=b.x && Math.abs(a.y-b.y)<2 && b.x+b.width<=320 && a.height>=44 && Math.abs(a.width-b.width)<1);
    await copy.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
    await copy.tap();
    await waitText(page,'copyChartStopStatus','149.375');
    assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'149.375');
    await fill(page,'stop','149.500');
    assert.equal(await shown(page,'copyChartStopStatus'),'');
    await copy.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
    await copy.tap();
    await waitText(page,'copyChartStopStatus','149.500');
    assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'149.500');
    await open(page,'splitWorkbench');
    await fill(page,'split1','149.400');
    assert.ok(await copy.isDisabled());
    await fill(page,'split1','149.700');
    assert.ok(await copy.isEnabled());
  });
});

test('320px: risk presets and 0.1–50% custom rates persist without applying invalid edits', async () => {
 await withApp(async page => {
  await open(page,'accountSettings');
  await fill(page,'initial','100000');
  const options=await field(page,'risk').locator('option').evaluateAll(rows=>rows.map(o=>o.value));
  assert.deepEqual(options,['10','15','20','25','30','35','40','45','50','custom']);
  await select(page,'risk','15');
  await waitText(page,'allowOut','15,000');
  await select(page,'risk','custom');
  assert.ok(await field(page,'riskCustomPanel').isVisible());
  await fill(page,'riskCustom','17.5');
  await waitText(page,'allowOut','15,000');
  await field(page,'riskCustomApply').tap();
  await waitText(page,'allowOut','17,500');
  await waitText(page,'splitLossLimit','17,500');
  assert.equal(await value(page,'risk'),'17.5');
  await page.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.risk === '17.5', stateKey);
  await reloadBook(page);
  await open(page,'accountSettings');
  assert.equal(await value(page,'risk'),'17.5');
  await select(page,'risk','custom');
  for (const invalid of ['', '-0.1', '0', '0.01', '50.1', '17.55']) {
   await fill(page,'riskCustom',invalid);
   await field(page,'riskCustomApply').tap();
   assert.ok(await field(page,'riskCustomError').isVisible());
   await waitText(page,'allowOut','17,500');
   assert.equal((await readBook(page, stateKey)).risk, '17.5');
  }
  await field(page,'riskCustomCancel').tap();
  assert.ok(await field(page,'riskCustomPanel').isHidden());
  assert.equal(await value(page,'risk'),'17.5');
  await select(page,'risk','25');
  await waitText(page,'allowOut','25,000');
  assert.equal(await field(page,'risk').locator('option[value="17.5"]').count(),0);
  for (const [rate, expected] of [['0.1', '100円'], ['9.9', '9,900円'], ['50', '50,000円']]) {
    await select(page, 'risk', 'custom');
    await fill(page, 'riskCustom', rate);
    await field(page, 'riskCustomApply').tap();
    assert.equal(await field(page, 'riskCustomError').isVisible(), false, 'valid rate rejected: ' + rate);
    assert.equal(await value(page, 'risk'), rate);
    await page.waitForFunction(([key, rate]) => JSON.parse(localStorage.getItem(key))?.risk === rate,
      [stateKey, rate]);
    await reloadBook(page);
    await open(page, 'accountSettings');
    assert.equal(await value(page, 'risk'), rate);
    assert.equal(await shown(page, 'allowOut'), expected);
    assert.equal(await shown(page, 'splitLossLimit'), expected);
  }
 });
});

test('320px: TradingView Android app link follows pair and timeframe without replacing the preview', async () => {
  await withApp(async page => {
    await open(page,'stopPlanner');
    await select(page,'pair','USD/JPY');
    await page.locator('[data-tf="5"]').tap();
    const link=field(page,'tvAppLink');
    assert.equal(await link.textContent(),'アプリで開く ↗');
    const menu=field(page,'tvMenuToggle');
    assert.ok(await link.isHidden());
    await menu.tap();
    assert.ok(await link.isVisible());
    const verify=async symbol=>{
      const href=await link.getAttribute('href');
      const [path,spec]=href.split('#Intent;');
      assert.equal(path,'intent://jp.tradingview.com/chart/?symbol=OANDA%3A'+symbol+'&interval=5');
      assert.match(spec,/^scheme=https;package=com\.tradingview\.tradingviewapp;/);
      assert.equal(decodeURIComponent(spec.split('S.browser_fallback_url=')[1].split(';')[0]),'https://jp.tradingview.com/chart/?symbol=OANDA%3A'+symbol+'&interval=5');
    };
    await verify('USDJPY');
    await menu.press('Escape');
    assert.ok(await link.isHidden());
    await select(page,'pair','EUR/USD');
    await verify('EURUSD');
    await menu.tap();
    const bounds=await link.boundingBox();
    assert.ok(bounds.x>=0&&bounds.x+bounds.width<=320&&bounds.height>=44);
    await field(page,'tvPreviewOpen').tap();
    const dialog=page.locator('dialog.tv-preview[open]');
    await dialog.waitFor();
    assert.ok(await link.isHidden());
    await dialog.locator('button[type="submit"]').tap();
    await dialog.waitFor({state:'hidden'});
    await page.waitForFunction(()=>document.activeElement.id==='tvMenuToggle');
  });
});

test('320px: TradingView handoff derives each timeframe from the current chart', async()=>{
 await withApp(async page=>{
  await select(page,'pair','USD/JPY');
  for(const [tf,interval] of [[1,'1'],[5,'5'],[30,'30'],[60,'60'],[240,'240'],[1440,'D']]){
   await page.locator('[data-tf="'+tf+'"]').tap();
   await field(page,'tvMenuToggle').tap();
   assert.ok((await shown(page,'tvMenuContext')).startsWith('USD/JPY'));
   assert.match(await field(page,'tvAppLink').getAttribute('href'), new RegExp('interval='+interval+'#Intent;'));
   await field(page,'tvMenuToggle').press('Escape');
  }
 });
});
test('320px: same-account tab sync replaces the prior reference quote and app link',async()=>{
 await withApp(async page=>{
  await select(page,'pair','USD/JPY');
  await page.locator('[data-tf="5"]').tap();
  await waitText(page,'entryQuotePrice','150.125');
  const other=await page.context().newPage();
  await other.goto(url);
  await waitForBook(other);
  await select(other,'pair','EUR/USD');
  await other.waitForFunction(key=>JSON.parse(localStorage.getItem(key))?.pair==='EUR/USD',stateKey);
  await page.waitForFunction(()=>document.getElementById('pair').value==='EUR/USD');
  assert.notEqual(await shown(page,'entryQuotePrice'),'150.125');
  await page.bringToFront();
  await waitText(page,'entryQuotePrice','1.12347');
  assert.match(await field(page,'tvAppLink').getAttribute('href'),/OANDA%3AEURUSD&interval=5#Intent;/);
  await field(page,'tvMenuToggle').tap();
  assert.equal(await shown(page,'tvMenuContext'),'EUR/USD ・ 5分');
  await other.close();
 },async context=>{
  await context.route('https://biquote.io/api/*',route=>{
   const symbol=route.request().url().slice(-6);
   if(symbol==='EURUSD')return route.fulfill({json:{symbol,marketState:'open',timestamp:new Date().toISOString(),bid:1.12346,ask:1.12348},headers:{'Access-Control-Allow-Origin':'*'}});
   return route.fulfill({json:{symbol,marketState:'open',timestamp:new Date().toISOString(),bid:150.124,ask:150.126},headers:{'Access-Control-Allow-Origin':'*'}});
  });
 });
});

const taggedTrade = {id:'tagged',entryDay:'2026-12-08',pair:'USD/JPY',side:'buy',entry:150,stop:149.5,fx:1,lot:.1,riskPct:20,risk:5000,entryReason:'当時のメモ'};
const oldPositions = { initial: '100000', positions: [taggedTrade] };

test('320px: migrated entry classifications carry to history and review preserves the original', async () => withApp(async page => {
  const saved = () => readBook(page, stateKey);
  assert.deepEqual((await saved()).positions, [taggedTrade]);
  const selectTag=async text=>field(page,'reasonTagChoices').getByRole('button',{name:text,exact:true}).tap();
  const picked=id=>field(page,id).locator('li').allTextContents();
  const clickCentered=async locator=>{await locator.evaluate(el=>{for(let p=el.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;el.scrollIntoView({block:'center',behavior:'instant'});});await locator.tap();};
  const openPosition=()=>clickCentered(page.locator('[data-entry-reason="tagged"]'));
  const submit=async()=>{await field(page,'entryReasonSave').tap();await field(page,'entryReasonDialog').waitFor({state:'hidden'});};
  await openPosition();
  assert.equal(await value(page,'entryReasonText'),'当時のメモ');
  await field(page,'reasonTagCp').tap();await selectTag('ダブルトップ');
  await field(page,'reasonTagCp').tap();await selectTag('ダブルボトム');
  const closed=async()=>{assert.equal(await field(page,'reasonTagPanel').isVisible(),false);assert.equal(await field(page,'reasonTagMove').getAttribute('aria-expanded'),'false');};
  await field(page,'reasonTagMove').tap();await selectTag('200SMA反発');await closed();
  await field(page,'reasonTagMove').tap();await selectTag('水平線反発');await closed();
  assert.deepEqual(await picked('reasonPickedCp'),['ダブルボトム']);
  assert.deepEqual(await picked('reasonPickedMove'),['200SMA反発','水平線反発']);
  assert.ok(await field(page,'entryReasonDialog').evaluate(el=>el.scrollWidth===el.clientWidth));
  await field(page,'reasonTagMove').tap();await field(page,'reasonTagAdd').tap();await fill(page,'reasonTagName','独自の反発');await field(page,'reasonTagApply').tap();await closed();
  await submit();
  const entryTags={cp:'ダブルボトム',move:['200SMA反発','水平線反発','独自の反発']};
  assert.deepEqual((await saved()).positions[0],{...taggedTrade,entryReasonTags:entryTags});
  await reloadBook(page);await openPosition();assert.deepEqual(await picked('reasonPickedMove'),entryTags.move);
  await field(page,'reasonTagMove').tap();await selectTag('独自の反発');await field(page,'entryReasonCancel').tap();
  await field(page,'entryReasonDialog').waitFor({state:'hidden'});
  assert.deepEqual((await saved()).positions[0].entryReasonTags,entryTags);
  await clickCentered(page.locator('[data-close="tagged"]'));
  await fill(page,'closeTradePnl',2300);await field(page,'closeTradeDialog').getByRole('button',{name:'決済を記録',exact:true}).click();
  await field(page,'closeTradeDialog').waitFor({state:'hidden'});
  const original=(await saved()).history[0];
  assert.deepEqual(original.trade.entryReasonTags,entryTags);
  await open(page,'historySettings');
  const review=page.locator('[data-history-reason]');
  await review.evaluate(el=>{el.closest('details').open=true;});await clickCentered(review);
  assert.equal(await shown(page,'reasonTagLegend'),'振り返りの分類');
  assert.equal(await value(page,'entryReasonText'),'当時のメモ');
  await field(page,'reasonTagMove').tap();await selectTag('水平線反発');await closed();
  assert.deepEqual(await picked('reasonPickedMove'),['200SMA反発','独自の反発']);
  await fill(page,'afterCloseNote','決済後の気づき');await submit();
  const record=(await saved()).history[0];
  assert.deepEqual(record,{...original,afterCloseNote:'決済後の気づき',reviewReasonTags:{cp:'ダブルボトム',move:['200SMA反発','独自の反発']}});
  await switchTo(page,brokers[1].id);
  assert.equal((await readBook(page, bookKey(brokers[1].id))).reasonTagCatalog, undefined);
  await switchTo(page,'original');
  assert.deepEqual((await saved()).history[0],record);
  assert.deepEqual(await readBook(page, legacyKey), oldPositions);
}, context => seedLegacy(context, { [legacyKey]: JSON.stringify(oldPositions) })));

test('320px: Amber theme dropdown can be selected and remembered without affecting trade inputs', async () => withApp(async page => {
  await field(page, 'fxMenuToggle').tap();
  const choice = field(page,'fxThemeSelect');
  assert.equal(await choice.inputValue(), 'dark');
  assert.deepEqual(await choice.locator('option').allTextContents(), ['ライト','アンバー','ダーク']);
  assert.ok((await choice.boundingBox()).height >= 44);
  const getTheme = () => page.evaluate(() => ({ theme:document.documentElement.dataset.fxTheme, body:getComputedStyle(document.documentElement).backgroundColor }));
  assert.deepEqual(await getTheme(), { theme:'dark', body:'rgb(0, 0, 0)' });
  await choice.selectOption('light');
  assert.deepEqual(await getTheme(), { theme:'light', body:'rgb(223, 229, 232)' });
  await choice.selectOption('bunko');
  assert.deepEqual(await getTheme(), { theme:'bunko', body:'rgb(253, 248, 237)' });
  assert.equal(await choice.inputValue(), 'bunko');
  const saved = await page.evaluate(k => localStorage.getItem(k), stateKey);
  assert.ok(saved, 'theme comparison requires a real ledger');
  await reloadBook(page);
  assert.deepEqual(await getTheme(), { theme:'bunko', body:'rgb(253, 248, 237)' });
  assert.equal(await page.evaluate(k => localStorage.getItem(k), stateKey), saved);
  await field(page, 'fxMenuToggle').tap();
  assert.equal(await choice.inputValue(), 'bunko');
  await choice.selectOption('dark');
  assert.deepEqual(await getTheme(), { theme:'dark', body:'rgb(0, 0, 0)' });
}));

test('320px: terminal logo and mixed-case name fit every theme', async () => withApp(async page => {
  for (const mode of ['dark','light','bunko']) {
    await page.evaluate(value => { localStorage.setItem('fxRiskTheme', value); }, mode);
    await reloadBook(page);
    assert.equal(await page.locator('html').getAttribute('data-fx-theme'), mode);
    const brand = page.locator('.fx-brand-terminal');
    assert.equal(await brand.locator('.fx-brand-wordmark').textContent(), 'FX Risk Terminal');
    const mark = await brand.locator('svg').boundingBox();
    const name = await brand.locator('.fx-brand-wordmark').boundingBox();
    assert.ok(mark && name && name.x >= mark.x + mark.width && name.x + name.width <= 320);
    assert.ok(await page.locator('#fxMenuToggle').isVisible());
    const menu = page.locator('#fxMenuToggle');
    assert.equal(await menu.locator('svg').count(), 1);
    assert.equal(await page.locator('.fx-brand-sub').textContent(), 'ロット計算・リスク管理');
    assert.equal(await page.locator('.fx-brand-sub span').last().evaluate(el => getComputedStyle(el).whiteSpace), 'nowrap');
    assert.equal(await menu.evaluate(el => getComputedStyle(el).borderTopWidth), '0px');
    assert.ok((await menu.boundingBox()).height >= 44);
    assert.ok(mark.width >= 49 && mark.width < 52);
    assert.ok(Math.abs((mark.y + mark.height) - (name.y + name.height) - 16.4) <= 1);
    assert.equal(await page.locator('#fxHeader').evaluate(el => getComputedStyle(el).paddingBottom), '5px');
    const center = async loc => { const b = await loc.boundingBox(); return b.y + b.height / 2; };
    const menuCenter = await center(menu);
    for (const target of ['.fx-brand-sub','#fxBrokerBadge','#fxAppReload']) {
      assert.ok(Math.abs(await center(page.locator(target)) - menuCenter) <= 1);
    }
    await menu.tap();
    assert.equal(await menu.getAttribute('aria-expanded'), 'true');
    await page.locator('#fxMenuClose').tap();
    assert.equal(await menu.getAttribute('aria-expanded'), 'false');
    assert.ok(await page.locator('#fxAppReload').isVisible());
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
    if (process.env.FX_LOGO_PREVIEW) {
      await page.locator('#fxHeader').screenshot({path:join(process.env.FX_LOGO_PREVIEW, mode + '.png')});
    }
  }
}));

test('320px: open the last menu item in place and return from any manual chapter with one swipe', async () => withApp(async page => {
  await field(page,'fxMenuToggle').tap();
  const link=field(page,'fxManualLink');
  assert.equal(await link.evaluate(el => el.parentElement.lastElementChild === el), true);
  assert.equal(await link.textContent(),'マニュアル');
  assert.equal(await link.getAttribute('href'), './manual/');
  assert.equal(await link.getAttribute('target'),'_blank');
  assert.equal(await link.getAttribute('rel'),'noopener noreferrer');
  assert.ok((await link.boundingBox()).height >= 44);
  const before=await page.evaluate(()=>[location.href,history.length,scrollY]);
  let popups=0;
  page.on('popup',()=>popups++);
  await link.tap();
  const guide=page.locator('#fxManualDialog');
  await guide.waitFor({state:'visible'});
  assert.equal(await guide.locator('h1').textContent(),'操作マニュアル');
  assert.equal(await guide.locator('.sheet').count(),19);
  await guide.locator('.toc a[href="#connection"]').tap();
  assert.ok(Math.abs((await guide.locator('#connection').boundingBox()).y-6)<2);
  await guide.locator('#connection footer a[href="#capital"]').tap();
  assert.ok(Math.abs((await guide.locator('#capital').boundingBox()).y-6)<2);
  const c=await page.context().newCDPSession(page);
  const touch=(type,x,y)=>c.send('Input.dispatchTouchEvent',{
    type:'touch'+type,touchPoints:type==='End'?[]:[{id:1,x,y}]
  });
  await touch('Start',66,370);
  await touch('Move',119,373);
  await touch('Move',245,377);
  await touch('End');
  await c.detach();
  await guide.waitFor({state:'hidden'});
  assert.equal(popups,0);
  assert.equal(await field(page,'fxMenuToggle').getAttribute('aria-expanded'),'false');
  assert.deepEqual(await page.evaluate(()=>[location.href,history.length,scrollY]),before);
  // The direct guide remains reachable in a separate tab by an explicit modified click.
  await field(page,'fxMenuToggle').tap();
  const direct=await link.evaluate(el=>{
    let fallback=false;
    el.addEventListener('click',event=>{
      fallback=!event.defaultPrevented;
      event.preventDefault();
    },{once:true});
    el.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,ctrlKey:true}));
    return fallback ? el.href : '';
  });
  assert.equal(direct,manualUrl);
  assert.equal(await guide.isVisible(),false);
  const popup=await page.context().newPage();
  await popup.goto(direct);
  await popup.waitForLoadState();
  assert.equal(popup.url(),manualUrl);
  assert.equal(await popup.locator('h1').textContent(),'操作マニュアル');
  assert.ok(await popup.locator('#connection').count());
  await popup.close();
}));

test('320px: reverse stop prefills account allowance without overwriting a stop, accepts a manual amount, and aligns both fields', async () => withApp(async page => {
  await open(page, 'accountSettings');
  await fill(page, 'initial', 90000);
  await fill(page, 'credit', 10000);
  await select(page, 'risk', '20');
  await select(page, 'pair', 'USD/JPY');
  await select(page, 'side', 'buy');
  await fill(page, 'entry', 150);
  await fill(page, 'entryLot', '0.50');
  await fill(page, 'stop', '149.500');
  await open(page, 'reverseSection');
  assert.equal(await value(page, 'reverseYen'), '20,000');
  assert.equal(await shown(page, 'reverseStop'), '149.600');
  assert.equal(Number(await value(page, 'stop')), 149.5);
  const rects = await page.evaluate(() =>
    ['reverseLot','reverseYen'].map(id => {
      const { y, height } = document.getElementById(id).getBoundingClientRect();
      return [y, height];
    })
  );
  assert.deepEqual(rects[0], rects[1]);
  assert.equal(rects[0][1], 44);
  await page.locator('#reverseSection').screenshot({path:'reverse-allowance-preview.png'});
  await field(page, 'reverseUseAllowance').click();
  assert.equal(Number(await value(page, 'stop')), 149.6);
  assert.equal(await value(page, 'entryLot'), '0.50');
  const amount=field(page,'reverseYen');
  await amount.tap();
  assert.deepEqual(await amount.evaluate(e=>[e.selectionStart,e.selectionEnd]),[0,6]);
  await field(page,'reverseLot').tap();
  assert.equal(await value(page,'reverseYen'),'20,000');
  await amount.tap();
  await page.keyboard.insertText('７，５００');
  assert.equal(Number(await value(page, 'stop')), 149.85);
  assert.equal(Number(await value(page, 'splitStop')), 149.85);
  await select(page, 'risk', '25');
  assert.equal(await value(page, 'reverseYen'), '７，５００');
  assert.equal(Number(await value(page, 'stop')), 149.85);
  await field(page, 'reverseUseAllowance').click();
  assert.equal(await value(page, 'reverseYen'), '25,000');
  assert.equal(Number(await value(page, 'stop')), 149.5);
  await fill(page, 'reverseYen', '');
  assert.equal(await value(page, 'reverseYen'), '');
  assert.equal(await field(page, 'adjustReverseStop').isDisabled(), true);
  assert.equal(Number(await value(page, 'stop')), 149.5);
  await select(page, 'pair', 'EUR/JPY');
  assert.equal(await value(page, 'reverseYen'), '25,000');
  assert.equal(await value(page, 'stop'), '');
  await switchTo(page, 'b-test-broker-1');
  await open(page, 'accountSettings');
  await fill(page, 'initial', 50000);
  await fill(page, 'credit', 0);
  await select(page, 'risk', '10');
  await select(page, 'pair', 'USD/JPY');
  await select(page, 'side', 'sell');
  await fill(page, 'entry', 150);
  await fill(page, 'entryLot', '0.50');
  await open(page, 'reverseSection');
  assert.equal(await value(page, 'reverseYen'), '5,000');
  await page.waitForFunction(() => Number(document.getElementById('stop').value) === 150.1);
}));

test('320px: chart stop marks a loss above the account allowance and clears at or below it', async () => withApp(async page => {
  await seedTrade(page);
  await open(page, 'accountSettings');
  await fill(page, 'credit', 0);
  await select(page, 'risk', '20');
  await select(page, 'pair', 'USD/JPY');
  await select(page, 'side', 'buy');
  await fill(page, 'entry', 150);
  await fill(page, 'entryLot', '0.50');
  await fill(page, 'stop', '149.600');
  await open(page, 'stopPlanner');
  const knob=field(page,'stopHandle'), warning=page.locator('#lossMark.over-budget #stopLineLoss');
  const line=field(page,'lossMark');
  const style=()=>line.evaluate(e=>{const s=getComputedStyle(e);return {color:s.borderTopColor,width:s.borderTopWidth,shadow:s.boxShadow,bold:e.classList.contains('over-budget')};});
  const labels = () => line.evaluate(el => {
    const [price, distance] = el.children;
    return [price, ...distance.children].map(label => {
      const text = document.createRange();
      text.selectNodeContents(label);
      const box = text.getBoundingClientRect();
      const panel = getComputedStyle(label === price ? price : distance);
      return { color: getComputedStyle(label).color, background: panel.backgroundColor, x: box.left };
    });
  });
  await waitText(page,'stopLineLoss','20,000');
  assert.equal(await warning.isVisible(),false);
  const normal=await style();
  await knob.press('ArrowDown');
  assert.equal(await value(page,'stop'),'149.599');
  assert.equal(await warning.isVisible(),true);
  assert.equal((await style()).bold,true);
  assert.deepEqual(await warning.evaluate(e=>{const s=getComputedStyle(e.parentElement);return [s.backgroundColor,s.boxShadow,s.borderTopWidth];}),['rgb(182, 28, 56)','none','0px']);
  const red = await labels();
  assert.equal(red.length, 3);
  for (const cell of red) {
    assert.equal(cell.color, 'rgb(255, 255, 255)');
    assert.equal(cell.background, 'rgb(182, 28, 56)');
  }
  assert.ok(await warning.getAttribute('aria-label'));
  assert.notEqual((await style()).color,normal.color);
  assert.deepEqual([normal.width,normal.shadow],['2px','none']);
  const excess=await style();
  assert.deepEqual([excess.width,excess.shadow],[normal.width,normal.shadow]);
  assert.match(await shown(page,'stopLineLoss'),/20,050/);
  await page.locator('.stop-plot').screenshot({path:'stop-over-budget-same-line-preview.png'});
  await knob.press('ArrowUp');
  assert.equal(await warning.isVisible(),false);
  await knob.press('ArrowUp');
  assert.equal(await warning.isVisible(),false);
  await select(page,'risk','10');
  await warning.waitFor({state:'visible'});
  const beforeChange = await labels();
  await select(page,'risk','25');
  await warning.waitFor({state:'hidden'});
  const afterChange = await labels();
  for (const [i, cell] of afterChange.entries()) {
    assert.notEqual(cell.background, red[i].background);
    assert.ok(Math.abs(cell.x - beforeChange[i].x) < 0.25, 'warning moved label ' + i);
  }
  await fill(page,'entryLot','');
  await warning.waitFor({state:'hidden'});
  assert.equal((await style()).bold,false);
  await fill(page,'entryLot','0.50');
  await select(page,'side','sell');
  await fill(page,'stop','150.500');
  await waitText(page,'stopLineLoss','25,000');
  assert.equal(await warning.isVisible(),false);
  await knob.press('ArrowUp');
  assert.equal(await warning.isVisible(),true);
  await page.evaluate(()=>document.getElementById('stop').dispatchEvent(new Event('input',{bubbles:true})));
  assert.equal(Number(await value(page,'stop')),150.501);
}));

test('320px: split chart shortcut shows the shared stop before leg one and keeps it on scale', async () => withApp(async page => {
  await select(page,'pair','USD/JPY');
  await select(page,'side','buy');
  await fill(page,'entry',150);
  await open(page,'stopPlanner');
  await open(page,'chartSettings');
  await page.locator('[data-tf="5"]').tap();
  const csv = ['2026.12.10,10:00,150.001,150.010,149.998,150.006',
    '2026.12.10,10:05,150.006,150.012,150.001,150.007',
    '2026.12.10,10:10,150.007,150.015,150.003,150.013'].join('\n');
  await field(page,'stopCsv').setInputFiles({name:'test.csv',mimeType:'text/csv',buffer:Buffer.from(csv)});
  await page.waitForFunction(()=>document.querySelector('#stopCandles rect'));
  await open(page,'splitWorkbench');
  assert.equal(await page.locator('#splitWorkbench > summary').textContent(),'分割エントリー');
  await page.waitForFunction(()=>document.getElementById('split1').value==='150');
  await fill(page,'split1','');
  await fill(page,'splitStop','148.500');
  const line=field(page,'lossMark'),handle=field(page,'stopHandle');
  await field(page,'splitChartJump').tap();
  await line.waitFor({state:'visible'});
  await waitText(page,'lossMark','148.500');
  assert.equal(await value(page,'splitStop'),'148.500');
  assert.equal(await value(page,'split1'),'');
  assert.equal(await handle.isVisible(),false);
  assert.equal(await field(page,'entryMark').isVisible(),false);
  assert.equal(await field(page,'stopLinePips').isVisible(),false);
  assert.doesNotMatch(await line.getAttribute('class'),/outside|preview/);
  await field(page,'stopPlannerHint').scrollIntoViewIfNeeded();
  await page.locator('#stopPlanner').screenshot({path:'split-stop-chart-preview.png'});
  await fill(page,'split1','150');
  await field(page,'splitChartJump').tap();
  await handle.waitFor({state:'visible'});
  assert.doesNotMatch(await line.getAttribute('class'),/outside|preview/);
  await handle.press('ArrowUp');
  assert.equal(Number(await value(page,'splitStop')),148.501);
  assert.equal(Number(await value(page,'stop')),148.501);
  assert.equal(await value(page,'split1'),'150');
  assert.equal(await value(page,'stopScale'),'auto');
}));

test('320px: a blank stop shows an on-scale provisional line in new and split entries', async () => withApp(async page=>{
  await select(page,'pair','USD/JPY');
  await select(page,'side','buy');
  await fill(page,'entry','150');
  await open(page,'stopPlanner');
  await open(page,'chartSettings');
  await page.locator('[data-tf="5"]').tap();
  const csv=['2026.12.10,10:00,150.501,150.510,150.498,150.506',
    '2026.12.10,10:05,150.506,150.512,150.501,150.507',
    '2026.12.10,10:10,150.507,150.515,150.503,150.513'].join('\n');
  await field(page,'stopCsv').setInputFiles({name:'test.csv',mimeType:'text/csv',buffer:Buffer.from(csv)});
  await page.waitForFunction(()=>document.querySelector('#stopCandles rect'));
  const line=field(page,'lossMark'),handle=field(page,'stopHandle');
  await waitText(page,'lossMark','149.900');
  assert.doesNotMatch(await line.getAttribute('class'),/outside/);
  await open(page,'splitWorkbench');
  await page.waitForFunction(()=>document.getElementById('split1').value==='150');
  await fill(page,'split1','');
  await handle.waitFor({state:'visible'});
  await waitText(page,'lossMark','149.900');
  assert.equal(await value(page,'stop'),'');
  assert.equal(await value(page,'stopScale'),'auto');
  await fill(page,'split1','150.300');
  await field(page,'splitChartJump').tap();
  await waitText(page,'lossMark','150.200');
  assert.doesNotMatch(await line.getAttribute('class'),/outside/);
  assert.match(await line.getAttribute('class'),/preview/);
  assert.equal(await value(page,'splitStop'),'');
  await page.locator('.stop-plot').screenshot({path:'provisional-stop-preview.png'});
  await handle.press('ArrowDown');
  assert.equal(Number(await value(page,'splitStop')),150.199);
  assert.doesNotMatch(await line.getAttribute('class'),/preview/);
}));

test('320px: opening split entry copies a valid new entry only into an empty first leg', async () => withApp(async page => {
  const board=field(page,'splitWorkbench'), summary=board.locator('summary').first();
  await select(page,'pair','USD/JPY');
  await select(page,'side','buy');
  await fill(page,'entry','150.125');
  await fill(page,'stop','149.500');
  await fill(page,'entryLot','0.42');
  assert.equal(await value(page,'split1'),'');
  await summary.tap();
  await page.waitForFunction(()=>document.getElementById('split1').value==='150.125');
  assert.deepEqual(await Promise.all(['entry','stop','entryLot','split2','split3'].map(id=>value(page,id))),['150.125','149.500','0.42','','']);
  await fill(page,'split1','150.200');
  await summary.tap();
  await fill(page,'entry','150.300');
  await summary.tap();
  await page.waitForFunction(()=>document.getElementById('splitWorkbench').open);
  assert.equal(await value(page,'split1'),'150.200');
  await reloadBook(page);
  await open(page,'splitWorkbench');
  assert.equal(await value(page,'split1'),'150.200');
  await select(page,'pair','EUR/JPY');
  assert.equal(await value(page,'split1'),'');
}));

test('320px: split allocation sliders sync with manual input and respect automatic third share', async () => withApp(async page => {
  await splitTrade(page);
  await select(page,'splitCount','3');
  await select(page,'splitMode','lot');
  const first=field(page,'weightSlider1'),second=field(page,'weightSlider2'),third=field(page,'weightSlider3');
  assert.equal(await first.isVisible(),true);
  assert.equal(await second.isVisible(),true);
  assert.equal(await third.isVisible(),false);
  await fill(page,'weight1','50');
  await fill(page,'weight2','30');
  assert.equal(await value(page,'weightSlider1'),'50');
  assert.equal(await value(page,'splitThirdShare'),'20');
  const secondState=()=>second.evaluate(e=>[e.min,e.max,e.value]);
  const firstState=()=>first.evaluate(e=>[e.min,e.max,e.value]);
  const unchangedSecond=await secondState();
  await first.press('ArrowRight');
  assert.deepEqual(await secondState(),unchangedSecond);
  assert.equal(await value(page,'weight1'),'51');
  assert.equal(await value(page,'splitThirdShare'),'19');
  // Exercise the touch control at its far end; total still reserves the remaining leg.
  const firstTouch=page.locator('#splitWeightSliderRow1 .split-weight-touch');
  await firstTouch.tap({position:{x:(await firstTouch.boundingBox()).width-4,y:22}});
  assert.equal(await value(page,'weight1'),'69');
  assert.deepEqual(await secondState(),unchangedSecond);
  assert.equal(await value(page,'splitThirdShare'),'1');
  assert.equal(await field(page,'splitWeightWarning').isVisible(),false);
  await fill(page,'weight1','50');
  const unchangedFirst=await firstState();
  await second.press('ArrowLeft');
  assert.deepEqual(await firstState(),unchangedFirst);
  assert.equal(await value(page,'weight2'),'29');
  assert.equal(await value(page,'splitThirdShare'),'21');
  await page.locator('.split-weights').screenshot({path:'allocation-slider-preview.png'});
  await fill(page,'weight1','90');
  assert.equal(await field(page,'splitWeightWarning').isVisible(),true);
  assert.equal(await value(page,'weightSlider2'),'29');
  await second.press('ArrowLeft');
  assert.equal(await value(page,'weight2'),'9');
  assert.equal(await value(page,'splitThirdShare'),'1');
  await select(page,'splitMode','risk');
  assert.equal(await third.isVisible(),false);
  await fill(page,'weight1','60');
  await fill(page,'weight2','25');
  assert.equal(await value(page,'splitThirdShare'),'15');
  await select(page,'splitCount','2');
  assert.equal(await second.isVisible(),false);
  await fill(page,'weight1','72');
  assert.equal(await value(page,'splitSecondShare'),'28');
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),320);
}));

test('320px: stop chart shows a loss for provisional and partially entered split positions', async () => withApp(async page => {
  await seedTrade(page);
  await select(page,'pair','USD/JPY');
  await select(page,'side','buy');
  await fill(page,'entry',150);
  await fill(page,'stop','');
  await open(page,'stopPlanner');
  await waitText(page,'stopLineLoss','5,000円');
  assert.equal(await shown(page,'stopLineLoss'),'5,000円');
  assert.equal(await value(page,'stop'),'');
  assert.match(await field(page,'lossMark').getAttribute('class'),/preview/);
  await field(page,'stopHandle').press('ArrowDown');
  await waitText(page,'stopLineLoss','5,050円');
  await open(page,'splitWorkbench');
  await page.waitForFunction(()=>document.getElementById('split1').value==='150');
  await field(page,'splitChartJump').tap();
  await waitText(page,'stopLineLoss','2,525円（分割：1）');
  assert.equal(await field(page,'addSplit').isDisabled(),true);
  await fill(page,'split3',150.2);
  await waitText(page,'stopLineLoss','5,535円（分割：1・3）');
  await fill(page,'split3','');
  await fill(page,'split2',150.1);
  await waitText(page,'stopLineLoss','5,540円（分割：2）');
  await fill(page,'split3',150.2);
  await waitText(page,'stopLineLoss','8,550円（分割：3）');
  assert.equal(await shown(page,'stopLineLoss'),(await shown(page,'splitLossTotal'))+'（分割：3）');
  assert.equal(await field(page,'stopLineLoss').isVisible(),true);
  await fill(page,'splitStop','');
  await waitText(page,'stopLineLoss','8,500円（分割：3）');
  assert.equal(await value(page,'splitStop'),'');
  assert.equal(await field(page,'addSplit').isDisabled(),true);
}));

test('320px: provisional cross-currency loss never substitutes a missing conversion rate', async () => withApp(async page => {
  await seedTrade(page);
  await select(page,'pair','EUR/USD');
  await select(page,'side','sell');
  await fill(page,'entry','1.10000');
  await fill(page,'entryLot','0.50');
  await fill(page,'stop','');
  await open(page,'stopPlanner');
  await waitText(page,'stopLinePips','10.0 pips');
  await waitText(page,'stopLineLoss','—');
  await fill(page,'fx',150);
  await waitText(page,'stopLineLoss','7,500円');
  assert.equal(await value(page,'stop'),'');
  const inChart=()=>field(page,'stopLineLoss').evaluate(el=>{
    const amount=el.parentElement.getBoundingClientRect();
    const plot=document.getElementById('stopPlot').getBoundingClientRect();
    const line=document.getElementById('lossMark').getBoundingClientRect();
    return amount.top>=plot.top&&amount.bottom<=plot.bottom&&
      (amount.bottom<=line.top||amount.top>=line.bottom);
  });
  for(const mode of ['light','bunko','dark']){
    await page.evaluate(theme=>{document.documentElement.dataset.fxTheme=theme;},mode);
    assert.equal(await inChart(),true);
  }
  await fill(page,'fx','');
  await waitText(page,'stopLineLoss','—');
}));

test('320px: settings, new-entry reverse, and split display the same whole-yen allowance', async () => withApp(async page => {
  await seedTrade(page);
  await fill(page,'initial',100003);
  await fill(page,'credit',0);
  await select(page,'risk','20');
  await open(page,'splitWorkbench');
  await open(page,'reverseSection');
  assert.equal(await shown(page,'allowOut'),'20,000円');
  assert.equal(await shown(page,'splitLossLimit'),'20,000円');
  assert.equal(await value(page,'reverseYen'),'20,000');
  await fill(page,'reverseYen','15,000');
  await waitText(page,'reverseYenLabel','今回の許容損失額（円）');
  assert.equal(await value(page,'reverseYen'),'15,000');
  assert.equal(await shown(page,'splitLossLimit'),'20,000円');
  assert.equal(await shown(page,'allowOut'),'20,000円');
  await field(page,'reverseUseAllowance').click();
  assert.equal(await shown(page,'reverseYenLabel'),'許容損失額（円）');
  assert.equal(await value(page,'reverseYen'),'20,000');
  await fill(page,'initial',105007);
  assert.equal(await shown(page,'allowOut'),'21,001円');
  assert.equal(await shown(page,'splitLossLimit'),'21,001円');
  assert.equal(await value(page,'reverseYen'),'21,001');
}));

test('320px: chart drag and vertical swipe over risk allocation leave weights unchanged', async () => withApp(async page=>{
  await splitTrade(page);
  await select(page,'splitMode','risk');
  await fill(page,'weight1','71');
  await fill(page,'weight2','6');
  const weights=()=>Promise.all(['weight1','weight2','splitThirdShare'].map(id=>value(page,id)));
  const session=await page.context().newCDPSession(page);
  const move=async(target,xf,dx,dy)=>{
    await target.evaluate(e=>e.scrollIntoView({block:'center',behavior:'instant'}));
    const r=await target.boundingBox();
    const p={x:r.x+r.width*xf,y:r.y+r.height/2};
    const scrollBefore=await page.evaluate(()=>scrollY);
    await session.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[p]});
    for(let i=1;i<=4;i++)await session.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:p.x+dx*i/4,y:p.y+dy*i/4}]});
    await session.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    return scrollBefore;
  };
  try{
    await field(page,'splitChartJump').tap();
    const stop=await value(page,'splitStop');
    await move(field(page,'stopHandle'),.5,0,-32);
    assert.notEqual(await value(page,'splitStop'),stop);
    assert.deepEqual(await weights(),['71','6','23'],'chart drag must not alter allocation');
    const scrollBefore=await move(field(page,'weightSlider1'),.28,0,-85);
    await page.waitForFunction(y=>scrollY>y+15,scrollBefore);
    assert.deepEqual(await weights(),['71','6','23'],'vertical gesture starting over a slider must not alter allocation');
    await move(field(page,'weightSlider1'),.71,-45,0);
    const [first,...others]=await weights();
    assert.ok(+first<71 && +first>1,first);
    assert.deepEqual(others,['6',String(94-Number(first))]);
  }finally{await session.detach();}
}));

const oldSplit = {initial:'100000',credit:'0',risk:'28',pair:'USD/JPY',side:'buy',entry:'150',stop:'149.5',entryLot:'0.5',split1:'150',split2:'150.5',split3:'151',splitMode:'risk',splitCount:'3',weight1:'71',weight2:'6',weight3:'9'};
test('320px: legacy risk ratios migrate to percentages; final leg is automatic and invalid totals block recording', async()=>withApp(async page=>{
  const metric=id=>value(page,id).then(Number);
  const first=await metric('weight1'),second=await metric('weight2'),third=await metric('splitThirdShare');
  assert.ok(Math.abs(first-71/86*100)<1e-9);
  assert.ok(Math.abs(second-6/86*100)<1e-9);
  assert.ok(Math.abs(third-9/86*100)<1e-9);
  assert.equal(await field(page,'weightSlider3').isVisible(),false);
  await assertLots(page,['0.46 lot','0.01 lot','0.01 lot'],'0.48 lot');
  await open(page,'splitWorkbench');
  await page.locator('.split-weights').evaluate(e=>e.open=true);
  await fill(page,'weight1',70);
  await fill(page,'weight2',40);
  await waitText(page,'splitWeightWarning','100％を超えています');
  assert.equal(await value(page,'splitThirdShare'),'');
  assert.equal(await field(page,'addSplit').isDisabled(),true);
  const firstTrack=await value(page,'weightSlider1');
  await field(page,'weightSlider2').press('ArrowLeft');
  assert.equal(await value(page,'weightSlider1'),firstTrack);
  assert.equal(await value(page,'weight2'),'29');
  assert.equal(await value(page,'splitThirdShare'),'1');
  await fill(page,'weight1',60);
  await fill(page,'weight2',30);
  await select(page,'splitCount','2');
  await fill(page,'weight1',65);
  assert.equal(await value(page,'splitSecondShare'),'35');
  await fill(page,'weight1','100');
  assert.equal(await value(page,'splitSecondShare'),'');
  assert.equal(await field(page,'addSplit').isDisabled(),true);
  await fill(page,'weight1',65);
  await select(page,'splitCount','3');
  assert.deepEqual(await Promise.all(['weight1','weight2','splitThirdShare'].map(id=>value(page,id))),['60','30','10']);
  await page.waitForFunction(k=>JSON.parse(localStorage.getItem(k)||'{}').riskPercent3?.[0]==='60',stateKey);
  await reloadBook(page);
  assert.deepEqual(await Promise.all(['weight1','weight2','splitThirdShare'].map(id=>value(page,id))),['60','30','10']);
  assert.deepEqual(await readBook(page, legacyKey), oldSplit);
}, context => seedLegacy(context, { [legacyKey]: JSON.stringify(oldSplit) })));

test('320px: split bottom dock link opens the section and all seven controls fit', async()=>withApp(async page=>{
  await seedTrade(page);
  const dock=field(page,'fxAppDock'), link=field(page,'fxDockSplit'), workbench=field(page,'splitWorkbench');
  const labels = dock.locator(':scope > * > span');
  assert.deepEqual(await labels.allTextContents(),['エントリー','損切り','チャート','分割','保有','履歴','MT4連携']);
  // The dock is intentionally hidden while an input is being edited.
  await page.evaluate(()=>document.activeElement.blur());
  await dock.waitFor({ state: 'visible' });
  const mt4 = dock.getByRole('link', {name: 'MT4連携', exact: true});
  assert.equal(await mt4.getAttribute('href'), '#mt4Settings');
  assert.equal(await workbench.evaluate(e=>e.open),false);
  await link.tap();
  await page.waitForFunction(()=>{
    const section=document.querySelector('#splitWorkbench > summary').getBoundingClientRect();
    const header=document.getElementById('fxHeader').getBoundingClientRect();
    return document.getElementById('splitWorkbench').open&&section.top>=header.bottom&&section.bottom<innerHeight-52;
  });
  assert.equal(await link.getAttribute('aria-current'),'location');
  assert.equal(new URL(page.url()).hash,'#splitWorkbench');
  assert.equal(await value(page,'split1'),'150');
  assert.equal(await value(page,'entry'),'150');
  assert.equal(await value(page,'stop'),'149.5');
  for(const width of [320,375,390,412,430]){
    await page.setViewportSize({width,height:800});
    assert.ok(['MT4', 'MT4連携'].includes(await labels.last().innerText()));
    assert.equal(await dock.evaluate(e=>{
      const controls=[...e.children];
      const boxes=controls.map(item=>item.getBoundingClientRect());
      return controls.length===7&&document.documentElement.scrollWidth===innerWidth&&boxes.every((b,i)=>b.width>=44&&b.height>=44&&
        b.top===boxes[0].top&&(!i||b.left>=boxes[i-1].right-.1)&&
        controls[i].querySelector('span').getBoundingClientRect().width<=b.width);
    }),true);
  }
  await mt4.tap();
  await page.waitForFunction(() => document.querySelector('#mt4Settings').open);
  assert.equal(new URL(page.url()).hash, '#mt4Settings');
}));
