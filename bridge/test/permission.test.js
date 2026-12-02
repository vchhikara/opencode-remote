const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { startBridge, waitForPort, connectAndAuth, nextMessageOrTimeoutSafe, stopBridge } = require('./helpers.js');

const FAKE_OPENCODE = path.join(__dirname, '..', 'test-fixtures', 'fake-opencode.js');

async function startWithFakeOpencode(extraEnv = {}) {
  const port = 26000 + Math.floor(Math.random() * 2000);
  const ocPort = 28000 + Math.floor(Math.random() * 2000);
  const token = 'permtesttoken';
  const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-perm-'));
  const child = startBridge(port, token, wsRoot, {
    OPCODE: FAKE_OPENCODE, OC_SERVE_PORT: String(ocPort), ...extraEnv
  });
  await waitForPort(port);
  return { child, port, ocPort, token, wsRoot };
}

async function receiveMatching(ws, predicate, attempts = 80) {
  for (let i = 0; i < attempts; i++) {
    const message = await nextMessageOrTimeoutSafe(ws, 1000);
    if (message && predicate(message)) return message;
  }
  assert.fail('expected matching WebSocket message');
}

async function waitForRequest(ocPort, predicate) {
  for (let i = 0; i < 80; i++) {
    try {
      const response = await fetch(`http://127.0.0.1:${ocPort}/__requests`);
      const requests = await response.json();
      if (requests.some(predicate)) return;
    } catch {
      // The fixture may still be starting.
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('expected matching fake opencode request');
}

test('PROMPT relays permission.asked/question.asked as PERMISSION_REQUEST/QUESTION_REQUEST', async () => {
  const { child, port, token } = await startWithFakeOpencode();
  const { ws } = await connectAndAuth(port, token);
  ws.send(JSON.stringify({ eventType: 'PROMPT', payload: 'say hi' }));

  const seen = { PERMISSION_REQUEST: null, QUESTION_REQUEST: null };
  for (let i = 0; i < 50; i++) {
    const msg = await nextMessageOrTimeoutSafe(ws, 1000);
    if (!msg) continue;
    if (msg.eventType === 'PERMISSION_REQUEST') seen.PERMISSION_REQUEST = msg.payload;
    if (msg.eventType === 'QUESTION_REQUEST') seen.QUESTION_REQUEST = msg.payload;
    if (seen.PERMISSION_REQUEST && seen.QUESTION_REQUEST) break;
  }

  assert.ok(seen.PERMISSION_REQUEST, 'expected a PERMISSION_REQUEST frame');
  assert.strictEqual(seen.PERMISSION_REQUEST.permissionId, 'per_fake_1');
  assert.strictEqual(seen.PERMISSION_REQUEST.sessionId, 'ses_fake_1');

  assert.ok(seen.QUESTION_REQUEST, 'expected a QUESTION_REQUEST frame');
  assert.strictEqual(seen.QUESTION_REQUEST.questionId, 'que_fake_1');
  assert.strictEqual(seen.QUESTION_REQUEST.text, 'Which approach?');

  ws.close();
  await stopBridge(child);
});

test('PERMISSION_REPLY calls POST /permission/{id}/reply on the opencode server', async () => {
  const { child, port, ocPort, token } = await startWithFakeOpencode();
  const { ws } = await connectAndAuth(port, token);
  // Trigger a PROMPT first so opencode serve is started (bridge starts it lazily).
  ws.send(JSON.stringify({ eventType: 'PROMPT', payload: 'say hi' }));
  // Drain until we've seen the permission request (proves the server + session exist).
  for (let i = 0; i < 50; i++) {
    const msg = await nextMessageOrTimeoutSafe(ws, 1000);
    if (msg && msg.eventType === 'PERMISSION_REQUEST') break;
  }

  ws.send(JSON.stringify({ eventType: 'PERMISSION_REPLY', payload: { permissionId: 'per_fake_1', decision: 'allow' } }));
  // Give the bridge's fetch call a moment to land.
  await new Promise(r => setTimeout(r, 500));

  const res = await fetch(`http://127.0.0.1:${ocPort}/__requests`);
  const requests = await res.json();
  const found = requests.find(r => r.method === 'POST' && r.url === '/permission/per_fake_1/reply');
  assert.ok(found, `expected a POST /permission/per_fake_1/reply call, got: ${JSON.stringify(requests)}`);
  assert.strictEqual(found.body.decision, 'allow');

  ws.close();
  await stopBridge(child);
});

// Task 8.3.1: confirms the bridge never substitutes its own decision for the
// user's — a 'deny' PERMISSION_REPLY is relayed to opencode serve verbatim
// as 'deny', proving there's no blanket-auto-approve path silently
// upgrading it to 'allow' (the 2.1.3 finding: no such path exists in
// bridge/main.js — this test is the passing evidence for that, re-checked
// after Phase 8).
test('a denied PERMISSION_REPLY is relayed as deny, not silently auto-approved', async () => {
  const { child, port, ocPort, token } = await startWithFakeOpencode();
  const { ws } = await connectAndAuth(port, token);
  ws.send(JSON.stringify({ eventType: 'PROMPT', payload: 'say hi' }));
  for (let i = 0; i < 50; i++) {
    const msg = await nextMessageOrTimeoutSafe(ws, 1000);
    if (msg && msg.eventType === 'PERMISSION_REQUEST') break;
  }

  ws.send(JSON.stringify({ eventType: 'PERMISSION_REPLY', payload: { permissionId: 'per_fake_1', decision: 'deny' } }));
  await new Promise(r => setTimeout(r, 500));

  const res = await fetch(`http://127.0.0.1:${ocPort}/__requests`);
  const requests = await res.json();
  const found = requests.find(r => r.method === 'POST' && r.url === '/permission/per_fake_1/reply');
  assert.ok(found, `expected a POST /permission/per_fake_1/reply call, got: ${JSON.stringify(requests)}`);
  assert.strictEqual(found.body.decision, 'deny', 'the bridge must forward "deny" as-is, never upgrading it to "allow"');

  ws.close();
  await stopBridge(child);
});

test('QUESTION_REPLY calls POST /question/{id}/reply on the opencode server', async () => {
  const { child, port, ocPort, token } = await startWithFakeOpencode();
  const { ws } = await connectAndAuth(port, token);
  ws.send(JSON.stringify({ eventType: 'PROMPT', payload: 'say hi' }));
  for (let i = 0; i < 50; i++) {
    const msg = await nextMessageOrTimeoutSafe(ws, 1000);
    if (msg && msg.eventType === 'QUESTION_REQUEST') break;
  }

  ws.send(JSON.stringify({ eventType: 'QUESTION_REPLY', payload: { questionId: 'que_fake_1', answer: 'a' } }));
  await new Promise(r => setTimeout(r, 500));

  const res = await fetch(`http://127.0.0.1:${ocPort}/__requests`);
  const requests = await res.json();
  const found = requests.find(r => r.method === 'POST' && r.url === '/question/que_fake_1/reply');
  assert.ok(found, `expected a POST /question/que_fake_1/reply call, got: ${JSON.stringify(requests)}`);
  assert.strictEqual(found.body.answer, 'a');

  ws.close();
  await stopBridge(child);
});

test('two back-to-back PROMPTs for the same session both complete (2.3.1 mid-task steering)', async () => {
  // [VERIFY LIVE finding, PROGRESS.md]: a live opencode serve probe firing two
  // concurrent POST /session/{id}/message calls showed both return HTTP 200 and
  // complete (queued server-side, not rejected). The bridge's PROMPT handler has
  // no guard preventing a second PROMPT while one is in flight, so this already
  // works without a code change — this test proves it stays that way.
  const { child, port, token } = await startWithFakeOpencode();
  const { ws } = await connectAndAuth(port, token);

  ws.send(JSON.stringify({ eventType: 'PROMPT', payload: 'first' }));
  ws.send(JSON.stringify({ eventType: 'PROMPT', payload: 'second' }));

  let chatMessageCount = 0;
  for (let i = 0; i < 60 && chatMessageCount < 2; i++) {
    const msg = await nextMessageOrTimeoutSafe(ws, 1000);
    if (msg && msg.eventType === 'CHAT_MESSAGE') chatMessageCount++;
  }

  assert.strictEqual(chatMessageCount, 2, 'expected two CHAT_MESSAGE frames, one per PROMPT');

  ws.close();
  await stopBridge(child);
});

test('KILL_TASK pushes a Cancelled chat message', async () => {
  const { child, port, ocPort, token } = await startWithFakeOpencode();
  const { ws } = await connectAndAuth(port, token);
  ws.send(JSON.stringify({ eventType: 'PROMPT', payload: 'say hi' }));

  // Grab the running task id from TASK_UPDATED.
  let taskId = null;
  for (let i = 0; i < 20 && !taskId; i++) {
    const msg = await nextMessageOrTimeoutSafe(ws, 1000);
    if (msg && msg.eventType === 'TASK_UPDATED') taskId = msg.payload.id;
  }
  assert.ok(taskId, 'expected a TASK_UPDATED frame with a task id');

  ws.send(JSON.stringify({ eventType: 'KILL_TASK', payload: taskId }));

  let sawCancelled = false;
  for (let i = 0; i < 20; i++) {
    const msg = await nextMessageOrTimeoutSafe(ws, 1000);
    if (!msg) continue;
    if (msg.eventType === 'CHAT_MESSAGE' && String(msg.payload.text).toLowerCase().includes('cancel')) {
      sawCancelled = true;
      break;
    }
  }
  assert.strictEqual(sawCancelled, true, 'expected a CHAT_MESSAGE mentioning "cancel" after KILL_TASK');

  ws.close();
  await stopBridge(child);
});

test('KILL_TASK keeps control through delayed abort and prompt completion', async () => {
  const { child, port, ocPort, token, wsRoot } = await startWithFakeOpencode({
    PAIRING_MAX_DEVICES: '2', FAKE_MESSAGE_DELAY_MS: '1500', FAKE_ABORT_DELAY_MS: '250'
  });
  const clientA = await connectAndAuth(port, token, 'controller-a');
  const clientB = await connectAndAuth(port, token, 'controller-b');
  try {
    clientA.ws.send(JSON.stringify({ eventType: 'PROMPT', payload: 'slow prompt' }));
    const task = await receiveMatching(clientA.ws, message => message.eventType === 'TASK_UPDATED');
    await waitForRequest(ocPort, request => request.method === 'POST' && /\/message$/.test(request.url));

    clientA.ws.send(JSON.stringify({ eventType: 'KILL_TASK', payload: task.payload.id }));
    clientA.ws.send(JSON.stringify({ eventType: 'RELEASE_CONTROL' }));
    const abortPending = await receiveMatching(clientA.ws, message =>
      message.eventType === 'ERROR' && message.payload.operation === 'RELEASE_CONTROL');
    assert.match(abortPending.payload.message, /No idle control lease/);

    clientB.ws.send(JSON.stringify({ eventType: 'GIT', payload: 'status' }));
    const otherDeviceBlocked = await receiveMatching(clientB.ws, message =>
      message.eventType === 'ERROR' && message.payload.operation === 'GIT');
    assert.match(otherDeviceBlocked.payload.message, /Another device/);

    await receiveMatching(clientA.ws, message =>
      message.eventType === 'CHAT_MESSAGE' && /cancel/i.test(String(message.payload.text)));
    clientA.ws.send(JSON.stringify({ eventType: 'RELEASE_CONTROL' }));
    const promptPending = await receiveMatching(clientA.ws, message =>
      message.eventType === 'ERROR' && message.payload.operation === 'RELEASE_CONTROL');
    assert.match(promptPending.payload.message, /No idle control lease/);

    await receiveMatching(clientA.ws, message =>
      message.eventType === 'TASK_REMOVED' && message.payload === task.payload.id);
    clientA.ws.send(JSON.stringify({ eventType: 'RELEASE_CONTROL' }));
    assert.equal((await receiveMatching(clientA.ws, message =>
      message.eventType === 'CONTROL_RELEASED')).payload.deviceId, clientA.connected.payload.deviceId);

    clientB.ws.send(JSON.stringify({ eventType: 'OPEN_WORKSPACE', payload: wsRoot }));
    assert.equal((await receiveMatching(clientB.ws, message =>
      message.eventType === 'WORKSPACE_OPENED')).payload.path, wsRoot);
  } finally {
    clientA.ws.close();
    clientB.ws.close();
    await stopBridge(child);
  }
});

test('failed task abort remains active and reports the failure', async () => {
  const { child, port, ocPort, token } = await startWithFakeOpencode({
    FAKE_MESSAGE_DELAY_MS: '1000', FAKE_ABORT_STATUS: '500'
  });
  const { ws } = await connectAndAuth(port, token);
  try {
    ws.send(JSON.stringify({ eventType: 'PROMPT', payload: 'slow prompt' }));
    const task = await receiveMatching(ws, message => message.eventType === 'TASK_UPDATED');
    await waitForRequest(ocPort, request => request.method === 'POST' && /\/message$/.test(request.url));

    ws.send(JSON.stringify({ eventType: 'KILL_TASK', payload: task.payload.id }));
    const failure = await receiveMatching(ws, message =>
      message.eventType === 'ERROR' && message.payload.operation === 'KILL_TASK');
    assert.match(failure.payload.message, /opencode abort returned 500/);

    ws.send(JSON.stringify({ eventType: 'FETCH_RUNTIME_STATE' }));
    const snapshot = await receiveMatching(ws, message => message.eventType === 'RUNTIME_STATE');
    assert.equal(snapshot.payload.tasks.some(item => item.id === task.payload.id), true);
    ws.send(JSON.stringify({ eventType: 'RELEASE_CONTROL' }));
    assert.equal((await receiveMatching(ws, message => message.eventType === 'ERROR'
      && message.payload.operation === 'RELEASE_CONTROL')).payload.operation, 'RELEASE_CONTROL');

    await receiveMatching(ws, message =>
      message.eventType === 'TASK_REMOVED' && message.payload === task.payload.id);
    ws.send(JSON.stringify({ eventType: 'RELEASE_CONTROL' }));
    assert.equal((await receiveMatching(ws, message =>
      message.eventType === 'CONTROL_RELEASED')).eventType, 'CONTROL_RELEASED');
  } finally {
    ws.close();
    await stopBridge(child);
  }
});
