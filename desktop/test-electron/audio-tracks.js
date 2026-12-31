'use strict';

/* Changing audio track in the hosted video player, by ear.
 *
 * The in-place switch rests on a Chromium feature that is off by default and
 * stalls playback unless it is handled just so, and nothing about it shows in
 * the page's state when it breaks. So this plays real files, one tone per
 * track, and listens to which one comes out. Run it on every Electron upgrade.
 *
 *     npm run test:audio        (needs a display; xvfb-run on CI)
 *
 * The files are made by the player's own ffmpeg, so nothing has to be
 * installed. See smoke.js for why this directory is not named `test`. */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app } = require('electron');

app.disableHardwareAcceleration();
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'kazura-audio-'));
app.setPath('userData', userData);
app.on('window-all-closed', () => {});

const extensionHost = require('../src/main/extension-host');
extensionHost.registerScheme();

const ENGLISH = 440;
const JAPANESE = 2000;

const watchdog = setTimeout(() => {
  console.error('timed out');
  app.exit(1);
}, 110000);

async function waitFor(probe, label, timeout = 20000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await probe()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function main() {
  const player = extensionHost.openPlayer();
  await player.ready;
  const run = (code) => player.wc.executeJavaScript(code).catch((error) => {
    throw new Error(`${code.slice(0, 80)}…: ${error.message}`);
  });

  async function makeFile(name, japaneseCodec) {
    const body = await run(`(async () => {
      const tone = (hz) => ['-f', 'lavfi', '-i', 'sine=' + hz + ':r=48000:d=40'];
      const out = ${JSON.stringify(name)};
      const { files, log } = await ffSend({ type: 'run', read: [out], args: ['-y',
        '-f', 'lavfi', '-i', 'testsrc=s=160x90:r=12:d=40', ...tone(${ENGLISH}), ...tone(${JAPANESE}),
        '-map', '0', '-map', '1', '-map', '2',
        '-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'language=jpn',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '24',
        '-c:a:0', 'aac', '-c:a:1', '${japaneseCodec}', out] });
      if (!files[out]) throw new Error(log);
      return new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result.split(',')[1]);
        reader.readAsDataURL(new Blob([files[out]]));
      });
    })()`);
    const file = path.join(userData, name);
    fs.writeFileSync(file, Buffer.from(body, 'base64'));
    return file;
  }

  async function open(file) {
    await waitFor(() => run(`!!document.querySelector('input[type=file][multiple]')`), 'the splash');
    const cdp = player.wc.debugger;
    cdp.attach();
    const { root } = await cdp.sendCommand('DOM.getDocument');
    const { nodeId } = await cdp.sendCommand('DOM.querySelector', {
      nodeId: root.nodeId, selector: 'input[type=file][multiple]',
    });
    await cdp.sendCommand('DOM.setFileInputFiles', { nodeId, files: [file] });
    cdp.detach();
    await waitFor(() => run(`state.probeState === 'done' && currentVideo.readyState >= 3`), 'the file probe');
    await run(`(async () => {
      const context = new AudioContext();
      const ear = window.ear = context.createAnalyser();
      ear.fftSize = 4096;
      context.createMediaElementSource(currentVideo).connect(ear);
      ear.connect(context.destination);
      window.heard = () => {
        const bins = new Float32Array(ear.frequencyBinCount);
        ear.getFloatFrequencyData(bins);
        const top = bins.indexOf(Math.max(...bins));
        return bins[top] < -90 ? 0 : top * context.sampleRate / ear.fftSize;
      };
      window.toasts = new Set();
      new MutationObserver(() => {
        const msg = document.querySelector('.audio-toast__msg');
        if (msg) toasts.add(msg.textContent);
      }).observe(document.body, { childList: true, subtree: true, characterData: true });
      await currentVideo.play();
    })()`);
  }

  const hears = async (hz, label) => {
    const started = Date.now();
    await waitFor(async () => Math.abs((await run('heard()')) - hz) < 30, `${label} (${hz} Hz)`, 15000);
    const took = Date.now() - started;
    const from = await run('currentVideo.currentTime');
    await waitFor(async () => (await run('currentVideo.currentTime')) > from + 0.3, `${label}: playback to go on`, 5000);
    console.log(`  ok  ${label}, ${took} ms`);
  };
  /* Through the menu, as a viewer does it. */
  const pick = (index) => run(`document.querySelector('.player__dd-btn[title="Audio"]').nextElementSibling
    .querySelectorAll('.player__dd-item')[${index}].click()`);
  const facts = () => run(`({ remuxed: !!state.remuxUrl, track: state.audioTypeIndex, toasts: [...toasts] })`);

  const both = await makeFile('both.mkv', 'aac');
  const dolby = await makeFile('dolby.mkv', 'ac3');

  await open(both);
  await hears(ENGLISH, 'the default track');
  const before = await run('currentVideo.currentTime');
  await pick(1);
  await hears(JAPANESE, 'switched while playing');
  assert.ok((await run('currentVideo.currentTime')) >= before, 'the switch lost its place');
  await run('currentVideo.pause()');
  await pick(0);
  await new Promise((resolve) => setTimeout(resolve, 400));
  await run('currentVideo.play()');
  await hears(ENGLISH, 'switched while paused');
  await pick(1);
  await pick(0);
  await pick(1);
  await hears(JAPANESE, 'switched three times in a row');
  assert.deepEqual(await facts(), { remuxed: false, track: 1, toasts: [] });
  await run('backToSplash()');

  /* Electron has no AC3 decoder: this one can only be reached by a remux. */
  await open(dolby);
  await hears(ENGLISH, 'the default track beside an AC3 one');
  await run('currentVideo.currentTime = 10; currentVideo.playbackRate = 1.25');
  await pick(1);
  assert.equal(await run(`!!document.querySelector('.audio-toast')`), true, 'no pop-up while remuxing');
  await waitFor(async () => (await facts()).remuxed, 'the remux', 40000);
  await hears(JAPANESE, 'an AC3 track, remuxed');
  assert.ok((await run('currentVideo.currentTime')) > 10, 'the remux lost its place');
  assert.equal(await run('currentVideo.playbackRate'), 1.25);
  const remuxed = await facts();
  assert.equal(remuxed.track, 1);
  assert.deepEqual(remuxed.toasts, ['Switching audio track…', 'Audio track switched']);
  await pick(0);
  await hears(ENGLISH, 'back to the original file');
  assert.deepEqual([(await facts()).remuxed, (await facts()).track], [false, 0]);
  if (process.env.SHOT) {
    await run(`paintAudioToast({ title: 'Switching audio track…', detail: 'Rebuilding the video with the new audio', percent: 42 })`);
    await new Promise((resolve) => setTimeout(resolve, 500));
    fs.writeFileSync(process.env.SHOT, (await player.wc.capturePage()).toPNG());
  }
  await run('backToSplash()');

  /* Chromium lists only an mp4's default track: out by a remux, back in place. */
  await open(await makeFile('both.mp4', 'aac'));
  await hears(ENGLISH, 'the default track of an mp4');
  await run(`window.realRemux = ffmpegRemuxWithAudio;
    ffmpegRemuxWithAudio = async () => { throw new Error('too big'); }; null`);
  await pick(1);
  await waitFor(() => run(`document.querySelector('.audio-toast__detail')?.textContent === 'too big'`), 'the error');
  await hears(ENGLISH, 'the old track, after a failed remux');
  assert.equal((await facts()).track, 0);
  await run('ffmpegRemuxWithAudio = realRemux; null');
  await pick(1);
  await waitFor(async () => (await facts()).remuxed, 'the mp4 remux', 40000);
  await hears(JAPANESE, 'the other track of an mp4');
  await pick(0);
  await hears(ENGLISH, 'back to the original mp4');
  assert.equal((await facts()).remuxed, false);
  player.win.close();
}

app.whenReady().then(main).then(() => {
  clearTimeout(watchdog);
  console.log('passed');
  app.exit(0);
}, (error) => {
  console.error(error);
  app.exit(1);
});
