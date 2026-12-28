/**
 * Readers for the systems that studios post their jobs on. Each one says which address lists a
 * board's jobs and turns the answer into the same few fields. No Deno APIs, so the tests run it.
 * The addresses come from career-ops (MIT), checked against real boards on 2026-12-25.
 */

export const SYSTEMS = ['greenhouse', 'lever', 'ashby', 'workable', 'smartrecruiters', 'teamtailor', 'recruitee', 'bamboohr', 'breezy', 'phenom'] as const;
export type SystemName = (typeof SYSTEMS)[number];

export interface Board {
  system: SystemName;
  /** What the system calls it: a name in the address, or a site of its own. */
  slug: string;
  /** Some systems keep Europe apart. */
  region: string;
}

/** A job as a board lists it. What the list leaves out is undefined. */
export interface Listed {
  id: string;
  title: string;
  url: string;
  place: string;
  remote?: boolean;
  posted?: string;
  /** When the post last changed. Only some systems say. */
  edited?: string;
  pay?: string;
  text?: string;
  /** The text as HTML, which only turns into text for a job that's new: see `textOf`. */
  html?: string;
}

export interface Ask {
  url: string;
  init?: RequestInit;
}
interface Page {
  jobs: Listed[];
  /** Where the next page starts, when there is one. */
  next?: number;
}
interface System {
  list(board: Board, from: number): Ask;
  read(body: string, board: Board, from: number): Page;
  /** For systems whose list has no text. */
  detail?: { ask(job: Listed, board: Board): Ask; read(body: string): Partial<Listed> };
  /** How to get one job from its link, for systems whose pages don't have the post as data. */
  one?: { link: RegExp; ask(slug: string, id: string, region: string): string; read(body: string): Partial<Listed> };
}

// What the systems send. Only what's read here is named.
// deno-lint-ignore no-explicit-any
type Json = any;

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '\u2013', mdash: '\u2014', rsquo: '\u2019', lsquo: '\u2018', rdquo: '\u201d', ldquo: '\u201c', bull: '\u2022', hellip: '\u2026', middot: '\u00b7', trade: '\u2122', reg: '\u00ae', copy: '\u00a9', euro: '\u20ac', pound: '\u00a3' };
const MARKS: Record<string, string> = { acute: '\u0301', grave: '\u0300', circ: '\u0302', tilde: '\u0303', uml: '\u0308', cedil: '\u0327', ring: '\u030a' };
/** A letter with its mark, like "eacute". */
function accented(name: string): string | undefined {
  const [, letter, mark] = /^([a-z])(acute|grave|circ|tilde|uml|cedil|ring)$/i.exec(name) ?? [];
  return letter && (letter + MARKS[mark!.toLowerCase()]).normalize('NFC');
}
const decode = (text: string) =>
  text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]+));/gi, (all, hex, number, name) => {
    if (name) return NAMED[name.toLowerCase()] ?? accented(name) ?? all;
    const code = hex ? parseInt(hex, 16) : Number(number);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });

/** What an element of a feed says, or nothing when it isn't there. */
export const inTag = (name: string, xml: string) => decode((new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`).exec(xml)?.[1] ?? '').replace(/^\s*<!\[CDATA\[([\s\S]*)\]\]>\s*$/, '$1')).trim();

/** The words of a piece of HTML, one line for each paragraph and bullet. */
export const plain = (html: string) =>
  decode(
    html
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
      .replace(/\s+/g, ' ')
      .replace(/<li\b[^>]*>/gi, '\n- ')
      .replace(/<br\s*\/?>|<\/(?:p|div|h[1-6]|ul|ol|tr|section)>/gi, '\n')
      .replace(/<[^>]*>/g, ''),
  )
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n- \n+/g, '\n- ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

const joined = (...parts: unknown[]) => [...new Set(parts.flatMap((part) => String(part ?? '').split(',')).map((part) => part.trim()).filter(Boolean))].join(', ');
const sections = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join('\n\n');
/** A moment as the database takes it, or undefined for anything that isn't one. */
export const date = (value: unknown) => {
  const time = typeof value === 'number' ? value : Date.parse(String(value ?? '').replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) UTC$/, '$1T$2Z'));
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
};
const slug = (text: string) => text.normalize('NFKD').replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '') || 'job';
const PAGE = 100;

/** What's inside the first of a page's divs with this class. */
function divOf(name: string, page: string): string {
  const start = new RegExp(`<div\\b[^>]*\\bclass="${name}"[^>]*>`).exec(page);
  if (!start) return '';
  const from = start.index + start[0].length;
  let depth = 1;
  for (const { 0: tag, index } of page.slice(from).matchAll(/<\/?div\b/g)) {
    depth += tag === '<div' ? 1 : -1;
    if (!depth) return page.slice(from, from + index);
  }
  return '';
}

// Its text is HTML that was escaped once more.
const greenhouseJob = (job: Json): Listed => ({ id: String(job.id), title: job.title, url: job.absolute_url, place: job.location?.name ?? '', posted: date(job.first_published), edited: date(job.updated_at), html: job.content ?? '' });
const leverJob = (job: Json): Listed => ({
  id: job.id,
  title: job.text,
  url: job.hostedUrl,
  place: joined(...(job.categories?.allLocations ?? [job.categories?.location])),
  remote: job.workplaceType === 'remote' || undefined,
  posted: date(job.createdAt),
  pay: job.salaryRange ? `${job.salaryRange.min} to ${job.salaryRange.max} ${job.salaryRange.currency}, ${String(job.salaryRange.interval).replace(/-/g, ' ')}` : undefined,
  html: [job.description, ...(job.lists ?? []).map((list: Json) => `<p>${list.text}</p>${list.content ?? ''}`), job.additional].filter(Boolean).join('<br><br>'),
});
function smartJob(body: string): Partial<Listed> {
  const { jobAd, postingUrl, releasedDate } = JSON.parse(body) as Json;
  const { companyDescription, jobDescription, qualifications, additionalInformation } = jobAd?.sections ?? {};
  return { ...(postingUrl ? { url: postingUrl } : {}), posted: date(releasedDate), text: sections(...[jobDescription, qualifications, additionalInformation, companyDescription].map((part: Json) => part?.text && `${part.title}\n${plain(part.text)}`)) };
}
const breezyText = (page: string) => postedText(page) || plain(divOf('description', page));
function bambooJob(body: string): Partial<Listed> {
  const job = (JSON.parse(body) as Json).result?.jobOpening ?? {};
  return { posted: date(job.datePosted), pay: job.compensation ?? undefined, text: plain(job.description ?? '') };
}

const readers: Record<SystemName, System> = {
  greenhouse: {
    list: ({ slug }) => ({ url: `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true` }),
    read: (body) => ({
      jobs: (JSON.parse(body) as Json).jobs.map(greenhouseJob),
    }),
    one: {
      link: /^(?:job-)?boards(?:\.eu)?\.greenhouse\.io\/([^/]+)\/jobs\/(\d+)/,
      ask: (slug, id) => `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs/${id}`,
      read: (body) => greenhouseJob(JSON.parse(body)),
    },
  },
  lever: {
    list: ({ slug, region }) => ({ url: `https://api.${region === 'eu' ? 'eu.' : ''}lever.co/v0/postings/${slug}?mode=json` }),
    read: (body) => ({
      jobs: (JSON.parse(body) as Json[]).map(leverJob),
    }),
    one: {
      link: /^jobs\.(?<region>eu\.)?lever\.co\/([^/]+)\/([0-9a-f-]{36})/,
      ask: (slug, id, region) => `https://api.${region}lever.co/v0/postings/${slug}/${id}?mode=json`,
      read: (body) => leverJob(JSON.parse(body)),
    },
  },
  ashby: {
    list: ({ slug }) => ({ url: `https://api.ashbyhq.com/posting-api/job-board/${slug}?includeCompensation=true` }),
    read: (body) => ({
      jobs: (JSON.parse(body) as Json).jobs
        .filter((job: Json) => job.isListed !== false)
        .map((job: Json) => ({
          id: job.id,
          title: job.title,
          url: job.jobUrl,
          place: joined(job.location, ...(job.secondaryLocations ?? []).map((other: Json) => other.location), job.address?.postalAddress?.addressCountry),
          remote: job.isRemote === true || job.workplaceType === 'Remote' || undefined,
          posted: date(job.publishedAt),
          pay: job.compensation?.compensationTierSummary ?? undefined,
          text: job.descriptionPlain ?? '',
        })),
    }),
  },
  workable: {
    list: ({ slug }) => ({ url: `https://apply.workable.com/api/v1/widget/accounts/${slug}?details=true` }),
    read: (body) => ({
      jobs: (JSON.parse(body) as Json).jobs.map((job: Json) => ({ id: job.shortcode, title: job.title, url: job.url, place: joined(job.city, job.state, job.country), remote: job.telecommuting === true || undefined, posted: date(job.published_on), html: job.description ?? '' })),
    }),
    one: {
      link: /^apply\.workable\.com\/([^/]+)\/j\/([0-9A-Z]+)/,
      ask: (slug, id) => `https://apply.workable.com/api/v2/accounts/${slug}/jobs/${id}`,
      read: (body) => {
        const job = JSON.parse(body) as Json;
        const pay = [job.salary_from, job.salary_to].filter(Boolean).join(' to ');
        return { remote: job.remote === true || undefined, posted: date(job.published), pay: pay ? `${pay} ${job.salary_currency_iso_code ?? ''}, per ${job.salary_frequency ?? 'month'}` : undefined, html: [job.description, job.requirements, job.benefits].filter(Boolean).join('<br><br>') };
      },
    },
  },
  smartrecruiters: {
    list: ({ slug }, from) => ({ url: `https://api.smartrecruiters.com/v1/companies/${slug}/postings?limit=${PAGE}&offset=${from}` }),
    read: (body, { slug: company }, from) => {
      const { content, totalFound } = JSON.parse(body) as Json;
      return {
        jobs: content.map((job: Json) => ({ id: job.id, title: job.name, url: `https://jobs.smartrecruiters.com/${company}/${job.id}-${slug(job.name).toLowerCase()}`, place: job.location?.fullLocation ?? joined(job.location?.city, job.location?.country), remote: job.location?.remote === true || undefined, posted: date(job.releasedDate) })),
        next: content.length === PAGE && from + PAGE < totalFound ? from + PAGE : undefined,
      };
    },
    detail: {
      ask: ({ id }, { slug }) => ({ url: `https://api.smartrecruiters.com/v1/companies/${slug}/postings/${id}` }),
      read: smartJob,
    },
    one: {
      link: /^jobs\.smartrecruiters\.com\/([^/]+)\/(\d+)/,
      ask: (slug, id) => `https://api.smartrecruiters.com/v1/companies/${slug}/postings/${id}`,
      read: smartJob,
    },
  },
  teamtailor: {
    list: ({ slug }) => ({ url: `https://${slug.includes('.') ? slug : `${slug}.teamtailor.com`}/jobs.rss` }),
    read: (body) => ({
      jobs: [...body.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, item]) => {
        const tag = (name: string, of = item!) => inTag(name, of);
        const url = tag('link');
        const status = tag('remoteStatus');
        return {
          id: tag('guid') || url,
          title: tag('title'),
          url,
          place: joined(...[...item!.matchAll(/<tt:location>([\s\S]*?)<\/tt:location>/g)].map(([, place]) => joined(tag('tt:city', place), tag('tt:country', place)) || tag('tt:name', place))),
          remote: status === 'fully' || undefined,
          posted: date(tag('pubDate')),
          html: tag('description'),
        };
      }),
    }),
  },
  recruitee: {
    list: ({ slug }) => ({ url: `https://${slug.includes('.') ? slug : `${slug}.recruitee.com`}/api/offers/` }),
    read: (body) => ({
      jobs: (JSON.parse(body) as Json).offers.map((job: Json) => ({
        id: job.guid ?? String(job.id),
        title: job.title,
        url: job.careers_url,
        place: joined(job.location, job.country),
        remote: job.remote === true || undefined,
        posted: date(job.published_at),
        edited: date(job.updated_at),
        pay: job.salary?.min ? `${joined(job.salary.min, job.salary.max).replace(', ', ' to ')} ${job.salary.currency ?? ''}, per ${job.salary.period ?? 'month'}` : undefined,
        html: `${job.description ?? ''}<br><br>${job.requirements ?? ''}`,
      })),
    }),
  },
  bamboohr: {
    list: ({ slug }) => ({ url: `https://${slug}.bamboohr.com/careers/list` }),
    read: (body, { slug }) => ({
      jobs: (JSON.parse(body) as Json).result.map((job: Json) => ({ id: String(job.id), title: job.jobOpeningName.trim(), url: `https://${slug}.bamboohr.com/careers/${job.id}`, place: joined(job.atsLocation?.city ?? job.location?.city, job.atsLocation?.state ?? job.location?.state, job.atsLocation?.country), remote: job.isRemote === true || job.locationType === '1' || undefined })),
    }),
    detail: {
      ask: ({ id }, { slug }) => ({ url: `https://${slug}.bamboohr.com/careers/${id}/detail` }),
      read: bambooJob,
    },
    one: {
      link: /^([a-z0-9-]+)\.bamboohr\.com\/careers\/(\d+)/,
      ask: (slug, id) => `https://${slug}.bamboohr.com/careers/${id}/detail`,
      read: bambooJob,
    },
  },
  breezy: {
    list: ({ slug }) => ({ url: `https://${slug}.breezy.hr/json` }),
    read: (body) => ({
      jobs: (JSON.parse(body) as Json[]).map((job) => ({ id: job.id, title: job.name, url: job.url, place: joined(...(job.locations ?? [job.location]).map((place: Json) => joined(place?.city, place?.country?.name))), remote: (job.locations ?? [job.location]).some((place: Json) => place?.is_remote === true) || undefined, posted: date(job.published_date), pay: job.salary || undefined })),
    }),
    // Its page had the job as data for search engines until December 2026.
    detail: { ask: ({ url }) => ({ url }), read: (body) => ({ text: breezyText(body) }) },
    one: {
      link: /^([a-z0-9-]+)\.breezy\.hr\/p\/([^/?#]+)/,
      ask: (slug, id) => `https://${slug}.breezy.hr/p/${id}`,
      read: (body) => ({ text: breezyText(body) }),
    },
  },
  phenom: {
    list: ({ slug }, from) => ({
      url: `https://${slug}/widgets`,
      init: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lang: 'en_global', deviceType: 'desktop', country: 'global', pageName: 'search-results', ddoKey: 'refineSearch', from, size: PAGE, jobs: true, counts: true, all_fields: ['category', 'country', 'city'], pageId: 'page10', siteType: 'external', keywords: '', global: true, selected_fields: {}, locationData: {} }),
      },
    }),
    read: (body, { slug: site }, from) => {
      const found = (JSON.parse(body) as Json).refineSearch;
      if (!found?.data?.jobs) throw new Error('No list of jobs in the answer');
      return {
        jobs: found.data.jobs.map((job: Json) => ({ id: String(job.jobId), title: decode(job.title ?? ''), url: `https://${site}/global/en/job/${encodeURIComponent(job.jobId)}/${slug(job.title ?? '')}`, place: job.location || joined(job.city, job.state, job.country), posted: date(job.postedDate) })),
        next: found.data.jobs.length === PAGE && from + PAGE < found.totalHits ? from + PAGE : undefined,
      };
    },
    detail: { ask: ({ url }) => ({ url }), read: (body) => ({ text: postedText(body) }) },
  },
};

/** The jobs a page carries as data for search engines (https://schema.org/JobPosting). */
function postingsIn(page: string): Json[] {
  return [...page.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)].flatMap(([, data]) => {
    try {
      return [JSON.parse(data!) as Json].flat().flatMap((item) => item?.['@graph'] ?? item).filter((item: Json) => item?.['@type'] === 'JobPosting');
    } catch {
      // Not every one of these is valid. The next one may be.
      return [];
    }
  });
}
export const postingIn = (page: string): Json | undefined => postingsIn(page)[0];
/** Its text, which some pages escape once more. */
const textIn = (posting: Json) => {
  const text = posting?.description ?? '';
  return plain(/&lt;\w/.test(text) ? decode(text) : text);
};
export const postedText = (page: string): string => textIn(postingIn(page));

/** How many words in a row have to be the same to know a place in a page. */
const RUN = 6;
const wordsOf = (text: string) => [...text.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)];
/**
 * What a page says from where its post starts, for the many studios whose pages don't have it as data. The source's
 * start of the post is the page's own words, so a page without them isn't the post, or only builds it in a browser.
 */
export function textFrom(start: string, title: string, page: string): string {
  const text = plain(
    page
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<(head|script|style|noscript|template|svg|nav|footer|button|select|textarea|label)\b[\s\S]*?<\/\1>/gi, ' ')
      // Their attributes can have a ">" too.
      .replace(/<(\/?[a-z][a-z0-9-]*)(?:"[^"]*"|'[^']*'|[^>"'])*>/gi, '<$1>')
      .replace(/<\/(?:header|article|main|aside|dt|dd|td|th|figcaption)>/gi, '<br>'),
  );
  const words = wordsOf(text);
  const known = wordsOf(start).map(([word]) => word);
  const said = ` ${words.map(([word]) => word).join(' ')} `;
  // Its first words can be from a part of the page that's laid out another way.
  for (let from = 0; from + RUN <= known.length; from++) {
    const found = said.indexOf(` ${known.slice(from, from + RUN).join(' ')} `);
    if (found < 0) continue;
    // Some sources start halfway, so it goes back to the title over it.
    const placeOf = (at: number) => words[said.slice(0, at).split(' ').length - 1]!.index;
    const name = wordsOf(title).map(([word]) => word).join(' ');
    let named = name ? said.lastIndexOf(` ${name} `, found) : -1;
    while (named > 0 && text[placeOf(named) - 1] !== '\n') named = said.lastIndexOf(` ${name} `, named - 1);
    return text.slice(placeOf(named < 0 ? found : named)).trim();
  }
  return '';
}

/** What a company calls itself in its own address, like "tidepool" in careers.tidepool.com. */
const nameIn = (host: string) => host.split('.').at(-2)!;

interface AskOne {
  url: string;
  isPage: boolean;
  /** It's only likely to be there. If it isn't, the page is what's left. */
  isGuess?: boolean;
  /** `start` is what the source had of the post. */
  read(body: string, title: string, start: string): Partial<Listed>;
}
/** Where one job can be read from its link: what to ask, how to read it, and whether that's a page for people. */
export function askOne(link: string, canGuess = true): AskOne {
  const { host, pathname, searchParams } = new URL(link);
  for (const { one } of Object.values(readers)) {
    const found = one?.link.exec(host + pathname);
    if (!found) continue;
    const [slug, id] = found.slice(-2) as [string, string];
    return { url: one!.ask(slug, id, found.groups?.region ?? ''), isPage: false, read: one!.read };
  }
  // Greenhouse's jobs on a studio's own site keep their number, and no two of its boards share one.
  const number = searchParams.get('gh_jid');
  if (canGuess && number && /^\d+$/.test(number)) return { url: readers.greenhouse.one!.ask(nameIn(host), number, ''), isPage: false, isGuess: true, read: readers.greenhouse.one!.read };
  return {
    url: link,
    isPage: true,
    read: (page, title, start) => {
      const all = postingsIn(page);
      // A page can list several jobs.
      const posting = all.length > 1 ? all.find((one) => String(one.title).trim().toLowerCase() === title.trim().toLowerCase()) : all[0];
      const data = posting ? { text: textIn(posting), posted: date(posting.datePosted), remote: posting.jobLocationType === 'TELECOMMUTE' || undefined } : {};
      return (data.text?.length ?? 0) > start.length ? data : { ...data, text: textFrom(start, title, page) };
    },
  };
}

/** Where each system has a studio's name in its links. */
const PLACES: [SystemName, RegExp][] = [
  ['greenhouse', /^(?:job-)?boards(?:\.eu)?\.greenhouse\.io\/(?!embed\/)([^/]+)\/jobs\//],
  ['lever', /^jobs\.(?<region>eu)?\.?lever\.co\/([^/]+)/],
  ['ashby', /^jobs\.ashbyhq\.com\/([^/]+)/],
  ['workable', /^apply\.workable\.com\/(?!(?:j|api)\/)([^/]+)/],
  ['smartrecruiters', /^(?:jobs|careers)\.smartrecruiters\.com\/([^/]+)/],
  ['teamtailor', /^([a-z0-9-]+)\.teamtailor\.com\//],
  ['recruitee', /^([a-z0-9-]+)\.recruitee\.com\//],
  ['bamboohr', /^([a-z0-9-]+)\.bamboohr\.com\//],
  ['breezy', /^([a-z0-9-]+)\.breezy\.hr\//],
  // These two can be on an address of the studio's own, and other sites have links like theirs.
  ['teamtailor', /^([^/]+)\/jobs\/\d{5,}-/],
  ['recruitee', /^([^/]+)\/o\/[^/]+/],
];
/** The board a job's link seems to be on. Only its answer says if it is (`isBoard`). */
export function boardIn(link: string): Board | null {
  const { host, pathname } = new URL(link);
  for (const [system, place] of PLACES) {
    const found = place.exec(host + pathname);
    const slug = found?.at(-1);
    if (slug && /^[a-z0-9][a-z0-9._-]{0,99}$/i.test(slug)) return { system, slug, region: found!.groups?.region ?? '' };
  }
  return null;
}
/** Whether an answer is a board of that system, with jobs on it. */
export function isBoard(board: Board, body: string): boolean {
  if (board.system === 'teamtailor' && !/xmlns:tt="https?:\/\/teamtailor\.com/.test(body)) return false;
  try {
    return readList(board, body).jobs.length > 0;
  } catch {
    return false;
  }
}

export const askList = (board: Board, from = 0) => readers[board.system].list(board, from);
/** Leaves out what has no title or address, which can't be shown. */
export function readList(board: Board, body: string, from = 0): Page {
  const page = readers[board.system].read(body, board, from);
  return { ...page, jobs: page.jobs.filter(({ id, title, url }) => id && title?.trim() && /^https?:\/\//.test(url ?? '')) };
}
/** What a job says, in plain words. Empty when only its own page has it (`askDetail`). */
export const textOf = ({ text, html = '' }: Listed) => text ?? plain(/&lt;\/?\w/.test(html) && !/<\w/.test(html) ? decode(html) : html);
export const askDetail = (board: Board, job: Listed) => (job.text === undefined && job.html === undefined ? readers[board.system].detail?.ask(job, board) : undefined);
export const readDetail = (board: Board, body: string) => readers[board.system].detail!.read(body);
