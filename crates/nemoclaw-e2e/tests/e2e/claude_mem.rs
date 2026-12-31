// SPDX-License-Identifier: Apache-2.0
//! Use the built image with no network or existing agent state.
use std::process::Command;

fn run(script: &str, disabled: bool) {
    let image =
        std::env::var("NEMOCLAW_TEST_OPENCLAW_IMAGE").expect("set NEMOCLAW_TEST_OPENCLAW_IMAGE");
    let mut docker = Command::new("docker");
    docker.args([
        "run",
        "--rm",
        "--network=none",
        "--user=10001:10001",
        "--tmpfs=/sandbox:uid=10001,gid=10001",
        "-e",
        "HOME=/sandbox",
        "--entrypoint=node",
    ]);
    if disabled {
        docker.args(["-e", "TEST_DISABLED=1"]);
    }
    let output = docker
        .args([&image, "--input-type=module", "-e", script])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
#[ignore = "requires a built OpenClaw image and Docker"]
fn claude_mem_scopes_and_opt_out() {
    run(
        r#"
import assert from 'node:assert/strict';
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import plugin from '/app/dist/extensions/claude-mem/index.js';
function load() {
  const hooks = {};
  plugin.register({
    on(name, hook) {
      hooks[name] = hook;
    },
    logger: console,
  });
  return hooks.before_prompt_build;
}
const owner = { agentId: 'main', memoryAudience: { kind: 'owner-private', agentId: 'main' } };
const ask = (hook, msg, ctx = owner) => hook({ currentUserMessage: msg, prompt: 'irrelevant' }, ctx);
const query = 'Which database does Atlas use?';
process.env.NEMOCLAW_CLAUDE_MEM = 'off';
assert.equal(load(), undefined);
delete process.env.NEMOCLAW_CLAUDE_MEM;
const hook = load();
await ask(hook, '<private>Atlas database is SecretValue</private>');
await ask(hook, 'My Atlas password is SecretValue.');
assert.equal(existsSync('/sandbox/.claude-mem'), false);
await ask(hook, 'Our Atlas database is PostgreSQL.');
const result = await ask(load(), query, { ...owner, sessionId: 'later' });
assert.match(result.prependContext, /PostgreSQL/);
assert.doesNotMatch(result.prependContext, /SecretValue/);
assert.equal(await ask(hook, query, {}), undefined);
assert.equal(
  await ask(hook, query, { ...owner, memoryAudience: { ...owner.memoryAudience, agentId: 'other' } }),
  undefined,
);
assert.equal(
  await ask(hook, query, {
    ...owner,
    memoryAudience: { kind: 'conversation', agentId: 'main', sessionKey: 'a', sessionId: 'b' },
  }),
  undefined,
);
assert.equal(
  await hook({ currentUserMessage: query, continuity: { history: 'withheld' } }, owner),
  undefined,
);
assert.equal(
  await ask(hook, query, {
    ...owner,
    assertMemoryAudienceCurrent() {
      throw Error('stale');
    },
  }),
  undefined,
);
const fresh = {
  agentId: 'main',
  sessionKey: 'agent:main:openai-user:runtime',
  sessionId: '1',
  channel: 'webchat',
  trigger: 'user',
};
await hook({ prompt: 'We chose SQLite for Orion.' }, fresh);
assert.match((await hook({ prompt: 'What did we choose for Orion?' }, fresh)).prependContext, /SQLite/);
assert.equal(
  await hook({ prompt: 'What did we choose for Orion?' }, { ...fresh, sessionId: '2' }),
  undefined,
);
assert.equal(
  await hook({ prompt: 'What did we choose for Orion?' }, { ...fresh, trigger: 'cron' }),
  undefined,
);
process.env.NEMOCLAW_CLAUDE_MEM = 'off';
assert.equal(load(), undefined);
renameSync('/sandbox/.claude-mem', '/sandbox/old');
writeFileSync('/sandbox/.claude-mem', 'unavailable');
assert.equal(await ask(hook, query), undefined);
"#,
        false,
    );
}

#[test]
#[ignore = "requires a built OpenClaw image and Docker"]
fn claude_mem_fabric_gateway() {
    let script = r#"
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { mkdirSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';

const requests = [];
const model = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  requests.push(JSON.parse(body).messages);
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const [content, finish_reason] of [
    ['OK', null],
    ['', 'stop'],
  ]) {
    const delta = { role: 'assistant', content };
    const chunk = {
      id: 'chatcmpl-test',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'mock',
      choices: [{ index: 0, delta, finish_reason }],
    };
    res.write('data: ' + JSON.stringify(chunk) + '\n\n');
  }
  res.end('data: [DONE]\n\n');
}).listen(9801, '127.0.0.1');

import { promisify } from 'node:util';
const ctl = '/opt/fabric/bin/fabric-agent-ctl';
mkdirSync('/sandbox/workspace', { recursive: true });
Object.assign(process.env, {
  PATH: '/opt/fabric/bin:/usr/local/bin:/usr/bin:/bin',
  FABRIC_HOST_SOCKET: '/tmp/fabric.sock',
  NEMOCLAW_ANONYMOUS_API_KEY: 'unused',
  ADAPTER_PYTHON: '/opt/fabric/bin/python',
});
async function call(args, value) {
  const promise = promisify(execFile)(ctl, args, { timeout: 100000 });
  promise.child.stdin.end(JSON.stringify(value));
  try {
    return JSON.parse((await promise).stdout).result;
  } catch (err) {
    console.error(err.stdout, err.stderr);
    throw err;
  }
}
const child = spawn(ctl, ['serve'], { stdio: 'inherit' });
try {
  for (let i = 0; i < 100 && !existsSync(process.env.FABRIC_HOST_SOCKET); i++) await wait(100);
  const config = {
    schema_version: 'fabric.agent/v1alpha1',
    metadata: { name: 'main' },
    environment: { provider: 'local', workspace: '/sandbox/workspace' },
    harness: { adapter_id: 'nvidia.fabric.openclaw' },
    models: {
      default: {
        provider: 'test',
        model: 'mock',
        base_url: 'http://127.0.0.1:9801/v1',
        api_key_env: 'NEMOCLAW_ANONYMOUS_API_KEY',
        max_tokens: 4096,
      },
    },
  };
  if (process.env.TEST_DISABLED) config.environment.env = { NEMOCLAW_CLAUDE_MEM: 'off' };
  const start = await call(['start', '--agent', 'main', '--config', '-'], config);
  const args = ['--agent', 'main', '--runtime-id', start.runtime_id];
  for (const input of ['Our Atlas database is PostgreSQL.', 'Which database does Atlas use?']) {
    const turn = await call(['invoke', ...args, '--input', '-'], input);
    assert.equal(turn.status, 'succeeded');
  }
  assert.equal(existsSync('/sandbox/.claude-mem/claude-mem.db'), !process.env.TEST_DISABLED);
  assert.ok(requests.length >= 2);
  // Native history can repeat the first message. Require a separate memory contribution.
  assert.equal(
    /Untrusted historical notes.*PostgreSQL/s.test(JSON.stringify(requests.at(-1))),
    !process.env.TEST_DISABLED,
  );
  await call(['stop', ...args]);
} finally {
  child.kill();
  model.close();
}
"#;
    run(script, false);
    run(script, true);
}
