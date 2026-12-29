import { Camera } from './camera.js';
import { CallAudio, findVoice } from './voice.js';

const root = document.querySelector('#app');
const notice = document.querySelector('#notice');
const state = { view: 'loading', rooms: [], messages: [], roomId: null, call: null, stages: {}, lines: [], spoken: new Set(), online: true, present: {} };
let me, info, words = {}, fallback = {}, socket, audio, camera, noticeTimer;
const inviteToken = /^\/i\/([\w-]+)/.exec(location.pathname)?.[1];

// Chrome offers installing through this event; iPhone has no such event, only the share menu.
let installer;
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installer = e; redrawInstall(); });
addEventListener('appinstalled', () => { installer = null; redrawInstall(); });
const redrawInstall = () => { if (['contacts', 'install'].includes(state.view)) go(state.view); };
const isInstalled = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isApple = /iPhone|iPad/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isAndroid = /Android/.test(navigator.userAgent);
// Invite links are often opened inside a messenger, which cannot add icons and keeps its own sign-in.
const messenger = /KAKAOTALK|\bLine\/|NAVER\(|FBAN|FBAV|Instagram/i.exec(navigator.userAgent)?.[0].toLowerCase();
const canAddIcon = () => !isInstalled() && !!(installer || isApple || isAndroid || messenger);
function openOutside() {
  const url = new URL(location.href);
  if (messenger.startsWith('line')) { url.searchParams.set('openExternalBrowser', '1'); location.href = url; }
  else if (messenger === 'kakaotalk') location.href = `kakaotalk://web/openExternal?url=${encodeURIComponent(url)}`;
  else if (isAndroid) location.href = `intent://${url.host}${url.pathname}#Intent;scheme=https;end`;
}
const outsideCard = () => h('div', { class: 'card' }, h('p', {}, t('outside_hint')), h('button', { type: 'button', onclick: openOutside }, t('outside')));

// ---- small helpers ----
const ICONS = {
  phone: 'M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a1 1 0 0 1-1 1A15 15 0 0 1 4 5a1 1 0 0 1 1-1z',
  end: 'M3 14c5-5 13-5 18 0l-2.5 2.5-3.5-1.5v-3a11 11 0 0 0-6 0v3l-3.5 1.5z',
  send: 'M12 19V5M6 11l6-6 6 6', back: 'M15 5l-7 7 7 7',
  mic: 'M9 6a3 3 0 0 1 6 0v5a3 3 0 0 1-6 0zM5 11a7 7 0 0 0 14 0M12 18v3',
  camera: 'M3 7h11v10H3zM14 11l7-4v10l-7-4',
  play: 'M8 5l11 7-11 7z',
  gear: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4',
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICONS[name]); svg.append(path);
  return svg;
}
// Text always goes in as text nodes, never as HTML.
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'css') for (const [p, x] of Object.entries(v)) el.style.setProperty(p, x);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}
const t = (key, values = {}) => (words[key] ?? fallback[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => values[k] ?? '');
const lang = (code) => info.languages.find((l) => l.code === code) ?? { native: code, color: '#C3CCD4', ink: '#16202B' };
const money = (micro) => (micro / 1e6).toLocaleString('en-US', { maximumFractionDigits: 2 });
const newId = () => crypto.randomUUID();
function say(text) {
  notice.textContent = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { notice.textContent = state.online ? '' : t('offline'); }, 4000);
}
const explain = (code) => say(words[`e_${code}`] ?? fallback[`e_${code}`] ?? t('e_other'));
async function api(path, { method = 'GET', body, raw } = {}) {
  const res = await fetch(`/api${path}`, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: raw ?? (body && JSON.stringify(body)) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error ?? 'other'), { code: data.error ?? 'other' });
  return data;
}
const act = (fn) => async (event) => {
  event?.preventDefault?.();
  const button = event?.currentTarget;
  if (button?.disabled) return;
  if (button && 'disabled' in button) button.disabled = true;
  try { await fn(event); } catch (error) { if (!error.code) console.error(error); explain(error.code); } finally { if (button && 'disabled' in button) button.disabled = false; }
};
async function useWords(code) {
  const load = async (c) => { const r = await fetch(`/i18n/${c}.json`); return r.ok ? r.json() : {}; };
  if (!Object.keys(fallback).length) fallback = await load('en');
  words = await load(code);
  document.documentElement.lang = code;
  document.title = t('app');
  document.querySelector('meta[name=apple-mobile-web-app-title]').content = t('icon_name');
  const manifest = document.querySelector('link[rel=manifest]'), href = `/app.webmanifest?lang=${code}`;
  if (manifest.getAttribute('href') !== href) manifest.setAttribute('href', href);
}
const face = (person, extra = '') => h('div', { class: `face ${extra}`, 'aria-hidden': 'true', css: { background: lang(person.lang).color, color: lang(person.lang).ink } }, [...person.name][0] ?? '?');
const room = (id = state.roomId) => state.rooms.find((r) => r.id === id);

// ---- what each person reads ----
function reading(m) {
  const own = m.lang === me.lang ? m.text : m.translations[me.lang];
  return { main: own ?? m.text, translated: own !== undefined };
}
function secondLine(m) {
  if (m.status === 'pending') return t('translating');
  const peer = room(m.roomId)?.peer;
  const { main } = reading(m);
  if (m.senderId === me.id && peer) {
    const theirs = m.lang === peer.lang ? m.text : m.translations[peer.lang];
    return theirs && theirs !== main ? t('peer_sees', { name: peer.name, text: theirs }) : '';
  }
  return m.text !== main ? t('original', { text: m.text }) : '';
}

let sample;
async function playSample(name, button) {
  sample?.pause();
  const mine = sample = new Audio(`/api/voices/${name}/sample`);
  button.setAttribute('aria-busy', 'true'); // the first listen makes the voice, which takes some seconds
  try { await mine.play(); } catch (error) { if (mine === sample) { console.error('sample', error); say(t('voice_no_sample')); } }
  finally { button.removeAttribute('aria-busy'); }
}

// ---- screens ----
function profileForm({ title, submit, onsubmit, needCode, start }) {
  const draft = { ...start };
  const own = lang(draft.lang);
  const pick = (key, value, options, big) => h('button', {
    type: 'button', class: `choice ${big ? 'big' : ''}`, 'aria-pressed': String(draft[key] === value), css: options.css,
    onclick: async (e) => {
      draft[key] = value;
      for (const b of e.currentTarget.parentNode.children) b.setAttribute('aria-pressed', String(b === e.currentTarget));
      if (key === 'voice') { draft.voiceName = null; drawVoices(); }
      if (key === 'lang' && !me) { draft.name = name.value; await useWords(value); go('signup', { draft }); }
    },
  }, options.label);
  const name = h('input', { value: draft.name ?? '', maxLength: 40, autocomplete: 'nickname', required: true });
  const code = h('input', { autocomplete: 'off' });
  const voices = h('div', { class: 'stack' });
  function drawVoices() {
    if (!me) return; // the first sign-up only asks for the gender
    const css = { '--fill': own.color, '--on': own.ink };
    const choose = (value, label) => h('button', { type: 'button', class: 'choice grow', 'aria-pressed': String((draft.voiceName ?? null) === value), css, onclick: () => { draft.voiceName = value; drawVoices(); } }, label);
    voices.replaceChildren(h('h3', {}, t('voice_pick')), choose(null, t('voice_auto')),
      ...(info.voices[draft.voice] ?? []).map((v, i) => {
        const label = `${t(draft.voice)} ${i + 1}`;
        return h('div', { class: 'voice' }, choose(v, label), h('button', { type: 'button', class: 'icon', 'aria-label': t('voice_listen', { name: label }), onclick: (e) => playSample(v, e.currentTarget) }, icon('play')));
      }),
      h('button', { type: 'button', class: 'choice', disabled: true }, t('voice_own'), h('span', { class: 'badge' }, t('voice_vip'))),
      h('p', { class: 'soft' }, t('voice_pick_hint')));
  }
  drawVoices();
  return h('form', { class: 'page', onsubmit: (e) => { e.preventDefault(); act(() => onsubmit({ ...draft, name: name.value, code: code.value }))(); } },
    title,
    h('div', { class: 'stack' }, info.languages.map((l) => pick('lang', l.code, { label: l.native, css: { '--fill': l.color, '--on': l.ink } }, true))),
    h('label', {}, t('your_name'), name),
    h('div', { class: 'stack' }, h('h2', {}, t('voice_title')),
      h('div', { class: 'pair' }, ['male', 'female'].map((v) => pick('voice', v, { label: t(v), css: { '--fill': own.color, '--on': own.ink } }))),
      h('p', { class: 'soft' }, t('voice_hint')), me && voices),
    needCode && h('label', {}, t('signup_code'), code),
    h('div', { class: 'stack end' }, h('button', { class: 'solid', type: 'submit' }, submit),
      !me && h('button', { type: 'button', class: 'outline', onclick: () => go('device') }, t('have_account'))));
}
const screens = {
  loading: () => h('div', { class: 'center' }),
  signup() {
    const { invite, draft } = state;
    return profileForm({
      start: draft, submit: invite ? t('join') : t('start'), needCode: !invite,
      title: invite
        ? h('div', { class: 'stack' }, h('h1', {}, t('invited_by', { name: invite.name })), h('p', { class: 'soft' }, t('invited_hint')), messenger && outsideCard())
        : h('h1', {}, t('which_language')),
      onsubmit: async (p) => { await api('/signup', { method: 'POST', body: { ...p, invite: inviteToken } }); await boot(!!invite); },
    });
  },
  device() {
    const code = h('input', { autocomplete: 'off', autocapitalize: 'characters', required: true });
    return h('form', { class: 'page', onsubmit: (e) => { e.preventDefault(); act(async () => { await api('/device', { method: 'POST', body: { code: code.value } }); await boot(); })(); } },
      h('h1', {}, t('have_account')), h('p', { class: 'soft' }, t('device_where')), h('label', {}, t('device_code'), code),
      h('div', { class: 'stack end' }, h('button', { class: 'solid', type: 'submit' }, t('device_open')),
        h('button', { type: 'button', class: 'outline', onclick: () => go('signup') }, t('back'))));
  },
  install: () => h('div', { class: 'page' },
    h('h1', {}, t('install')),
    state.welcome && h('p', { class: 'soft' }, t('install_why', { name: room(state.welcome)?.peer.name ?? '' })),
    messenger ? [outsideCard(), h('p', {}, t('outside_code'))]
      : installer ? h('button', { onclick: act(addIcon) }, t('install'))
        : h('ol', { class: 'steps' }, (isApple ? ['ios_1', 'ios_2', 'ios_3'] : ['and_1', 'and_2']).map((k) => h('li', {}, t(k)))),
    state.deviceCode && h('div', { class: 'card' }, h('h2', {}, t('device_code')), h('p', { class: 'code', role: 'status' }, state.deviceCode.replace(/(.{5})/, '$1 ')), h('p', {}, t('device_hint'))),
    state.welcome ? h('button', { class: 'solid end', onclick: act(() => openRoom(state.welcome)) }, t('open_chat'))
      : h('button', { class: 'outline end', onclick: () => history.back() }, t('back'))),
  contacts: () => h('div', { class: 'page' },
    h('div', { class: 'person', css: { border: '0', padding: '0' } }, h('h1', { class: 'grow' }, t('contacts')),
      h('button', { class: 'icon', 'aria-label': t('settings'), onclick: act(async () => { state.credit = await api('/credit'); go('settings'); }) }, icon('gear'))),
    state.rooms.length
      ? h('ul', {}, state.rooms.map((r) => h('li', { class: 'person' },
        h('button', { onclick: act(() => openRoom(r.id)) }, face(r.peer), h('span', { class: 'grow' },
          h('span', { class: 'name clip', css: { display: 'block' } }, r.peer.name, state.present[r.peer.id] && h('span', { class: 'on' }, t('online'))),
          h('span', { class: 'soft clip', css: { display: 'block' } }, r.last ? reading(r.last).main : t('new_friend')))),
        h('button', { class: 'icon', 'aria-label': t('call_name', { name: r.peer.name }), onclick: () => startCall(r.id) }, icon('phone')))))
      : h('p', { class: 'soft' }, t('no_contacts')),
    pushOffer() && h('div', { class: 'card' }, h('h2', {}, t('push_title')), h('p', {}, t('push_why')), pushControl()),
    canAddIcon() && h('button', { class: 'outline end', onclick: act(addIcon) }, t('install')),
    h('div', { class: `card ${canAddIcon() ? '' : 'end'}` }, h('h2', {}, t('invite_title')), h('p', {}, t('invite_hint')), h('button', { onclick: act(sendInvite) }, t('invite')))),
  chat() {
    const { peer } = room();
    const input = h('textarea', { rows: 1, maxLength: 1000, placeholder: t('composer'), 'aria-label': t('composer'), value: state.draftText ?? '',
      oninput: () => { state.draftText = input.value; input.style.height = 'auto'; input.style.height = `${input.scrollHeight + 4}px`; },
      onkeydown: (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); input.form.requestSubmit(); } } });
    return [
      h('header', { class: 'bar' }, h('button', { class: 'icon', 'aria-label': t('back'), onclick: () => history.back() }, icon('back')),
        h('div', { class: 'grow' }, h('h1', { class: 'name clip' }, peer.name), h('p', { class: 'soft clip', id: 'present' }, presentLine(peer)), h('p', { class: 'soft clip' }, t('auto', { a: lang(me.lang).native, b: lang(peer.lang).native }))),
        h('button', { class: 'icon solid', 'aria-label': t('call_name', { name: peer.name }), onclick: () => startCall(state.roomId) }, icon('phone'))),
      h('div', { class: 'log', id: 'log' }),
      h('div', { class: 'composer' }, h('p', { class: 'soft' }, t('composer_hint', { name: peer.name, lang: lang(peer.lang).native })),
        h('form', { onsubmit: (e) => {
          e.preventDefault();
          const text = input.value.trim();
          if (!text) return;
          const clientId = newId();
          const set = (value) => { input.value = value; state.draftText = value; input.style.height = 'auto'; };
          set('');
          act(async () => {
            try { await api(`/rooms/${state.roomId}/messages`, { method: 'POST', body: { text, clientId } }); } catch (error) { if (!input.value) set(text); throw error; }
          })();
        } }, input, h('button', { type: 'submit', 'aria-label': t('send') }, icon('send')))),
    ];
  },
  incoming() {
    const { peer } = room(state.call.roomId);
    return h('div', { class: 'page dark' }, h('div', { class: 'center' }, face(peer, 'huge'), h('h1', {}, peer.name), h('p', {}, t('incoming')), h('p', { class: 'soft' }, t('incoming_hint', { lang: lang(me.lang).native }))),
      h('div', { class: 'pair' }, h('button', { class: 'red', onclick: act(endCall) }, icon('end'), t('decline')), h('button', { css: { color: '#16202B' }, onclick: () => joinCall(true) }, icon('phone'), t('answer'))));
  },
  ringing() {
    const { peer } = room(state.call.roomId);
    return h('div', { class: 'page dark' }, h('div', { class: 'center' }, face(peer, 'huge'), h('h1', {}, t('ringing', { name: peer.name }))),
      h('button', { class: 'red', onclick: act(endCall) }, icon('end'), t('cancel')));
  },
  rejoin: () => h('div', { class: 'page dark' }, h('div', { class: 'center' }, h('h1', {}, t('rejoin'))),
    h('button', { css: { color: '#16202B' }, onclick: () => joinCall(false) }, icon('phone'), t('rejoin_btn')),
    h('button', { class: 'red', onclick: act(endCall) }, icon('end'), t('hang_up'))),
  call() {
    const { peer } = room(state.call.roomId);
    return h('div', { class: 'page dark' },
      h('div', { class: 'person', css: { border: '0', padding: '0' } }, face(peer), h('div', { class: 'grow' }, h('h1', { class: 'name' }, peer.name), h('p', { class: 'soft' }, t('incoming_hint', { lang: lang(me.lang).native })))),
      h('div', { class: 'video', id: 'video', hidden: true }),
      h('div', { class: 'status', id: 'status', role: 'status' }), h('div', { class: 'lines', id: 'lines' }),
      h('div', { class: 'pair' },
        h('button', { id: 'mute', css: { color: '#16202B' }, onclick: () => { audio?.mute(!audio.muted); drawCall(); } }),
        h('button', { id: 'camera', css: { color: '#16202B' }, onclick: act(toggleCamera) })),
      h('div', { class: 'pair', id: 'listen', role: 'group' }, ['text', 'voice'].map((v) => h('button', { type: 'button', 'data-listen': v, onclick: () => {
        localStorage.setItem('listen', v); here(); if (v === 'text') audio?.hush(); realVoice(); drawCall();
      } }, t(`listen_${v}`)))),
      h('button', { class: 'red', onclick: act(endCall) }, icon('end'), t('hang_up')));
  },
  after() {
    const { call, lines } = state.ended;
    const { peer } = room(call.roomId);
    let armed = false;
    return h('div', { class: 'page' },
      h('div', { class: 'stack' }, h('h1', {}, t('call_with', { name: peer.name, n: call.minutes })), h('p', { class: 'soft' }, t(lines.length ? 'both_languages' : 'nothing_said'))),
      h('ul', { class: 'stack' }, lines.map((m) => h('li', {}, h('p', { class: 'soft' }, m.senderId === me.id ? t('you') : peer.name), h('p', { css: { 'font-weight': '500' } }, reading(m).main), h('p', { class: 'soft' }, secondLine(m))))),
      h('div', { class: 'stack end' }, h('button', { class: 'solid', onclick: act(() => openRoom(call.roomId)) }, t('to_chat')),
        lines.length > 0 && h('button', { class: 'outline danger', onclick: async (e) => {
          if (!armed) { armed = true; e.currentTarget.textContent = t('delete_confirm'); return; }
          await act(() => api(`/calls/${call.id}/messages`, { method: 'DELETE' }))(e);
        } }, t('delete_call'))));
  },
  settings: () => {
    const form = profileForm({ start: me, submit: t('save'), title: h('div', { class: 'person', css: { border: '0', padding: '0' } },
      h('button', { type: 'button', class: 'icon', 'aria-label': t('back'), onclick: () => history.back() }, icon('back')), h('h1', {}, t('settings'))),
    onsubmit: async (p) => { await api('/me', { method: 'PATCH', body: p }); await loadMe(); history.back(); say(t('saved')); } });
    const { credit } = state;
    const shown = h('p', { class: 'code', role: 'status' });
    form.append(h('section', { class: 'stack' }, h('h2', {}, t('call_voice')),
      h('div', { class: 'pair' }, ['studio', 'phone'].map((v) => h('button', { type: 'button', class: 'choice', 'aria-pressed': String(phoneVoice() === (v === 'phone')), css: { '--fill': lang(me.lang).color, '--on': lang(me.lang).ink },
        onclick: (e) => { localStorage.setItem('voice', v); for (const b of e.currentTarget.parentNode.children) b.setAttribute('aria-pressed', String(b === e.currentTarget)); } }, t(`voice_${v}`)))),
      h('p', { class: 'soft' }, t('call_voice_hint'))),
    h('section', { class: 'stack' }, h('h2', {}, t('push_title')), h('p', { class: 'soft' }, t('push_why')), pushControl()),
    h('section', { class: 'stack' }, h('h2', {}, t('device_title')), h('p', { class: 'soft' }, t('device_hint')), shown,
      h('button', { type: 'button', class: 'outline', onclick: act(async () => { shown.textContent = (await newDeviceCode()).replace(/(.{5})/, '$1 '); }) }, t('device_make'))),
    h('section', { class: 'stack' }, h('h2', {}, t('credit')), h('p', { css: { 'font-size': '24px', 'font-weight': '600' } }, t('credit_left', { n: money(credit.balance) })),
      h('p', { class: 'soft' }, t('price_hint', { call: money(info.prices.callMinute), free: info.prices.freeTextsPerDay })),
      h('ul', {}, credit.history.map((x) => h('li', { class: 'row' }, h('span', {}, t(`l_${x.kind}`, { n: x.count })), h('span', {}, `${x.amount > 0 ? '+' : ''}${money(x.amount)}`))))));
    return form;
  },
};
// The phone's back button leads from a chat or settings to the contact list.
addEventListener('popstate', () => {
  if (!['chat', 'settings', 'after', 'install'].includes(state.view)) return;
  state.roomId = null; state.draftText = '';
  if (renew()) return;
  go('contacts'); refreshRooms().catch(console.error);
});
function go(view, extra = {}) {
  if (['chat', 'settings', 'after', 'install'].includes(view) && !history.state?.sub) history.pushState({ sub: true }, '');
  Object.assign(state, { view }, extra);
  const content = [screens[view]()].flat();
  root.replaceChildren(...(info?.demo ? [h('p', { class: 'demo' }, t('demo'))] : []), ...content);
  root.style.setProperty('--mine', me ? lang(me.lang).color : '#F4B62B');
  root.style.setProperty('--mine-ink', me ? lang(me.lang).ink : '#16202B');
  here();
  if (view === 'chat') drawMessages(true);
  if (view === 'call') { drawCall(); drawVideo(); }
}
function drawMessages(toEnd) {
  const log = document.querySelector('#log');
  if (!log) return;
  const nearEnd = toEnd || log.scrollHeight - log.scrollTop - log.clientHeight < 120;
  log.replaceChildren(
    state.more ? h('button', { class: 'outline', css: { 'align-self': 'center' }, onclick: act(loadOlder) }, t('older')) : h('span'),
    ...state.messages.map((m) => {
      const mine = m.senderId === me.id;
      const who = mine ? me : room().peer;
      const second = m.status === 'failed' ? t('failed') : secondLine(m);
      return h('div', { class: `bubble ${mine ? 'mine' : ''}`, css: { background: lang(who.lang).color, color: lang(who.lang).ink } },
        h('div', { class: 'big' }, reading(m).main), second && h('div', { class: 'small' }, second),
        m.status === 'failed' && mine && !m.callId && h('button', { onclick: act(() => api(`/messages/${m.id}/retry`, { method: 'POST' })) }, t('retry')));
    }));
  if (nearEnd) log.scrollTop = log.scrollHeight;
}
function drawCall() {
  const box = document.querySelector('#status');
  if (!box || !state.call) return;
  const { peer } = room(state.call.roomId);
  const wave = () => h('span', { class: 'wave', 'aria-hidden': 'true' }, h('i'), h('i'), h('i'), h('i'));
  const now = state.captions ?? {}, theirs = now[peer.id]?.said || now[peer.id]?.heard, own = now[me.id]?.heard, last = reads() && state.lastSaid;
  let label = t('st_idle'), text = t(state.call.live ? 'st_live_text' : 'st_idle_text'), who = null, moving = false;
  if (state.playing) { label = t('st_play', { name: peer.name }); text = state.playing; who = peer; moving = true; }
  else if (state.talking) { label = t('st_talk'); text = own || '…'; who = me; moving = true; }
  else if (state.waiting?.length) { label = t('st_voice', { name: peer.name }); text = state.waiting[0]; }
  else if (state.stages[peer.id] === 'translating' || state.stages[me.id] === 'translating') { label = t('st_translate'); text = last || '…'; who = last ? peer : null; }
  else if (state.peerTalking) { label = t('st_peer', { name: peer.name }); text = theirs || last || '…'; who = peer; moving = true; }
  else if (theirs || last) { label = t('st_said', { name: peer.name }); text = theirs || last; who = peer; }
  else if (own) { label = t('st_talk'); text = own; who = me; }
  else if (audio?.muted) { label = t('st_muted'); text = ''; }
  box.style.background = who ? lang(who.lang).color : '#2A3745';
  box.style.color = who ? lang(who.lang).ink : '#FFFFFF';
  if (audio?.blocked || state.deaf) { // this phone is silent and sends nothing until it is tapped
    box.style.background = '#F4B62B'; box.style.color = '#16202B';
    box.replaceChildren(h('div', { class: 'label' }, t('sound_off')), h('button', { class: 'big', onclick: () => { audio?.wake(); camera?.play(); } }, t('sound_tap')));
  } else box.replaceChildren(h('div', { class: 'label' }, label, moving && wave()), h('div', { class: 'said' }, text));
  const lines = document.querySelector('#lines');
  lines.replaceChildren(...state.lines.map((m) => h('p', {}, h('strong', {}, m.senderId === me.id ? t('you') : peer.name), ' ', reading(m).main)));
  lines.scrollTop = lines.scrollHeight;
  document.querySelector('#mute').replaceChildren(icon('mic'), t(audio?.muted ? 'unmute' : 'mute'));
  for (const b of document.querySelectorAll('[data-listen]')) b.setAttribute('aria-pressed', String((b.dataset.listen === 'text') === reads()));
  document.querySelector('#camera').replaceChildren(icon('camera'), t(camera?.on ? 'cam_off' : 'cam_on'));
}
function drawVideo() {
  const box = document.querySelector('#video');
  if (!box || !camera) return;
  const own = camera.on && h('button', { class: 'own', 'aria-label': t('cam_flip'), title: t('cam_flip'), onclick: act(() => camera.flip()) }, camera.mine);
  box.hidden = !camera.on && !camera.peerOn;
  camera.mine.className = camera.facing === 'user' ? 'mirror' : '';
  box.replaceChildren(...[camera.peerOn ? camera.theirs : h('p', { class: 'soft' }, t('cam_wait')), own].filter(Boolean));
  document.querySelector('.page').classList.toggle('seeing', !box.hidden);
  camera.play();
}

// ---- who is here ----
const presentLine = (peer) => { const s = state.present[peer.id]; return s ? h('span', { class: 'on' }, t(s === 'room' ? 'online_room' : 'online')) : ''; };
function drawPresent() {
  if (state.view === 'contacts') return go('contacts');
  const line = document.querySelector('#present');
  if (line && room()) line.replaceChildren(presentLine(room().peer));
}
// Tells friends that the app is on the screen, and finds out whether the line to the server is still open:
// a phone that slept may keep a dead one.
let answered = true;
function here() {
  if (socket?.readyState !== 1) return;
  const line = socket, roomId = state.call?.roomId ?? (state.view === 'chat' ? state.roomId : null);
  answered = false;
  line.send(JSON.stringify({ type: 'here', visible: !document.hidden, roomId, version: info?.version, listen: reads() ? 'text' : 'voice' }));
  if (!document.hidden) setTimeout(() => { if (!answered && line === socket && !document.hidden) line.close(); }, 5000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && socket?.readyState === 3) reconnect?.(); else here(); });

// ---- notifications while the app is closed ----
const canPush = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const pushOn = () => canPush && Notification.permission === 'granted' && localStorage.getItem('push') === 'on';
const pushOffer = () => !pushOn() && (canPush || (isApple && !isInstalled())) && !messenger;
function pushControl() {
  if (!canPush) return h('p', {}, t('push_ios'));
  if (Notification.permission === 'denied') return h('p', {}, t('push_denied'));
  const redraw = () => (state.view === 'contacts' ? go('contacts') : box.replaceWith(pushControl()));
  const box = pushOn()
    ? h('div', { class: 'stack' }, h('p', {}, t('push_is_on')), h('button', { type: 'button', class: 'outline', onclick: act(async () => { await stopPush(); redraw(); }) }, t('push_off')))
    : h('div', { class: 'stack' }, h('button', { type: 'button', class: state.view === 'settings' ? 'outline' : '', onclick: act(async () => {
      if (await Notification.requestPermission() === 'granted') {
        try { await startPush(true); } catch (error) { console.error('push', error); say(t('push_failed')); }
      }
      redraw();
    }) }, t('push_on')));
  return box;
}
async function startPush(test) {
  await navigator.serviceWorker.register('/sw.js');
  const { pushManager } = await navigator.serviceWorker.ready;
  const key = Uint8Array.from(atob(info.pushKey.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
  let sub = await pushManager.getSubscription();
  const old = sub?.options.applicationServerKey;
  if (old && String(new Uint8Array(old)) !== String(key)) { await sub.unsubscribe(); sub = null; }
  sub ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await api('/push', { method: 'POST', body: { subscription: sub.toJSON(), test } });
  localStorage.setItem('push', 'on');
}
async function stopPush() {
  localStorage.setItem('push', 'off');
  const sub = await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();
  if (!sub) return;
  await api('/push', { method: 'DELETE', body: { subscription: { endpoint: sub.endpoint } } });
  await sub.unsubscribe();
}
// The call was taken or refused here: its notification has nothing left to say.
async function clearNotice(call) {
  const shown = await (await navigator.serviceWorker?.getRegistration())?.getNotifications({ tag: call.id }) ?? [];
  for (const n of shown) if (n.data?.kind === 'call') n.close();
}

// ---- actions ----
async function refreshRooms() {
  state.rooms = await api('/rooms');
  if (state.view === 'contacts') go('contacts');
}
async function openRoom(id) {
  state.roomId = id;
  if (!room(id)) await refreshRooms();
  state.messages = await api(`/rooms/${id}/messages`);
  state.more = state.messages.length === 50;
  state.draftText = '';
  go('chat');
}
async function loadOlder() {
  const older = await api(`/rooms/${state.roomId}/messages?before=${state.messages[0].seq}`);
  state.messages = [...older, ...state.messages];
  state.more = older.length === 50;
  drawMessages(false);
}
const newDeviceCode = async () => (await api('/device-code', { method: 'POST' })).code;
async function addIcon() {
  if (!installer) return showInstall();
  installer.prompt(); await installer.userChoice; installer = null;
  return state.welcome && state.view === 'install' ? openRoom(state.welcome) : go('contacts');
}
// An iPhone icon and a messenger do not share the browser's sign-in, so the account moves with a code.
const showInstall = async (welcome = null) => go('install', { welcome, deviceCode: isApple || messenger ? await newDeviceCode() : '' });
async function sendInvite() {
  const { token } = await api('/invites', { method: 'POST' });
  const url = `${location.origin}/i/${token}?openExternalBrowser=1`; // LINE reads this and opens the phone's own browser
  if (navigator.share && matchMedia('(pointer: coarse)').matches) {
    try { await navigator.share({ url }); return; } catch (error) { if (error.name === 'AbortError') return; }
  }
  await navigator.clipboard.writeText(url);
  say(t('copied'));
}
// Sent one after another, because their order matters.
let signals = Promise.resolve();
function signal(data) {
  const { call } = state;
  if (call?.status !== 'active') return;
  signals = signals.then(() => state.call?.id === call.id && api(`/calls/${call.id}/signal`, { method: 'POST', body: data })).catch(() => {});
}
const phoneKind = /iPhone|iPad/.test(navigator.userAgent) ? 'iPhone' : /Android/.test(navigator.userAgent) ? 'Android' : 'computer';
function openCamera(call) {
  camera?.close();
  state.peerTalking = false;
  camera = new Camera({
    polite: call.callerId !== me.id, iceServers: info.iceServers, send: signal,
    onChange: () => { drawVideo(); drawCall(); }, onFailed: (seen) => { signal({ sound: 'no live voice' }); if (seen) say(t('cam_failed')); },
    onVoice: (stream) => { audio?.hear(stream); signal({ sound: `real voice track (${phoneKind})` }); },
    onEar: (ok) => { if (state.deaf === !ok) return; state.deaf = !ok; signal({ sound: ok ? 'real voice plays' : 'real voice needs a tap' }); drawCall(); },
    onLink: (now) => signal({ sound: `link between phones ${now}` }),
  });
  realVoice();
  if (audio?.live) camera.speakWith(audio.live);
}
async function toggleCamera() {
  if (!camera) return;
  if (camera.on) return camera.stop();
  try { await camera.start(); } catch (error) { console.warn(error); say(t('cam_blocked')); }
}
// Two voices at once are hard to follow, so only the translation is heard. The person's real voice comes back when
// translating fails, or when it is switched on with the button.
// 'text': hear the other person as they are and read the translation. 'voice': hear the translation instead.
const reads = () => localStorage.getItem('listen') !== 'voice';
function realVoice() {
  const off = !!state.playing || !(reads() || state.untranslated);
  if (camera) camera.ear.muted = off; // iPhones ignore the volume, not this
  if (audio) audio.peerSilent = off;
}
const sendSound = (pcm) => { if (state.call?.status === 'active' && socket?.readyState === 1) socket.send(pcm); };
function openAudio() {
  ring(false); keepAwake();
  audio?.close();
  Object.assign(state, { talking: false, playing: null, waiting: [], stages: {}, captions: {}, lastSaid: '', deaf: null, untranslated: false });
  audio = new CallAudio({
    onSentence: (wav) => { if (state.call?.status === 'active' && !state.call.live) api(`/calls/${state.call.id}/speech?id=${newId()}`, { method: 'POST', raw: wav }).catch((e) => explain(e.code)); },
    onTalking: (on) => { state.talking = on; signal({ talking: on }); drawCall(); },
    onPlaying: (text) => { state.playing = text; realVoice(); drawCall(); },
    onWaiting: (n, text) => { if (n > 0) state.waiting.push(text); else state.waiting.shift(); drawCall(); },
    onSound: (sound) => signal({ sound }),
    onBlocked: () => drawCall(),
    onMic: (track) => camera?.changeVoice(track),
  });
}
// Keep the screen on during a call: a sleeping phone stops its microphone.
let wake;
const keepAwake = async () => { try { wake = await navigator.wakeLock?.request('screen'); } catch { /* battery saver may refuse */ } };
document.addEventListener('visibilitychange', () => { if (!document.hidden && audio) keepAwake(); });
let ringer, bell;
// A page may only make sound once it has been tapped, so the bell is made ready at the first tap.
addEventListener('pointerdown', () => { bell ??= new AudioContext(); if (bell.state !== 'running') bell.resume().catch(() => {}); }, true);
const vibrate = (pattern) => { if (navigator.userActivation?.hasBeenActive !== false) navigator.vibrate?.(pattern); };
// `waiting`: the soft tone the caller hears until the other side answers.
function ring(on, waiting = false) {
  clearInterval(ringer); ringer = null;
  vibrate(0);
  if (!on) return;
  const context = bell ??= new AudioContext();
  let n = 0;
  const once = () => {
    if (n++ > 35) return ring(false);
    if (!waiting) vibrate([400, 200, 400]);
    const tone = context.createOscillator(), gain = context.createGain();
    gain.gain.value = waiting ? 0.06 : 0.2; tone.frequency.value = waiting ? 425 : 520;
    tone.connect(gain).connect(context.destination);
    tone.start(); tone.stop(context.currentTime + (waiting ? 1 : 0.6));
  };
  once();
  ringer = setInterval(once, waiting ? 4000 : 2000);
}
const listen = () => audio.listen().then(() => { if (audio?.live) camera?.speakWith(audio.live); }).catch((error) => { console.error(error); signal({ sound: `no microphone: ${error.name} ${error.message}` }); say(t('mic_blocked')); });
async function startCall(roomId) {
  if (state.call) return;
  openAudio(); // inside the tap, before anything is awaited
  try {
    const call = await api(`/rooms/${roomId}/call`, { method: 'POST' });
    onCall(call);
    listen();
  } catch (error) { audio.close(); audio = null; explain(error.code); }
}
async function joinCall(answering) {
  openAudio();
  try {
    if (answering) onCall(await api(`/calls/${state.call.id}/answer`, { method: 'POST' }));
    else { state.lines = await api(`/rooms/${state.call.roomId}/messages?call=${state.call.id}`); go('call'); openCamera(state.call); audio.liveTo(state.call.live ? sendSound : null); }
    if (audio) await listen();
  } catch (error) { audio?.close(); audio = null; explain(error.code); }
}
const endCall = () => state.call && api(`/calls/${state.call.id}/end`, { method: 'POST' });

async function onCall(call) {
  if (call.status !== 'ringing') { ring(false); clearNotice(call).catch(() => {}); }
  if (call.status !== 'ended') {
    if (!room(call.roomId)) state.rooms = await api('/rooms');
    const fresh = state.call?.id !== call.id;
    const was = state.call?.status;
    if (!fresh && was === 'active' && call.status === 'ringing') return;
    state.call = call;
    if (fresh) state.lines = [];
    if (call.status === 'ringing') { if (fresh) { go(call.callerId === me.id ? 'ringing' : 'incoming'); ring(true, call.callerId === me.id); } } else if (fresh || was !== 'active') go(audio ? 'call' : 'rejoin');
    if (audio) audio.liveTo(call.live ? sendSound : null);
    if (call.status === 'active' && audio && (fresh || was !== 'active' || !camera)) openCamera(call);
    return;
  }
  if (state.call?.id !== call.id) return;
  state.call = null;
  audio?.close(); audio = null;
  camera?.close(); camera = null;
  wake?.release(); wake = null;
  if (['no_credit', 'dropped'].includes(call.reason)) say(t(`r_${call.reason}`));
  if (call.callerId === me.id && call.reason === 'declined') say(t('r_declined'));
  if (call.callerId === me.id && call.reason === 'missed') say(t('call_missed', { name: room(call.roomId).peer.name }));
  if (call.minutes) {
    const lines = await api(`/rooms/${call.roomId}/messages?call=${call.id}`);
    go('after', { ended: { call, lines } });
  } else if (renew()) return;
  else if (state.roomId) openRoom(state.roomId); else { go('contacts'); refreshRooms(); }
}
const put = (list, m) => {
  const i = list.findIndex((x) => x.id === m.id);
  if (i >= 0) list[i] = m; else { list.push(m); list.sort((a, b) => a.seq - b.seq); }
};
// Calls sound as the speaker chose, unless this phone is set to use its own faster voice.
const phoneVoice = () => localStorage.getItem('voice') === 'phone';
const ownVoice = () => phoneVoice() && !!findVoice(me.lang, true);
function voice(m) {
  const text = m.translations[me.lang];
  if (!audio || m.senderId === me.id || m.status !== 'done' || !text || state.spoken.has(m.id)) return;
  state.spoken.add(m.id);
  const peer = room(m.roomId)?.peer;
  audio.say({
    text, lang: me.lang, phone: phoneVoice(), male: peer?.voice === 'male',
    fetchUrl: async () => (await api(`/calls/${m.callId}/voice`, { method: 'POST', body: { messageId: m.id } })).url,
  });
}
const handlers = {
  hello: async ({ call, present, version }) => {
    state.newest = version;
    if (renew(call)) return;
    state.present = present; drawPresent(); here();
    if (call) onCall(call); else if (state.call) onCall({ ...state.call, status: 'ended', reason: 'dropped', minutes: 0 });
    if (state.reconnected) { // catch up on what arrived while away
      state.rooms = await api('/rooms');
      if (state.view === 'contacts') go('contacts');
      if (state.view === 'chat') { state.messages = await api(`/rooms/${state.roomId}/messages`); drawMessages(true); }
    }
  },
  here: () => { answered = true; },
  presence: ({ present }) => { Object.assign(state.present, present); drawPresent(); },
  rooms: async () => { state.rooms = await api('/rooms'); if (['contacts', 'chat'].includes(state.view)) go(state.view); },
  // The voice for this line comes next over the same line, as sound.
  saying: ({ callId, text }) => { if (state.call?.id === callId) state.lastSaid = text; },
  // Words of a live call as they are heard and translated.
  caption: ({ callId, speakerId, heard, said }) => { if (state.call?.id === callId) { state.captions[speakerId] = { heard, said }; if (said && speakerId !== me.id) state.lastSaid = said; drawCall(); } },
  message: ({ message: m, spoken }) => {
    const r = room(m.roomId);
    if (r && (!r.last || r.last.seq <= m.seq)) r.last = m;
    if (m.roomId === state.roomId) { put(state.messages, m); drawMessages(m.senderId === me.id); }
    if (state.call && m.callId === state.call.id) { put(state.lines, m); if (m.senderId !== me.id && m.status !== 'pending') { state.untranslated = m.status === 'failed'; if (m.status === 'done') state.lastSaid = reading(m).main; realVoice(); } drawCall(); if (!reads() && (!spoken || ownVoice())) voice(m); }
    if (state.view === 'after' && m.callId === state.ended.call.id) { put(state.ended.lines, m); go('after'); }
    if (state.view === 'contacts') go('contacts');
  },
  stage: ({ callId, speakerId, stage }) => { if (state.call?.id === callId) { state.stages[speakerId] = stage; drawCall(); } },
  signal: ({ callId, data }) => {
    if (state.call?.id !== callId || !camera) return;
    if ('talking' in data) { state.peerTalking = data.talking; drawCall(); } else { if (data.joined) state.peerTalking = false; camera.receive(data); }
  },
  call: ({ call }) => onCall(call),
  call_deleted: ({ callId, roomId }) => {
    state.messages = state.messages.filter((m) => m.callId !== callId);
    if (state.view === 'chat') drawMessages(true);
    if (state.view === 'after' && state.ended.call.id === callId) openRoom(roomId);
  },
  balance: ({ balance, lastMinute }) => { me.balance = balance; if (lastMinute) say(t('last_minute')); },
  error: ({ code }) => explain(code),
};
// An app left open for days keeps its old code. It loads itself again as soon as nothing would be lost.
function renew(call = state.call) {
  if (!state.newest || state.newest === info.version || audio || call?.status === 'active' || state.draftText) return false;
  if (sessionStorage.getItem('renewed') === state.newest) return false; // tried once already
  sessionStorage.setItem('renewed', state.newest);
  location.reload();
  return true;
}
let reconnect;
function connect(delay = 500) {
  reconnect = null;
  socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  socket.binaryType = 'arraybuffer';
  socket.onmessage = ({ data }) => {
    if (typeof data !== 'string') return ownVoice() || reads() ? null : audio?.playLive(data, () => state.captions[room(state.call?.roomId)?.peer.id]?.said || state.lastSaid || '…');
    const e = JSON.parse(data); Promise.resolve(handlers[e.type]?.(e)).catch(console.error); };
  socket.onopen = () => { delay = 500; state.online = true; if (notice.textContent === t('offline')) notice.textContent = ''; };
  socket.onclose = () => {
    state.online = false; state.reconnected = true;
    notice.textContent = t('offline');
    const timer = setTimeout(() => connect(Math.min(delay * 2, 8000)), delay);
    reconnect = () => { clearTimeout(timer); connect(); };
  };
}
async function loadMe() {
  info = await api('/me');
  me = info.user;
  if (me) await useWords(me.lang);
}
async function boot(isNew = false) {
  await loadMe();
  if (!me) {
    const wanted = navigator.languages.map((l) => l.slice(0, 2)).find((l) => info.languages.some((x) => x.code === l)) ?? info.languages[0].code;
    await useWords(wanted);
    const { invite } = inviteToken ? await api(`/invites/${inviteToken}`) : {};
    if (inviteToken && !invite) explain('invite_invalid');
    return go('signup', { invite, draft: { lang: wanted, voice: 'male', name: '' } });
  }
  let joined;
  if (inviteToken) {
    try { joined = (await api(`/invites/${inviteToken}/accept`, { method: 'POST' })).roomId; } catch (error) { explain(error.code); }
    history.replaceState(null, '', '/');
  }
  state.rooms = await api('/rooms');
  if (joined && isNew && canAddIcon()) await showInstall(joined);
  else if (joined) await openRoom(joined); else go('contacts');
  connect();
  if (pushOn()) startPush().catch((error) => console.warn('push', error)); // phones change their address now and then
}
boot().catch((error) => { console.error(error); explain(error.code); });
