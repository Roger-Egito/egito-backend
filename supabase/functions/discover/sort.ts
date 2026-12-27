/** Puts jobs that come with their company through the filter. No Deno APIs, like run.ts. */
import type { Listed } from './boards.ts';
import { judge, type Obstacle, type Rules } from './filter.ts';
import type { FoundJob, MissedJob } from './run.ts';

export interface CompanyJob extends Listed {
  company: string;
  /** The kind of company, when the source says so. */
  kind?: string;
  /** Where the source found it, when the job itself is somewhere else. */
  seenAt?: string;
  /** Who posted it, with their LinkedIn page. */
  people?: { name: string; url: string; role: string }[];
}
export interface Sorted {
  /** Whether it's remote is left out when the source doesn't say. */
  jobs: (Omit<FoundJob, 'isRemote'> & Partial<Pick<FoundJob, 'isRemote'>> & Pick<CompanyJob, 'company' | 'seenAt' | 'people'>)[];
  misses: (MissedJob & Pick<CompanyJob, 'company'>)[];
}

/** `fields` has the kind of each company I follow, by its name in lower case. */
export function sortJobs(found: CompanyJob[], { rules, fields }: { rules: Rules; fields: Record<string, string> }, warned: Obstacle[] = []): Sorted {
  const sorted: Sorted = { jobs: [], misses: [] };
  for (const job of found) {
    const { company, title, url, place, posted, edited, pay, text = '', seenAt, people } = job;
    const verdict = judge(job, fields[company.trim().toLowerCase()] ?? job.kind ?? 'other', rules);
    if ('reason' in verdict) sorted.misses.push({ company, title, url: seenAt ?? url, place, posted, edited, ...verdict });
    else sorted.jobs.push({ company, title, url, place, posted, edited, pay, text, seenAt, people, reach: verdict.reach, why: verdict.why, isRemote: verdict.isRemote, warnings: [...verdict.warnings, ...warned] });
  }
  return sorted;
}
