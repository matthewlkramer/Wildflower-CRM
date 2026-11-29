import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  row: {} as Record<string, unknown> | undefined,
  update: vi.fn(), set: vi.fn(), where: vi.fn(), refresh: vi.fn(),
}));
vi.mock("@workspace/db", () => ({ db: {
  select: () => ({ from: () => ({ where: async () => mocks.row ? [mocks.row] : [] }) }),
  update: mocks.update,
} }));
vi.mock("./googleOauth", () => ({
  getGoogleOauthConfig: () => ({ clientId: "synthetic-client" }),
  refreshAccessToken: mocks.refresh,
}));
vi.mock("./crypto", () => ({
  decryptSecret: (value: string) => value.replace("encrypted:", ""),
  encryptSecret: (value: string) => `encrypted:${value}`,
}));
import { googleOauthTokens } from "@workspace/db/schema";
import { getValidGoogleAccessTokenForUser } from "./googleTokenStore";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.row = {
    accessTokenEnc: "encrypted:old-access", refreshTokenEnc: "encrypted:refresh",
    googleEmail: "synthetic@example.test", expiresAt: new Date(0), scope: "gmail.readonly",
  };
  mocks.update.mockReturnValue({ set: mocks.set });
  mocks.set.mockReturnValue({ where: mocks.where });
  mocks.where.mockResolvedValue(undefined);
  mocks.refresh.mockResolvedValue({
    accessToken: "new-access", refreshToken: "rotated-refresh",
    expiresAt: new Date(Date.now() + 3600000), scope: "gmail.readonly",
  });
});

it("machine readers refresh expired credentials and write only their own token row", async () => {
  const grant = await getValidGoogleAccessTokenForUser("test-user", { readOnly: true });
  expect(grant?.accessToken).toBe("new-access");
  expect(mocks.refresh).toHaveBeenCalledWith(expect.anything(), "refresh");
  expect(mocks.update).toHaveBeenCalledExactlyOnceWith(googleOauthTokens);
  expect(mocks.set).toHaveBeenCalledExactlyOnceWith({
    accessTokenEnc: "encrypted:new-access", refreshTokenEnc: "encrypted:rotated-refresh",
    expiresAt: expect.any(Date), scope: "gmail.readonly", lastError: null, updatedAt: expect.any(Date),
  });
  expect(mocks.where.mock.calls[0][0].queryChunks).toEqual(
    expect.arrayContaining([expect.objectContaining({ value: "test-user" })]),
  );
});

it("machine readers record refresh failure only on their token row and rethrow", async () => {
  mocks.refresh.mockRejectedValue(new Error("synthetic refresh failure"));
  await expect(getValidGoogleAccessTokenForUser("test-user", { readOnly: true }))
    .rejects.toThrow("synthetic refresh failure");
  expect(mocks.update).toHaveBeenCalledExactlyOnceWith(googleOauthTokens);
  expect(mocks.set).toHaveBeenCalledExactlyOnceWith({
    lastError: "synthetic refresh failure", updatedAt: expect.any(Date),
  });
  expect(mocks.where.mock.calls[0][0].queryChunks).toEqual(
    expect.arrayContaining([expect.objectContaining({ value: "test-user" })]),
  );
});

it("fresh credentials need no refresh or writes", async () => {
  mocks.row!.expiresAt = new Date(Date.now() + 3600000);
  expect((await getValidGoogleAccessTokenForUser("test-user", { readOnly: true }))?.accessToken).toBe("old-access");
  expect(mocks.refresh).not.toHaveBeenCalled();
  expect(mocks.update).not.toHaveBeenCalled();
});

it.each(["missing", "revoked", "no-refresh-token"])("does not refresh a %s grant", async (state) => {
  if (state === "missing") mocks.row = undefined;
  else if (state === "revoked") mocks.row!.revokedAt = new Date();
  else mocks.row!.refreshTokenEnc = null;
  expect(await getValidGoogleAccessTokenForUser("test-user", { readOnly: true })).toBeNull();
  expect(mocks.refresh).not.toHaveBeenCalled();
  expect(mocks.update).not.toHaveBeenCalled();
});
