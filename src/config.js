// Money is kept as whole micro-baht (1 baht = 1,000,000) so sums never drift.
export const baht = (n) => Math.round(Number(n) * 1e6);

const num = (env, key, fallback) => {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${key} must be a number of 0 or more`);
  return n;
};

const list = (value, fallback) => (value || fallback).split(',').map((s) => s.trim()).filter(Boolean);

export function loadConfig(env = process.env) {
  const production = env.NODE_ENV === 'production';
  const config = {
    production,
    port: num(env, 'PORT', 3000),
    databaseUrl: env.DATABASE_URL || '',
    dataDir: env.DATA_DIR || 'data/db',
    signupCode: env.SIGNUP_CODE || '',
    adminToken: env.ADMIN_TOKEN || '',
    enabledLangs: (env.ENABLED_LANGS || 'th,ko').split(',').map((s) => s.trim()).filter(Boolean),
    maxplus: {
      key: env.MAXPLUS_API_KEY || '',
      speechKey: env.MAXPLUS_SPEECH_KEY || env.MAXPLUS_API_KEY || '',
      baseUrl: 'https://api.maxplus-ai.cc',
      // In order of preference: the first one the key's pool offers is used.
      translateModels: list(env.TRANSLATE_MODEL, 'gemini-3.8-flash,claude-sonnet-5-5'),
      sttModel: env.STT_MODEL || 'gemini-stt',
      ttsModel: env.TTS_MODEL || 'gemini-tts',
      // The first of each is the default. Genders were checked 2026-12-29 by the pitch of MaxPlus's own samples:
      // the men are 116 to 131 Hz, the women 186 to 216 Hz.
      voices: { male: list(env.VOICE_MALE, 'Orbit,Pegasus,Dipper'), female: list(env.VOICE_FEMALE, 'Capella,Lyra,Ursa,Eclipse') },
      jobsPerMinute: num(env, 'SPEECH_JOBS_PER_MINUTE', 20),
    },
    // Hearing and translating in calls. Without this key MaxPlus does both, which takes about 10 seconds a sentence.
    google: {
      key: env.GEMINI_API_KEY || '',
      api: env.GEMINI_API_URL || 'https://generativelanguage.googleapis.com/v1beta',
      turnModels: list(env.TURN_MODEL, 'gemini-3.5-flash-lite,gemini-4-helium,gemini-3.5-flash'),
      // The open lines of a call, see interpreter.js. The models above take over when these fail.
      earModel: env.EAR_MODEL || 'gemini-3.5-transcribe-live',
      mouthModel: env.MOUTH_MODEL || 'gemini-3.8-live',
      voiceModel: env.VOICE_MODEL || 'gemini-3.8-flash-tts',
      // 'live' brings back the live translator, which often takes Thai for English or Vietnamese.
      calls: env.CALL_MODE || 'interpreter', // or 'sentence': ordinary requests only
      models: list(env.LIVE_MODEL, 'gemini-4-live-translate,gemini-3.5-live-translate-preview'),
      url: env.LIVE_URL || 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
    },
    // What MaxPlus charges us. Checked on its price pages 2026-12-29.
    cost: {
      turn: baht(num(env, 'COST_TURN', 0.02)), // Google: one spoken sentence heard and translated, an estimate on the high side
      voicePerSecond: baht(num(env, 'COST_VOICE_PER_SECOND', 0.02)), // Google's voice, also an estimate
      // Google: $0.0053 a minute of sound in, $0.0315 a minute of sound out, at 33 baht to the dollar.
      liveInPerMinute: baht(num(env, 'COST_LIVE_IN_PER_MINUTE', 0.18)),
      liveOutPerMinute: baht(num(env, 'COST_LIVE_OUT_PER_MINUTE', 1.04)),
      sttPerMinute: baht(num(env, 'COST_STT_PER_MINUTE', 0.12)),
      sttMinSeconds: 5,
      ttsPer1000Chars: baht(num(env, 'COST_TTS_PER_1000_CHARS', 0.25)),
      ttsMinimum: baht(0.0167),
      inputPerMTok: baht(num(env, 'COST_INPUT_PER_MTOK', 3.93)),
      outputPerMTok: baht(num(env, 'COST_OUTPUT_PER_MTOK', 19.67)),
      // The least one translation is billed. The "AWS Quick" pool bills Claude about 64,000 tokens a request
      // whatever its usage field says, measured on the usage page 2026-12-29.
      translateMinimum: { claude: baht(num(env, 'COST_CLAUDE_MINIMUM', 0.18)), other: baht(num(env, 'COST_TRANSLATE_MINIMUM', 0.025)) },
    },
    // What our users pay.
    price: {
      callMinute: baht(num(env, 'CALL_PRICE_PER_MINUTE', 1.5)),
      text: baht(num(env, 'TEXT_PRICE', 0.02)),
      freeTextsPerDay: num(env, 'FREE_TEXTS_PER_DAY', 100),
      starterCredit: baht(num(env, 'STARTER_CREDIT', 10)),
    },
    dailyCostCap: baht(num(env, 'DAILY_COST_CAP', 200)),
    // How the two phones find each other for video. Some mobile networks also need a TURN server here.
    iceServers: JSON.parse(env.ICE_SERVERS || '[{"urls":"stun:stun.l.google.com:19302"}]'),
    ringSeconds: 60, // long enough to open the app from a notification
    ringAgainSeconds: 12,
    publicUrl: env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || 'https://zvip.onrender.com',
    dropGraceSeconds: 20,
    minuteMs: 60_000,
  };
  if (production && !config.signupCode) throw new Error('SIGNUP_CODE is required in production');
  if (config.adminToken && config.adminToken.length < 24) throw new Error('ADMIN_TOKEN must be at least 24 characters');
  return config;
}
