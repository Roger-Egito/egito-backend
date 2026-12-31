/**
 * Sends the job alerts and hands over the ones LinkedIn sends, from the Google account it's pasted
 * into (script.google.com). The backend's `discover` function calls it with the key that `start`
 * made. The README says how to set it up.
 */

const LINKEDIN = 'jobalerts-noreply@linkedin.com';

/** Run this once. It asks for permission to use this account's email, and writes the key to paste in the panel. */
function start() {
  const properties = PropertiesService.getScriptProperties();
  if (!properties.getProperty('key')) properties.setProperty('key', (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ''));
  console.log(`The key: ${properties.getProperty('key')}\nEmails this account can still send today: ${MailApp.getRemainingDailyQuota()}`);
}

function doPost(event) {
  const answer = (what) => ContentService.createTextOutput(JSON.stringify(what)).setMimeType(ContentService.MimeType.JSON);
  try {
    const { key, ...asked } = JSON.parse(event.postData.contents);
    const own = PropertiesService.getScriptProperties().getProperty('key');
    if (!own || key !== own) return answer({ error: "The key isn't the one this script has" });
    return answer(asked.read ? { mails: linkedInMails(new Date(asked.read)) } : send(asked));
  } catch (problem) {
    return answer({ error: problem.message || String(problem) });
  }
}

function send({ to, subject, text, html }) {
  MailApp.sendEmail({ to: to.join(','), subject, body: text, htmlBody: html, name: 'Egito Job Alerts' });
  return { sent: true };
}

/** LinkedIn's job alerts from after a moment, as plain text. No other email leaves this account. */
function linkedInMails(since) {
  // Alerts with the same subject are one conversation, which can have older ones too.
  return GmailApp.search(`from:${LINKEDIN} after:${Math.floor(since.getTime() / 1000)}`, 0, 50)
    .flatMap((thread) => thread.getMessages())
    .filter((message) => message.getDate() >= since && message.getFrom().replace(/^.*</, '').replace(/>$/, '') === LINKEDIN)
    .map((message) => message.getPlainBody());
}
