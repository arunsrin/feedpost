import { EmailMessage } from "cloudflare:email";
import { buildRawMime } from "./digest.js";
import type { DigestMessage } from "./types.js";

export interface Mailer {
  sendDigest(msg: DigestMessage): Promise<void>;
}

export class CloudflareMailer implements Mailer {
  constructor(private readonly binding: SendEmail) {}

  async sendDigest(msg: DigestMessage): Promise<void> {
    const raw = buildRawMime(msg);
    const email = new EmailMessage(msg.fromAddress, msg.toAddress, raw);
    await this.binding.send(email);
  }
}
