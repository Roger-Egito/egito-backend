/**
 * The jobs in the alert emails LinkedIn sends. Nothing here opens LinkedIn: the script in our Google
 * account hands over the emails that arrived there (alert-mail/Code.js). No Deno APIs, like run.ts.
 */
import type { Listed } from './boards.ts';
import type { Rules } from './filter.ts';
import type { World } from './run.ts';
import { type Sorted, sortJobs } from './sort.ts';
import { askScript, type Script } from './script.ts';

export interface Inbox extends Script {
  /** Only emails from after this. */
  since: string;
  rules: Rules;
  /** The kind of each company I follow, by its name in lower case. */
  fields: Record<string, string>;
}
export interface MailRead extends Sorted {
  /** Jobs whose part of the email didn't look like the others. */
  unread: number;
}

const LINK = /https?:\/\/(?:[a-z]+\.)?linkedin\.com\/(?:comm\/)?jobs\/view\/(?:[^\s/?]*-)?(\d+)[^\s>)\]]*/gi;
/** What the email says before its first job, when no blank line keeps it apart. */
const HEADING = /^(your job alerts?|seus? alertas? de (vagas?|emprego)) (for|for:|para|de)\b/i;
const NOT_READ = { text: "Only LinkedIn's title and place were checked, not the post", level: 'low' as const };

/**
 * An alert email as plain text has the title, the company and the place of each job on a line of
 * their own, then maybe lines like "2 connections", and then the link. What LinkedIn writes around
 * them depends on its language, so only that order counts.
 */
export function jobsIn(text: string): { jobs: (Listed & { company: string })[]; unread: number } {
  const jobs = new Map<string, Listed & { company: string }>();
  const unread = new Set<string>();
  let from = 0;
  for (const link of text.matchAll(LINK)) {
    const id = link[1]!;
    const above = text.slice(from, link.index).replace(/\r/g, '');
    from = link.index + link[0].length;
    const [title, company, place] = above
      // The line of the link itself starts with something like "View job:".
      .slice(0, above.lastIndexOf('\n') + 1)
      .split(/\n\s*\n|\n\s*[-_=]{5,}\s*\n/)
      .map((part) => part.split('\n').map((line) => line.trim()).filter((line) => line && !HEADING.test(line)))
      .find((lines) => lines.length >= 3) ?? [];
    if (jobs.has(id)) continue;
    if (title && company && place) {
      jobs.set(id, { id, title, company, place, url: `https://www.linkedin.com/jobs/view/${id}` });
      unread.delete(id);
    } else unread.add(id);
  }
  return { jobs: [...jobs.values()], unread: unread.size };
}

/** The jobs worth keeping from the emails that arrived. */
export async function readInbox(inbox: Inbox, world: Pick<World, 'fetch'>): Promise<MailRead> {
  const { mails } = await askScript<{ mails: string[] }>(inbox, { read: inbox.since }, world);
  const read = mails.map(jobsIn);
  const all = read.flatMap(({ jobs }) => jobs);
  if (mails.length && !all.length) throw new Error("LinkedIn's emails don't look like before, so none of their jobs could be read");
  const jobs = [...new Map(all.map((job) => [job.id, job])).values()];
  return { ...sortJobs(jobs, inbox, [NOT_READ]), unread: read.reduce((sum, { unread }) => sum + unread, 0) };
}
