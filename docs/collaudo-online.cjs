// Pubblica: collaudo Playwright
'use strict';
const { chromium } = require('playwright');
const assert = require('node:assert/strict');

const visita = (u) => {
  try { const p = new URL(u); return p.origin + p.pathname; } catch { return '(URL non leggibile)'; }
};
const riga = (s) => String(s).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 200);
const erroriJs = (e) => (String(e.name || '').match(/^[A-Za-z]+Error$/) || ['Errore JavaScript'])[0];

async function collauda(url) {
  const browser = await chromium.launch(process.env.COLLAUDO_CHROMIUM ? { executablePath: process.env.COLLAUDO_CHROMIUM } : {});
  const errori = new Set(), avvisi = new Set();
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, acceptDownloads: false });
    const page = await context.newPage();
    let offline = false;
    page.on('pageerror', (e) => {
      if (errori.size < 30) errori.add((offline ? 'Offline: ' : 'Online: ') + erroriJs(e) + ' non gestito.');
    });
    page.on('response', (r) => {
      if (offline || r.status() < 400 || errori.size >= 30) return;
      if (new URL(r.url()).origin === url.origin && ['script', 'stylesheet'].includes(r.request().resourceType())) {
        errori.add('Risorsa HTTP ' + r.status() + ': ' + visita(r.url()));
      }
    });
    const iniziale = await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 20000 });
    assert.ok(iniziale?.ok(), 'Pagina iniziale: HTTP ' + (iniziale?.status() || 'senza risposta'));
    const pagina = new URL(page.url());
    assert.equal(pagina.origin, url.origin, 'Reindirizzamento a un altro dominio: verifica l’URL canonico di Pages.');
    assert.match(iniziale.headers()['content-type'] || '', /text\/html|application\/xhtml\+xml/i, 'La pagina iniziale non restituisce HTML.');
    const visibile = () => page.evaluate(() => Boolean(document.body?.innerText.trim()) ||
      [...document.querySelectorAll('canvas,svg,img,video,input,button')].some(el => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0));
    await page.waitForLoadState('load', { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(500);
    if (!await visibile()) errori.add('La pagina online non mostra testo o elementi visibili.');
    console.log('Pagina online: HTTP ' + iniziale.status() + ' · ' + visita(pagina));

    const base = pagina.pathname.replace(/[^/]*$/, '');
    const hrefs = await page.locator('a[href]').evaluateAll((as) => as.slice(0, 500).map(a => a.href));
    const interni = new Map();
    for (const href of hrefs) {
      let link;
      try { link = new URL(href); } catch { continue; }
      if (link.origin !== pagina.origin || link.username || link.password || link.search || !link.pathname.startsWith(base) || link.pathname === pagina.pathname) continue;
      link.hash = '';
      interni.set(link.href, link);
    }
    const insieme = [...interni.values()].slice(0, 20);
    for (let i = 0; i < insieme.length; i += 5) {
      await Promise.all(insieme.slice(i, i + 5).map(async (u) => {
        try {
          const r = await context.request.head(u.href, { timeout: 4500, maxRedirects: 0 });
          if ([404, 410].includes(r.status())) errori.add('Link HTTP ' + r.status() + ': ' + visita(u));
          else if (r.status() >= 300) avvisi.add('Link non confermato (HTTP ' + r.status() + '): ' + visita(u));
          await r.dispose();
        } catch { avvisi.add('Link non verificabile: ' + visita(u)); }
      }));
    }
    console.log('Link interni: controllati ' + insieme.length + ' di ' + interni.size + ' candidati (HEAD, senza login).');

    const manifest = await page.locator('link[rel~="manifest"]').count() > 0;
    const worker = await page.evaluate(async () => Boolean(await navigator.serviceWorker?.getRegistration()));
    if (manifest || worker) {
      try {
        await page.waitForFunction(() => !!navigator.serviceWorker?.controller, undefined, { timeout: 7000 });
      } catch {
        // Alcune app non chiamano clients.claim(): serve prima un'altra navigazione online.
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 12000 });
        await page.waitForFunction(() => !!navigator.serviceWorker?.controller, undefined, { timeout: 7000 });
      }
      offline = true;
      await context.setOffline(true);
      const r = await page.reload({ waitUntil: 'domcontentloaded', timeout: 12000 });
      assert.ok(r?.ok() && r.fromServiceWorker(), 'Il service worker non restituisce una pagina valida senza rete.');
      await page.waitForTimeout(500);
      assert.ok(await visibile(), 'La pagina offline è vuota.');
      console.log('Offline PWA: ricarica dal service worker riuscita. Non verifica tutte le funzioni dell’app.');
    } else {
      console.log('Offline: non provato (nessun manifest o service worker rilevato).');
    }
  } catch (e) {
    errori.add(e.name === 'AssertionError' ? riga(e.message)
      : e.name === 'TimeoutError' ? 'Tempo scaduto durante il collaudo (' + visita(url) + ').'
      : 'Apertura o ricarica non riuscita (' + visita(url) + ').');
  } finally { await browser.close(); }
  for (const avviso of avvisi) console.log('Avviso: ' + riga(avviso));
  for (const errore of errori) console.error('Errore: ' + riga(errore));
  console.log('Esito: ' + (errori.size ? errori.size + ' problemi' : 'nessun errore rilevato') + ', ' + avvisi.size + ' avvisi.');
  return errori.size ? 1 : 0;
}

if (require.main === module || module.id === '[stdin]') {
  const daWorkflow = process.env.COLLAUDO_URL_B64;
  Promise.resolve().then(() => {
    const url = new URL(daWorkflow ? Buffer.from(daWorkflow, 'base64').toString('utf8') : process.argv[2]);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || (daWorkflow && (url.protocol !== 'https:' || url.port || url.search || url.hash))) {
      throw new Error('URL non ammesso.');
    }
    return collauda(url);
  }).then((esito) => { process.exitCode = esito; }, () => { console.error('Impossibile avviare il collaudo: controlla URL e installazione di Chromium.'); process.exitCode = 1; });
}
module.exports = { collauda };
