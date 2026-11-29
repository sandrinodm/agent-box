/**
 * Private stdio exchange with the pinned Codex app-server. Only the requested response is returned.
 * The host runs it as `node -e codexTokenProgram -- <pinned codex> <refresh>`.
 */
export { CODEX_TOKEN_PROGRAM as codexTokenProgram } from './generated/codex-rpc.gen.ts';
