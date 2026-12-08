export class DeliveryRejected extends Error {
  readonly code: number;
  constructor(code: number) { super('Channel rejected delivery'); this.code = code; }
}
