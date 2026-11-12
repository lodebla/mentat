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

export async function sendAuthenticationEmail(input: {
  readonly to: string;
  readonly purpose: 'verify_email' | 'reset_password';
  readonly token: string;
}): Promise<void> {
  const configuration = authConfiguration();
  if (!configuration.smtpUrl || !configuration.smtpFrom || !configuration.publicUrl) {
    throw new Error('Email delivery is not configured.');
  }

  if (!configuredTransport || configuredUrl !== configuration.smtpUrl) {
    configuredTransport = createTransport(configuration.smtpUrl);
    configuredUrl = configuration.smtpUrl;
  }

  const route = input.purpose === 'verify_email' ? '/verify-email' : '/reset-password';
  const link = new URL(route.slice(1), `${configuration.publicUrl}/`);
  link.searchParams.set('token', input.token);
  const verification = input.purpose === 'verify_email';
  const action = verification ? 'verify your email address' : 'reset your password';
  await configuredTransport.sendMail({
    from: configuration.smtpFrom,
    to: input.to,
    subject: verification ? 'Verify your Mentat email' : 'Reset your Mentat password',
    text: `Use this one-time link to ${action}. It expires in 30 minutes.\n\n${link.toString()}\n`,
  });
}
