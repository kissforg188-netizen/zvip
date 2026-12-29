// The one place that knows about individual languages. To add a language: add an entry,
// add public/i18n/<code>.json, then put the code in ENABLED_LANGS.
export const LANGUAGES = {
  th: {
    english: 'Thai', native: 'ภาษาไทย', sample: 'สวัสดี วันนี้เป็นยังไงบ้าง ไว้ไปกินข้าวด้วยกันนะ', color: '#F4B62B', ink: '#16202B', script: /[\u0E00-\u0E7F]/g,
    rules: (s) => `Write natural spoken Thai. The speaker is ${s.voice === 'female' ? 'female: use ค่ะ/คะ and ฉัน or omit the pronoun' : 'male: use ครับ and ผม or omit the pronoun'}.`,
  },
  ko: {
    english: 'Korean', native: '한국어', sample: '안녕하세요, 오늘 어떻게 지냈어요? 다음에 같이 밥 먹어요.', color: '#0E5A63', ink: '#FFFFFF', script: /[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/g,
    rules: () => 'Write natural spoken Korean in polite 해요 style, unless the conversation is clearly in 반말.',
  },
  en: {
    english: 'English', native: 'English', sample: 'Hi, how was your day? Let us have dinner together soon.', color: '#C9D8F0', ink: '#16202B', script: /[A-Za-z]/g,
    rules: () => 'Write natural conversational English.',
  },
  ja: {
    english: 'Japanese', native: '日本語', sample: 'こんにちは、今日はどうでしたか。今度一緒にご飯を食べましょう。', color: '#8A2F4B', ink: '#FFFFFF', script: /[\u3040-\u30FF]/g,
    rules: () => 'Write natural spoken Japanese in です/ます style.',
  },
  zh: {
    english: 'Simplified Chinese', native: '中文', sample: '你好，今天过得怎么样？下次一起吃饭吧。', color: '#7A3B12', ink: '#FFFFFF', script: /[\u4E00-\u9FFF]/g,
    rules: () => 'Write natural spoken Mandarin in simplified characters.',
  },
  vi: {
    english: 'Vietnamese', native: 'Tiếng Việt', sample: 'Xin chào, hôm nay thế nào? Hôm nào cùng đi ăn nhé.', color: '#3F6B2A', ink: '#FFFFFF', script: /[ăâđêôơưĂÂĐÊÔƠƯạ-ỹ]/g,
    rules: () => 'Write natural spoken Vietnamese with neutral polite pronouns.',
  },
};

export function enabledLanguages(codes) {
  for (const code of codes) if (!LANGUAGES[code]) throw new Error(`Unknown language in ENABLED_LANGS: ${code}`);
  return codes.map((code) => {
    const { native, color, ink } = LANGUAGES[code];
    return { code, native, color, ink };
  });
}

// A person may type in the other side's language. Choose the room language whose script
// clearly dominates; anything unclear (numbers, emoji, Latin words) stays the sender's own.
export function detectLanguage(text, own, roomLangs) {
  const count = (code) => (text.match(LANGUAGES[code]?.script ?? /$^/g) || []).length;
  let best = own;
  let bestCount = count(own);
  if (bestCount > 0) bestCount *= 1.5;
  for (const code of roomLangs) {
    if (code === own || code === 'en') continue;
    const n = count(code);
    if (n > bestCount) { best = code; bestCount = n; }
  }
  return best;
}
