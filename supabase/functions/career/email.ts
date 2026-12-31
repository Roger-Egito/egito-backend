/**
 * An email of the library. Its text starts with who it's to, its subject and what's attached, a line each,
 * then an empty line and what it says. The panel has the same shape in its src/cv/email.ts. No Deno APIs,
 * like server.ts.
 */
const FIELDS = ['To', 'Cc', 'Subject', 'Attachments'] as const;
type Field = (typeof FIELDS)[number];
const FIELD = new RegExp(`^(${FIELDS.join('|')}):[ \\t]*(.*)$`);
const ATTACHED = /^[^<>]*<[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}>$/;

/** The lines on top, by their name, and what comes after them. Null when the text doesn't start with them. */
export function emailOf(text: string): { fields: Partial<Record<Field, string>>; body: string } | null {
  const [head, ...rest] = text.split(/\n[ \t]*\n/);
  const fields: Partial<Record<Field, string>> = {};
  for (const line of head!.split('\n')) {
    const [, name, value] = FIELD.exec(line) ?? [];
    if (!name || name in fields) return null;
    fields[name as Field] = value!.trim();
  }
  return { fields, body: rest.join('\n\n') };
}

/** What a person reads in it, without the ids of what's attached. */
export const emailWords = (text: string) => {
  const email = emailOf(text);
  return email ? `${email.fields.Subject ?? ''}\n\n${email.body}` : text;
};

/** What keeps an email from being one. */
export function emailProblems(text: string): string[] {
  const email = emailOf(text);
  if (!email) return [`An email starts with these lines, each once and with nothing between them, then an empty line: ${FIELDS.map((name) => `"${name}: "`).join(', ')}.`];
  const { Subject, Attachments, To = '', Cc = '' } = email.fields;
  return [
    ...(Subject === undefined ? ['It needs its line "Subject: ", even if nothing is in it yet.'] : []),
    ...[To, Cc].flatMap((line) => line.split(',').map((one) => one.trim()).filter((one) => one && !/^\S+@\S+\.\S+$/.test(one)).map((one) => `"${one}" isn't an address. To and Cc have only addresses, with commas between them.`)),
    ...((Attachments ?? '').split(',').map((one) => one.trim()).filter((one) => one && !ATTACHED.test(one)).length ? ['Attachments are documents of the panel, each as "Its name <its id>", with commas between them.'] : []),
  ];
}
