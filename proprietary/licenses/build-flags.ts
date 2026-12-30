// Replaced with 'true' in the compiled output by apps/api/scripts/mark-release-build.mjs,
// which every build of the API runs (Docker images and the npm package). Code run from
// source (tests, `pnpm dev`, the cluster load test) keeps the placeholder, so this is false.
export const RELEASE_BUILD = ('__BETTERDB_RELEASE_BUILD__' as string) === 'true';
