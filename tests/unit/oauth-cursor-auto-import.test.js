import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { access } from "fs/promises";
import { execFile } from "child_process";
import { GET } from "../../src/app/api/oauth/cursor/auto-import/route.js";

vi.mock("os", () => ({ homedir: () => "/mock/cursor-auto-import-test-home" }));
vi.mock("fs/promises", { spy: true });
vi.mock("child_process", () => ({ execFile: vi.fn() }));

describe("GET /api/oauth/cursor/auto-import", () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(process, "platform", { ...originalPlatform, value: "darwin" });
    vi.mocked(access).mockResolvedValue();
    vi.mocked(execFile).mockImplementation((_file, _args, _options, done) => done(null, { stdout: "" }));
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", originalPlatform);
    vi.restoreAllMocks();
  });

  it("reports both checked locations when the Mac database is absent", async () => {
    vi.mocked(access).mockRejectedValue(new Error("ENOENT"));
    const body = await (await GET()).json();
    expect(body.found).toBe(false);
    expect(body.error).toContain("Cursor database not found");
    expect(body.error).toContain("Cursor - Insiders");
    expect(access).toHaveBeenCalledTimes(2);
    expect(execFile).not.toHaveBeenCalled();
  });

  it.each([false, true])("imports the SQLite CLI values (JSON encoded: %s)", async (encoded) => {
    const rows = {
      "cursorAuth/token": "fixture-access",
      "cursorAuth/refreshToken": "fixture-refresh",
      "storage.machineId": "fixture-machine",
    };
    vi.mocked(execFile).mockImplementation((file, [_path, sql], _options, done) => {
      expect(file).toBe("sqlite3");
      const value = rows[sql.match(/key='([^']+)'/)?.[1]];
      done(null, { stdout: value ? (encoded ? JSON.stringify(value) : value) : "" });
    });

    expect(await (await GET()).json()).toMatchObject({
      found: true, accessToken: "fixture-access", refreshToken: "fixture-refresh", machineId: "fixture-machine",
    });
    expect(execFile).toHaveBeenCalled();
  });

  it("offers manual import when the database contains no usable session", async () => {
    expect(await (await GET()).json()).toMatchObject({ found: false, windowsManual: true });
  });

  it("skips stale Linux config when Cursor is not installed", async () => {
    Object.defineProperty(process, "platform", { ...originalPlatform, value: "linux" });
    vi.mocked(access).mockResolvedValueOnce().mockRejectedValue(new Error("ENOENT"));
    vi.mocked(execFile).mockImplementation((_file, _args, _options, done) => done(new Error("not installed")));
    const body = await (await GET()).json();
    expect(body.found).toBe(false);
    expect(body.error).toContain("Cursor IDE does not appear to be installed");
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(execFile.mock.calls[0][0]).toBe("which");
  });
});
