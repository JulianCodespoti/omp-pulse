// Runs after the repository's setup for two clients of one isolated daemon.
try {
  const page = await browser.newPage();
  const url = `${BASE}/app/`;
  const input = '[data-testid="new-session-input"]';
  await page.setViewport({width:390,height:844,deviceScaleFactor:1,isMobile:true,hasTouch:true});
  await openPairedPage(page,url,TOKEN,{waitUntil:'domcontentloaded'});
  await page.waitForSelector(input,{visible:true});
  await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');
  await page.goto('about:blank');
  publish(carried.daemonId, second);
  if (!await until(async () => (await version()).releaseId === second)) throw Error('no second client');
  // Let Chrome register and get the new release, but hold just the result
  // of startup's register() call. Update can be tapped before it resolves.
  const hook = await page.evaluateOnNewDocument(() => {
    const register = ServiceWorkerContainer.prototype.register;
    window.held = Promise.withResolvers();
    ServiceWorkerContainer.prototype.register = async function(...args) {
      const registration = await Reflect.apply(register,this,args);
      window.started = true;
      await window.held.promise;
      return registration;
    };
  });
  await page.goto(url,{waitUntil:'domcontentloaded'});
  await page.removeScriptToEvaluateOnNewDocument(hook.identifier);
  await page.waitForSelector(input,{visible:true});
  const entry = readFileSync(join(CLIENTS,second,'index.html'),'utf8').match(/assets\/index-[\w-]+\.js/)[0];
  await page.waitForFunction(() => window.started && navigator.serviceWorker.controller);
  await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).update().then(() => undefined));
  await page.waitForFunction(async () => (await navigator.serviceWorker.getRegistration())?.waiting?.state === 'installed');
  check('held: old page, real waiting worker', !(await page.content()).includes(entry));
  const next = page.waitForNavigation({waitUntil:'domcontentloaded',timeout:35000});
  const timedOut = page.waitForSelector('[data-slot="toast"][data-tone="error"]', {timeout:18000}).then(() => 'kept', () => 'no answer');
  await page.evaluate(() => window.dispatchEvent(new Event('app:update-now')));
  const outcome = await Promise.race([next.then(() => 'reloaded'), timedOut]);
  check('held: no reload while registration is pending',outcome==='kept',outcome);
  if (outcome === 'kept') {
    check('held: still on original page after deadline', !(await page.content()).includes(entry));
    await page.evaluate(() => window.held.resolve());
    await atRest(page);
    await page.waitForSelector('[data-slot="toast"][data-tone="error"] button',{visible:true});
    await page.click('[data-slot="toast"][data-tone="error"] button');
  }
  await next;
  await page.waitForSelector(input,{visible:true});
  check('held: paired browser loads new app after retry',(await page.content()).includes(entry));
} finally {
  await browser.close();
}
process.exit(failures ? 1 : 0);
