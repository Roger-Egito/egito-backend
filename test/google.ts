/** The script of the alerts' Google account (alert-mail/Code.js) as Google runs it, with the parts of Google it uses. */
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

export const SCRIPT = 'https://script.google.com/macros/s/made-up_1/exec';
export const KEY = 'ab'.repeat(32);
export interface Mail {
  from: string;
  at: string;
  body: string;
}

export function google({ key = KEY as string | null, fails = false, mails = [] as Mail[] } = {}) {
  const sent: Record<string, string>[] = [];
  const saved: Record<string, string | null> = { key };
  const logged: string[] = [];
  const searched: string[] = [];
  const script: Record<string, any> = {
    PropertiesService: { getScriptProperties: () => ({ getProperty: (name: string) => saved[name] ?? null, setProperty: (name: string, value: string) => void (saved[name] = value) }) },
    Utilities: { getUuid: () => crypto.randomUUID() },
    MailApp: {
      getRemainingDailyQuota: () => 100,
      sendEmail: (mail: Record<string, string>) => {
        if (fails) throw new Error('Service invoked too many times for one day: email.');
        sent.push(mail);
      },
    },
    // All of them as one conversation.
    GmailApp: {
      search: (query: string) => {
        searched.push(query);
        return mails.length ? [{ getMessages: () => mails.map(({ from, at, body }) => ({ getFrom: () => from, getDate: () => new Date(at), getPlainBody: () => body })) }] : [];
      },
    },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (text: string) => ({ setMimeType: () => text }) },
    console: { log: (line: string) => void logged.push(line) },
  };
  runInNewContext(readFileSync(new URL('../alert-mail/Code.js', import.meta.url), 'utf8'), script);
  const fetch = async (_: string, { body }: RequestInit) => new Response(script.doPost({ postData: { contents: body } }));
  return { script, sent, saved, logged, searched, fetch };
}
