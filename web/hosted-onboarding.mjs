// Look at the first two screens in a disposable terminal. Never choose a
// provider, sign in, send a prompt or print any terminal output.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { stripVTControlCharacters } from 'node:util';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { readFileSync } from 'node:fs';

const {GITHUB_ACTIONS, RUNNER_TEMP, VM_KIND} = process.env;
if (GITHUB_ACTIONS !== 'true' || VM_KIND !== 'github-hosted' || !RUNNER_TEMP) throw new Error('fresh GitHub VM required');
const guide = readFileSync('README.md','utf8');
if (!guide.includes('Run `omp setup`') || !guide.includes('**Esc** on the provider list')) throw new Error('guide changed');
const pty = createRequire(import.meta.url)(join(RUNNER_TEMP,'tty','node_modules','node-pty'));
// ConPTY's executable lookup doesn't append .exe like PowerShell does.
const command = process.platform === 'win32'
  ? execFileSync('where.exe',['omp.exe'],{encoding:'utf8'}).trim().split(/\r?\n/)[0]
  : 'omp';
const term = pty.spawn(command,['setup'],{cwd:homedir(),cols:148,rows:50,name:'xterm-256color'});
let stage = 'providers';
let text = '';
const limit = setTimeout(() => {
  console.log('Timed out waiting for',stage,'terminal bytes',text.length);
  term.kill();
},70000);
term.onData(part => {
  text = (text + part).slice(-200000);
  const view = stripVTControlCharacters(text).replace(/\s/g,'');
  if (stage === 'providers' && view.includes('Signintoyourproviders')) {
    console.log('PASS omp setup: Sign in to your providers');
    stage = 'models';
    text = '';
    term.write('\x1b');
  } else if (stage === 'models' && view.includes('Chooseyourdefaultmodel')) {
    console.log('PASS Esc: Choose your default model. Stopped without signing in.');
    stage = 'done';
    term.kill();
  }
});
term.onExit(() => {
  clearTimeout(limit);
  if (stage !== 'done') {
    console.error('::error::Did not see the',stage,'screen');
    process.exitCode = 1;
  }
});
