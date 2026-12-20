import { expect } from "bun:test";
import { HttpError } from "../src/lib/errors.ts";

export function expectHttpError(
  fn: () => unknown,
  status: number,
  code: string,
): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    if (error instanceof HttpError) {
      expect(error.status).toBe(status);
      expect(error.code).toBe(code);
    }
    return;
  }
  throw new Error(
    `Expected HttpError ${status} ${code}, but no error was thrown`,
  );
}

export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await Bun.sleep(5);
  }
}
