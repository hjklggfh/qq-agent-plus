import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { registerHooks } from 'node:module';
import test from 'node:test';
import sharp from 'sharp';
import * as engine from '../src/features/jm-suomingor/engine.js';

const legacyUrl = new URL('../src/features/jm-suomingor/legacy-index.js', import.meta.url).href;
const state = {
  pdfTasks: [],
  uploaded: [],
  texts: [],
  warns: [],
  client: null,
};
globalThis.__jmDescrambleTest = state;

const engineStub = `export * from '${new URL('../src/features/jm-suomingor/engine.js', import.meta.url).href}';
  export const createClient = opts => globalThis.__jmDescrambleTest.client(opts);`;
const pdfStub = `import fs from 'node:fs';
  export const detect = () => ({ ok: true, python: 'mock' });
  export const runTask = async ({ task }) => {
    globalThis.__jmDescrambleTest.pdfTasks.push(task);
    fs.writeFileSync(task.output, Buffer.alloc(2048, 0x25));
    const count = task.chapters.reduce((n, ch) => n + ch.pages.length, 0);
    const restored = task.descramble && Number(task.scramble_id) > 0 && Number(task.album_id) >= Number(task.scramble_id) ? count : 0;
    return { ok: true, output: task.output, pages: count, pagesOk: count, bytes: 2048, restored, timings: { restoreMs: 1, pdfWriteMs: 1 } };
  };`;
const dailyStub = `
  export const collect = () => {}, buildDigestFromState = () => {}, sendDigest = () => {}, loadDigestItems = () => [],
    renderDigestImage = () => {}, sendDigestImage = () => {}, cleanTitle = x => x, fetchSiteCover = async () => '';
  export const renderAlbumImage = async () => { throw new Error('mock card'); };`;

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === legacyUrl) {
      const stub = specifier === './engine.js'
        ? engineStub
        : specifier === './pdf.js'
          ? pdfStub
          : specifier === './daily_updates.mjs'
            ? dailyStub
            : null;
      if (stub) return { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const jm = await import(legacyUrl);
hooks.deregister();

const image = await sharp(crypto.randomBytes(64 * 96 * 3), { raw: { width: 64, height: 96, channels: 3 } }).png().toBuffer();
const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 500; i++) {
    const result = check();
    if (result) return result;
    await settle(10);
  }
  assert.fail('JM descramble recovery task timed out');
}

test('fetchScrambleId 支持用户自定义域名优先与 503 重试恢复', async () => {
  const seen = [];
  let customHits = 0;
  const client = engine.createClient({
    domains: 'custom-api.example',
    timeoutMs: 3000,
    fetchImpl: async (url) => {
      const host = new URL(url).hostname;
      seen.push(host);
      if (host === 'custom-api.example') {
        customHits += 1;
        if (customHits === 1) return new Response('busy', { status: 503 });
        return new Response('<script>var scramble_id = 220980;</script>', { status: 200 });
      }
      return new Response('nope', { status: 500 });
    },
  });
  const got = await client.fetchScrambleId('271249');
  assert.equal(got, 220980);
  assert.deepEqual(seen, ['custom-api.example', 'custom-api.example']);
});

test('scramble_id 失败自动兜底、拒绝未还原脏缓存、多话传递章节 photo_id 且不误杀旧本子', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jm-descramble-recovery-'));
  const tools = new Map();
  let fidSeq = 1;

  jm.setup({
    config: () => ({
      enabled: true,
      downloadDir: root,
      concurrency: 2,
      cdnStrategy: 'fixed',
      keepHours: 12,
      keepDays: 7,
      deleteImagesAfterPdf: false,
      restore: true,
      multiChapter: true,
      translateTitles: false,
      outputFormat: 'pdf',
      uploadMode: 'group',
      checkQuota: false,
      maxUploadMB: 200,
    }),
    registerTool: (tool) => tools.set(tool.id, tool),
    log: () => {},
    warn: (m) => state.warns.push(String(m)),
    fetch: async () => new Response(image, { headers: { 'content-type': 'image/png' } }),
  });

  t.after(() => {
    jm.dispose();
    delete globalThis.__jmDescrambleTest;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const ctx = {
    chatKey: 'group:892485992',
    kind: 'group',
    sender: {
      sendTextBatch: async (_chatKey, msgs) => { state.texts.push(...msgs); },
    },
    onebot: {
      async call(action, params = {}) {
        if (action === 'upload_group_file') {
          const fileId = `fid-${fidSeq++}`;
          state.uploaded.push({ name: params.name, fileId });
          return { file_id: fileId };
        }
        return {};
      },
    },
  };

  // 1) 构造本地未还原脏缓存（模拟 JM271249 当晚 scrambleId=0 / restored=0）
  const dirtyDir = path.join(root, 'jm-271249', '271249-DirtyAlbum');
  fs.mkdirSync(dirtyDir, { recursive: true });
  fs.writeFileSync(path.join(dirtyDir, '00001.png'), image);
  fs.writeFileSync(path.join(dirtyDir, 'JM271249-DirtyAlbum.pdf'), Buffer.alloc(2048, 0x25));
  fs.writeFileSync(path.join(dirtyDir, 'metadata.json'), JSON.stringify({
    id: '271249',
    name: 'DirtyAlbum',
    chapters: 1,
    pages: 1,
    pagesOk: 1,
    pagesFail: 0,
    incomplete: false,
    scrambleId: 0,
    pdf: { bytes: 2048, pages: 1, pagesOk: 1, restored: 0 },
  }));

  state.client = (opts) => {
    const real = engine.createClient(opts);
    return {
      ...real,
      albumInfo: async (id) => ({ id, name: 'DirtyAlbum', series: [], authors: [], tags: [] }),
      photoInfo: async (id) => ({ id, images: ['00001.png'] }),
      // 模拟全部域名拿不到 scramble_id
      fetchScrambleId: async () => 0,
    };
  };

  await tools.get('download_album').execute(ctx, { album_id: '271249' });
  await until(() => state.uploaded.length === 1);
  assert.equal(state.pdfTasks.length, 1, '未还原脏缓存必须跳过复用并重新合成');
  assert.equal(state.pdfTasks[0].scramble_id, engine.DEFAULT_SCRAMBLE_ID, '实时获取失败应回退默认 220980 阈值');
  assert.ok(state.texts.some((m) => m.includes('未完成竖切还原')), '应提示检测到未还原缓存');
  const healedMeta = JSON.parse(fs.readFileSync(path.join(dirtyDir, 'metadata.json'), 'utf8'));
  assert.equal(healedMeta.scrambleId, engine.DEFAULT_SCRAMBLE_ID);
  assert.equal(healedMeta.pdf.restored, 1);

  // 2) 多话本子传给 PDF worker 时每话必须携带各自的 photo_id
  state.client = (opts) => {
    const real = engine.createClient(opts);
    return {
      ...real,
      albumInfo: async (id) => ({
        id,
        name: 'MultiChapterAlbum',
        series: [
          { id: '1485719', name: '第1话', sort: 1 },
          { id: '1485720', name: '第2话', sort: 2 },
        ],
        authors: [],
        tags: [],
      }),
      photoInfo: async (id) => ({ id, name: id === '1485719' ? '第1话' : '第2话', images: ['00001.png'] }),
      fetchScrambleId: async () => 220980,
    };
  };

  await tools.get('download_album').execute(ctx, { album_id: '1485719' });
  await until(() => state.uploaded.length === 2);
  assert.equal(state.pdfTasks.length, 2);
  assert.deepEqual(
    state.pdfTasks[1].chapters.map((ch) => ({ id: ch.id, name: ch.name })),
    [
      { id: '1485719', name: '第1话' },
      { id: '1485720', name: '第2话' },
    ],
  );

  // 3) 老本子（id < 220980，restored=0）不应被误判为脏缓存
  const oldDir = path.join(root, 'jm-187511', '187511-OldAlbum');
  fs.mkdirSync(oldDir, { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'JM187511-OldAlbum.pdf'), Buffer.alloc(2048, 0x25));
  fs.writeFileSync(path.join(oldDir, 'metadata.json'), JSON.stringify({
    id: '187511',
    name: 'OldAlbum',
    chapters: 1,
    pages: 1,
    pagesOk: 1,
    pagesFail: 0,
    incomplete: false,
    scrambleId: 220980,
    pdf: { bytes: 2048, pages: 1, pagesOk: 1, restored: 0 },
  }));

  await tools.get('download_album').execute(ctx, { album_id: '187511' });
  await until(() => state.uploaded.length === 3);
  assert.equal(state.pdfTasks.length, 2, '低于 220980 的老本子应正常命中缓存而不重新打包');
});
