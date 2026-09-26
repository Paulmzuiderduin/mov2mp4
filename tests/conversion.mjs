import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import {buildConversionPlans, tryCommands} from '../src/utils/ffmpeg.js';
const require = createRequire(import.meta.url);
const createCore = require('@ffmpeg/core');
{
  const dir = mkdtempSync(join(tmpdir(), 'mov2mp4-test-'));
  const input = join(dir, 'fixture.mov');
  execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','testsrc2=size=160x120:rate=12','-f','lavfi','-i','sine=frequency=440','-t','1','-c:v','libx264','-c:a','pcm_s16le',input]);
  const core = await createCore({wasmBinary: readFileSync(require.resolve('@ffmpeg/core/wasm'))});
  let logs = [];
  core.setLogger(({message}) => logs.push(message));
  const engine = {exec: async args => { core.exec('-y', ...args); const code = core.ret; core.reset(); return code; }};
  for (const mode of ['fastest', 'balanced']) {
    core.FS.writeFile('input.mov', readFileSync(input));
    const attempts = [];
    const plans = buildConversionPlans('input.mov','output.mp4',mode);
    const method = await tryCommands(engine, plans, () => logs.slice(-6).join('\n'), label => attempts.push(label));
    const output = join(dir, `${mode}.mp4`);
    writeFileSync(output,core.FS.readFile('output.mp4'));
    const streams = JSON.parse(execFileSync('ffprobe',['-v','error','-show_streams','-of','json',output])).streams;
    assert(streams.some(s => s.codec_name === 'h264'));
    assert(streams.some(s => s.codec_name === 'aac'), 'Source audio must survive conversion');
    if (mode === 'balanced') {
      assert.equal(attempts.length,1);
      assert.equal(streams.find(s => s.codec_type === 'video').pix_fmt, 'yuv420p');
      assert(!plans[0].args.includes('copy'));
    } else assert(attempts.length > 1, 'PCM fixture should exercise fallback');
    core.FS.unlink('output.mp4');
    console.log(`${mode}: ${method}, H.264 video and AAC audio verified`);
  }
  let cancelled = false;
  let count = 0;
  await assert.rejects(tryCommands({exec: async () => { count++; cancelled = true; throw Error('terminated'); }}, [{label:'first',args:[]},{label:'second',args:[]}], () => '', () => {}, () => cancelled));
  assert.equal(count,1,'Cancellation must stop fallback attempts');
  console.log('Cancellation stops fallback attempts');
}

const {uniqueArchiveName} = await import('../src/utils/video.js');
const {default: JSZip} = await import('jszip');
const used = new Set();
const zip = new JSZip();
for (const [index, name] of ['clip.mp4','clip.mp4','CLIP.mp4','clip-2.mp4'].entries()) {
  zip.file(uniqueArchiveName(name, used), String(index));
}
const restored = await JSZip.loadAsync(await zip.generateAsync({type:'uint8array'}));
assert.equal(Object.keys(restored.files).length,4);
assert.deepEqual(await Promise.all(Object.values(restored.files).map(f=>f.async('string'))), ['0','1','2','3']);
console.log('ZIP collisions: all four files survive round-trip');
