// Disposable GitHub VMs only. Test the installed program, its own service,
// one-use pairing link and embedded app. Never log a link or any CLI output
// that can contain one. No real accounts, fake daemon or injected client state.
import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify, stripVTControlCharacters } from 'node:util';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import puppeteer from 'puppeteer-core';
import { installScriptedModel, startScriptedModel } from '../e2e/lib/scripted-model.mjs';
import { atRest, until } from '../e2e/lib/wait.mjs';

const env = process.env;
if (env.GITHUB_ACTIONS !== 'true' || env.VM_KIND !== 'github-hosted' || !env.RUNNER_TEMP) throw new Error('needs a fresh hosted runner');
const built = env.BUILT_MAIN === 'yes';
const cwd = join(homedir(), 'Example project');
const readme = readFileSync('README.md','utf8').replaceAll('\r','');
const inference = env.MODEL === 'local';
const agent = join(homedir(), '.omp', 'agent');
const port = 7681;
const host = '127.0.0.1';
let server, model, requests = 0;
async function prepareProvider() {
  if (!inference) {
    const fixture = await startScriptedModel();
    server = fixture.server;
    installScriptedModel(agent,fixture.baseUrl);
    server.on('request', req => { if (req.url.endsWith('/chat/completions')) requests++; });
    return;
  }
  const folder = join(env.RUNNER_TEMP,'model');
  const binary = readdirSync(folder,{recursive:true}).find(path => /llama-server(\.exe)?$/.test(path));
  if (!binary) throw new Error('no llama-server');
  const executable = join(folder,binary);
  if (folder !== dirname(executable)) renameSync(join(folder,'model.gguf'),join(dirname(executable),'model.gguf'));
  const args = readme.match(/^ +\.\/llama-server (.*)$/m)?.[1].split(' ');
  if (!args?.includes('model.gguf')) throw new Error('no README model command');
  model = spawn(executable,[...args,'--metrics'],{cwd:dirname(executable), stdio:'ignore'});
  await until('local server',async () => {
    if (model.exitCode !== null) throw new Error(`llama-server exited ${model.exitCode}`);
    return fetch('http://127.0.0.1:8099/health').then(r => r.ok, () => false);
  },{timeout:90000,every:250});
  for (const file of ['models.yml','config.yml']) {
    const block = readme.split('`'+file+'`\n\n```yaml\n')[1]?.split('```')[0];
    if (!block) throw new Error('missing local instructions: '+file);
    writeFileSync(join(agent,file),block,{flag:'wx'});
  }
  console.log('Local CPU model ready: Qwen2.5-0.5B-Instruct');
}
async function modelCount() {
  if (!inference) return requests;
  const metrics = await fetch('http://127.0.0.1:8099/metrics').then(r=>r.text());
  const value = metrics.match(/^llamacpp:tokens_predicted_total\s+(\S+)/m);
  if (!value || !Number.isFinite(+value[1])) throw new Error('missing generation counter');
  return +value[1];
}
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
function installPulse(updating=false) {
  const method = env.INSTALL_METHOD;
  let result;
  if (process.platform === 'win32') {
    result = spawnSync(method,['-NoProfile','-NonInteractive','-File','web/hosted-install.ps1',updating ? 'update' : 'omp-pulse'],{encoding:'utf8',timeout:600000});
  } else {
    const lines = readme.split('\n');
    const brew = method === 'brew';
    const start = lines.findIndex(l => brew ? /^ +brew install .*\/tap\/omp-pulse$/.test(l) : /curl .*\/main\/install\.sh[ )]/.test(l));
    if (start < 0) throw new Error('missing install command');
    const commands = lines.slice(start,start+(brew?1:2)).join('\n');
    const shell = ['fish','bash','zsh'].includes(method) ? method : process.platform === 'darwin' ? 'zsh' : 'bash';
    const inspect = shell === 'fish' ? 'echo INSTALLED_DIR:(dirname (command -v omp-pulse))' : 'echo "INSTALLED_DIR:$(dirname "$(command -v omp-pulse)")"';
    const script = commands+'\n'+'omp-pulse --version && '+inspect;
    const flags = shell === 'fish' ? [] : [...(shell === 'zsh' ? ['-f'] : []),'-e','-o','pipefail'];
    result = spawnSync(shell,[...flags,'-c',script],{encoding:'utf8',timeout:360000,cwd:updating?cwd:undefined});
  }
  const dir = result.stdout?.match(/^INSTALLED_DIR:(.+)$/m)?.[1].trim();
  if (result.status!==0 || !dir) {
    const code = result.stdout?.match(/^FAIL PS [.A-Za-z0-9_-]+ [A-Za-z0-9_]+ line [0-9]+/m);
    if (code) console.error(code[0]);
    const httpStatus = result.stdout?.match(/^Download HTTP [0-9]{3}$/m);
    if (httpStatus) console.error(httpStatus[0]);
    const which = result.stdout?.match(/^AT PS [a-z]+ [a-zA-Z-]+/m);
    if (which) console.error(which[0]);
    const reason = ['403','404','429','timeout','checksum','not found','refused','permission','policy','blocked','cannot be loaded','SSL','running scripts','not recognized','download','console','not valid','Get-Command','Unable to connect','already installed'].filter(hint=>result.stderr?.includes(hint));
    throw new Error(`public installer ${method} failed, exit ${result.status} ${reason.join(' ')}`);
  }
  env.PATH = dir + (process.platform==='win32'?';':':') + env.PATH;
  console.log(updating ? 'PASS guide update outside checkout:' : 'PASS README install in original shell:', method);
  return dir;
}
// The release rehearsal needs a real terminal for both stdin and stdout.
// Keep the pairing link in memory and only accept the local service prompt.
function interactiveSetup(dir) {
  const pty = createRequire(import.meta.url)(join(env.RUNNER_TEMP,'tty','node_modules','node-pty'));
  return new Promise((resolve,reject) => {
    const exe = join(dir,process.platform === 'win32' ? 'omp-pulse.exe' : 'omp-pulse');
    const child = pty.spawn(exe,['setup'],{cwd,cols:180,rows:60});
    let reply='', answered=false;
    const limit = setTimeout(() => {
      reject(new Error('terminal setup timeout; accepted: '+answered));
      child.kill();
    },70000);
    child.onData(chunk => {
      reply += chunk;
      const output = stripVTControlCharacters(reply);
      if (!answered && output.includes('Go ahead? [Y/n]')) {
        if (!output.includes('start Pulse in the background') || output.includes('give Pulse a private HTTPS')) {
          reject(new Error('unexpected setup offer'));
          child.kill();
          return;
        }
        answered = true;
        console.log('PASS README setup in a terminal: accepted local background service');
        child.write('y\r');
      }
    });
    child.onExit(({exitCode}) => {
      clearTimeout(limit);
      if (exitCode !== 0 || !answered) reject(new Error('terminal setup exit '+exitCode+'; accepted: '+answered));
      else resolve(stripVTControlCharacters(reply));
    });
  });
}
const update = env.CHECK_UPDATE === 'yes';
let daemon, browser, page;
function terminalServer(dir) {
  const pty = createRequire(import.meta.url)(join(env.RUNNER_TEMP,'tty','node_modules','node-pty'));
  const exe = join(dir,process.platform === 'win32' ? 'omp-pulse.exe' : 'omp-pulse');
  const child = pty.spawn(exe,['serve'],{cwd,cols:180,rows:60});
  child.onData(()=>{});
  let ended = false;
  child.onExit(()=>{ended=true;});
  return {kill:()=>{if (!ended) child.kill();}, async interrupt() {
    child.write('\x03');
    await until('Ctrl+C to stop the running copy', async()=>ended && !(await serving()), {timeout:25000,every:125});
  }};
}
async function replaceForeground() {
  const guide = readFileSync(process.platform === 'win32' ? 'docs/user/windows.md' : 'docs/user/getting-started.md','utf8');
  if (!guide.includes('Ctrl+C') || !/omp-pulse(?:\.exe)? serve/.test(guide)) throw new Error('no instructions to stop foreground Pulse');
  const from = run('--version').trim();
  if (from !== 'omp-pulse 0.4.1') throw new Error('expected the public foreground release');
  stage = 'Ctrl+C';
  await daemon.interrupt();
  console.log('PASS Ctrl+C stopped the old process and released the listener');
  if (env.UPDATE_URL) env.OMP_PULSE_BASE_URL = env.UPDATE_URL;
  stage = 'reinstall';
  const dir = installPulse(true);
  const version = run('--version').trim();
  if (version !== (env.UPDATE_VERSION ? `omp-pulse ${env.UPDATE_VERSION}` : from)) throw new Error('wrong replacement version');
  stage = 'restart';
  daemon = terminalServer(dir);
  await until('replacement listener',serving,{every:100});
  const response = await fetch(address+'/app/release-id');
  const id = (await response.text()).trim();
  if (!response.ok || !/^[a-f0-9-]{20,50}$|^r2-[a-f0-9-]{20,50}$/.test(id)) throw new Error('replacement has no client');
  console.log('PASS replacement running:',version,id);
}
let stage = 'provider';
async function startHost() {
  mkdirSync(cwd);
  mkdirSync(agent, { recursive: true });
  if (!inference) writeFileSync(join(agent, 'config.yml'), JSON.stringify({startup: {setupWizard: false, checkUpdate: false}, marketplace: {autoUpdate: 'off'}}), {flag: 'wx'});
  const probe = createServer().listen(port, host);
  await once(probe, 'listening');
  await new Promise(resolve => probe.close(resolve));
  await prepareProvider();
  stage = 'omp preflight';
  if (!readme.includes('omp --no-session -p "Reply with exactly: ready"')) throw new Error('README has no independent provider check');
  // omp also accepts a piped prompt. Never leave it waiting for more input.
  const started = Date.now();
  const command = promisify(execFile)('omp',['--no-session','-p','Reply with exactly: ready'],{cwd,timeout:inference ? 900000 : 60000});
  command.child.stdin.end();
  const preflight = await command.catch(error=>{throw new Error('provider check exit '+error.code);});
  if (!/\bready\b/i.test(stripVTControlCharacters(preflight.stdout))) throw new Error('model did not return ready');
  console.log('PASS CLI preflight: ready. Provider count:', await modelCount());
  console.log('CLI seconds:',Math.round((Date.now()-started)/1000));
  requests = 0;
  stage = 'Pulse installer';
  const dir = env.INSTALL_FROM_GUIDE === 'yes' ? installPulse() : undefined;
  stage = 'version';
  const version = run('--version').trim();
  console.log(version, process.platform, process.arch);
  if (env.EXPECTED_VERSION && version !== `omp-pulse ${env.EXPECTED_VERSION}`) throw new Error('installed version is not the rehearsal version');
  if (!built) {
    const latest = await fetch(`https://github.com/${env.GITHUB_REPOSITORY}/releases/latest/download/SHA256SUMS`);
    const tag = 'v' + (await latest.text()).match(/omp-pulse-([0-9.]+)-x86_64-unknown-linux-musl\.tar\.gz/)?.[1];
    if (version !== `omp-pulse ${tag?.slice(1)}`) {
      if (env.INSTALL_METHOD !== 'brew') fail(`Expected latest (${tag}), installed ${version}`);
      else console.log(`Homebrew installed ${version}; latest ${tag}`);
    }
  }
  stage = 'setup';
  const setup = built && dir ? await interactiveSetup(dir) : built ? run('setup', '--yes') : run('setup');
  console.log('setup printed loopback link:', setup.includes(address), 'tells user to run serve:',setup.includes('omp-pulse serve'));
  if (built) console.log('Background running:',await serving(), 'Tailscale missing:', /Tailscale/i.test(setup));
  if (!(await serving())) {
    if (built || !/^ +omp-pulse serve$/m.test(readme)) throw new Error('no listener after README setup');
    stage = 'serve';
    console.log('Continuing with README foreground serve');
    daemon = update ? terminalServer(dir) : spawn('omp-pulse', ['serve'], {cwd, stdio: 'ignore'});
    await until('serve', serving, {every: 100});
  }
  if (built && dir) {
    const response = await fetch(address + '/app/release-id');
    const id = (await response.text()).trim();
    if (!response.ok || !/^[a-f0-9]{20}$/.test(id)) throw new Error('no embedded identity');
    console.log('Rehearsal client:',id);
  }
  return setup;
}
function containerSetup() {
  // The minimal image has no Node or browser. Read its private setup
  // output directly through Docker on this disposable VM, never a log.
  const run = spawnSync('docker',['exec','--user','demo','pulse-demo','cat','/home/demo/setup.log'],{encoding:'utf8'});
  if (run.status !== 0) throw new Error('no setup output in the container');
  return run.stdout;
}
try {
  const setup = env.LINUX_BASE === 'yes' ? containerSetup() : await startHost();
  stage = 'pair';
  const link = setup.match(/http:\/\/127\.0\.0\.1:7681\/app\/#pair=[0-9a-f]{64}/)?.[0];
  if (!link) throw new Error('no local link');
  stage = 'browser';
  const firefox = process.platform === 'linux' && process.arch === 'arm64';
  const executablePath = firefox ? '/usr/bin/firefox' : ['/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find(existsSync);
  if (!executablePath) throw new Error('missing browser');
  browser = await puppeteer.launch({executablePath,headless:true,protocolTimeout:1000000,browser:firefox ? 'firefox' : 'chrome'});
  console.log('Fresh browser:', await browser.version());
  page = await browser.newPage();
  await page.setViewport({width:390,height:844,deviceScaleFactor:1,isMobile:!firefox,hasTouch:!firefox});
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
  // A new daemon can still be answering an old cached app. Let the original
  // worker take control, then use Pulse's own Update button if it pins the page.
  const entry = env.EXPECTED_ENTRY;
  const loaded = () => page.evaluate(name => [...document.scripts].some(script =>
    script.src === new URL(name, location.href).href), entry);
  if (update) {
    if (entry) {
      stage = 'original app cache';
      await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated', {timeout:90000});
      if (await loaded()) throw new Error('expected the old client first');
      console.log('PASS original browser controlled by the public release');
    }
    await page.goto('about:blank');
    await replaceForeground();
    stage = 'pairing after replacement';
    if (entry) {
      // Observe the browser's own registration and checks. Don't make a
      // request for sw.js, trigger an update or change the returned promise.
      page.on('console', message => {
        if (/^worker (register|check|found|ready) (start|none|installing|installed|failed) [0-9]+$/.test(message.text())) console.log(message.text());
      });
      await page.evaluateOnNewDocument(() => {
        const report = (where, value) => console.log('worker '+where+' '+value+' '+Math.round(performance.now()));
        for (const [owner,key,label] of [[ServiceWorkerContainer.prototype,'register','register'],[ServiceWorkerRegistration.prototype,'update','check']]) {
          const original = owner[key];
          owner[key] = function(...args) {
            report(label,'start');
            const promise = Reflect.apply(original,this,args);
            promise.then(reg => {
              report(label,reg.installing?.state || reg.waiting?.state || 'none');
              if (key === 'register') reg.addEventListener('updatefound', () => {
                const current = reg.installing;
                report('found',current?.state || 'none');
                current?.addEventListener('statechange', () => { if (current.state === 'installed') report('ready','installed'); });
              });
            }, () => report(label,'failed'));
            return promise;
          };
        }
      });
    }
    await page.goto(address+'/app/', {waitUntil:'domcontentloaded'});
    await page.waitForSelector(input,{visible:true});
    await atRest(page);
    console.log('PASS still paired after reload without a code');
  }
  if (entry) {
    if (update) {
      // With no chats yet, 0.4.1 can have a waiting worker but no Update
      // banner. Use the Version row, then check it from the replacement app.
      const versionRow = '[data-testid="settings-about"]';
      const openSettings = async status => {
        stage = 'Settings / Version: ' + status;
        for (const id of ['new-session-menu','switcher-settings']) {
          const selector = `[data-testid="${id}"]`;
          await page.waitForSelector(selector,{visible:true});
          await atRest(page);
          await page.locator(selector).click();
        }
        await page.waitForFunction((selector,expected) => {
          const row = document.querySelector(selector);
          return row?.getBoundingClientRect().height && row.textContent.includes('Version') && row.textContent.includes(expected);
        }, {}, versionRow, status);
        await atRest(page);
        await page.$eval(versionRow, row => row.scrollIntoView({block:'center'}));
        await atRest(page);
        console.log('PASS Settings / Version:',status);
      };
      // Page navigation alone is not success. Follow the Version row again
      // if the first reload still shows the old app. Never clear a pairing.
      const state = async label => {
        const result = await page.evaluate(async () => {
          const registration = await navigator.serviceWorker.getRegistration();
          return {controlled:!!navigator.serviceWorker.controller, installing:registration?.installing?.state,
            waiting:registration?.waiting?.state, active:registration?.active?.state};
        });
        console.log(label, (await loaded()) ? 'new entry' : 'old entry', JSON.stringify(result));
      };
      for (let click=1; click<=2 && !(await loaded()); click++) {
        await openSettings('Update available');
        stage = 'Update on the Version page';
        await page.locator(versionRow).click();
        const button = await page.waitForFunction(() => [...document.querySelectorAll('button')]
          .find(b => b.textContent.trim() === 'Update' && b.getBoundingClientRect().height && !b.closest('[data-testid="app-banner"]')));
        await atRest(page);
        if (click === 2) {
          stage = 'let Pulse finish downloading before a second tap';
          await page.waitForFunction(async () => (await navigator.serviceWorker.getRegistration())?.waiting?.state === 'installed', {timeout:90000});
          console.log('PASS left Version open for the background download');
        }
        await state('Before tap '+click+':');
        stage = 'reload after pressing Update';
        await Promise.all([page.waitForNavigation({waitUntil:'domcontentloaded', timeout:90000}), button.asElement().click()]);
        await page.waitForSelector(input,{visible:true});
        await atRest(page);
        await state('After tap '+click+':');
        if (await loaded()) console.log('PASS accepted Update on the cached client');
      }
      if (!(await loaded())) throw new Error('still showing the cached client');
      await openSettings('Up to date');
      stage = 'reopen the same address, still paired';
      await page.goto(address+'/app/', {waitUntil:'domcontentloaded'});
      await page.waitForSelector(input,{visible:true});
      await atRest(page);
      await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');
      console.log('PASS paired after reopening with an active worker');
    }
    stage = 'matching browser bundle before the first message';
    if (!(await loaded())) throw new Error('different browser bundle');
    console.log('PASS paired browser loaded',entry);
  }
  stage = 'choose project';
  const chip = '[data-testid="new-session-project"]';
  await page.click(chip);
  await page.waitForSelector('[data-testid="dir-row"], [data-testid="project-other-folder"]', {visible:true});
  await atRest(page);
  if (await page.$('[data-testid="project-other-folder"]')) {
    stage = 'tap Other folder';
    await page.locator('[data-testid="project-other-folder"]').click();
  }
  stage = 'find example folder';
  const target = '[data-testid="dir-row"][aria-label$="Example project"]';
  await page.waitForSelector(target, {visible:true});
  await atRest(page);
  await page.click(target);
  stage = 'choose the folder';
  await page.waitForFunction(() => document.querySelector('[data-testid="folder-crumb-current"]')?.textContent === 'Example project');
  await atRest(page);
  await page.locator('[data-testid="folder-use"]:enabled').click();
  stage = 'check selected project';
  await page.waitForFunction(sel => document.querySelector(sel)?.textContent.includes('Example project'), {}, chip);
  await atRest(page);
  console.log('PASS chose empty project folder');
  const prompt = readme.match(/`(Reply with exactly: pineapple)`/)?.[1];
  if (!prompt) throw new Error('missing README message');
  await page.type(input,prompt);
  stage = 'send';
  const send = '[data-testid="new-session-send"]:enabled';
  await page.waitForSelector(send,{visible:true});
  const before = await modelCount();
  const sentAt = Date.now();
  await page.click(send);
  stage = 'assistant reply';
  // Require a completed, visible assistant message. Never print model text.
  await page.waitForSelector('[data-testid="turn-footer"][data-state="done"]',{visible:true,timeout:inference ? 900000 : 60000});
  await atRest(page);
  const reply = await page.evaluate(() => {
    const text = [...document.querySelectorAll('[data-testid="reply-text"]')].filter(el =>
      !el.closest('[data-user-turn]') && el.getBoundingClientRect().height && el.getBoundingClientRect().top < innerHeight &&
      el.getBoundingClientRect().bottom > 0 && el.checkVisibility({opacityProperty:true})
    ).at(-1)?.innerText.trim() ?? '';
    return {chars:text.length, exact:/^pineapple[.!]?$/i.test(text), contains:/\bpineapple\b/i.test(text), echo:/Reply with exactly/i.test(text)};
  });
  console.log('Turn seconds:',Math.round((Date.now()-sentAt)/1000));
  console.log('Finished visible assistant message:', JSON.stringify(reply));
  if (!reply.chars || reply.echo || (!inference && !reply.exact)) throw new Error('missing model answer');
  stage = 'measure fresh model activity';
  const after = await until('model request',async()=>{const n=await modelCount();return n>before?n:0;},{every:250});
  console.log('PASS first reply:', reply.exact ? 'pineapple' : 'other wording', 'visible from omp and',inference ? 'local Qwen (tokens)' : 'scripted model (requests)', before, 'to', after);
} catch (error) {
  fail(`Failure at ${stage}: ${error.name}${page ? '' : ' ' + error.message.replace(/#pair=\S+/g,'[redacted]')}. Model requests: ${requests}`);
  if (page) {
    if (inference) console.log('Local generation counter:', await modelCount().catch(()=>-1));
    const controls = await page.evaluate(() => [...new Set([...document.querySelectorAll('[data-testid]')].filter(e=>e.getBoundingClientRect().height).map(e=>e.dataset.testid))].filter(id=>/^[a-z-]{1,40}$/.test(id)).slice(-30));
    console.log('Visible controls:',controls.join(', '));
  }
} finally {
  await browser?.close();
  if (update && daemon && !process.exitCode) await daemon.interrupt();
  else daemon?.kill();
  server?.closeAllConnections();
  server?.close();
  // Some CPU servers stay alive on SIGTERM after the completed reply. Stop
  // only our disposable model child, then wait for it before leaving this VM.
  if (model?.pid && model.exitCode === null && model.signalCode === null) {
    const stopped = once(model, 'exit', {signal: AbortSignal.timeout(60000)});
    const grace = setTimeout(() => {
      console.log('Stopping the test model after the grace period');
      model.kill('SIGKILL');
    }, 10000);
    try {
      model.kill();
      await stopped;
    } finally {
      clearTimeout(grace);
    }
  }
}
// node-pty 1.1 leaves ConPTY's output worker alive when the child has
// already exited normally, including after Ctrl+C. End only this test
// process, after the browser and model have closed and stdout has drained.
if (process.platform === 'win32' && (built || update)) {
  await new Promise(resolve => process.stdout.write('Windows terminal test finished\n', resolve));
  process.exit(process.exitCode ?? 0);
}
