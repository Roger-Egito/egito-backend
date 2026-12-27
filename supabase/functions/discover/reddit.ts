/**
 * What people post in subreddits where they look for someone to hire. Most of those posts are people
 * offering their own work, so this only keeps the ones that hire or pay. No Deno APIs, like run.ts.
 */
import { date } from './boards.ts';
import type { CompanyJob } from './sort.ts';

export const SUBREDDITS = ['gameDevClassifieds', 'gameDevJobs'];

const HIRES = /\bhiring\b/i;
const PAYS = /\b(hiring|paid)\b/i;
const NOT_PAID = /\b(not|non|isn'?t|aren'?t|never|no)[\s-]+(?:be |a |getting )?paid\b/gi;
/** Someone who wants to be hired. */
const OFFERS = /\bfor[\s-]*hire\b|\bhire me\b|\b(available|open) (for|to) (new )?(work|hire|commissions?|freelance|projects?|opportunit\w+)\b|\bcommissions? (are |is )?open\b|\b(seeking|looking for|searching for|need) (\w+ ){0,3}(work|job|employment|gigs?|internship)\b(?! (with|on|for) (me|us|our|my)\b)/i;
const OWN_WORK = /\bmy (portfolio|rates?|services|commissions?|resume|cv)\b/i;
const ON_SITE = /\bon-?site\b|\bin[- ](office|person)\b|\bhybrid\b/i;

/** Whether a post looks for someone, and pays. Its title and its flair say so better than its text. */
export function isHiring(title: string, flair: string, text: string): boolean {
  const head = `${title} ${flair}`.replace(NOT_PAID, '');
  const rest = text.replace(NOT_PAID, '');
  if (OFFERS.test(head)) return false;
  return HIRES.test(head) || (!OFFERS.test(rest) && !OWN_WORK.test(rest) && PAYS.test(`${head} ${rest}`));
}

// deno-lint-ignore no-explicit-any
export function jobsOf(posts: any[]): CompanyJob[] {
  return posts.flatMap((post): CompanyJob[] => {
    const { id, title, author, permalink, selfText, linkFlairText, isStickied, createdAt } = post;
    const [text, flair] = [selfText ?? '', linkFlairText ?? ''];
    // The pinned ones are the rules. One whose author is gone has nobody to answer to.
    if (post.type !== 'post' || !title || !author || author === '[deleted]' || isStickied || !isHiring(title, flair, text)) return [];
    // Nobody says it's remote, because nearly all of them are.
    return [{ id, title, company: `u/${author}`, url: new URL(permalink, 'https://www.reddit.com').href, place: '', remote: !ON_SITE.test(`${title} ${text}`), posted: date(createdAt), text, kind: 'games' }];
  });
}
