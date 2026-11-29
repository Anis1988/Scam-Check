import { createHash } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { Signal } from '../src/lib/types.js';
import { DATABASES } from '../src/lib/types.js';
import { db } from './store.js';

/**
 * 🛡️ Safety databases (Settings → Free checks → Safety databases): known scam links, websites, numbers and
 * addresses. Free checks only, never the AI. Links are only LOOKED UP (existing reports), never opened, sent for a
 * scan, or visited. Each source has its own key (skipped without it, see DATABASES in src/lib/types.ts), its own time
 * limit, and fails quietly: one slow or broken source never holds up or blocks a verdict. Answers are kept a while
 * (Redis, else this server's memory) so the free allowances last.
 */
export type Finding = Omit<Signal, 'source'>;

const env = (k: string) => process.env[k]?.trim() ?? '';
export const databaseReady = (id: string) => {
  const d = DATABASES.find((x) => x.id === id);
  return !!d && (!!d.keyless || d.env.every((k) => !!env(k)));
};
export const databasesReady = () => Object.fromEntries(DATABASES.map((d) => [d.id, databaseReady(d.id)])) as Record<string, boolean>;

const LIMIT_MS = 3000;
/** Resolves to undefined when the source is too slow (its request is also cut by its own timeout). */
const within = <T>(p: Promise<T>, ms = LIMIT_MS + 500): Promise<T | undefined> =>
  Promise.race([p.catch(() => undefined), new Promise<undefined>((ok) => setTimeout(() => ok(undefined), ms))]);

async function getJson<T>(url: string, init: RequestInit = {}, okMissing = false): Promise<T | null> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(LIMIT_MS) });
  if (okMissing && res.status === 404) return null; // never seen: nothing known
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

const mem = new Map<string, { until: number; v: unknown }>();
/** fn's answer for `hours` (undefined = it failed: not kept, asked again next time; null = "nothing known", kept). */
async function cached<T>(name: string, id: string, hours: number, fn: () => Promise<T | undefined>): Promise<T | undefined> {
  const key = `sc:rep:${name}:${createHash('sha256').update(id).digest('hex').slice(0, 24)}`;
  const m = mem.get(key);
  if (m && m.until > Date.now()) return m.v as T;
  const r = db();
  const hit = r ? await within(r.get<{ v: T }>(key), 1500) : undefined;
  if (hit && typeof hit === 'object' && 'v' in hit) return hit.v;
  const v = await within(fn());
  if (v === undefined) return undefined;
  if (mem.size > 1000) mem.clear();
  mem.set(key, { until: Date.now() + hours * 3600_000, v });
  if (r) await within(r.set(key, { v }, { ex: Math.round(hours * 3600) }), 1500);
  return v;
}

/** Hosts where many people put their own pages: only an exact link counts there, not the whole host. */
const SHARED_HOSTS = new Set(['sites.google.com', 'docs.google.com', 'drive.google.com', 'forms.gle', 'storage.googleapis.com', 'firebasestorage.googleapis.com', 'dropbox.com', 'dl.dropboxusercontent.com', '1drv.ms', 'onedrive.live.com', 'github.com', 'raw.githubusercontent.com', 'gitbook.io', 'ipfs.io', 't.me', 'telegra.ph', 'linktr.ee', 'forms.office.com', 'jotform.com', 'form.jotform.com', 'typeform.com', 'canva.com', 'notion.so', 'medium.com']);
/** "HTTP://www.Evil.top/Pay/" -> "evil.top/Pay" (to match feed entries). */
const plain = (url: string) => {
  try {
    const u = new URL(/^https?:\/\//i.test(url) ? url : `http://${url}`);
    return `${u.hostname.toLowerCase().replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}${u.search}`;
  } catch {
    return url.toLowerCase();
  }
};

// ---- Links and websites ----

export interface LinkItem { url: string; host: string; reg: string; known: boolean } // known = a brand's real site or a link shortener

/** OpenPhish's free public feed (no key; about 300 live phishing links, refreshed by them every few hours). */
async function openPhish(): Promise<Set<string> | undefined> {
  const list = await cached('openphish', 'feed', 2, async () => {
    const res = await fetch('https://openphish.com/feed.txt', { redirect: 'follow', signal: AbortSignal.timeout(2500) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const lines = (await res.text()).slice(0, 2_000_000).split(/\r?\n/).map((l) => l.trim()).filter((l) => /^https?:\/\//i.test(l));
    return lines.length ? lines.map(plain) : undefined;
  });
  return list ? new Set(list) : undefined;
}

/** Spamhaus DBL over DNS (free for personal use; SPAMHAUS_DQS_KEY = their free Data Query Service, which also works from cloud servers). */
const DBL: Record<string, { what: string; weight: number; hard?: boolean; level: Finding['level'] }> = {
  '127.0.1.2': { what: 'spam', weight: 30, level: 'bad' },
  '127.0.1.4': { what: 'phishing', weight: 60, hard: true, level: 'bad' },
  '127.0.1.5': { what: 'malware', weight: 60, hard: true, level: 'bad' },
  '127.0.1.6': { what: 'botnet control (malware)', weight: 60, hard: true, level: 'bad' },
  '127.0.1.102': { what: 'spam (a real website that was misused)', weight: 15, level: 'warn' },
  '127.0.1.103': { what: 'spam (a real website that was misused)', weight: 15, level: 'warn' },
  '127.0.1.104': { what: 'phishing (a real website that was hacked)', weight: 30, level: 'bad' },
  '127.0.1.105': { what: 'malware (a real website that was hacked)', weight: 30, level: 'bad' },
  '127.0.1.106': { what: 'botnet control (a real website that was hacked)', weight: 30, level: 'bad' },
};
async function spamhaus(reg: string): Promise<string | null | undefined> {
  return cached('dbl', reg, 6, async () => {
    const dqs = env('SPAMHAUS_DQS_KEY');
    const name = dqs ? `${reg}.${dqs}.dbl.dq.spamhaus.net` : `${reg}.dbl.spamhaus.org`;
    const resolver = new Resolver({ timeout: 1500, tries: 1 });
    try {
      const ips = await resolver.resolve4(name);
      const code = ips.find((ip) => DBL[ip]);
      // 127.255.255.x = Spamhaus refused the question (public/cloud DNS, too many): unknown, not "clean".
      if (!code) return ips.some((ip) => ip.startsWith('127.255.255.')) ? undefined : null;
      return code;
    } catch (e) {
      return (e as { code?: string }).code === 'ENOTFOUND' ? null : undefined; // not listed
    }
  });
}

type VtStats = { malicious?: number; suspicious?: number; harmless?: number; undetected?: number };
/** VirusTotal: only reads the report it already has (GET), never submits the link for a scan. */
async function virusTotal(kind: 'domains' | 'urls', id: string): Promise<VtStats | null | undefined> {
  const path = kind === 'domains' ? id : Buffer.from(id).toString('base64url');
  return cached(`vt-${kind}`, id, 12, async () => {
    const j = await getJson<{ data?: { attributes?: { last_analysis_stats?: VtStats } } }>(`https://www.virustotal.com/api/v3/${kind}/${path}`, { headers: { 'x-apikey': env('VIRUSTOTAL_API_KEY') } }, true);
    return j?.data?.attributes?.last_analysis_stats ?? null;
  });
}

/** urlscan.io: searches scans other people already made (never starts a scan). Number of scans marked malicious. */
async function urlscan(host: string): Promise<number | undefined> {
  return cached('urlscan', host, 12, async () => {
    const q = `page.domain:"${host}" AND verdicts.malicious:true AND date:>now-180d`;
    const j = await getJson<{ total?: number }>(`https://urlscan.io/api/v1/search/?q=${encodeURIComponent(q)}&size=1`, { headers: { 'API-Key': env('URLSCAN_API_KEY') } });
    return j?.total ?? 0;
  });
}

/** PhishTank: is this exact link in its database (and confirmed by its volunteers)? */
async function phishTank(url: string): Promise<'phish' | 'reported' | null | undefined> {
  return cached('phishtank', url, 6, async () => {
    const res = await fetch('https://checkurl.phishtank.com/checkurl/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'phishtank/scam-check' },
      body: new URLSearchParams({ url, format: 'json', app_key: env('PHISHTANK_APP_KEY') }),
      signal: AbortSignal.timeout(LIMIT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const r = ((await res.json()) as { results?: { in_database?: boolean; verified?: boolean; valid?: boolean } }).results;
    if (!r?.in_database) return null;
    return r.verified && r.valid ? 'phish' : r.verified ? null : 'reported'; // verified but not valid = it was a false report
  });
}

type IpqsUrl = { success?: boolean; unsafe?: boolean; phishing?: boolean; malware?: boolean; suspicious?: boolean; risk_score?: number };
/** IPQualityScore: only the website's address is sent (never the full link, which may carry a personal code). */
async function ipqsUrl(host: string): Promise<IpqsUrl | undefined> {
  return cached('ipqs-url', host, 24, async () => {
    const j = await getJson<IpqsUrl>(`https://www.ipqualityscore.com/api/json/url/${encodeURIComponent(env('IPQS_API_KEY'))}/${encodeURIComponent(host)}?strictness=0&fast=true`);
    return j?.success ? j : undefined;
  });
}

type AbuseIp = { abuseConfidenceScore?: number; totalReports?: number; isp?: string; countryCode?: string };
/** AbuseIPDB: how often a number address (IP) was reported for hacking, spam or scams in the last 90 days. */
async function abuseIp(ip: string): Promise<AbuseIp | undefined> {
  return cached('abuseipdb', ip, 12, async () => {
    const j = await getJson<{ data?: AbuseIp }>(`https://api.abuseipdb.com/api/v2/check?ipAddress=${encodeURIComponent(ip)}&maxAgeInDays=90`, { headers: { Key: env('ABUSEIPDB_API_KEY'), Accept: 'application/json' } });
    return j?.data ?? undefined;
  });
}
function abuseFinding(ip: string, a: AbuseIp | undefined, what: string): Finding | undefined {
  const score = a?.abuseConfidenceScore ?? 0;
  const detail = `AbuseIPDB: abuse score ${score}% from ${a?.totalReports ?? 0} reports in the last 90 days (hacking, spam or scams)${a?.isp ? `, ${a.isp}` : ''}.`;
  if (score >= 75) return { level: 'bad', weight: 30, title: `${what} ${ip} is reported for abuse`, detail };
  if (score >= 25) return { level: 'warn', weight: 10, title: `${what} ${ip} has abuse reports`, detail };
  return undefined;
}

/** Everything the safety databases know about these links, per host (the strongest first). */
export async function linkReputation(items: LinkItem[]): Promise<Map<string, Finding[]>> {
  const out = new Map<string, Finding[]>();
  const add = (host: string, f: Finding | undefined) => { if (f) out.set(host, [...(out.get(host) ?? []), f]); };
  if (!items.length) return out;
  const hosts = [...new Map(items.map((i) => [i.host, i])).values()];
  const unknown = hosts.filter((i) => !i.known && !isIP(i.host)); // a brand's real site or a shortener: not worth the free allowance
  const regs = [...new Map(unknown.map((i) => [i.reg, i])).values()].slice(0, 4);
  const jobs: Promise<unknown>[] = [];

  // OpenPhish (no key): the exact link, or (not on shared hosts) any page on the same host.
  jobs.push(within(openPhish()).then((feed) => {
    if (!feed) return;
    for (const i of items) {
      const exact = feed.has(plain(i.url));
      const sameHost = !exact && !i.known && !SHARED_HOSTS.has(i.host) && [...feed].some((f) => f === i.host || f.startsWith(`${i.host}/`) || f.startsWith(`${i.host}?`));
      if (exact) add(i.host, { level: 'bad', weight: 60, hard: true, title: `OpenPhish lists this link as phishing`, detail: `${i.host}: it is on OpenPhish’s public list of live phishing pages.` });
      else if (sameHost) add(i.host, { level: 'bad', weight: 40, title: `OpenPhish lists phishing pages on ${i.host}`, detail: 'Other pages on this website are on OpenPhish’s public list of live phishing pages.' });
    }
  }));
  // Spamhaus DBL (no key needed).
  for (const i of regs) jobs.push(within(spamhaus(i.reg)).then((code) => {
    const d = code ? DBL[code] : undefined;
    if (d) add(i.host, { level: d.level, weight: d.weight, hard: d.hard, title: `Spamhaus lists ${i.reg} for ${d.what.replace(/ \(.*/, '')}`, detail: `Spamhaus, a big anti-spam organisation, has ${i.reg} on its list of websites used for ${d.what}.` });
  }));
  if (databaseReady('virustotal')) {
    for (const i of regs.slice(0, 3)) jobs.push(within(virusTotal('domains', i.reg)).then((s) => add(i.host, vtFinding(i.reg, s))));
    // The link itself, when it points somewhere specific (a phishing page on a site that is otherwise fine).
    const deep = unknown.find((i) => { try { const u = new URL(/^https?:\/\//i.test(i.url) ? i.url : `http://${i.url}`); return u.pathname.length > 1 || !!u.search; } catch { return false; } });
    if (deep) jobs.push(within(virusTotal('urls', /^https?:\/\//i.test(deep.url) ? deep.url : `http://${deep.url}`)).then((s) => add(deep.host, vtFinding(deep.host, s, true))));
  }
  if (databaseReady('urlscan')) for (const i of unknown.filter((x) => !SHARED_HOSTS.has(x.host)).slice(0, 2)) jobs.push(within(urlscan(i.host)).then((n) => {
    if (n) add(i.host, { level: 'bad', weight: 35, title: `urlscan.io found ${i.host} malicious`, detail: `${n} scan${n === 1 ? '' : 's'} on urlscan.io in the last 6 months marked this website as phishing or malware.` });
  }));
  if (databaseReady('phishtank')) for (const i of items.filter((x) => !isIP(x.host)).slice(0, 2)) jobs.push(within(phishTank(i.url)).then((r) => {
    if (r === 'phish') add(i.host, { level: 'bad', weight: 60, hard: true, title: 'PhishTank lists this link as phishing', detail: `${i.host}: confirmed as phishing by PhishTank’s volunteers.` });
    else if (r === 'reported') add(i.host, { level: 'warn', weight: 15, title: 'Reported to PhishTank as phishing', detail: `${i.host}: reported, not confirmed yet.` });
  }));
  if (databaseReady('ipqs')) for (const i of unknown.slice(0, 2)) jobs.push(within(ipqsUrl(i.host)).then((r) => {
    if (!r) return;
    const score = r.risk_score ?? 0;
    const detail = `IPQualityScore risk score ${score} out of 100.`;
    if (r.phishing || r.malware) add(i.host, { level: 'bad', weight: 45, title: `IPQualityScore: ${i.host} is a known ${r.phishing ? 'phishing' : 'malware'} site`, detail });
    else if (r.unsafe || r.suspicious || score >= 85) add(i.host, { level: 'bad', weight: 30, title: `IPQualityScore rates ${i.host} as risky`, detail });
    else if (score >= 75) add(i.host, { level: 'warn', weight: 10, title: `IPQualityScore: ${i.host} looks a bit risky`, detail });
  }));
  if (databaseReady('abuseipdb')) for (const i of hosts.filter((x) => isIP(x.host)).slice(0, 2)) jobs.push(within(abuseIp(i.host)).then((a) => add(i.host, abuseFinding(i.host, a, 'Link address'))));
  await Promise.all(jobs);
  for (const [h, list] of out) out.set(h, list.sort((a, b) => b.weight - a.weight));
  return out;
}

function vtFinding(name: string, s: VtStats | null | undefined, link = false): Finding | undefined {
  if (!s) return undefined;
  const bad = s.malicious ?? 0;
  const sus = s.suspicious ?? 0;
  const total = bad + sus + (s.harmless ?? 0) + (s.undetected ?? 0);
  const what = link ? 'this link' : name;
  const detail = `${bad} of ${total} security companies on VirusTotal list ${what} as malicious or phishing${sus ? ` (${sus} more say suspicious)` : ''}.`;
  if (bad >= 5) return { level: 'bad', weight: 60, hard: true, title: `VirusTotal: many security companies flag ${what}`, detail };
  if (bad >= 2 || bad + sus >= 3) return { level: 'bad', weight: 30, title: `VirusTotal: security companies flag ${what}`, detail };
  if (bad === 1) return { level: 'info', weight: 0, title: `VirusTotal: one security company flags ${what}`, detail: `${detail} Only one, so it may be a false alarm.` };
  return undefined;
}

// ---- Phone numbers ----

/** What the phone databases say about one number (E.164, e.g. "+15135550100"). */
export interface PhoneFacts { reported?: string; risky?: string; voip?: string; line?: string }

type IpqsPhone = { success?: boolean; fraud_score?: number; recent_abuse?: boolean; spammer?: boolean; risky?: boolean; VOIP?: boolean; carrier?: string; line_type?: string };
type TwilioLine = { line_type_intelligence?: { type?: string; carrier_name?: string } | null };
type Numverify = { valid?: boolean; line_type?: string; carrier?: string };
const LINE: Record<string, string> = { mobile: 'mobile', landline: 'landline', fixedVoip: 'internet line (company)', nonFixedVoip: 'app / internet (VoIP) number', tollFree: 'toll-free', premium: 'premium-rate', voip: 'internet (VoIP)', toll_free: 'toll-free', premium_rate: 'premium-rate', special_services: 'special service' };

/** Up to 3 numbers: IPQualityScore (fraud reports), Twilio Lookup or Numverify (line type, carrier). */
export async function phoneReputation(numbers: string[]): Promise<Map<string, PhoneFacts>> {
  const out = new Map<string, PhoneFacts>();
  const list = [...new Set(numbers)].filter((n) => /^\+\d{7,15}$/.test(n)).slice(0, 3);
  await Promise.all(list.map(async (n) => {
    const f: PhoneFacts = {};
    const [ipqs, twilio, numv] = await Promise.all([
      databaseReady('ipqs') ? within(cached('ipqs-phone', n, 72, async () => {
        const j = await getJson<IpqsPhone>(`https://www.ipqualityscore.com/api/json/phone/${encodeURIComponent(env('IPQS_API_KEY'))}/${encodeURIComponent(n)}`);
        return j?.success ? j : undefined;
      })) : undefined,
      // Twilio costs about 1 cent a number: kept 30 days.
      databaseReady('twilio') ? within(cached('twilio', n, 720, async () => {
        const auth = Buffer.from(`${env('TWILIO_ACCOUNT_SID')}:${env('TWILIO_AUTH_TOKEN')}`).toString('base64');
        const j = await getJson<TwilioLine>(`https://lookups.twilio.com/v2/PhoneNumbers/${encodeURIComponent(n)}?Fields=line_type_intelligence`, { headers: { Authorization: `Basic ${auth}` } });
        return j?.line_type_intelligence ?? null;
      })) : undefined,
      // Numverify's free plan is 100 numbers a month: only when Twilio isn't set up, kept 30 days.
      databaseReady('numverify') && !databaseReady('twilio') ? within(cached('numverify', n, 720, async () => {
        const j = await getJson<Numverify>(`https://api.apilayer.com/number_verification/validate?number=${encodeURIComponent(n.slice(1))}`, { headers: { apikey: env('NUMVERIFY_API_KEY') } });
        return j?.valid ? j : null;
      })) : undefined,
    ]);
    if (ipqs) {
      const score = ipqs.fraud_score ?? 0;
      if (ipqs.recent_abuse || ipqs.spammer || score >= 85) f.reported = `IPQualityScore: fraud score ${score} out of 100${ipqs.recent_abuse ? ', recently reported for abuse' : ''}${ipqs.spammer ? ', known spammer' : ''}.`;
      else if (ipqs.risky || score >= 75) f.risky = `IPQualityScore: fraud score ${score} out of 100.`;
      if (ipqs.VOIP) f.voip = `IPQualityScore${ipqs.carrier ? `: ${ipqs.carrier}` : ''}`;
    }
    const tw = twilio ?? undefined;
    if (tw?.type === 'nonFixedVoip') f.voip = `Twilio${tw.carrier_name ? `: ${tw.carrier_name}` : ''}`;
    const type = tw?.type ?? numv?.line_type ?? ipqs?.line_type?.toLowerCase();
    const carrier = tw?.carrier_name ?? numv?.carrier ?? ipqs?.carrier;
    const line = [type && type !== 'unknown' ? LINE[type] ?? type : '', carrier ?? ''].filter(Boolean).join(', ');
    if (line) f.line = line;
    if (Object.keys(f).length) out.set(n, f);
  }));
  return out;
}

// ---- Email senders ----

type IpqsEmail = { success?: boolean; valid?: boolean; disposable?: boolean; fraud_score?: number; recent_abuse?: boolean };
/** The sender's (and Reply-To's) address on IPQualityScore, and the computer that sent it on AbuseIPDB. */
export async function senderReputation(s: { address?: string; replyTo?: string; ip?: string }): Promise<Finding[]> {
  const found: Finding[] = [];
  const emails = [...new Set([s.address, s.replyTo].filter((x): x is string => !!x && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x)).map((x) => x.toLowerCase()))].slice(0, 2);
  const jobs: Promise<unknown>[] = [];
  if (databaseReady('ipqs')) for (const e of emails) jobs.push(within(cached('ipqs-email', e, 72, async () => {
    const j = await getJson<IpqsEmail>(`https://www.ipqualityscore.com/api/json/email/${encodeURIComponent(env('IPQS_API_KEY'))}/${encodeURIComponent(e)}?fast=true&timeout=2`);
    return j?.success ? j : undefined;
  })).then((r) => {
    if (!r) return;
    const score = r.fraud_score ?? 0;
    const detail = `IPQualityScore: fraud score ${score} out of 100${r.recent_abuse ? ', recently reported for abuse' : ''}.`;
    if (r.recent_abuse || score >= 85) found.push({ level: 'bad', weight: 32, title: `${e} is linked to fraud`, detail });
    else if (r.disposable) found.push({ level: 'warn', weight: 12, title: `${e} is a throwaway address`, detail: 'A temporary address anyone can make in seconds: real companies never use one.' });
    else if (score >= 75) found.push({ level: 'warn', weight: 10, title: `${e} looks risky`, detail });
  }));
  if (s.ip && databaseReady('abuseipdb')) jobs.push(within(abuseIp(s.ip)).then((a) => { const f = abuseFinding(s.ip!, a, 'The computer that sent it'); if (f) found.push(f); }));
  await Promise.all(jobs);
  return found;
}

/** A public IPv4 address (not a home/office network or this computer). */
export function publicIp(ip: string): boolean {
  if (isIP(ip) !== 4) return false;
  const [a, b] = ip.split('.').map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168));
}
