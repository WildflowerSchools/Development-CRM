import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

/**
 * Recognizes requests sent by a GitHub Actions workflow on this repository's
 * main branch. GitHub signs a short-lived token for each run, so there is no
 * shared secret to store, leak or rotate.
 * https://docs.github.com/en/actions/reference/security/oidc
 */
const ISSUER = "https://token.actions.githubusercontent.com";
// The id rather than the name: it survives a rename, and nobody can reuse it.
const REPOSITORY_ID = "1299795544";
const BRANCH = "refs/heads/main";

const githubKeys = createRemoteJWKSet(
  new URL(`${ISSUER}/.well-known/jwks`),
);

export async function isOurGithubWorkflow(
  token: string,
  audience: string,
  keys: JWTVerifyGetKey = githubKeys,
): Promise<boolean> {
  try {
    const { payload } = await jwtVerify(token, keys, {
      issuer: ISSUER,
      audience,
      algorithms: ["RS256"],
      requiredClaims: ["exp"],
    });
    return (
      payload["repository_id"] === REPOSITORY_ID &&
      payload["ref"] === BRANCH
    );
  } catch {
    return false;
  }
}
