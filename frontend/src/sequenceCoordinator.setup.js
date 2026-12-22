import { beforeEach } from "vitest";

beforeEach(() => {
  globalThis.__kitewellResetSequence?.();
});
