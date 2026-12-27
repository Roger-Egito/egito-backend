/**
 * The questions of a job's form, for Claude to answer word for word and in the form's order. Greenhouse
 * publishes them with each job (https://developers.greenhouse.io/job-board.html). A form that can't be read
 * is no reason to stop, so it only means that Claude goes by the post.
 */
import { plain } from '../discover/boards.ts';

export interface FormQuestion {
  question: string;
  /** What the form explains under it. */
  about: string;
  is_required: boolean;
  type: 'line' | 'text' | 'one' | 'many' | 'file';
  options: string[];
}

const TIMEOUT = 8000;
/** A list of countries says nothing that Claude has to read. */
const OPTIONS = 40;

/** The job's place on Greenhouse, from its own pages or from a studio's site whose board is known. */
export function greenhouseJob({ url, board }: { url: string | null; board?: { system: string; slug: string } | null }): { slug: string; id: string } | null {
  const at = url && URL.parse(url);
  if (!at) return null;
  if (/^(job-)?boards(\.eu)?\.greenhouse\.io$/.test(at.hostname)) {
    const [, slug, id] = /^\/([^/]+)\/jobs\/(\d+)/.exec(at.pathname) ?? [null, at.searchParams.get('for'), at.searchParams.get('token')];
    return slug && id ? { slug, id } : null;
  }
  const id = at.searchParams.get('gh_jid');
  return board?.system === 'greenhouse' && id && /^\d+$/.test(id) ? { slug: board.slug, id } : null;
}

const TYPES: Record<string, FormQuestion['type']> = { input_text: 'line', textarea: 'text', multi_value_single_select: 'one', multi_value_multi_select: 'many', input_file: 'file' };
/** The person has these ready to copy, and the documents have their own place. */
const NOT_ASKED = new Set(['first_name', 'last_name', 'preferred_name', 'email', 'phone', 'resume', 'cover_letter']);

interface Given {
  questions?: { label: string; description: string | null; required: boolean | null; fields: { name: string; type: string; values?: { label: string }[] }[] }[];
}

/** Null when it isn't a form that can be read, or it didn't answer. */
export async function readForm(job: Parameters<typeof greenhouseJob>[0]): Promise<FormQuestion[] | null> {
  const place = greenhouseJob(job);
  if (!place) return null;
  try {
    const answer = await fetch(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(place.slug)}/jobs/${place.id}?questions=true`, { signal: AbortSignal.timeout(TIMEOUT) });
    if (!answer.ok) return null;
    return ((await answer.json()) as Given).questions!.flatMap(({ label, description, required, fields }) => {
      const field = fields.find(({ type }) => TYPES[type]);
      if (!field || NOT_ASKED.has(field.name)) return [];
      return [{ question: label.trim(), about: plain(description ?? ''), is_required: required === true, type: TYPES[field.type]!, options: (field.values ?? []).map((value) => value.label.trim()) }];
    });
  } catch {
    return null;
  }
}

const HOW: Record<FormQuestion['type'], string> = { line: 'one line, up to 255 characters', text: 'a longer text', one: 'one of', many: 'any of', file: 'a file, which the person attaches' };

/** One question as Claude reads it. */
export function questionText({ question, about, is_required, type, options }: FormQuestion): string {
  const given = options.length > OPTIONS ? [...options.slice(0, OPTIONS), `and ${options.length - OPTIONS} more`] : options;
  return `- ${question}\n  (${[is_required ? 'required' : 'optional', `${HOW[type]}${given.length ? ` ${given.map((option) => `"${option}"`).join(', ')}` : ''}`].join(', ')})${about ? `\n  ${about.replace(/\n/g, '\n  ')}` : ''}`;
}
