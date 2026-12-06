/**
 * Throwaway inbox services. An account opened on one of these is gone the
 * moment the inbox expires, which is what scripted sign-ups rely on to clear
 * email confirmation. Subdomains of a listed domain are blocked too.
 */
const DISPOSABLE_EMAIL_DOMAINS = new Set([
  '10minutemail.com', '10minutemail.net', '20minutemail.com', '33mail.com', 'anonaddy.me',
  'burnermail.io', 'byom.de', 'deadaddress.com', 'discard.email', 'discardmail.com',
  'dispostable.com', 'dropmail.me', 'emailondeck.com', 'emailfake.com', 'fakeinbox.com',
  'fakemail.net', 'getairmail.com', 'getnada.com', 'guerrillamail.biz', 'guerrillamail.com',
  'guerrillamail.de', 'guerrillamail.info', 'guerrillamail.net', 'guerrillamail.org', 'guerrillamailblock.com',
  'grr.la', 'harakirimail.com', 'inboxbear.com', 'inboxkitten.com', 'incognitomail.org',
  'jetable.org', 'mail-temp.com', 'mail.tm', 'mailcatch.com', 'maildrop.cc',
  'mailinator.com', 'mailinator.net', 'mailinator2.com', 'mailnesia.com', 'mailpoof.com',
  'mailsac.com', 'mailtemp.net', 'mintemail.com', 'mohmal.com', 'moakt.com',
  'mytemp.email', 'nada.email', 'now.im', 'pokemail.net', 'sharklasers.com',
  'spam4.me', 'spamgourmet.com', 'spambox.us', 'spamex.com', 'tempail.com',
  'tempinbox.com', 'tempmail.com', 'tempmail.dev', 'tempmail.net', 'tempmail.plus',
  'tempmailo.com', 'temp-mail.io', 'temp-mail.org', 'tempr.email', 'throwawaymail.com',
  'trashmail.com', 'trashmail.de', 'trashmail.net', 'trashmail.io', 'yopmail.com',
  'yopmail.fr', 'yopmail.net', 'cool.fr.nf', 'jetable.fr.nf', 'courriel.fr.nf',
  'moncourrier.fr.nf', 'monemail.fr.nf', 'monmail.fr.nf', 'mailnull.com', 'meltmail.com',
  'mvrht.net', 'emailtemporanea.net', 'tmail.ws', 'tmpmail.org', 'tmpmail.net',
  'minuteinbox.com', 'luxusmail.org', 'linshiyouxiang.net', 'emltmp.com', 'fexbox.org',
  'chacuo.net', 'tmails.net', 'mailbox.in.ua', 'wegwerfmail.de', 'wegwerfmail.net',
  'einrot.com', 'spoofmail.de', 'kurzepost.de', 'objectmail.com', 'proxymail.eu',
  'rcpt.at', 'trash-mail.at', 'trashmail.at', 'trashmail.me', 'mailexpire.com',
  'emailsensei.com', 'tempemail.co', 'tempemails.io', 'temporary-mail.net', 'instaddr.ch',
]);

export function isDisposableEmail(email: string): boolean {
  const at = email.lastIndexOf('@');
  if (at < 0) return false;
  const labels = email.slice(at + 1).trim().toLowerCase().replace(/\.$/, '').split('.');
  for (let i = 0; i < labels.length - 1; i++) {
    if (DISPOSABLE_EMAIL_DOMAINS.has(labels.slice(i).join('.'))) return true;
  }
  return false;
}
