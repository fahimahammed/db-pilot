import type { MailSettings } from '@dbpilot/store';
import nodemailer from 'nodemailer';

export interface Message {
  subject: string;
  text: string;
}
export type SendMail = (settings: MailSettings & { password: string | null }, message: Message) => Promise<void>;

const SECONDS = 1000;

/** Plain text only, so that no part of an alert can run as a page in a mail program. */
export const sendMail: SendMail = async (s, { subject, text }) => {
  const transport = nodemailer.createTransport({
    host: s.host, port: s.port, secure: s.security === 'tls', requireTLS: s.security === 'starttls',
    ...(s.username !== '' && s.password !== null && { auth: { user: s.username, pass: s.password } }),
    connectionTimeout: 10 * SECONDS, greetingTimeout: 10 * SECONDS, socketTimeout: 30 * SECONDS,
    tls: { minVersion: 'TLSv1.2', rejectUnauthorized: true },
    disableFileAccess: true, disableUrlAccess: true,
  });
  try {
    await transport.sendMail({ from: s.sender, to: s.recipients, subject, text });
  } finally {
    transport.close();
  }
};
