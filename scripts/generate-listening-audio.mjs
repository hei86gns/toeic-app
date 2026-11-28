#!/usr/bin/env node
// シャドーイング(LISTENING_SETS)の音声を ElevenLabs で作り、audio/listening/ に MP3 で保存する。
//
// 使い方:
//   export ELEVENLABS_API_KEY=xxxx          # APIキー(チャットやファイルに貼らない)
//   node scripts/generate-listening-audio.mjs --list-voices   # 使える声の一覧
//   node scripts/generate-listening-audio.mjs --dry-run       # 作る行と文字数だけ表示(料金はかからない)
//   node scripts/generate-listening-audio.mjs                 # 音声を作る
//
// 声: 標準は 女性=Matilda(米・ビジネス向け) / 男性=Daniel(英・アナウンサー風)。TOEICのように米英のなまりを混ぜる。
//   変えたいとき: export ELEVENLABS_VOICE_W=<女性の声のID>  ELEVENLABS_VOICE_M=<男性の声のID>
//   声を変えると全行が作り直しになる(文字数=料金がかかる)ので注意
//
// 一度作った行は manifest.json に記録し、文・声・モデルが同じなら作り直さない(文字数=料金の節約)。

import { readFile, writeFile, mkdir, access } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = path.join(ROOT, 'yuliaToeic_v1.html');
const OUT_DIR = path.join(ROOT, 'audio', 'listening');
const MANIFEST = path.join(OUT_DIR, 'manifest.json');
const API = 'https://api.elevenlabs.io/v1';
const MODEL = process.env.ELEVENLABS_MODEL || 'eleven_multilingual_v2';
const FORMAT = 'mp3_44100_64';
const DEFAULT_VOICE_W = { id: 'XrExE9yKIg1WjnnlVkGX', name: 'Matilda (米)' };
const DEFAULT_VOICE_M = { id: 'onwK4e9ZLuTAKqWW03F9', name: 'Daniel (英)' }; // 声だけなので64kbpsで十分(ファイルが小さい)

const args = new Set(process.argv.slice(2));
const KEY = process.env.ELEVENLABS_API_KEY;

function die(msg) { console.error(`\n✖ ${msg}\n`); process.exit(1); }

// アプリ本体から LISTENING_SETS の配列を取り出す(自分たちのコードなので評価してよい)
async function loadSets() {
  const src = await readFile(HTML, 'utf8');
  const start = src.indexOf('const LISTENING_SETS = [');
  if (start < 0) die('yuliaToeic_v1.html に LISTENING_SETS が見つかりません');
  const from = src.indexOf('[', start);
  const end = src.indexOf('\n];', from);
  return new Function(`return ${src.slice(from, end + 2)}`)();
}

async function api(pathname, init = {}) {
  const res = await fetch(`${API}${pathname}`, { ...init, headers: { 'xi-api-key': KEY, ...(init.headers || {}) } });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    die(`ElevenLabs がエラーを返しました (${res.status}) ${pathname}\n${body.slice(0, 500)}`);
  }
  return res;
}

async function listVoices() {
  const data = await (await api('/voices')).json();
  return data.voices.map((v) => ({
    id: v.voice_id, name: v.name, category: v.category,
    gender: (v.labels && v.labels.gender) || '', accent: (v.labels && v.labels.accent) || '',
    age: (v.labels && v.labels.age) || '',
  }));
}

function pickVoice(voices, gender) {
  const g = voices.filter((v) => v.gender.toLowerCase() === gender);
  const us = g.filter((v) => /americ/i.test(v.accent));
  const mature = (arr) => arr.filter((v) => !/old/i.test(v.age)); // 落ち着いた大人の声を優先
  return (mature(us)[0] || us[0] || mature(g)[0] || g[0] || null);
}

const exists = (p) => access(p).then(() => true, () => false);
const hashOf = (...parts) => createHash('sha1').update(parts.join('\u0000')).digest('hex').slice(0, 12);

async function main() {
  const sets = await loadSets();
  const lines = sets.flatMap((set) => set.lines.map((l, i) => ({ key: `${set.id}-${i}`, set, i, sp: l.sp, text: l.en })));
  const totalChars = lines.reduce((n, l) => n + l.text.length, 0);

  if (!KEY) die('ELEVENLABS_API_KEY が設定されていません。\n  export ELEVENLABS_API_KEY=（あなたのAPIキー） を実行してから、もう一度動かしてください。');

  if (args.has('--list-voices')) {
    const voices = await listVoices();
    console.log('ID                      性別    なまり        名前');
    for (const v of voices) console.log(`${v.id.padEnd(24)}${v.gender.padEnd(8)}${v.accent.padEnd(14)}${v.name} (${v.category})`);
    return;
  }

  const voices = await listVoices();
  const has = (v) => voices.some((x) => x.id === v.id);
  const voiceW = process.env.ELEVENLABS_VOICE_W ? { id: process.env.ELEVENLABS_VOICE_W, name: '(指定)' } : has(DEFAULT_VOICE_W) ? DEFAULT_VOICE_W : pickVoice(voices, 'female');
  const voiceM = process.env.ELEVENLABS_VOICE_M ? { id: process.env.ELEVENLABS_VOICE_M, name: '(指定)' } : has(DEFAULT_VOICE_M) ? DEFAULT_VOICE_M : pickVoice(voices, 'male');
  if (!voiceW || !voiceM) die('女性・男性の声が見つかりません。--list-voices で一覧を見て、ELEVENLABS_VOICE_W / _M を指定してください。');
  const voiceFor = (sp) => (sp === 'W' ? voiceW : voiceM);

  await mkdir(OUT_DIR, { recursive: true });
  const manifest = (await exists(MANIFEST)) ? JSON.parse(await readFile(MANIFEST, 'utf8')) : { lines: {} };

  const todo = [];
  for (const l of lines) {
    const voice = voiceFor(l.sp);
    const hash = hashOf(MODEL, voice.id, l.text);
    const file = `${l.key}.mp3`;
    const prev = manifest.lines[l.key];
    if (prev && prev.hash === hash && (await exists(path.join(OUT_DIR, file)))) continue;
    todo.push({ ...l, voice, hash, file });
  }
  const todoChars = todo.reduce((n, l) => n + l.text.length, 0);

  console.log(`女性の声: ${voiceW.name} (${voiceW.id})`);
  console.log(`男性の声: ${voiceM.name} (${voiceM.id})`);
  console.log(`モデル: ${MODEL}`);
  console.log(`全${lines.length}行 / ${totalChars}文字 → 今回作るのは ${todo.length}行 / ${todoChars}文字`);
  if (args.has('--dry-run') || !todo.length) { if (!todo.length) console.log('作り直しが必要な行はありません。'); return; }

  for (const [n, l] of todo.entries()) {
    // 前後の文を渡すと、会話としてつながった自然な抑揚になる
    const prevLine = l.set.lines[l.i - 1];
    const nextLine = l.set.lines[l.i + 1];
    const body = {
      text: l.text,
      model_id: MODEL,
      previous_text: prevLine ? prevLine.en : undefined,
      next_text: nextLine ? nextLine.en : undefined,
      voice_settings: { stability: 0.5, similarity_boost: 0.75, style: 0, use_speaker_boost: true },
    };
    const res = await api(`/text-to-speech/${l.voice.id}?output_format=${FORMAT}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'audio/mpeg' }, body: JSON.stringify(body),
    });
    await writeFile(path.join(OUT_DIR, l.file), Buffer.from(await res.arrayBuffer()));
    manifest.lines[l.key] = { file: l.file, hash: l.hash, text: l.text, sp: l.sp, voice: l.voice.id };
    await writeFile(MANIFEST, JSON.stringify({ ...manifest, model: MODEL, generatedAt: new Date().toISOString() }, null, 1));
    console.log(`  [${n + 1}/${todo.length}] ${l.key} ${l.sp}: ${l.text.slice(0, 50)}`);
  }
  // 台本から消えた行の記録は外す(ファイルはそのまま残すので、必要なら手で消す)
  const valid = new Set(lines.map((l) => l.key));
  for (const k of Object.keys(manifest.lines)) if (!valid.has(k)) delete manifest.lines[k];
  await writeFile(MANIFEST, JSON.stringify({ ...manifest, model: MODEL, generatedAt: new Date().toISOString() }, null, 1));
  console.log('\n✔ 完了。audio/listening/ をコミットして GitHub に送ると、スマホでもこの音声が流れます。');
}

main().catch((e) => die(e.stack || String(e)));
