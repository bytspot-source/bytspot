/**
 * Transactional email via Resend
 * Install: npm install resend
 * Set RESEND_API_KEY in Render env vars
 * Free tier: 3,000 emails/month
 */

import { config } from '../config';

let resendClient: any = null;

function getResend() {
  if (resendClient) return resendClient;
  if (!config.resendApiKey) return null;
  try {
    const { Resend } = require('resend');
    resendClient = new Resend(config.resendApiKey);
  } catch {
    console.warn('[email] resend package not installed');
  }
  return resendClient;
}

const FROM = 'Bytspot <hello@updates.bytspot.com>';

export async function sendWelcomeEmail(to: string, firstName: string): Promise<void> {
  const resend = getResend();
  if (!resend) return; // Silently skip if not configured

  const name = firstName || 'there';
  const welcomeUrl = `https://bytspot-beta.onrender.com/#/welcome?email=${encodeURIComponent(to)}`;
  try {
    await resend.emails.send({
      from: FROM,
      to,
      subject: `Welcome to Bytspot, ${name} 👋`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
          <div style="font-size: 32px; margin-bottom: 8px;">🎯</div>
          <h1 style="font-size: 24px; font-weight: 700; margin: 0 0 8px;">Hey ${name}, welcome aboard.</h1>
          <p style="color: #aaa; font-size: 16px; line-height: 1.5; margin: 0 0 8px;">
            You're one of the first people in the Bytspot beta.
          </p>
          <p style="color: #aaa; font-size: 16px; line-height: 1.5; margin: 0 0 24px;">
            Know before you go — usual crowd for the hour, open parking, and premium ride handoff for Atlanta Midtown, all in one place.
          </p>
          <a href="${welcomeUrl}" style="display: inline-block; background: linear-gradient(135deg, #8b5cf6, #06b6d4); color: #fff; font-weight: 700; font-size: 16px; padding: 14px 28px; border-radius: 12px; text-decoration: none;">
            Open Bytspot Beta →
          </a>
          <p style="color: #555; font-size: 13px; margin-top: 32px; line-height: 1.5;">
            Questions? Hit reply. We read every one.<br>— The Bytspot Team
          </p>
        </div>
      `,
    });
  } catch (err: any) {
    console.error('[email] sendWelcomeEmail failed:', err?.message);
  }
}

/**
 * Sent immediately when someone joins the waitlist via the beta funnel.
 * Short, warm, action-focused — links to the personalized /welcome page.
 */
export async function sendBetaLeadEmail(to: string, firstName: string): Promise<void> {
  const resend = getResend();
  if (!resend) return;

  const name = firstName || 'there';
  const welcomeUrl = `https://bytspot-beta.onrender.com/#/welcome?email=${encodeURIComponent(to)}`;
  console.log(`[email] sendBetaLeadEmail → ${to}`);
  try {
    await resend.emails.send({
      from: FROM,
      to,
      subject: `Your Bytspot early access is confirmed, ${name} 🎯`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
          <p style="font-size: 28px; margin: 0 0 12px;">🎯</p>
          <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 12px;">You're officially in, ${name}. 🎉</h1>
          <p style="color: #aaa; font-size: 15px; line-height: 1.6; margin: 0 0 20px;">
            Bytspot is in <strong style="color: #fff">Atlanta Midtown</strong> — usual crowd for the hour, open parking, and premium ride handoff, all before you leave home.
          </p>
          <a href="${welcomeUrl}" style="display: inline-block; background: linear-gradient(135deg, #8b5cf6, #06b6d4); color: #fff; font-weight: 700; font-size: 16px; padding: 14px 28px; border-radius: 12px; text-decoration: none;">
            Open Bytspot Beta →
          </a>
          <p style="color: #555; font-size: 13px; margin-top: 28px; line-height: 1.5;">
            Know someone in Midtown? Forward this — the first 100 members unlock free parking credit. 🚗
          </p>
          <p style="color: #444; font-size: 12px; margin-top: 12px;">
            Questions? Hit reply. We read every one.
          </p>
        </div>
      `,
    });
    console.log(`[email] ✅ sendBetaLeadEmail delivered to ${to}`);
  } catch (err: any) {
    console.error('[email] sendBetaLeadEmail failed:', err?.message);
  }
}

export async function sendCrowdAlertEmail(to: string, firstName: string, venueName: string, venueSlug: string): Promise<void> {
  const resend = getResend();
  if (!resend) return;

  const name = firstName || 'there';
  try {
    await resend.emails.send({
      from: FROM,
      to,
      subject: `🔴 ${venueName} is Packed right now`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
          <div style="font-size: 32px; margin-bottom: 8px;">🔴</div>
          <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">Hey ${name}, heads up!</h1>
          <p style="color: #aaa; font-size: 16px; line-height: 1.5; margin: 0 0 24px;">
            <strong style="color: #fff">${venueName}</strong>, one of your saved spots, just hit
            <strong style="color: #ef4444">Packed</strong> status. Plan ahead or check nearby alternatives.
          </p>
          <a href="https://bytspot-beta.onrender.com/#/welcome?email=${encodeURIComponent(to)}" style="display: inline-block; background: #ef4444; color: #fff; font-weight: 700; font-size: 16px; padding: 14px 28px; border-radius: 12px; text-decoration: none;">
            See ${venueName} →
          </a>
          <p style="color: #555; font-size: 13px; margin-top: 32px;">
            You're getting this because you saved ${venueName} in Bytspot. Manage alerts in your Profile settings.
          </p>
        </div>
      `,
    });
  } catch (err: any) {
    console.error('[email] sendCrowdAlertEmail failed:', err?.message);
  }
}

/** Whether a code can actually be delivered. Checked before a challenge is minted. */
export function mailerIsConfigured(): boolean {
  return Boolean(getResend());
}

/**
 * A vendor sign-in code.
 *
 * Unlike the rest of this file, a failure here is thrown rather than logged.
 * The others are notifications, and a dropped notification is a nuisance; this
 * one is the only way into the console, and swallowing it would return a
 * cheerful 200 to a vendor who will never receive anything.
 *
 * The email body is the one place the code exists in plaintext. It must not
 * also reach a log, a push, or an analytics event.
 */
export async function sendVendorSignInCode(to: string, code: string, ttlMins: number): Promise<void> {
  const resend = getResend();
  if (!resend) throw new Error('RESEND_API_KEY is not configured; cannot send a vendor sign-in code');

  await resend.emails.send({
    from: FROM,
    to,
    subject: `${code} is your Bytspot sign-in code`,
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
        <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">Sign in to Bytspot</h1>
        <p style="color: #aaa; font-size: 16px; line-height: 1.5; margin: 0 0 24px;">
          Enter this code to open your business console. It expires in ${ttlMins} minutes.
        </p>
        <div style="font-size: 34px; font-weight: 700; letter-spacing: 8px; padding: 18px 0; text-align: center; background: #161616; border-radius: 12px;">
          ${code}
        </div>
        <p style="color: #555; font-size: 13px; margin-top: 32px;">
          If you did not try to sign in, you can ignore this email — nobody can use this code without it.
        </p>
      </div>
    `,
  });
}

/** The code Admin asks for after the password. Thrown on failure, like the vendor code: it is the only way in. */
export async function sendAdminSignInCode(to: string, code: string, ttlMins: number): Promise<void> {
  const resend = getResend();
  if (!resend) throw new Error('RESEND_API_KEY is not configured; cannot send an Admin sign-in code');

  const { error } = await resend.emails.send({
    from: FROM,
    to,
    subject: `${code} is your Bytspot Admin code`,
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
        <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">Sign in to Bytspot Admin</h1>
        <p style="color: #aaa; font-size: 16px; line-height: 1.5; margin: 0 0 24px;">
          Enter this code to open Admin. It expires in ${ttlMins} minutes. Never share it.
        </p>
        <div style="font-size: 34px; font-weight: 700; letter-spacing: 8px; padding: 18px 0; text-align: center; background: #161616; border-radius: 12px;">
          ${code}
        </div>
        <p style="color: #aaa; font-size: 14px; line-height: 1.5; margin-top: 32px;">
          If this wasn't you, someone knows your Bytspot password. Change it now with "Forgot password?" in the app.
        </p>
      </div>
    `,
  });
  if (error) throw new Error(`Admin sign-in code was not sent: ${error.message}`);
}

/**
 * A member email verification code. Thrown on failure for the same reason as
 * the vendor code: the app is waiting for this email, so a swallowed failure
 * would leave the member typing a code that never arrives.
 */
export async function sendEmailVerificationCode(to: string, code: string, ttlMins: number): Promise<void> {
  const resend = getResend();
  if (!resend) throw new Error('RESEND_API_KEY is not configured; cannot send an email verification code');

  await resend.emails.send({
    from: FROM,
    to,
    subject: `${code} is your Bytspot code`,
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
        <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">Confirm your email</h1>
        <p style="color: #aaa; font-size: 16px; line-height: 1.5; margin: 0 0 24px;">
          Enter this code in Bytspot. It expires in ${ttlMins} minutes.
        </p>
        <div style="font-size: 34px; font-weight: 700; letter-spacing: 8px; padding: 18px 0; text-align: center; background: #161616; border-radius: 12px;">
          ${code}
        </div>
        <p style="color: #555; font-size: 13px; margin-top: 32px;">
          If you did not create a Bytspot account, you can ignore this email.
        </p>
      </div>
    `,
  });
}

/**
 * A "Forgot password" code. Unlike the codes above, the caller does not await
 * this: auth.requestPasswordReset must answer in the same time whether or not
 * the address has an account, so a send failure is reported, not returned.
 */
export async function sendPasswordResetCode(to: string, code: string, ttlMins: number): Promise<void> {
  const resend = getResend();
  if (!resend) throw new Error('RESEND_API_KEY is not configured; cannot send a password reset code');

  await resend.emails.send({
    from: FROM,
    to,
    subject: `${code} is your Bytspot password reset code`,
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
        <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">Reset your password</h1>
        <p style="color: #aaa; font-size: 16px; line-height: 1.5; margin: 0 0 24px;">
          Enter this code in Bytspot, then choose a new password. It expires in ${ttlMins} minutes.
        </p>
        <div style="font-size: 34px; font-weight: 700; letter-spacing: 8px; padding: 18px 0; text-align: center; background: #161616; border-radius: 12px;">
          ${code}
        </div>
        <p style="color: #555; font-size: 13px; margin-top: 32px;">
          If you did not ask to reset your password, you can ignore this email. Your password has not changed.
        </p>
      </div>
    `,
  });
}

/**
 * The code that adds an Apple or Google sign-in to the account that already
 * owns this email. Thrown on failure: the app is waiting for this email.
 */
export async function sendProviderLinkCode(to: string, code: string, ttlMins: number, providerTitle: string): Promise<void> {
  const resend = getResend();
  if (!resend) throw new Error('RESEND_API_KEY is not configured; cannot send a sign-in link code');

  await resend.emails.send({
    from: FROM,
    to,
    subject: `${code} is your Bytspot code`,
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
        <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">Add ${escapeHtml(providerTitle)} sign-in</h1>
        <p style="color: #aaa; font-size: 16px; line-height: 1.5; margin: 0 0 24px;">
          Someone signed in to Bytspot with ${escapeHtml(providerTitle)} using this email. Enter this code in Bytspot to add ${escapeHtml(providerTitle)} sign-in to your account. It expires in ${ttlMins} minutes.
        </p>
        <div style="font-size: 34px; font-weight: 700; letter-spacing: 8px; padding: 18px 0; text-align: center; background: #161616; border-radius: 12px;">
          ${code}
        </div>
        <p style="color: #555; font-size: 13px; margin-top: 32px;">
          If this wasn't you, you can ignore this email. Nothing changes without the code.
        </p>
      </div>
    `,
  });
}

/**
 * Sent whenever a sign-in method is added, so a member learns of a link they
 * did not make. A notification: the caller logs a failure rather than failing.
 */
export async function sendSignInMethodAddedEmail(to: string, providerTitle: string): Promise<void> {
  const resend = getResend();
  if (!resend) throw new Error('RESEND_API_KEY is not configured; cannot send a sign-in method notice');

  await resend.emails.send({
    from: FROM,
    to,
    subject: `${providerTitle} sign-in was added to your Bytspot account`,
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
        <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">${escapeHtml(providerTitle)} sign-in added</h1>
        <p style="color: #aaa; font-size: 16px; line-height: 1.5; margin: 0;">
          You can now sign in to Bytspot with ${escapeHtml(providerTitle)}. You can remove it in the app under Profile › Personal Information › Sign-in methods.
        </p>
        <p style="color: #555; font-size: 13px; margin-top: 32px;">
          If this wasn't you, reset your password in the app straight away.
        </p>
      </div>
    `,
  });
}

/**
 * The code that adds an extra email to a member's account. Thrown on failure:
 * the app is waiting for this email.
 */
export async function sendAddEmailCode(to: string, code: string, ttlMins: number): Promise<void> {
  const resend = getResend();
  if (!resend) throw new Error('RESEND_API_KEY is not configured; cannot send an add-email code');

  await resend.emails.send({
    from: FROM,
    to,
    subject: `${code} is your Bytspot code`,
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
        <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">Add this email to Bytspot</h1>
        <p style="color: #aaa; font-size: 16px; line-height: 1.5; margin: 0 0 24px;">
          Enter this code in Bytspot to add this email to your account. It expires in ${ttlMins} minutes.
        </p>
        <div style="font-size: 34px; font-weight: 700; letter-spacing: 8px; padding: 18px 0; text-align: center; background: #161616; border-radius: 12px;">
          ${code}
        </div>
        <p style="color: #555; font-size: 13px; margin-top: 32px;">
          If this wasn't you, you can ignore this email. Nothing changes without the code.
        </p>
      </div>
    `,
  });
}

/**
 * Sent instead of an add-email code when the address already belongs to
 * another account, so the app's reply never reveals which addresses have one.
 * Thrown on failure, like the code it replaces.
 */
export async function sendEmailAlreadyInUseNotice(to: string): Promise<void> {
  const resend = getResend();
  if (!resend) throw new Error('RESEND_API_KEY is not configured; cannot send an email-in-use notice');

  await resend.emails.send({
    from: FROM,
    to,
    subject: 'This email is already on a Bytspot account',
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
        <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">This email is already in use</h1>
        <p style="color: #aaa; font-size: 16px; line-height: 1.5; margin: 0;">
          Someone tried to add this email to a Bytspot account, but it already belongs to another one. An email can be on one account only. To use it here, remove it from the other account first.
        </p>
        <p style="color: #555; font-size: 13px; margin-top: 32px;">
          If this wasn't you, you can ignore this email. Nothing has changed.
        </p>
      </div>
    `,
  });
}

/**
 * Sent to the account email when an extra email is added, so a member learns
 * of one they did not add. A notification: the caller logs a failure.
 */
export async function sendEmailAddedNotice(to: string, maskedAddedEmail: string): Promise<void> {
  const resend = getResend();
  if (!resend) throw new Error('RESEND_API_KEY is not configured; cannot send an email-added notice');

  await resend.emails.send({
    from: FROM,
    to,
    subject: 'A new email was added to your Bytspot account',
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
        <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">New email added</h1>
        <p style="color: #aaa; font-size: 16px; line-height: 1.5; margin: 0;">
          ${escapeHtml(maskedAddedEmail)} was added to your Bytspot account. You can remove it in the app under Profile › Personal Information › Emails.
        </p>
        <p style="color: #555; font-size: 13px; margin-top: 32px;">
          If this wasn't you, contact update@bytspot.com.
        </p>
      </div>
    `,
  });
}

/**
 * Sent to both the old and the new account email after a change. A
 * notification: the caller logs a failure rather than failing.
 */
export async function sendAccountEmailChangedNotice(to: string, maskedNewEmail: string): Promise<void> {
  const resend = getResend();
  if (!resend) throw new Error('RESEND_API_KEY is not configured; cannot send an account-email notice');

  await resend.emails.send({
    from: FROM,
    to,
    subject: 'Your Bytspot account email was changed',
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
        <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">Account email changed</h1>
        <p style="color: #aaa; font-size: 16px; line-height: 1.5; margin: 0;">
          Your Bytspot account email was changed to ${escapeHtml(maskedNewEmail)}. The previous one is still on your account and you can remove it in the app under Profile › Personal Information › Emails.
        </p>
        <p style="color: #555; font-size: 13px; margin-top: 32px;">
          If this wasn't you, contact update@bytspot.com.
        </p>
      </div>
    `,
  });
}

export interface SafetyReportNotice {
  kind: string;
  reason: string;
  note?: string | null;
  summary: string;
  openReports: number;
  hidden: boolean;
}

/**
 * A member reported something. A notification: the report is already in the
 * admin Reports queue, so the caller logs a failure rather than failing.
 * Member-typed text is escaped before it reaches HTML.
 */
export async function sendSafetyReportAlert(to: string, report: SafetyReportNotice): Promise<void> {
  const resend = getResend();
  if (!resend) throw new Error('RESEND_API_KEY is not configured; cannot send a safety report alert');

  await resend.emails.send({
    from: FROM,
    to,
    subject: `New report: ${report.kind} (${report.reason})`,
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
        <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">A member reported a ${escapeHtml(report.kind)}</h1>
        <p style="color: #ddd; font-size: 16px; line-height: 1.5; margin: 0 0 8px;">${escapeHtml(report.summary)}</p>
        <p style="color: #aaa; font-size: 15px; line-height: 1.5; margin: 0 0 8px;">Reason: ${escapeHtml(report.reason)} · Open reports on it: ${report.openReports}${report.hidden ? ' · Hidden until reviewed' : ''}</p>
        ${report.note ? `<p style="color: #aaa; font-size: 15px; line-height: 1.5; margin: 0 0 8px;">“${escapeHtml(report.note)}”</p>` : ''}
        <p style="color: #aaa; font-size: 15px; line-height: 1.5; margin: 16px 0 0;">
          Review it in the admin console under Reports within 24 hours.
        </p>
      </div>
    `,
  });
}

export interface VendorLeadNotice {
  placeName: string;
  placeAddress: string;
  contactName: string;
  contactEmail: string;
  contactPhone: string | null;
}

/** A listed place asked to join from its pitch link. Contact details are escaped before they reach HTML. */
export async function sendVendorLeadEmail(to: string, lead: VendorLeadNotice): Promise<void> {
  const resend = getResend();
  if (!resend) throw new Error('RESEND_API_KEY is not configured; cannot send a business join request');

  await resend.emails.send({
    from: FROM,
    to,
    replyTo: lead.contactEmail,
    subject: `${lead.placeName} wants to join Bytspot`,
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
        <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">${escapeHtml(lead.placeName)} wants to join</h1>
        <p style="color: #aaa; font-size: 15px; line-height: 1.5; margin: 0 0 16px;">${escapeHtml(lead.placeAddress)}</p>
        <p style="color: #ddd; font-size: 16px; line-height: 1.5; margin: 0 0 4px;">${escapeHtml(lead.contactName)}</p>
        <p style="color: #ddd; font-size: 16px; line-height: 1.5; margin: 0 0 4px;">${escapeHtml(lead.contactEmail)}</p>
        ${lead.contactPhone ? `<p style="color: #ddd; font-size: 16px; line-height: 1.5; margin: 0 0 4px;">${escapeHtml(lead.contactPhone)}</p>` : ''}
        <p style="color: #aaa; font-size: 15px; line-height: 1.5; margin: 16px 0 0;">
          They asked from the pitch link. To bring them on, create the business in the admin console under Vendors with this email; they get the invite.
        </p>
      </div>
    `,
  });
}

/** A business registered itself. Logged, not thrown: it is already in admin. */
export async function sendBusinessRegisteredEmail(to: string, business: { legalName: string; email: string }): Promise<void> {
  const resend = getResend();
  if (!resend) return;
  try {
    await resend.emails.send({
      from: FROM,
      to,
      replyTo: business.email,
      subject: `${business.legalName} registered on Bytspot`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
          <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">${escapeHtml(business.legalName)} registered</h1>
          <p style="color: #ddd; font-size: 16px; line-height: 1.5; margin: 0 0 4px;">${escapeHtml(business.email)}</p>
          <p style="color: #aaa; font-size: 15px; line-height: 1.5; margin: 16px 0 0;">
            It shows as Waiting in admin, under Vendors, once its place is added. Before approving, call the business on a number you found yourself: only its email is checked so far.
          </p>
        </div>
      `,
    });
  } catch (err: any) {
    console.error('[email] sendBusinessRegisteredEmail failed:', err?.message);
  }
}

async function sendBusinessNote(to: string, note: { subject: string; title: string; body: string }, label: string): Promise<void> {
  const resend = getResend();
  if (!resend) return;
  try {
    await resend.emails.send({
      from: FROM,
      to,
      subject: note.subject,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
          <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">${escapeHtml(note.title)}</h1>
          <p style="color: #ddd; font-size: 16px; line-height: 1.5; margin: 0; white-space: pre-line;">${escapeHtml(note.body)}</p>
        </div>
      `,
    });
  } catch (err: any) {
    console.error(`[email] ${label} failed:`, err?.message);
  }
}

/** An approved business asked to change its name or a place. Logged, not thrown: it waits in admin. */
export function sendBusinessChangeEmail(to: string, legalName: string): Promise<void> {
  return sendBusinessNote(to, {
    subject: `${legalName} wants to change its details`, title: 'A change needs your approval',
    body: `${legalName} asked to change its name or a place. Guests still see the approved details. Check it in admin, under Vendors.`,
  }, 'sendBusinessChangeEmail');
}

/** Bytspot's answer to that change, with the reason when it was turned down. */
export function sendBusinessChangeDecidedEmail(to: string, decided: { what: string; approved: boolean; note: string | null }): Promise<void> {
  return sendBusinessNote(to, decided.approved
    ? { subject: 'Your change is live on Bytspot', title: 'Change approved', body: `Guests now see: ${decided.what}` }
    : { subject: 'Your change was not approved', title: 'Change not approved', body: `${decided.what} was not approved, so guests still see your current details.${decided.note ? `\n\nReason: ${decided.note}` : ''}` },
  'sendBusinessChangeDecidedEmail');
}

export interface BookingRecheckNotice {
  name: string;
  provider: string;
  url: string;
  status: 'due_soon' | 'stale' | 'expired';
  dueAt: Date | null;
}

/** The weekly list of booking and ordering links to open again before guests stop seeing them. */
export async function sendBookingRecheckEmail(to: string, items: BookingRecheckNotice[], adminUrl: string): Promise<void> {
  const resend = getResend();
  if (!resend) throw new Error('RESEND_API_KEY is not configured; cannot send the booking re-check list');
  const day = (date: Date | null) => date
    ? date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' }) : 'never checked';
  const rows = items.map((item) => `
        <li style="margin: 0 0 10px;">
          <a href="${escapeHtml(item.url)}" style="color: #00BFFF;">${escapeHtml(item.name)}</a>
          <span style="color: #aaa;"> · ${escapeHtml(item.provider)} · ${item.status === 'expired'
            ? `event over ${day(item.dueAt)}: add the next one or remove it`
            : item.status === 'stale' ? `hidden from guests since ${day(item.dueAt)}` : `hidden from guests on ${day(item.dueAt)}`}</span>
        </li>`).join('');
  const hidden = items.filter((item) => item.status !== 'due_soon').length;
  await resend.emails.send({
    from: FROM,
    to,
    subject: hidden ? `${hidden} place link${hidden === 1 ? '' : 's'} hidden from guests, ${items.length - hidden} due soon`
      : `${items.length} place link${items.length === 1 ? '' : 's'} to re-check this week`,
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 520px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
        <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">Booking and ordering links to re-check</h1>
        <p style="color: #ddd; font-size: 15px; line-height: 1.5; margin: 0 0 16px;">
          Guests stop seeing a link 90 days after it was last checked. Open each one, make sure it still works for that place, then edit and save it in admin.
        </p>
        <ul style="padding-left: 18px; font-size: 15px; line-height: 1.4; margin: 0 0 16px;">${rows}</ul>
        <p style="margin: 0;"><a href="${escapeHtml(adminUrl)}" style="color: #00BFFF;">Open Places in admin</a></p>
      </div>
    `,
  });
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

export interface VendorAskNotice {
  title: string;
  placeLabel: string;
  partySize: number;
  when: string;
  note?: string | null;
  /** The guest changed a request they had already sent. */
  changed?: boolean;
}

/**
 * A guest asked one of a seller's windows. A notification, so a failure is
 * logged, not thrown: the ask is already in the seller's demand feed.
 * The note is guest-typed and is escaped before it reaches HTML.
 */
export async function sendVendorAskEmail(to: string[], ask: VendorAskNotice): Promise<void> {
  const resend = getResend();
  if (!resend || to.length === 0) return;

  const guests = `${ask.partySize} ${ask.partySize === 1 ? 'guest' : 'guests'}`;
  try {
    await resend.emails.send({
      from: FROM,
      to,
      subject: `${ask.changed ? 'Request changed' : 'New request'}: ${guests}, ${ask.when}`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
          <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">${ask.changed ? 'A guest changed their request' : 'A guest is asking'}</h1>
          <p style="color: #ddd; font-size: 16px; line-height: 1.5; margin: 0 0 8px;">
            ${escapeHtml(ask.title)} at ${escapeHtml(ask.placeLabel)}: ${guests}, ${escapeHtml(ask.when)}.
          </p>
          ${ask.note ? `<p style="color: #aaa; font-size: 15px; line-height: 1.5; margin: 0 0 8px;">“${escapeHtml(ask.note)}”</p>` : ''}
          <p style="color: #aaa; font-size: 15px; line-height: 1.5; margin: 16px 0 0;">
            ${ask.changed ? 'Any offer you made on the old details was released. ' : ''}Open your Bytspot business console to offer the time or pass. The request expires if nobody answers.
          </p>
        </div>
      `,
    });
  } catch (err: any) {
    console.error('[email] sendVendorAskEmail failed:', err?.message);
  }
}

/** A guest is driving over for takeout. True only when the provider accepted the email. */
export async function sendTakeoutArrivalEmail(to: string[], arrival: { restaurant: string; orderName: string; text: string }): Promise<boolean> {
  const resend = getResend();
  if (!resend || to.length === 0) return false;
  try {
    const { error } = await resend.emails.send({
      from: FROM,
      to,
      subject: `Pickup on the way: ${arrival.orderName}`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
          <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">Pickup on the way to ${escapeHtml(arrival.restaurant)}</h1>
          <p style="color: #ddd; font-size: 16px; line-height: 1.5; margin: 0 0 8px;">${escapeHtml(arrival.text)}</p>
          <p style="color: #aaa; font-size: 15px; line-height: 1.5; margin: 16px 0 0;">
            The guest told Bytspot they ordered with you. Bytspot can't see the order, so check the name in your own system.
          </p>
        </div>
      `,
    });
    return !error;
  } catch (err: any) {
    console.error('[email] sendTakeoutArrivalEmail failed:', err?.message);
    return false;
  }
}

export interface VendorBookedNotice {
  title: string;
  placeLabel: string;
  partySize: number;
  when: string;
  price: string;
}

/**
 * A guest took a seller's offer. The slot is already committed, so, like the
 * ask email, a failure is logged rather than thrown.
 */
export async function sendVendorBookedEmail(to: string[], booked: VendorBookedNotice): Promise<void> {
  const resend = getResend();
  if (!resend || to.length === 0) return;

  const guests = `${booked.partySize} ${booked.partySize === 1 ? 'guest' : 'guests'}`;
  try {
    await resend.emails.send({
      from: FROM,
      to,
      subject: `Booked: ${guests}, ${booked.when}`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
          <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">Your offer was accepted</h1>
          <p style="color: #ddd; font-size: 16px; line-height: 1.5; margin: 0 0 8px;">
            ${escapeHtml(booked.title)} at ${escapeHtml(booked.placeLabel)}: ${guests}, ${escapeHtml(booked.when)} · ${escapeHtml(booked.price)}.
          </p>
          <p style="color: #aaa; font-size: 15px; line-height: 1.5; margin: 16px 0 0;">
            The time is now held for this guest and counts against the window's capacity. Any other offers on this request were released.
          </p>
        </div>
      `,
    });
  } catch (err: any) {
    console.error('[email] sendVendorBookedEmail failed:', err?.message);
  }
}

export interface VendorBookingCancelledNotice {
  title: string;
  placeLabel: string;
  partySize: number;
  when: string;
}

/** A guest cancelled a booking the seller had accepted. Logged, not thrown. */
export async function sendVendorBookingCancelledEmail(to: string[], cancelled: VendorBookingCancelledNotice): Promise<void> {
  const resend = getResend();
  if (!resend || to.length === 0) return;

  const guests = `${cancelled.partySize} ${cancelled.partySize === 1 ? 'guest' : 'guests'}`;
  try {
    await resend.emails.send({
      from: FROM,
      to,
      subject: `Cancelled: ${guests}, ${cancelled.when}`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
          <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">A guest cancelled</h1>
          <p style="color: #ddd; font-size: 16px; line-height: 1.5; margin: 0 0 8px;">
            ${escapeHtml(cancelled.title)} at ${escapeHtml(cancelled.placeLabel)}: ${guests}, ${escapeHtml(cancelled.when)}.
          </p>
          <p style="color: #aaa; font-size: 15px; line-height: 1.5; margin: 16px 0 0;">
            The time is open again and counts back toward the window's capacity. Their pass no longer works at the door.
          </p>
        </div>
      `,
    });
  } catch (err: any) {
    console.error('[email] sendVendorBookingCancelledEmail failed:', err?.message);
  }
}

export interface VendorVerifiedNotice {
  legalName: string;
  consoleUrl: string;
}

/**
 * A business met every requirement and went live. Logged, not thrown: the
 * console shows the same badge whether or not this lands.
 */
export async function sendVendorVerifiedEmail(to: string, verified: VendorVerifiedNotice): Promise<void> {
  const resend = getResend();
  if (!resend) return;

  try {
    await resend.emails.send({
      from: FROM,
      to,
      subject: `${verified.legalName} is live on Bytspot`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
          <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">You are live</h1>
          <p style="color: #ddd; font-size: 16px; line-height: 1.5; margin: 0 0 8px;">
            ${escapeHtml(verified.legalName)} is approved and live.
          </p>
          <p style="color: #aaa; font-size: 15px; line-height: 1.5; margin: 16px 0 24px;">
            You can now publish times and take bookings. Guests pay you directly. To sell paid tickets through Bytspot, connect Stripe under Payouts any time.
          </p>
          <a href="${escapeHtml(verified.consoleUrl)}" style="display: inline-block; background: #fff; color: #0d0d0d; font-weight: 600; text-decoration: none; padding: 12px 20px; border-radius: 10px;">Open your console</a>
        </div>
      `,
    });
  } catch (err: any) {
    console.error('[email] sendVendorVerifiedEmail failed:', err?.message);
  }
}

export interface VendorPausedNotice {
  legalName: string;
  reason: string | null;
  consoleUrl: string;
}

/** Bytspot paused a business. Logged, not thrown: the console says the same. */
export async function sendVendorPausedEmail(to: string, paused: VendorPausedNotice): Promise<void> {
  const resend = getResend();
  if (!resend) return;

  try {
    await resend.emails.send({
      from: FROM,
      to,
      subject: `${paused.legalName} is paused on Bytspot`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
          <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">Your business is paused</h1>
          <p style="color: #ddd; font-size: 16px; line-height: 1.5; margin: 0 0 8px;">
            Bytspot paused ${escapeHtml(paused.legalName)}. Guests no longer see your places or bookables.
          </p>
          ${paused.reason ? `<p style="color: #ddd; font-size: 15px; line-height: 1.5; margin: 16px 0 8px;"><strong>Reason:</strong> ${escapeHtml(paused.reason)}</p>` : ''}
          <p style="color: #aaa; font-size: 15px; line-height: 1.5; margin: 16px 0 24px;">
            Guests who already paid can still be admitted. Reach out to Bytspot to lift the pause.
          </p>
          <a href="${escapeHtml(paused.consoleUrl)}" style="display: inline-block; background: #fff; color: #0d0d0d; font-weight: 600; text-decoration: none; padding: 12px 20px; border-radius: 10px;">Open your console</a>
        </div>
      `,
    });
  } catch (err: any) {
    console.error('[email] sendVendorPausedEmail failed:', err?.message);
  }
}

/** Bytspot lifted a pause. Logged, not thrown. */
export async function sendVendorRestoredEmail(to: string, restored: { legalName: string; consoleUrl: string }): Promise<void> {
  const resend = getResend();
  if (!resend) return;

  try {
    await resend.emails.send({
      from: FROM,
      to,
      subject: `${restored.legalName} is back on Bytspot`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
          <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">You're back on Bytspot</h1>
          <p style="color: #ddd; font-size: 16px; line-height: 1.5; margin: 0 0 24px;">
            Bytspot lifted the pause on ${escapeHtml(restored.legalName)}. Guests can see your places and book again.
          </p>
          <a href="${escapeHtml(restored.consoleUrl)}" style="display: inline-block; background: #fff; color: #0d0d0d; font-weight: 600; text-decoration: none; padding: 12px 20px; border-radius: 10px;">Open your console</a>
        </div>
      `,
    });
  } catch (err: any) {
    console.error('[email] sendVendorRestoredEmail failed:', err?.message);
  }
}

export interface VendorInviteNotice {
  legalName: string;
  roleLabel: string;
  consoleUrl: string;
  expiresInDays: number;
  /** Set when Bytspot, not someone at the business, sent the invite. */
  fromBytspot?: boolean;
}

/**
 * Someone was given a seat at a business. Logged, not thrown: the seat exists
 * whether or not this lands, and the owner can tell the person directly.
 */
export async function sendVendorInviteEmail(to: string, invite: VendorInviteNotice): Promise<void> {
  const resend = getResend();
  if (!resend) return;

  try {
    await resend.emails.send({
      from: FROM,
      to,
      subject: `You were added to ${invite.legalName} on Bytspot`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
          <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">You were added to a team</h1>
          <p style="color: #ddd; font-size: 16px; line-height: 1.5; margin: 0 0 8px;">
            ${invite.fromBytspot ? `Bytspot added you as ${escapeHtml(invite.roleLabel)} of ${escapeHtml(invite.legalName)}.` : `${escapeHtml(invite.legalName)} added you as ${escapeHtml(invite.roleLabel)}.`}
          </p>
          <p style="color: #aaa; font-size: 15px; line-height: 1.5; margin: 16px 0 24px;">
            Sign in with this email address within ${invite.expiresInDays} days. We will email you a code; signing in accepts the invite.
          </p>
          <a href="${escapeHtml(invite.consoleUrl)}" style="display: inline-block; background: #fff; color: #0d0d0d; font-weight: 600; text-decoration: none; padding: 12px 20px; border-radius: 10px;">Open the console</a>
        </div>
      `,
    });
  } catch (err: any) {
    console.error('[email] sendVendorInviteEmail failed:', err?.message);
  }
}

export interface PartySellerInviteNotice {
  legalName: string;
  hostName: string;
  partyTitle: string;
  startsAt: Date;
  venueName: string;
  note: string | null;
  consoleUrl: string;
}

/**
 * A host asked a business to sell at their Party. Logged, not thrown: the
 * request waits in the console whether or not this lands.
 */
export async function sendPartySellerInviteEmail(to: string, invite: PartySellerInviteNotice): Promise<void> {
  const resend = getResend();
  if (!resend) return;

  const when = invite.startsAt.toLocaleString('en-US', {
    timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
  try {
    await resend.emails.send({
      from: FROM,
      to,
      subject: `${invite.hostName} wants ${invite.legalName} at ${invite.partyTitle}`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
          <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">A party wants you selling</h1>
          <p style="color: #ddd; font-size: 16px; line-height: 1.5; margin: 0 0 8px;">
            ${escapeHtml(invite.hostName)} asked ${escapeHtml(invite.legalName)} to sell tables at ${escapeHtml(invite.partyTitle)}, ${escapeHtml(when)} at ${escapeHtml(invite.venueName)}.
          </p>
          ${invite.note ? `<p style="color: #aaa; font-size: 15px; line-height: 1.5; margin: 16px 0;">“${escapeHtml(invite.note)}”</p>` : ''}
          <p style="color: #aaa; font-size: 15px; line-height: 1.5; margin: 16px 0 24px;">
            Accept in Party requests to add your tables. You set every price and unit; sales settle to your business as usual.
          </p>
          <a href="${escapeHtml(invite.consoleUrl)}" style="display: inline-block; background: #fff; color: #0d0d0d; font-weight: 600; text-decoration: none; padding: 12px 20px; border-radius: 10px;">Open the console</a>
        </div>
      `,
    });
  } catch (err: any) {
    console.error('[email] sendPartySellerInviteEmail failed:', err?.message);
  }
}

export interface GuestOfferNotice {
  where: string;
  when: string;
  price: string;
  holdUntil: string;
  terms?: string | null;
}

/**
 * A seller answered a guest's request with a held time. Logged, not thrown:
 * the offer stands whether or not the email lands. Seller-typed text is escaped.
 */
export async function sendGuestOfferEmail(to: string, offer: GuestOfferNotice): Promise<void> {
  const resend = getResend();
  if (!resend) return;

  try {
    await resend.emails.send({
      from: FROM,
      to,
      subject: `${offer.where} can take you ${offer.when}`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
          <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 8px;">${escapeHtml(offer.where)} answered</h1>
          <p style="color: #ddd; font-size: 16px; line-height: 1.5; margin: 0 0 8px;">
            ${escapeHtml(offer.when)} · ${escapeHtml(offer.price)}. They are holding it until ${escapeHtml(offer.holdUntil)}.
          </p>
          ${offer.terms ? `<p style="color: #aaa; font-size: 14px; line-height: 1.5; margin: 0 0 8px;">${escapeHtml(offer.terms)}</p>` : ''}
          <a href="${config.frontendUrl}" style="display: inline-block; margin-top: 16px; background: #00BFFF; color: #000; font-weight: 700; font-size: 16px; padding: 14px 28px; border-radius: 12px; text-decoration: none;">
            Open Bytspot to accept
          </a>
          <p style="color: #555; font-size: 13px; margin-top: 24px;">
            Profile → My Requests. Nothing is booked until you accept. Turn these off under Notifications → Email → Reservations.
          </p>
        </div>
      `,
    });
  } catch (err: any) {
    console.error('[email] sendGuestOfferEmail failed:', err?.message);
  }
}

/** Payout problems a person has to look at, one email per run. */
export async function sendPayoutAlertEmail(to: string, problems: string[]): Promise<void> {
  const resend = getResend();
  if (!resend) throw new Error('RESEND_API_KEY is not configured; cannot send a payout alert');
  const items = problems.map((line) => `<li style="margin: 0 0 8px;">${escapeAlertHtml(line)}</li>`).join('');
  await resend.emails.send({
    from: FROM,
    to,
    subject: `Bytspot payouts: ${problems.length} need${problems.length === 1 ? 's' : ''} attention`,
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 560px; margin: 0 auto; background: #0d0d0d; color: #fff; border-radius: 16px; padding: 32px;">
        <h1 style="font-size: 22px; font-weight: 700; margin: 0 0 16px;">Payouts that need attention</h1>
        <ul style="color: #ccc; font-size: 15px; line-height: 1.5; padding-left: 20px; margin: 0;">${items}</ul>
        <p style="color: #555; font-size: 13px; margin-top: 32px;">Look these up in the Stripe dashboard. Failed payouts are retried every 6 hours.</p>
      </div>
    `,
  });
}

function escapeAlertHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}
