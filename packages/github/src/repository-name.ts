export interface RepositoryName {
  owner: string;
  repo: string;
}

// The characters GitHub allows. A name goes into the path of a request, where
// `..` would lead to another endpoint.
const OWNER = /^[\w-]{1,100}$/u;
const REPOSITORY = /^(?!\.{1,2}$)[\w.-]{1,100}$/u;

/** Splits an `owner/repo` name, and throws on one GitHub does not allow. */
export const parseRepositoryName = (name: string): RepositoryName => {
  const [owner, repo, ...rest] = name.split("/");

  if (
    owner === undefined ||
    repo === undefined ||
    !OWNER.test(owner) ||
    !REPOSITORY.test(repo) ||
    rest.length > 0
  ) {
    throw new Error(
      `Expected a repository as owner/repo, got ${JSON.stringify(name)}`
    );
  }

  return { owner, repo };
};
