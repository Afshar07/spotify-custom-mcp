// GitHub's signed OIDC identity replaces any long-lived CI credentials.
export const ISSUER = 'https://token.actions.githubusercontent.com';
export const AUDIENCE = 'spotify-observer-profile-refresh';
export const WORKFLOW = 'Afshar07/spotify-custom-mcp/.github/workflows/recommendation-profile-refresh.yml@refs/heads/main';
export function permittedWorkflow(claims: Record<string, unknown>): boolean {
  return claims.repository_id === '1390459539' && claims.repository_owner_id === '76846765' &&
    claims.ref === 'refs/heads/main' && claims.ref_type === 'branch' &&
    typeof claims.workflow_ref === 'string' && claims.workflow_ref.toLowerCase() === WORKFLOW.toLowerCase() &&
    claims.runner_environment === 'github-hosted' &&
    ['schedule', 'push', 'workflow_dispatch'].includes(String(claims.event_name));
}
