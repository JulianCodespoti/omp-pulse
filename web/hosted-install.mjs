// Disposable GitHub VMs only. Test the installed program, its own service,
// one-use pairing link and embedded app. Never log a link or any CLI output
// that can contain one. No real accounts, fake daemon or injected client state.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import puppeteer from 'puppeteer-core';
import { installScriptedModel, startScriptedModel } from '../e2e/lib/scripted-model.mjs';
import { atRest, until } from '../e2e/lib/wait.mjs';

const env = process.env;
if (env.GITHUB_ACTIONS !== 'true' || env.VM_KIND !== 'github-hosted' || !env.RUNNER_TEMP) throw new Error('needs a fresh hosted runner');
const built = env.BUILT_MAIN === 'yes';
const cwd = join(env.RUNNER_TEMP, 'Example project');
mkdirSync(cwd);
const agent = join(homedir(), '.omp', 'agent');
mkdirSync(agent, { recursive: true });
writeFileSync(join(agent, 'config.yml'), JSON.stringify({startup: {setupWizard: false, checkUpdate: false}, marketplace: {autoUpdate: 'off'}}), {flag: 'wx'});
const port = 7681;
const host = '127.0.0.1';
const probe = createServer().listen(port, host);
await once(probe, 'listening');
await new Promise(resolve => probe.close(resolve));
const {server,baseUrl} = await startScriptedModel();
installScriptedModel(agent, baseUrl);
let requests = 0;
server.on('request', req => { if (req.url.endsWith('/chat/completions')) requests++; });
const address = `http://${host}:${port}`;
const serving = () => fetch(address + '/app/', {signal: AbortSignal.timeout(1200)}).then(r => r.ok, () => false);
const fail = reason => {console.error('::error::' + reason); process.exitCode = 1;};
function run(...args) {
  const result = spawnSync('omp-pulse', args, {cwd, encoding: 'utf8', timeout: 45000, windowsHide: true});
  if (result.status !== 0) {
    const why = ['Access is denied','Permission denied','not installed','not running','not found','failed to connect','Failed to connect','launchctl','schtasks','systemctl','timed out'].filter(hint => (result.stderr + result.stdout).includes(hint));
    if (args[0] === 'service') console.log('Service stderr:',result.stderr.replace(/[^\s]*[a-f0-9]{16,}[^\s]*/gi,'...').slice(0,450));
    throw new Error(`${args.join(' ')}: ${result.status ?? result.error?.code} ${why.join(', ')}`);
  }
  return result.stdout;
}
let daemon, browser, page;
let stage = 'version';
try {
  const version = run('--version').trim();
  console.log(version, process.platform, process.arch);
  if (!built) {
    const latest = await fetch(`https://github.com/${env.GITHUB_REPOSITORY}/releases/latest`, {method:'HEAD', redirect:'manual'});
    const tag = latest.headers.get('location')?.split('/').at(-1);
    if (version !== `omp-pulse ${tag?.slice(1)}`) fail(`Expected latest (${tag}), installed ${version}`);
  }
  if (env.PATH_MISSING) fail('README setup needs a PATH step. Continuing with it added.');
  stage = 'setup';
  const setup = built ? run('setup', '--yes') : run('setup');
  console.log('setup printed loopback link:', setup.includes(address), 'tells user to run serve:',setup.includes('omp-pulse serve'));
  if (built) console.log('Background running:',await serving(), 'Tailscale missing:', /Tailscale/i.test(setup));
  if (!(await serving())) {
    fail('No listener after README setup. Trying service install separately.');
    try {
      run('service', 'install');
      await until('service', serving, {every: 200});
      console.log('service install started the daemon');
    } catch (error) {
      console.log('Service unavailable:',error.message);
    }
  }
  if (!(await serving())) {
    stage = 'serve';
    console.log('Continuing with foreground serve');
    daemon = spawn('omp-pulse', ['serve'], {cwd, stdio: 'ignore'});
    await until('serve', serving, {every: 100});
  }
  stage = 'pair';
  const link = (built ? setup : run('pair')).match(/http:\/\/127\.0\.0\.1:7681\/app\/#pair=[0-9a-f]{64}/)?.[0];
  if (!link) throw new Error('no local link');
  stage = 'Chrome';
  const executablePath = ['/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find(existsSync);
  if (!executablePath) throw new Error('missing browser');
  browser = await puppeteer.launch({executablePath,headless:true});
  page = await browser.newPage();
  await page.setViewport({width:390,height:844,deviceScaleFactor:1,isMobile:true,hasTouch:true});
  page.on('response',r => { if (r.status() >= 400 || r.url().endsWith('/api/pair')) console.log('HTTP',r.status(), new URL(r.url()).pathname.split('/').slice(0,3).join('/').replace(/[a-f0-9]{16,}/ig,'...')); });
  stage = 'open the CLI link and press Connect';
  await page.goto(link, {waitUntil:'domcontentloaded'});
  await page.waitForSelector('form button[type=submit]:enabled', {visible:true});
  await atRest(page);
  await page.click('form button[type=submit]');
  stage = 'first chat';
  const input = '[data-testid="new-session-input"]';
  await page.waitForSelector(`[data-testid="paired-notifications"],${input}`,{visible:true});
  if (await page.$('[data-testid="paired-notifications"]')) {
    await page.evaluate(() => [...document.querySelectorAll('button')].find(b => b.textContent === 'Not now').click());
  }
  await page.waitForSelector(input,{visible:true});
  await atRest(page);
  console.log('Paired. Message field:',await page.$eval(input,t => t.placeholder));
  await page.type(input,'Reply with exactly: pineapple');
  stage = 'send';
  const send = '[data-testid="new-session-send"]:enabled';
  await page.waitForSelector(send,{visible:true});
  await page.click(send);
  stage = 'assistant reply';
  await page.waitForFunction(() => [...document.querySelectorAll('p,div,span')].some(el => !el.closest('[data-user-turn]') && el.textContent.trim() === 'pineapple' && el.getBoundingClientRect().height && el.checkVisibility({opacityProperty:true})), {timeout:60000});
  if (!requests) throw new Error('model not asked');
  console.log('PASS first reply: visible assistant text from real omp and a loopback scripted model. Requests:',requests);
} catch (error) {
  fail(`Failure at ${stage}: ${error.name}${page ? '' : ' ' + error.message.replace(/#pair=\S+/g,'[redacted]')}. Model requests: ${requests}`);
  if (page) {
    const controls = await page.evaluate(() => [...new Set([...document.querySelectorAll('[data-testid]')].filter(e=>e.getBoundingClientRect().height).map(e=>e.dataset.testid))].filter(id=>/^[a-z-]{1,40}$/.test(id)).slice(-30));
    console.log('Visible controls:',controls.join(', '));
  }
} finally {
  await browser?.close();
  daemon?.kill();
  server.closeAllConnections();
  server.close();
}
