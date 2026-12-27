/** The email about the new jobs Claude gave 4 or 5 stars, and sending it through the script in our Google account. No Deno APIs, like run.ts. */
import type { Verdict } from './filter.ts';
import type { World } from './run.ts';
import { askScript, type Script } from './script.ts';

export interface AlertJob extends Pick<Verdict, 'reach' | 'why'> {
  warnings: string[];
  id: string;
  url: string;
  title: string;
  company: string;
  place: string;
  pay: string;
  /** Its stars, and why it got them. */
  fit: number;
  notes: string;
  /** Nobody said yes to the stars yet. */
  isWaiting: boolean;
}
export interface Alert extends Script {
  to: string[];
  isTest: boolean;
  jobs: AlertJob[];
}

const REACH: Partial<Record<Verdict['reach'], string>> = { open: 'Possible from Brazil', helps: 'Helps with the move' };

const escape = (text: string) => text.replace(/[&<>"']/g, (letter) => `&#${letter.charCodeAt(0)};`);

/** Strangers wrote what's in a job, so all of it goes in as plain text. */
export function mailOf({ isTest, jobs }: Alert): { subject: string; text: string; html: string } {
  if (isTest) {
    const text = 'The alerts work. New jobs with 4 or 5 stars will come to this address.';
    return { subject: 'Test of the job alerts', text, html: `<p>${text}</p>` };
  }
  const parts = jobs.map((job) => ({
    head: `${'★'.repeat(job.fit)} ${job.title} at ${job.company}`,
    url: job.url,
    lines: [[job.place, job.pay].filter(Boolean).join(' · '), job.notes, [REACH[job.reach], job.why].filter(Boolean).join(': '), ...job.warnings.map((warning) => `⚠ ${warning}`)].filter(Boolean),
  }));
  const ending = jobs.some(({ isWaiting }) => isWaiting) ? ['The stars are what Claude suggests, and wait for a yes on the Changes page.'] : [];
  const names = [...new Set(jobs.map(({ company }) => company))];
  return {
    subject: (jobs.length === 1 ? parts[0]!.head : `${jobs.length} good jobs: ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`).replace(/\s+/g, ' '),
    text: [...parts.map(({ head, url, lines }) => [head, ...lines, url].join('\n')), ...ending].join('\n\n'),
    html: [...parts.map(({ head, url, lines }) => `<p><a href="${escape(url)}"><strong>${escape(head)}</strong></a>${lines.map((line) => `<br>${escape(line)}`).join('')}</p>`), ...ending.map((line) => `<p>${line}</p>`)].join('\n'),
  };
}

/** A script that sent but answered too late sends again later. */
export async function sendAlert(alert: Alert, world: Pick<World, 'fetch'>): Promise<void> {
  const { sent } = await askScript<{ sent?: boolean }>(alert, { to: alert.to, ...mailOf(alert) }, world);
  if (!sent) throw new Error('The script sent nothing');
}
