// Two phones talk to each other in demo mode, in a real browser with a made-up microphone.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from './helpers.js';
import { fakeGoogle, fakeLines } from './google-server.js';

const { chromium, devices } = createRequire(import.meta.url)('playwright');
const shots = process.env.SHOTS_DIR ?? join(tmpdir(), 'zvip-shots');
mkdirSync(shots, { recursive: true });

// 1.5 s of voice-like sound, then 3.5 s of quiet, repeated by the browser.
const rate = 48000, n = rate * 5, wav = Buffer.alloc(44 + n * 2);
wav.write('RIFF', 0); wav.writeUInt32LE(36 + n * 2, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(n * 2, 40);
for (let i = 0; i < rate * 1.5; i++) {
  const s = i / rate, pitch = 140 + 30 * Math.sin(s * 9);
  let v = 0;
  for (let k = 1; k < 12; k++) v += Math.sin(2 * Math.PI * pitch * k * s) / k;
  wav.writeInt16LE(Math.round(v * 7000 * (0.6 + 0.4 * Math.sin(s * 25))), 44 + i * 2);
}
const mic = join(shots, 'mic.wav');
writeFileSync(mic, wav);

const google = await fakeGoogle((model, body) => (/always Thai/.test(body.systemInstruction.parts[0].text) ? { heard: 'วันนี้สะดวกคุยไหมครับ', translation: '오늘 통화 괜찮아요?' } : { heard: '네, 괜찮아요!', translation: 'ค่ะ สะดวกค่ะ' }));
const lines = await fakeLines({ hear: (l) => (l === 'th-TH' ? 'วันนี้สะดวกคุยไหมครับ' : '네, 괜찮아요!'), say: (text) => (/[ก-๙]/.test(text) ? '오늘 통화 괜찮아요?' : 'ค่ะ สะดวกค่ะ') });
const told = [], log = console.log; console.log = (...x) => { told.push(x.join(' ')); log(...x); };
const app = await start({ SIGNUP_CODE: 'demo', GEMINI_API_KEY: 'test', GEMINI_API_URL: google.url, LIVE_URL: lines.url });
const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${mic}`] });
const problems = [];
async function phone(name, locale, device, agent = '') {
  const context = await browser.newContext({ ...devices[device], userAgent: devices[device].userAgent + agent, locale, permissions: ['microphone', 'camera'] });
  const page = await context.newPage();
  await page.addInitScript(() => {
    window.RTCPeerConnection = class extends RTCPeerConnection { constructor(c) { super(c); window.link = this; } };
  });
  page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/fonts\.g|ERR_|status of 409/.test(m.text() + m.location().url)) problems.push(`${name}: ${m.text()}`); });
  page.shot = async (file) => {
    const wide = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth || [...document.querySelectorAll('#app *')].some((e) => e.getBoundingClientRect().right > innerWidth + 1));
    assert.ok(!wide, `${file}: something is wider than the screen`);
    await page.screenshot({ path: join(shots, `${file}.png`) });
  };
  return page;
}
try {
  const thai = await phone('thai', 'th-TH', 'Pixel 7');
  const korean = await phone('korean', 'ko-KR', 'iPhone SE');

  await thai.goto(app.origin);
  await thai.getByLabel('ชื่อที่เพื่อนเห็น').fill('นก');
  await thai.getByLabel('รหัสสมัคร').fill('demo');
  await thai.shot('1-signup');
  await thai.getByRole('button', { name: 'เริ่มใช้งาน' }).click();
  await thai.getByText('ยังไม่มีเพื่อน').waitFor();
  const [invite] = await Promise.all([thai.waitForResponse('**/api/invites'), thai.evaluate(() => { navigator.share = async () => {}; }).then(() => thai.getByRole('button', { name: 'ส่งลิงก์เชิญ' }).click())]);
  const { token } = await invite.json();

  await korean.goto(`${app.origin}/i/${token}`);
  await korean.getByText('นก 님이 대화에 초대했어요').waitFor();
  await korean.getByLabel('친구에게 보일 이름').fill('민지');
  await korean.getByRole('button', { name: '여자 목소리' }).click();
  await korean.shot('2-invited');
  await korean.getByRole('button', { name: '대화 시작' }).click();
  // a new friend is first offered the icon, in their own language
  await korean.getByText('이 아이콘으로 언제든 นก 님과 대화할 수 있어요').waitFor();
  assert.equal((await korean.locator('.code').textContent()).replace(' ', '').length, 10);
  assert.equal(await korean.locator('meta[name=apple-mobile-web-app-title]').getAttribute('content'), '통역 대화');
  await korean.shot('2b-invited-icon');
  await korean.getByRole('button', { name: '대화하러 가기' }).click();
  await korean.getByPlaceholder('메시지 입력').waitFor();
  await thai.getByText('민지').first().waitFor();
  await thai.shot('3-contacts');
  await thai.getByText('민지').first().click();

  const say = async (page, box, text) => { await page.getByPlaceholder(box).fill(text); await page.getByPlaceholder(box).press('Enter'); };
  await say(thai, 'พิมพ์ข้อความ', 'ผมจะไปโซลวันศุกร์นี้ครับ');
  await korean.getByText('이번 주 금요일에 서울에 가요.').waitFor();
  await say(korean, '메시지 입력', '정말요? 몇 시에 도착하세요?');
  await thai.getByText('จริงเหรอคะ ถึงกี่โมงคะ').waitFor();
  await say(thai, 'พิมพ์ข้อความ', '<img src=x onerror=alert(1)> **สวัสดี**');
  await korean.getByText('<img src=x', { exact: false }).first().waitFor();
  await korean.getByText('[ko] <img', { exact: false }).waitFor();
  await thai.shot('4-chat-thai'); await korean.shot('5-chat-korean');

  await thai.getByRole('button', { name: 'โทรหา 민지' }).click();
  await thai.getByText('กำลังโทรหา 민지').waitFor();
  await korean.getByText('전화가 왔어요').waitFor();
  await korean.shot('6-incoming');
  await korean.getByRole('button', { name: '받기' }).click();
  await thai.getByText('พร้อมคุย').or(thai.locator('#status')).first().waitFor();
  // each phone hears the other's real voice before any translation
  for (const page of [thai, korean]) await page.waitForFunction(async () => window.link && [...(await window.link.getStats()).values()].some((x) => x.type === 'inbound-rtp' && x.kind === 'audio' && x.totalAudioEnergy > 0.01), null, { timeout: 20000 });

  await thai.waitForFunction(() => document.querySelectorAll('#lines p').length >= 2, null, { timeout: 30000 });
  // at first everyone hears the real voice and reads the translation
  await korean.waitForFunction(() => /오늘 통화 괜찮아요/.test(document.querySelector('#status .said')?.textContent), null, { timeout: 30000 });
  await thai.waitForFunction(() => /สะดวกค่ะ/.test(document.querySelector('#status .said')?.textContent), null, { timeout: 30000 });
  await korean.shot('7-call-korean');
  assert.ok(!told.some((l) => l.endsWith('live translation')), 'nobody asked for the translated voice');
  // earphones are put on in the middle of the call: the microphone is opened again and the other phone still hears it
  await thai.evaluate(() => { const all = navigator.mediaDevices.enumerateDevices.bind(navigator.mediaDevices); navigator.mediaDevices.enumerateDevices = async () => [...await all(), { kind: 'audioinput', deviceId: 'earphones' }]; navigator.mediaDevices.dispatchEvent(new Event('devicechange')); });
  for (let i = 0; i < 50 && !told.some((l) => /th phone: earphones changed: now/.test(l)); i++) await thai.waitForTimeout(100);
  assert.ok(told.some((l) => /th phone: earphones changed: now/.test(l)), 'the new microphone is used');
  const energy = () => korean.evaluate(async () => Math.max(...[...(await window.link.getStats()).values()].filter((x) => x.type === 'inbound-rtp' && x.kind === 'audio').map((x) => x.totalAudioEnergy)));
  const before = await energy(); await thai.waitForTimeout(4000); assert.ok(await energy() > before, 'the real voice still arrives');
  // then both ask for the translated voice instead
  await thai.getByRole('button', { name: 'ฟังเสียงแปล' }).click();
  await korean.getByRole('button', { name: '통역 음성 듣기' }).click();
  for (const l of ['th', 'ko']) await (async () => { for (let i = 0; i < 150 && !told.includes(`call: ${l} phone: live translation`); i++) await thai.waitForTimeout(100); assert.ok(told.includes(`call: ${l} phone: live translation`), `${l} phone played the translation`); })();
  await thai.shot('8-call-thai');
  await thai.getByRole('button', { name: 'ปิดไมค์' }).click();
  await thai.getByRole('button', { name: 'เปิดไมค์' }).waitFor();

  // cameras: one side first, then both; each phone must really receive moving pictures
  const seeing = (page) => page.waitForFunction(() => { const v = document.querySelector('#video > video'); return v && v.videoWidth > 0 && v.currentTime > 0.5; }, null, { timeout: 20000 });
  await thai.getByRole('button', { name: 'เปิดกล้อง' }).click();
  await seeing(korean);
  await korean.getByRole('button', { name: '카메라 켜기' }).click();
  await seeing(thai); await seeing(korean);
  await thai.shot('8b-camera-thai'); await korean.shot('8c-camera-korean');
  await thai.getByRole('button', { name: 'ปิดกล้อง' }).click();
  await korean.getByText('상대방이 아직 카메라를 켜지 않았어요').waitFor();

  // the Korean phone loses its page and comes back into the same call
  await korean.reload();
  await korean.getByRole('button', { name: '다시 참여' }).click();
  await korean.locator('#status').waitFor();
  await thai.getByRole('button', { name: 'เปิดกล้อง' }).click();
  await seeing(korean); // video connects again after coming back

  await thai.getByRole('button', { name: 'วางสาย' }).click();
  await thai.getByText('คุยกับ 민지 1 นาที').waitFor();
  await korean.getByText('นก 님과 1분 통화').waitFor();
  await thai.shot('9-after');
  await thai.getByRole('button', { name: 'ลบข้อความของสายนี้' }).click();
  await thai.getByRole('button', { name: 'กดอีกครั้งเพื่อลบให้ทั้งสองฝ่าย' }).click();
  await thai.getByPlaceholder('พิมพ์ข้อความ').waitFor();
  await korean.getByPlaceholder('메시지 입력').waitFor();
  assert.equal(await korean.locator('.bubble').count(), 3);

  await thai.goBack();
  await thai.getByText('คุยกับใครดี').waitFor();
  await thai.getByRole('button', { name: 'ตั้งค่า' }).click();
  await thai.getByText('เหลือ 8.5 บาท').waitFor();
  await thai.getByRole('button', { name: 'เสียงผู้ชาย 2', exact: true }).or(thai.getByRole('button', { name: /^(เสียง)?\S*ชาย\S* 2$/ })).first().click();
  assert.equal(await thai.evaluate(() => document.querySelectorAll('.voice [aria-pressed=true]').length), 1);
  await thai.getByRole('button', { name: /^ฟังตัวอย่าง/ }).first().click();
  await thai.shot('10-settings');
  await thai.goBack();

  // iPhone: the home screen icon has its own storage, so the account moves there with a code
  await korean.goBack();
  await korean.getByRole('button', { name: '홈 화면에 아이콘 추가' }).click();
  const code = await korean.locator('.code').textContent();
  await korean.shot('11-install');
  const icon = await phone('icon', 'ko-KR', 'iPhone SE');
  await icon.goto(app.origin);
  await icon.getByRole('button', { name: '이미 계정이 있어요' }).click();
  await icon.getByLabel('계정 코드').fill(code);
  await icon.shot('12-device');
  await icon.getByRole('button', { name: '계정 열기' }).click();
  await icon.getByText('นก').first().waitFor();

  // the same link inside KakaoTalk offers to leave it; on Android the browser's menu is explained
  const again = await thai.evaluate(() => fetch('/api/invites', { method: 'POST' }).then((r) => r.json()));
  const kakao = await phone('kakao', 'ko-KR', 'Pixel 7', ' KAKAOTALK/25.1');
  await kakao.goto(`${app.origin}/i/${again.token}`);
  await kakao.getByRole('button', { name: '브라우저에서 열기' }).waitFor();
  await kakao.shot('13-kakaotalk');
  const android = await phone('android', 'ko-KR', 'Pixel 7');
  await android.goto(`${app.origin}/i/${again.token}?openExternalBrowser=1`);
  await android.getByLabel('친구에게 보일 이름').fill('준호');
  await android.getByRole('button', { name: '대화 시작' }).click();
  await android.getByText('‘홈 화면에 추가’ 또는 ‘앱 설치’를 선택하세요').or(android.getByRole('button', { name: '홈 화면에 아이콘 추가' })).first().waitFor();
  assert.equal(await android.locator('.code').count(), 0);
  await android.shot('14-android-icon');
  await android.getByRole('button', { name: '대화하러 가기' }).click();
  await android.getByPlaceholder('메시지 입력').waitFor();
  assert.deepEqual(problems, []);
  console.log(`ok: two phones chatted and called; pictures in ${shots}`);
} finally {
  await browser.close();
  await app.close(); await google.close(); await lines.close();
}
