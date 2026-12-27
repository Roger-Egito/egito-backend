/**
 * The first look at a job, without AI: whether it's a kind of work I do, whether it can be done from
 * where I live, and what to warn about. It's loose on purpose, since a job it hides is one nobody
 * sees. What I look for and where I live are in the database (`job_search.rules`), not here.
 * No Deno APIs.
 */
import type { Listed } from './boards.ts';

/** Which jobs of a kind of company count. */
export interface Field {
  /** Words of the titles to look at. Every title, when it's empty. */
  titles: string[];
  /** Words of the titles to leave out. */
  not: string[];
  /** Whether to keep the closest ones that I can't clearly take, to look at. */
  unsure: boolean;
}
export interface Rules {
  /** Where I live, in every way a post can say it: the country, its cities, the region. */
  home: string[];
  /** By the kind of company, like games. */
  fields: Record<string, Field>;
  /** Words of the titles closest to what I do. Only these are kept when it's unsure that I can take them. */
  core: string[];
  /** Words of titles that say it's for someone with more experience, which is only a warning. */
  senior: string[];
  /** The same, and too far to be told about right away. */
  high: string[];
  /** Asking for more years than this is too far as well. */
  years: number;
}

/** Whether it can be done from home: it can, it helps with the move, or it doesn't say. */
export type Reach = 'open' | 'helps' | 'ask';
/** How serious something in the way is: bad for me, hard but it could work out, or only good to know. */
export type Level = 'high' | 'medium' | 'low';
export interface Obstacle {
  text: string;
  level: Level;
}
export interface Verdict {
  reach: Reach;
  /** What in the post says so. */
  why: string;
  isRemote: boolean;
  isCore: boolean;
  warnings: Obstacle[];
  /** Whether to tell me right away. */
  ping: boolean;
}
/** Why a job isn't worth keeping: its title, that it doesn't say I can take it, or that it says I can't. */
export interface Miss {
  reason: 'title' | 'place' | 'closed';
  why: string;
}

const fold = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const escaped = (word: string) => fold(word).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const made = new Map<string, RegExp>();
/** Finds any of the words, whole. A word that ends in * can go on, like "design*". */
function anyOf(words: string[]): RegExp {
  const key = words.join('|');
  if (!made.has(key)) made.set(key, words.length ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.map((word) => (word.endsWith('*') ? `${escaped(word.slice(0, -1))}[\\p{L}]*` : escaped(word))).join('|')})(?![\\p{L}\\p{N}])`, 'u') : /(?!)/);
  return made.get(key)!;
}
/** Its sentences and bullets. The periods in "U.S." don't end one. */
const sentences = (text: string) => text.split(/\n|(?<=[\p{Ll}\d)"'\u2019][.!?])\s+/u);

const ANYWHERE = /\b(worldwide|anywhere|globally?|international|any (country|location)|all locations)\b/;
const REMOTE = /\b(remote|remotely|remoto|remota|home.?office|teletrabalho|telecommute|work from home|distributed)\b/;
const NOT_REMOTE = /\b(not|non|no|isn't|cannot|can't|without)\b[^.\n]{0,40}\bremote|remote work is not|\bon-?site only\b|\b(hybrid|office-first)\b/;
const ALL_REMOTE = /\b(fully|100%|completely|entirely) remote\b|\bremote[- ](first|only)\b|\b(this|the) (role|position|job) is (fully )?remote\b|\bremote (role|position)\b|\btrabalho (100% )?remoto\b/;
const FROM_ANYWHERE = /\b(work|working|based|located|live|apply|candidates|team|people|hire)\b[^.\n]{0,40}\b(from )?(anywhere|worldwide|around the world|any country|all over the world)\b/;
/** Says where someone has to be. */
const MUST_BE = /\b(must|need to|needs to|required to|have to|only)\b[^.\n]{0,30}\b(be|live|reside|based|located|residents?)\b[^.\n]{0,30}\b(in|within|of)\b|\b(only|exclusively)\b[^.\n]{0,40}\b(candidates|applicants|residents)\b|\b(candidates|applicants|residents)\b[^.\n]{0,30}\bonly\b|\b(us|usa|u\.s\.|uk|eu|canada)[- ]only\b/;
const HAS_RIGHT = /\b(authori[sz](ed|ation)|eligib(le|ility)|legally (able|entitled|allowed)|(the )?right|permit(ted)?)\b[^.\n]{0,20}\bto (live and )?work\b[^.\n]{0,20}\b(in|within)\b|\b(valid|existing) work (permit|authori[sz]ation|visa)\b/;
/** What US posts carry by law, which says nothing about this job. */
const BOILERPLATE = /e-?verify|verify (your|the|their)? ?(identity|eligibility)|equal (employment )?opportunit|regardless of|without regard/;
const NO = /\b(not?|unable|cannot|can't|won't|don't|doesn't|isn't|aren't|without|neither|never)\b/;
const OFFERS = /\b(relocation (assistance|support|package|help|budget|allowance|bonus|benefits?|services|costs?|reimbursement)|visa (and \w+ )?(support|assistance|sponsorship|help)|we (do |can |will |also )?sponsor|sponsor\w*( \w+)? (visas?|work permits?)|immigration (support|assistance))\b|\b(offer|provide|help|assist|support|cover)\w*\b[^.\n]{0,50}\b(relocat\w*|your visa|work permits?|moving (costs?|expenses|assistance))\b/;
const LANGUAGES = 'german|french|polish|japanese|chinese|mandarin|cantonese|korean|spanish|italian|dutch|swedish|finnish|danish|norwegian|czech|turkish|russian|ukrainian|hebrew|arabic|hungarian|romanian|vietnamese|thai|indonesian';
const LANGUAGE = new RegExp(`\\b(?:fluen(?:t|cy)|native|proficien(?:t|cy)|business[- ]level|speaking|mother tongue)\\b[^.\\n]{0,30}\\b(${LANGUAGES})\\b|\\b(${LANGUAGES})\\b[- ](?:speaking|native|speakers?)\\b`);
/** A language someone speaks isn't where they are. */
const PORTUGUESE = /\bbrazilian[- ]portuguese\b|\bportuguese\W{1,3}(brazil(ian)?|br|pt-br|latam)\b|\bpt-br\b/g;
/** What a company says about its own offices and people. */
const ABOUT_THEM = /\b(studios|offices|founded|established|headquarter\w*|clients|customers|across (the globe|europe|asia))\b/;
/** Lines about who the pay is for, which isn't who can apply. */
const PAY = /\b(pay|salary|compensation|wage) (range|band|scale)|\bbase (pay|salary)\b/;
const REGION = /\b(apac|emea|anz|mena|dach|asia|europe|eu|uk|us|usa|canada|india|japan|korea|china|australia|poland|germany|france|spain|mexico|philippines|singapore|east coast|west coast)\b/;
const NICE = /\b(plus|bonus|nice to have|advantage|asset|preferred|optional|ideally)\b/;

const short = (text: string) => (text.length > 160 ? `${text.slice(0, 160).trim()}…` : text);

/** The most years of experience the post asks for, or 0. */
export function yearsAsked(text: string): number {
  let most = 0;
  for (const line of sentences(text).map(fold)) {
    if (!/experi|working|background|industry/.test(line) || NICE.test(line)) continue;
    // "Our founders have 20 years of experience" isn't asking.
    if (/\b(our|we|founded|studio has|team has|combined)\b/.test(line)) continue;
    for (const [, from] of line.matchAll(/\b(\d{1,2})\s*(?:\+|(?:-|\u2013|to|a)\s*\d{1,2}\+?|or more|ou mais)?\s*(?:years?|yrs?|anos)\b/g)) if (Number(from) <= 15) most = Math.max(most, Number(from));
  }
  return most;
}

/** Why the title isn't worth reading the post, or null. */
export function titleMiss(title: string, field: Field): Miss | null {
  const words = fold(title);
  const left = anyOf(field.not).exec(words)?.[0];
  if (left) return { reason: 'title', why: `"${left}" is a word to leave out` };
  return field.titles.length && !anyOf(field.titles).test(words) ? { reason: 'title', why: 'None of the words to look for are in the title' } : null;
}

/** The lines of its post that say something about this job. */
const linesOf = (job: Listed) => sentences(job.text ?? '').map((line) => ({ line: line.replace(/^- /, '').trim(), low: fold(line).replace(PORTUGUESE, '') })).filter(({ low }) => low && !BOILERPLATE.test(low));
/** Whether it's remote, by its source or by what it says. */
function isRemoteJob(job: Listed): boolean {
  const lines = linesOf(job).map(({ low }) => low);
  return Boolean(job.remote) || REMOTE.test(fold(job.place)) || REMOTE.test(fold(job.title)) || (!lines.some((low) => NOT_REMOTE.test(low)) && lines.some((low) => ALL_REMOTE.test(low)));
}

function reachOf(job: Listed, isRemote: boolean, rules: Rules): { reach: Reach | 'closed'; why: string } {
  const home = anyOf(rules.home);
  const place = fold(job.place);
  const title = fold(job.title).replace(PORTUGUESE, '');
  const lines = linesOf(job);
  const says = (test: (low: string) => boolean) => lines.find(({ low }) => test(low))?.line;

  if (home.test(place)) return { reach: 'open', why: `It's in ${job.place}` };
  // A title can also name the region a product is for, so it only says where when the place doesn't.
  if (home.test(title) && (isRemote || !place)) return { reach: 'open', why: 'The title says so' };
  const named = isRemote && says((low) => home.test(low) && /\b(remote\w*|based|locat\w*|resid\w*|live|living|candidates?|applicants?|hir(e|ing)|eligible|countries|time ?zones?)\b/.test(low) && !NO.test(low) && !ABOUT_THEM.test(low) && !/^(job )?location:/.test(low));
  if (named) return { reach: 'open', why: short(named) };
  if (isRemote && ANYWHERE.test(place)) return { reach: 'open', why: 'Remote, from anywhere' };
  const where = job.place.replace(/\(?\b(fully|100%)?\s*remote(ly)?\b( (job|work|position))?\)?/gi, '').replace(/^[\s,;:|/()-]+|[\s,;:|/()-]+$/g, '') || (REGION.exec(title)?.[0] ?? '').toUpperCase();
  if (isRemote && !where && says((low) => FROM_ANYWHERE.test(low) && !NO.test(low))) return { reach: 'open', why: 'Remote, from anywhere' };

  const refuses = says((low) => NO.test(low) && /\b(visas?|work permits?|immigration|relocat\w*|sponsorship)\b/.test(low) && !/guarantee|if we make you an offer/.test(low));
  const helps = says((low) => OFFERS.test(low) && !NO.test(low));
  if (helps) return { reach: 'helps', why: short(helps) };
  if (refuses) return { reach: 'closed', why: short(refuses) };
  const only = says((low) => !PAY.test(low) && ((MUST_BE.test(low) && (isRemote || /\b(resid|citizen)/.test(low))) || HAS_RIGHT.test(low)));
  if (only) return { reach: 'closed', why: short(only) };

  if (!isRemote) return { reach: 'ask', why: `On-site${job.place ? ` in ${job.place}` : ''}, and it doesn't say anything about a visa or moving` };
  return where ? { reach: 'ask', why: `Remote, but listed in ${where}` } : { reach: 'open', why: "Remote, and it doesn't say from where" };
}

export function judge(job: Listed, kind: string, rules: Rules): Verdict | Miss {
  const field = rules.fields[kind]!;
  const miss = titleMiss(job.title, field);
  if (miss) return miss;
  const title = fold(job.title);
  const isCore = anyOf(rules.core).test(title);
  const isRemote = isRemoteJob(job);
  const { reach, why } = reachOf(job, isRemote, rules);
  // The rest are worth a look only if I can take them.
  if (reach === 'closed') return { reason: 'closed', why };
  if (reach === 'ask' && !(isCore && field.unsure)) return { reason: 'place', why };

  const isHigh = anyOf(rules.high).test(title);
  const years = yearsAsked(job.text ?? '');
  const language = sentences(job.text ?? '').map(fold).filter((line) => !NICE.test(line)).map((line) => LANGUAGE.exec(line)).find(Boolean);
  const spoken = language?.[1] ?? language?.[2];
  const warnings: Obstacle[] = [
    ...(isHigh || anyOf(rules.senior).test(title) ? [{ text: 'The title is for someone more senior', level: isHigh ? 'high' as const : 'medium' as const }] : []),
    ...(years > 2 ? [{ text: `Asks for ${years} years of experience`, level: years > rules.years ? 'high' as const : 'medium' as const }] : []),
    ...(spoken ? [{ text: `Asks for ${spoken[0]!.toUpperCase()}${spoken.slice(1)}`, level: 'high' as const }] : []),
  ];
  return { reach, why, isRemote, isCore, warnings, ping: (reach === 'open' || reach === 'helps') && !isHigh && years <= rules.years && !spoken };
}
