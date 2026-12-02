import { DATABASES, PROVIDERS, type AppSettings, type KeyState, type Provider } from '../src/lib/types.js';
import { storeReady } from './store.js';

/**
 * 🗝️ Every key and setting the server reads from Vercel, for Settings → Keys on the server. Only "set or not" leaves
 * the server, never a value (not even part of one). Add new keys here.
 */
const has = (k: string) => Boolean(process.env[k]?.trim());
const VERCEL_ENV = 'https://vercel.com/docs/environment-variables';

const AI: Record<Provider, { url: string; for: string }> = {
  claude: { url: 'https://platform.claude.com/settings/keys', for: '🤖 Claude reads pictures, PDFs and unclear messages (paid, a few cents a check)' },
  gemini: { url: 'https://aistudio.google.com/apikey', for: '🤖 Gemini, free within Google’s daily allowance; also listens to voicemails and watches videos' },
  groq: { url: 'https://console.groq.com/keys', for: '🤖 Groq, fast free AI; also writes down voicemails for the other AIs' },
  openrouter: { url: 'https://openrouter.ai/settings/keys', for: '🤖 OpenRouter, one key for many free AI models' },
};

export function keyStatus(settings: AppSettings): KeyState[] {
  const picked = settings.ai.provider;
  return [
    { name: 'Access code', env: ['APP_ACCESS_TOKEN'], for: '🔐 The password you type once in the app: every request needs it', url: VERCEL_ENV, link: 'How to', set: has('APP_ACCESS_TOKEN') },
    { name: 'Upstash Redis (storage)', env: ['KV_REST_API_URL', 'KV_REST_API_TOKEN'], for: '💾 Settings, History, ⭐ Saved, remembered results and the daily AI count (Vercel → Storage adds both; UPSTASH_REDIS_REST_URL + _TOKEN work too)', url: 'https://vercel.com/marketplace/upstash', set: storeReady() },
    ...PROVIDERS.map((p): KeyState => ({
      name: `${p.name} (${p.paid ? 'paid' : 'free'})`, env: [p.env], for: `${AI[p.id].for}${p.id === picked ? '. The AI picked in Settings' : ''}`,
      url: AI[p.id].url, set: has(p.env), optional: p.id !== picked,
    })),
    { name: 'Google Safe Browsing', env: ['GOOGLE_SAFE_BROWSING_KEY'], for: '🔎 Checks links against Google’s list of dangerous sites (free)', url: 'https://console.cloud.google.com/apis/library/safebrowsing.googleapis.com', set: has('GOOGLE_SAFE_BROWSING_KEY'), optional: true },
    ...DATABASES.filter((d) => d.env.length).map((d): KeyState => ({
      name: d.name, env: d.env, for: `🛡️ Safety database: ${d.checks}${d.keyless ? ' (works without a key too; with it, it always answers)' : ''}`,
      url: d.url ?? VERCEL_ENV, set: d.env.every(has), optional: true,
    })),
    { name: 'AI starting values', env: ['AI_MODEL', 'AI_DAILY_LIMIT'], for: '⚙️ Only the first Claude model and AI checks a day: what you pick in Settings wins', url: VERCEL_ENV, link: 'How to', set: has('AI_MODEL') || has('AI_DAILY_LIMIT'), optional: true },
  ];
}
