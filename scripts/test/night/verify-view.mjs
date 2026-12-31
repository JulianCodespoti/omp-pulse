#!/usr/bin/env node
// Open the generated file, not the live app. A missing image, a mismatched
// control, or previously cached data must not pass as a side-by-side replay.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { launchBrowser } from '../../../e2e/lib/env.mjs';

const [file,out] = process.argv.slice(2);
const browser=await launchBrowser();
try {
  const page=await browser.newPage(), errors=[];
  page.on('pageerror',()=>errors.push('pageerror'));
  page.on('request',req=>{ if(/^https?:/.test(req.url())) errors.push('network'); });
  await page.setViewport({width:816,height:1190,deviceScaleFactor:1});
  await page.goto(pathToFileURL(file).href);
  await page.evaluate(()=>Promise.all([...document.images].map(img=>img.decode())));
  assert.equal(await page.$$eval('img',xs=>xs.filter(x=>x.naturalWidth===822).length),2);
  await page.screenshot({path:out});
  const read=()=>page.$eval('#step',s=>+s.value);
  assert.equal(await read(),4);
  await page.click('#prev'); assert.equal(await read(),3);
  await page.click('#next'); assert.equal(await read(),4);
  await page.select('section:first-child select','3');
  await page.select('section:last-child select','5');
  const pair=await page.$$eval('main select',xs=>xs.map(x=>x.value));
  assert.deepEqual(pair,['3','5']);
  await page.click('img'); await page.waitForSelector('dialog[open]');
  await page.click('dialog img'); await page.waitForSelector('dialog',{hidden:true});
  await page.click('#play'); await page.waitForFunction(()=>document.querySelector('#play').textContent==='Play');
  assert.equal(await read(),5);
  await page.setViewport({width:390,height:844,isMobile:true,hasTouch:true});
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  assert.deepEqual(errors,[]);
  console.log('Two images decoded, controls, pair selection, enlarged image, playback and phone width passed offline.');
} finally { await browser.close(); }
