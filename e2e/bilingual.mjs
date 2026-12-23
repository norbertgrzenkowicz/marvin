import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright-core';

const [model,polish,english] = process.argv.slice(2);
assert.ok(model && polish && english,'Pass a Whisper model, Jacek pizza preview WAV and whisper.cpp jfk.wav');
const dir = await mkdtemp(join(tmpdir(),'marvin-bilingual-'));
const app = spawn('bin/marvin',['-listen','127.0.0.1:0','-db',join(dir,'test.db'),'-provider','local'],
  {env:{PATH:process.env.PATH,HOME:dir,MARVIN_WHISPER_MODEL:model}});
let browser;
try {
  const [msg] = await once(app.stderr,'data');
  const url = msg.toString().match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const state = () => fetch(url+'/api/state').then(r=>r.json());
  assert.equal((await state()).whisper,true);
  const wav = join(dir,'speech.wav');
  execFileSync('ffmpeg',['-loglevel','error','-i',polish,'-af','apad=pad_dur=5','-ar','48000',wav]);
  browser = await chromium.launch({args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--use-file-for-fake-audio-capture='+wav]});
  const page = await browser.newPage();
  page.setDefaultTimeout(55000);
  await page.goto(url);
  await page.getByTestId('bot-marvin').waitFor();
  const pizza = /chciałbym zam[oó]wić pizz[eę]/iu;
  async function transcribe(file,expected,languageChoice='auto') {
    const body = execFileSync('ffmpeg',['-loglevel','error','-i',file,'-ac','1','-ar','16000','-f','s16le','-']);
    const response = await fetch(url+'/api/transcribe?lang='+languageChoice,{method:'POST',headers:{'Content-Type':'application/octet-stream'},body});
    assert.equal(response.status,200);
    const {text,language} = await response.json();
    assert.equal(language,file===polish?'pl':'en');
    console.log(text);
    assert.match(text,expected);
  }
  for (const [file,expected] of [[polish,pizza],[english,/country/i],[polish,pizza]]) {
    await transcribe(file,expected);
  }
  await Promise.all([transcribe(polish,pizza,'pl'),transcribe(english,/country/i,'en')]);
  await page.click('#mic');
  await page.waitForFunction(()=>document.querySelector('#draft').value.length>0);
  const draft = page.getByTestId('composer');
  assert.match(await draft.inputValue(),pizza);
  assert.equal((await state()).jobs.length,0);
  await draft.fill('');
  await page.click('#actions');
  await page.locator('#shortcuts select').selectOption('pl');
  await page.keyboard.press('Escape');
  await page.reload();
  await page.getByTestId('bot-marvin').waitFor();
  await page.click('#call');
  const picker = page.locator('dialog.vc').getByLabel('Microphone language');
  assert.equal(await picker.inputValue(),'pl');
  await picker.selectOption('auto');
  await page.waitForResponse(r=>r.url().endsWith('/api/transcribe?lang=auto') && r.ok());
  await page.getByTestId('message-user').first().waitFor({state:'attached'});
  await page.getByTestId('hang-up').click();
  const {jobs} = await state();
  assert.equal(jobs.length,1);
  assert.equal(jobs[0].channel,'voice');
  assert.match(jobs[0].text,pizza);
  console.log('Polish draft held, language override persisted, one Polish voice submission');
} finally {
  app.kill();
  await browser?.close();
  await rm(dir,{recursive:true,force:true});
}
