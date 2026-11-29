import { createTransport, type Transporter } from 'nodemailer';
import { authConfiguration } from './config';

export function logAuthenticationEmailFailure(error: unknown): void {
  const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : 'unknown';
  console.error('Authentication email delivery failed with code:', code);
}
let configuredTransport: Transporter | null = null;
let configuredUrl: string | null = null;

function configuredEmail(): { readonly transport: Transporter; readonly from: string; readonly publicUrl: string } {
  const configuration = authConfiguration();
  if (!configuration.smtpUrl || !configuration.smtpFrom || !configuration.publicUrl) {
    throw new Error('Email delivery is not configured.');
  }

  if (!configuredTransport || configuredUrl !== configuration.smtpUrl) {
    configuredTransport = createTransport(configuration.smtpUrl);
    configuredUrl = configuration.smtpUrl;
  }
  return { transport: configuredTransport, from: configuration.smtpFrom, publicUrl: configuration.publicUrl };
}

export async function sendAuthenticationEmail(input: {
  readonly to: string;
  readonly purpose: 'verify_email' | 'reset_password';
  readonly token: string;
}): Promise<void> {
  const { transport, from, publicUrl } = configuredEmail();
  const route = input.purpose === 'verify_email' ? '/verify-email' : '/reset-password';
  const link = new URL(route.slice(1), `${publicUrl}/`);
  link.searchParams.set('token', input.token);
  const verification = input.purpose === 'verify_email';
  const action = verification ? 'verify your email address' : 'reset your password';
  await transport.sendMail({
    from,
    to: input.to,
    subject: verification ? 'Verify your Mentat email' : 'Reset your Mentat password',
    text: `Use this one-time link to ${action}. It expires in 30 minutes.\n\n${link.toString()}\n`,
  });
}

/** F23: the one-time code that cancels the learner's own account deletion, as in the receipt. */
export async function sendAccountDeletionEmail(input: { readonly to: string; readonly cancelCode: string; readonly deleteAfter: Date }): Promise<void> {
  const { transport, from, publicUrl } = configuredEmail();
  await transport.sendMail({
    from,
    to: input.to,
    subject: 'Mentat account deletion requested',
    text: `The deletion of your Mentat account was requested: the account is blocked and will be deleted on ${input.deleteAfter.toISOString()}.\n\n`
      + `Until then you can cancel it from ${new URL('login', `${publicUrl}/`).toString()} with this one-time cancellation code (keep it):\n\n`
      + `${input.cancelCode}\n`,
  });
}
