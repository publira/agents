import type { RepositoryName } from "@publira/github";

export interface RepositoryCacheOptions<T> {
  read: (repository: RepositoryName) => Promise<T>;
  /** How long a result is kept, in milliseconds. */
  lifetime: number;
  /** How many repositories are kept at most. */
  limit: number;
  /** The current time, in milliseconds since the epoch. */
  now: () => number;
}

/**
 * Keeps what was read about a repository for a while, for an endpoint whose
 * callers name any repository they like. A failed read is not kept. Over the
 * limit, the repository read the longest ago is dropped, so made-up names
 * cannot fill the memory.
 */
export const createRepositoryCache = <T>({
  read,
  lifetime,
  limit,
  now,
}: RepositoryCacheOptions<T>): ((repository: RepositoryName) => Promise<T>) => {
  // In the order they were read, as every entry is added at the end.
  const entries = new Map<string, { expiresAt: number; result: Promise<T> }>();

  return async (repository) => {
    // The caller spells the name, and GitHub ignores its case.
    const key = `${repository.owner}/${repository.repo}`.toLowerCase();
    const cached = entries.get(key);

    if (cached !== undefined && cached.expiresAt > now()) {
      return cached.result;
    }

    const entry = { expiresAt: now() + lifetime, result: read(repository) };
    entries.delete(key);
    entries.set(key, entry);

    if (entries.size > limit) {
      const [oldest = key] = entries.keys();
      entries.delete(oldest);
    }

    try {
      return await entry.result;
    } catch (error) {
      // Ask again next time, unless a later read has taken its place.
      if (entries.get(key) === entry) {
        entries.delete(key);
      }

      throw error;
    }
  };
};
