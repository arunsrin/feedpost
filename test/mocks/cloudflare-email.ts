export class EmailMessage {
  public readonly from: string;
  public readonly to: string;
  public readonly raw: string;

  constructor(from: string, to: string, raw: string) {
    this.from = from;
    this.to = to;
    this.raw = raw;
  }
}
