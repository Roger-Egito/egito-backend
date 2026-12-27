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
}

// What the systems send. Only what's read here is named.
// deno-lint-ignore no-explicit-any
type Json = any;

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '\u2013', mdash: '\u2014', rsquo: '\u2019', lsquo: '\u2018', rdquo: '\u201d', ldquo: '\u201c', bull: '\u2022', hellip: '\u2026', middot: '\u00b7', trade: '\u2122', reg: '\u00ae', copy: '\u00a9', euro: '\u20ac', pound: '\u00a3' };
const decode = (text: string) =>
  text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]+));/gi, (all, hex, number, name) => {
    if (name) return NAMED[name.toLowerCase()] ?? all;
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

const readers: Record<SystemName, System> = {
  greenhouse: {
    list: ({ slug }) => ({ url: `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true` }),
    read: (body) => ({
      // Its text is HTML that was escaped once more.
      jobs: (JSON.parse(body) as Json).jobs.map((job: Json) => ({ id: String(job.id), title: job.title, url: job.absolute_url, place: job.location?.name ?? '', posted: date(job.first_published), edited: date(job.updated_at), html: job.content ?? '' })),
    }),
  },
  lever: {
    list: ({ slug, region }) => ({ url: `https://api.${region === 'eu' ? 'eu.' : ''}lever.co/v0/postings/${slug}?mode=json` }),
    read: (body) => ({
      jobs: (JSON.parse(body) as Json[]).map((job) => ({
        id: job.id,
        title: job.text,
        url: job.hostedUrl,
        place: joined(...(job.categories?.allLocations ?? [job.categories?.location])),
        remote: job.workplaceType === 'remote' || undefined,
        posted: date(job.createdAt),
        pay: job.salaryRange ? `${job.salaryRange.min} to ${job.salaryRange.max} ${job.salaryRange.currency}, ${String(job.salaryRange.interval).replace(/-/g, ' ')}` : undefined,
        html: [job.description, ...(job.lists ?? []).map((list: Json) => `<p>${list.text}</p>${list.content ?? ''}`), job.additional].filter(Boolean).join('<br><br>'),
      })),
    }),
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
      read: (body) => {
        const { jobAd, postingUrl } = JSON.parse(body) as Json;
        const { companyDescription, jobDescription, qualifications, additionalInformation } = jobAd?.sections ?? {};
        return { ...(postingUrl ? { url: postingUrl } : {}), text: sections(...[jobDescription, qualifications, additionalInformation, companyDescription].map((part: Json) => part?.text && `${part.title}\n${plain(part.text)}`)) };
      },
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
      read: (body) => {
        const job = (JSON.parse(body) as Json).result?.jobOpening ?? {};
        return { posted: date(job.datePosted), pay: job.compensation ?? undefined, text: plain(job.description ?? '') };
      },
    },
  },
  breezy: {
    list: ({ slug }) => ({ url: `https://${slug}.breezy.hr/json` }),
    read: (body) => ({
      jobs: (JSON.parse(body) as Json[]).map((job) => ({ id: job.id, title: job.name, url: job.url, place: joined(...(job.locations ?? [job.location]).map((place: Json) => joined(place?.city, place?.country?.name))), remote: (job.locations ?? [job.location]).some((place: Json) => place?.is_remote === true) || undefined, posted: date(job.published_date), pay: job.salary || undefined })),
    }),
    // Its page has the job as data for search engines.
    detail: { ask: ({ url }) => ({ url }), read: (body) => ({ text: postedText(body) }) },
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

/** The JobPosting a page carries for search engines. */
export function postingIn(page: string): Json | undefined {
  for (const [, data] of page.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const found = [JSON.parse(data!) as Json].flat().flatMap((item) => item['@graph'] ?? item).find((item: Json) => item['@type'] === 'JobPosting');
      if (found) return found;
    } catch {
      // Not every one of these is valid. The next one may be.
    }
  }
  return undefined;
}
/** Its text, which some pages escape once more. */
export function postedText(page: string): string {
  const text = postingIn(page)?.description ?? '';
  return plain(/&lt;\w/.test(text) ? decode(text) : text);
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
