/** Closed set of domain errors for money handling. Messages never include secrets or PII. */

export class InvalidAmountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidAmountError';
  }
}

export class AssetMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AssetMismatchError';
  }
}

export class UnknownAssetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnknownAssetError';
  }
}
