import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProviderSessionSummary } from "@getpaseo/plugin/server/provider";

export interface StoredSessionRecord {
  nativeSessionId: string;
  cwd: string;
  title: string;
  updatedAt: string;
  windowTitle?: string;
}

export function defaultStateDir(): string {
  return (
    process.env.GEMINI_APP_PASEO_STATE_DIR ||
    path.join(os.homedir(), ".local", "state", "gemini-app-paseo")
  );
}

export class SessionStore {
  private readonly filePath: string;

  constructor(stateDir = defaultStateDir()) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.filePath = path.join(stateDir, "sessions.json");
  }

  loadAll(): StoredSessionRecord[] {
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  upsert(record: StoredSessionRecord): void {
    const list = this.loadAll().filter((item) => item.nativeSessionId !== record.nativeSessionId);
    list.unshift(record);
    const trimmed = list.slice(0, 100);
    writeFileSync(this.filePath, JSON.stringify(trimmed, null, 2) + "\n", { mode: 0o600 });
  }

  listSummaries(limit = 30, cwd?: string): ProviderSessionSummary[] {
    const all = this.loadAll();
    const filtered = cwd ? all.filter((r) => r.cwd === cwd) : all;
    return filtered.slice(0, limit).map((r) => ({
      persistence: {
        version: 1,
        data: {
          nativeSessionId: r.nativeSessionId,
          windowTitle: r.windowTitle ?? null,
        },
      },
      cwd: r.cwd,
      title: r.title,
      description: r.windowTitle ? `Gemini.app: ${r.windowTitle}` : "Synced with Gemini for macOS",
      updatedAt: r.updatedAt,
    }));
  }
}
