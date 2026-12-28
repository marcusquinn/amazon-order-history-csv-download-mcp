import { Page } from "playwright";

const AMAZON_CHECKPOINT_RE = /\/checkpoint(?:\/|$|\?)|validateCaptcha/i;

export class AmazonCheckpointError extends Error {
  constructor(detail: string) {
    super(
      `Amazon requested human verification (checkpoint) ${detail}. ` +
        "Complete it manually in the browser and retry; no further requests were attempted.",
    );
    this.name = "AmazonCheckpointError";
  }
}

export function isAmazonCheckpointUrl(
  url: string | null | undefined,
): boolean {
  return Boolean(url && AMAZON_CHECKPOINT_RE.test(url));
}

export function assertNotCheckpoint(page: Page, context: string): void {
  if (isAmazonCheckpointUrl(page.url())) {
    throw new AmazonCheckpointError(context);
  }
}

export function isAmazonCheckpointError(
  error: unknown,
): error is AmazonCheckpointError {
  return error instanceof AmazonCheckpointError;
}
