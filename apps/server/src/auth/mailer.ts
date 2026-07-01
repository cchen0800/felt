import { env } from "../env";

/** Sends the magic-link email. Swappable so dev logs the link and prod uses Resend. */
export interface Mailer {
  sendMagicLink(email: string, url: string): Promise<void>;
}

/** Dev/test mailer: prints the link to the server log instead of sending mail. */
export class ConsoleMailer implements Mailer {
  async sendMagicLink(email: string, url: string): Promise<void> {
    // eslint-disable-next-line no-console
    console.log(`[felt auth] magic link for ${email}: ${url}`);
  }
}

/** Production mailer via Resend's HTTP API (no SDK needed). */
export class ResendMailer implements Mailer {
  constructor(
    private apiKey: string,
    private from: string,
  ) {}

  async sendMagicLink(email: string, url: string): Promise<void> {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: this.from,
        to: email,
        subject: "Your Felt sign-in link",
        html: `<p>Tap to sign in to Felt:</p><p><a href="${url}">${url}</a></p><p>This link expires in 15 minutes.</p>`,
      }),
    });
    if (!res.ok) throw new Error(`Resend send failed: ${res.status} ${await res.text()}`);
  }
}

export function mailerFromEnv(): Mailer {
  return env.RESEND_API_KEY ? new ResendMailer(env.RESEND_API_KEY, env.MAIL_FROM) : new ConsoleMailer();
}
