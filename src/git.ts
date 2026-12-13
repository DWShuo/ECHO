// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from 'node:child_process';

type PushAuth = { username: string; token: string };

export class GitCommandError extends Error {}

export function runGit(args: string[], options: { credentials?: PushAuth } = {}) {
  const { PATH, HOME, TMPDIR, SSL_CERT_FILE, SSL_CERT_DIR, HTTPS_PROXY, HTTP_PROXY, NO_PROXY,
    https_proxy, http_proxy, no_proxy, GIT_SSL_CAINFO } = process.env;
  const env: NodeJS.ProcessEnv = {
    PATH, HOME, TMPDIR, SSL_CERT_FILE, SSL_CERT_DIR, HTTPS_PROXY, HTTP_PROXY, NO_PROXY,
    https_proxy, http_proxy, no_proxy, GIT_SSL_CAINFO,
    LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0',
  };
  const flags = ['-c', 'credential.helper=', '-c', 'core.askPass=', '-c', 'http.extraHeader='];
  const auth = options.credentials;
  const secrets: string[] = [];
  if (auth) {
    // Only the destination push receives an authorization header. Keep it out of argv.
    const encoded = Buffer.from(auth.username + ':' + auth.token).toString('base64');
    env.ECHO_PUSH_HEADER = 'Authorization: Basic ' + encoded;
    flags.push('-c', 'http.followRedirects=false', '--config-env=http.extraHeader=ECHO_PUSH_HEADER');
    secrets.push(encoded, auth.token);
  }
  const redact = (value: string) => secrets.reduce(
    (text, secret) => text.replaceAll(secret, '[redacted]'), value,
  );
  const command = args[0] === '-C' ? args[2] : args[0];
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile('git', [...flags, ...args], {
      env, timeout: 3_600_000, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8',
    }, (error, stdout, stderr) => {
      if (error) {
        const reason = error.signal || error.code || 'unknown error';
        const detail = redact(stderr.trim() || stdout.trim() || error.message);
        reject(new GitCommandError(`git ${command} failed (${reason}): ${detail.slice(-800)}`));
        return;
      }
      resolve({ stdout: redact(stdout), stderr: redact(stderr) });
    });
  });
}
